#[path = "run_flow/android_cache_state.rs"]
mod android_cache_state;
#[path = "run_flow/android_continue.rs"]
mod android_continue;
#[path = "run_flow/android_dynamic_config.rs"]
mod android_dynamic_config;
#[path = "run_flow/android_kept_build.rs"]
mod android_kept_build;
#[path = "run_flow/android_lock_service.rs"]
mod android_lock_service;
#[path = "run_flow/android_metro_port.rs"]
mod android_metro_port;
#[path = "run_flow/android_native_cap.rs"]
mod android_native_cap;
#[path = "run_flow/app_end.rs"]
mod app_end;
#[path = "run_flow/app_file.rs"]
mod app_file;
#[path = "run_flow/check_video.rs"]
mod check_video;
mod common;
#[path = "run_flow/host_memory_wait.rs"]
mod host_memory_wait;
#[path = "run_flow/host_numbers.rs"]
mod host_numbers;
#[path = "run_flow/installed_app.rs"]
mod installed_app;
#[path = "run_flow/installed_app_physical.rs"]
mod installed_app_physical;
#[path = "run_flow/login_clip.rs"]
mod login_clip;
#[path = "run_flow/no_build.rs"]
mod no_build;
#[path = "run_flow/mock_scenario.rs"]
mod mock_scenario;
#[path = "run_flow/non_development_notice.rs"]
mod non_development_notice;
#[path = "run_flow/own_runner_host.rs"]
mod own_runner_host;
use common::seed_cached_apk;
use common::IosBuildRunner as MockRunner;

use qaren::core::Budgets;
use qaren::exec::{CmdOutput, CmdSpec, HoldStdout, PipedChild, Runner, Spawned};
use qaren::failure::FailureCode;
use qaren::host_capacity::{HostReading, Pressure};
use qaren::receipt::{Receipt, ReceiptResult};
use qaren::run::{run, RunRequest};
use qaren::runrecord::{MetroBind, Phase, RunRecord};
use qaren::scenario::Platform;
use std::path::{Path, PathBuf};

const UDID: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
const LSTART: &str = "Wed Aug 12 16:01:00 2026";
const TEST_KEY: &str = "hermetic-typesafe-key";

fn assert_finite_build_priority(build: &CmdSpec, increment: i32) {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let parent_nice = unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };
    let mut child = Command::new(&build.program)
        .args(&build.args[..5])
        .args([
            "/bin/sh",
            "-c",
            "/bin/ps -o ni= -p $$; printf '%s\\0' \"$@\"",
            "priority-probe",
        ])
        .args(&build.args[5..])
        .args(["argument with spaces", "literal 'quote' $value"])
        .current_dir(build.cwd.as_ref().unwrap())
        .envs(build.env.iter().cloned())
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"start\n").unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(output.stdout.is_empty());
    let mut fields = output.stderr.splitn(2, |b| *b == b'\n');
    let nice = fields.next().unwrap();
    let args = fields.next().unwrap();
    assert_eq!(
        std::str::from_utf8(nice)
            .unwrap()
            .trim()
            .parse::<i32>()
            .unwrap(),
        parent_nice + increment,
        "the build policy requires one priority adjustment, or none for normal"
    );
    let expected = build.args[5..]
        .iter()
        .map(String::as_str)
        .chain(["argument with spaces", "literal 'quote' $value"])
        .flat_map(|arg| arg.bytes().chain([0]))
        .collect::<Vec<_>>();
    assert_eq!(
        args, expected,
        "the build gate must forward every argument intact"
    );
}

fn probe_json() -> serde_json::Value {
    serde_json::json!({"calls":1,"medianMs":12,"inputTokens":10,"callDetails":[{
        "scope":"preflight","questionIds":["preflight"],"inputTokens":10,"ms":12,"outcome":"ok","status":200
    }]})
}

fn script_plan(mock: &mut MockRunner, repo: &Path) {
    script_plan_requiring(mock, repo, &[], &[]);
}

fn script_plan_requiring(
    mock: &mut MockRunner,
    repo: &Path,
    required: &[&str],
    non_secret: &[&str],
) {
    script_plan_replies(mock, repo, required, non_secret, None, None);
}

// What the core prepares for the plan's Answer lines, whose grammar only the core reads.
fn answer_blocks(plan: &[u8]) -> serde_json::Value {
    let text = String::from_utf8_lossy(plan);
    let items: Vec<serde_json::Value> = text
        .lines()
        .enumerate()
        .filter_map(|(i, line)| {
            let file = line.split("with fixture \"").nth(1)?.split('"').next()?;
            Some(
                serde_json::json!({"line": i + 1, "kind": "request-fault", "fault": {
                "action": {"kind": "fixture", "fixtureFile": file, "status": 200},
                "method": "GET", "text": "/items", "scope": "next", "count": 1}}),
            )
        })
        .collect();
    if items.is_empty() {
        return serde_json::json!([]);
    }
    serde_json::json!([{ "items": items }])
}

// The plan replies of an installed-app run under the default settings: only such a run asks for the plan's requires
// app line and has a core repeat what it keeps of the screen.
fn script_installed_plan(mock: &mut MockRunner, repo: &Path, required_app: serde_json::Value) {
    script_plan_replies(mock, repo, &[], &[], Some(required_app), Some("hide-text"));
}

fn script_plan_replies(
    mock: &mut MockRunner,
    repo: &Path,
    required: &[&str],
    non_secret: &[&str],
    required_app: Option<serde_json::Value>,
    // What the core repeats of the run's screen setting; an older core repeats nothing.
    screen_content: Option<&str>,
) {
    if mock.built_core.is_some() {
        return;
    }
    mock.environment
        .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
    let plan = std::fs::read(repo.join("test-app/plan.md")).unwrap();
    let output = serde_json::json!({"ok":true,"prepared":{
        "hash":qaren::candidate::sha256_hex(&plan),"blocks":answer_blocks(&plan)
    },"jev":probe_json()});
    let config = std::fs::read_to_string(repo.join("test-app/.qaren/config.yaml")).unwrap();
    let login = config
        .lines()
        .find_map(|line| line.strip_prefix("loginBlock: "))
        .map(|slug| serde_json::json!({"slug": slug, "content": null}));
    let mut inventory = serde_json::json!({"ok":true,"inputProtocol":1,"requiredInputs":required});
    if let Some(login) = &login {
        inventory["loginSnapshot"] = login.clone();
    }
    if !non_secret.is_empty() {
        inventory["nonSecretInputs"] = serde_json::json!(non_secret);
    }
    if let Some(texts) = config.lines().find_map(|line| line.strip_prefix("  texts: [")) {
        inventory["privateOnScreen"] = texts.split(',').count().into();
    }
    let inventory = inventory.to_string();
    mock.expect_run("walk.js --preflight-stdin", CmdOutput::success(&inventory));
    let mut output = private_preflight(output);
    if let Some(policy) = screen_content {
        output["screenContent"] = policy.into();
    }
    output["requiredInputs"] = serde_json::json!(required);
    if let Some(required_app) = required_app {
        output["requiredApp"] = required_app;
    }
    if !non_secret.is_empty() {
        output["nonSecretInputs"] = serde_json::json!(non_secret);
    }
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(&output.to_string()),
    );
    // A configured login block is re-read before the device is resolved.
    if login.is_some() {
        mock.expect_run("walk.js --preflight-stdin", CmdOutput::success(&inventory));
    }
}

fn script_inventory(mock: &mut MockRunner) {
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(r#"{"ok":true,"inputProtocol":1,"requiredInputs":[]}"#),
    );
}

fn private_preflight(mut output: serde_json::Value) -> serde_json::Value {
    output["inputProtocol"] = 1.into();
    output["requiredInputs"] = serde_json::json!([]);
    output
}
// MockRunner's clock is frozen until the first sleep, so the run id is deterministic.
fn run_id() -> String {
    format!("check-{}", qaren::timefmt::compact_utc(1_770_000_000_000))
}

// What `main` does around a check: the stream starts before the run and ends with its receipt.
fn run_with_events(
    mock: &mut dyn Runner,
    req: &RunRequest,
) -> (qaren::receipt::Receipt, Vec<serde_json::Value>) {
    qaren::events::init();
    let receipt = run(mock, req);
    qaren::events::end(&receipt, 0);
    qaren::events::finish();
    let path = req
        .runs_root
        .join(&receipt.run_id)
        .join("logs/events.jsonl");
    let events = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    (receipt, events)
}

fn stage_trail(events: &[serde_json::Value]) -> Vec<String> {
    events
        .iter()
        .filter(|e| e["event"] == "stage")
        .map(|e| {
            let p = &e["payload"];
            match p["code"].as_str() {
                Some(code) => format!(
                    "{} {} {code}",
                    p["name"].as_str().unwrap(),
                    p["state"].as_str().unwrap()
                ),
                None => format!(
                    "{} {}",
                    p["name"].as_str().unwrap(),
                    p["state"].as_str().unwrap()
                ),
            }
        })
        .collect()
}

fn free_port() -> CmdOutput {
    CmdOutput {
        exit_code: Some(1),
        ..Default::default()
    }
}

// A temp app repo: <repo>/test-app is the project root with .qaren/config.yaml and a plan.
fn app_repo() -> (common::TempRepo, PathBuf) {
    let repo = common::temp_repo();
    let app = repo.join("test-app");
    std::fs::create_dir_all(app.join(".qaren")).unwrap();
    std::fs::write(
        app.join(".qaren").join("config.yaml"),
        "appId: com.rndevagent.testapp\nmetroPort: 8791\ndevClientScheme: rndatest\n",
    )
    .unwrap();
    std::fs::write(app.join("plan.md"), "1. Tap \"Tasks\"\n✓ \"Tasks\"\n").unwrap();
    (repo, app)
}

fn request(repo: &Path, app: &Path, step_seconds: u64) -> RunRequest {
    RunRequest {
        project_root: app.to_path_buf(),
        config_path: app.join(".qaren").join("config.yaml"),
        plan_file: app.join("plan.md"),
        platform: Platform::Ios,
        device: None,
        boot_device: false,
        restart_device: false,
        shutdown_device_on_exit: false,
        fresh_install: false,
        installed_app: false,
        navigation_only: false,
        mock_scenario: None,
        runtime_dir: PathBuf::from("/runtime"),
        node: Some(PathBuf::from("/usr/local/bin/node")),
        lock_root: repo.join(".locks"),
        native_cache_root: repo.join(".native-store"),
        runs_root: repo.join("runs"),
        android_home: None,
        budgets: Budgets {
            walk_seconds: 600,
            step_seconds,
        },
        pr: None,
        pace_ms: None,
        hold: None,
        record: false,
        continuation: None,
        team: None,
        dry_run: false,
        host_os: "macos",
        no_build: false,
        app_file: None,
    }
}

fn configure_workspace(app: &Path, workspace: &str, scheme: &str) {
    std::fs::write(
        app.join(".qaren/config.yaml"),
        format!(
            "appId: com.rndevagent.testapp\nmetroPort: 8791\ndevClientScheme: rndatest\nios:\n  build:\n    workspace: {workspace}\n    scheme: {scheme}\n"
        ),
    )
    .unwrap();
}

fn assert_xcode_products_retained(run_dir: &Path) {
    assert_eq!(
        std::fs::read_to_string(run_dir.join("ios-build/libNative.a")).unwrap(),
        "library"
    );
    assert_eq!(
        std::fs::read_to_string(
            run_dir.join("ios-derived-data/Build/Intermediates.noindex/compile.o")
        )
        .unwrap(),
        "intermediate"
    );
}

#[test]
fn workspace_check_uses_a_gated_finite_build_and_persists_the_verified_artifact() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/Native App.xcworkspace");
    configure_workspace(&app, "ios/Native App.xcworkspace", "Native Debug");
    let canaries = [
        repo.join("runs/other-run/ios-build/canary"),
        repo.join("runs/other-run/ios-derived-data/canary"),
        app.join("ios/DerivedData/canary"),
    ];
    for path in &canaries {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "keep").unwrap();
    }
    let mut mock = MockRunner::new();
    mock.build_log = Some("finite Xcode build log\n".into());
    script_preflight(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    // A passing check carries the wait's bound address into its receipt, where the report reads it.
    assert_eq!(
        receipt.metro_bind,
        Some(qaren::runrecord::MetroBind::V4)
    );
    assert!(std::fs::read_to_string(&receipt.artifacts["report"])
        .unwrap()
        .contains("Host at start"));
    assert_direct_ios_launch(&mock);
    let build = mock
        .calls
        .iter()
        .find(|c| c.label == "xcodebuild-ios")
        .unwrap();
    assert_eq!(build.program, "/bin/bash");
    assert_finite_build_priority(build, 10);
    assert_eq!(build.args[5], "xcrun");
    assert!(!build.args.iter().any(|a| a == "-jobs"));
    assert_eq!(
        receipt.outcomes["build_policy:xcodebuild-ios"],
        "priority nice 10; jobs uncapped (machine size unknown); arch all (not Apple silicon)"
    );
    assert_eq!(mock.piped_stdin_text(0), "start\n");
    assert!(build.args.iter().any(|a| a == "Native Debug"));
    assert!(!labels(&mock)
        .iter()
        .any(|l| matches!(l.as_str(), "expo-run-ios" | "expo-ios-build-help")));
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(
        record.scenario.build.ios_workspace.unwrap().workspace,
        "ios/Native App.xcworkspace"
    );
    let artifact = record.build.unwrap().artifact.unwrap();
    assert_eq!(
        qaren::buildplan::hash_artifact(&artifact.path).unwrap(),
        artifact.sha256
    );
    let run_dir = repo.join("runs").join(run_id());
    assert!(!run_dir.join("ios-build").exists());
    assert!(!run_dir.join("ios-derived-data").exists());
    assert_eq!(
        std::fs::read_to_string(run_dir.join("logs/xcodebuild-ios.log")).unwrap(),
        "finite Xcode build log\n"
    );
    for path in canaries {
        assert_eq!(std::fs::read_to_string(path).unwrap(), "keep");
    }
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(
        std::fs::read_to_string(
            qaren::buildplan::cache_dir(&repo).join(qaren::buildplan::CACHE_IGNORE_FILE)
        )
        .unwrap(),
        qaren::buildplan::CACHE_IGNORE_BODY
    );
}

// Paths as `pod install` wrote them: the first with React Native 0.85 and 0.89, the second with 0.89.
// The Pods project compiles the first, and libraries with Fabric components import the second.
// The build can write files back later, so both are read when the build command starts.
#[test]
fn a_clean_build_of_a_committed_ios_dir_keeps_what_pod_install_prepared() {
    const PREPARED: [&str; 2] = [
        "ios/build/generated/ios/ReactCodegen/safeareacontext/safeareacontext-generated.mm",
        "ios/build/rncore-facades/React-RCTFabric/RCTFabricComponentsPlugins.h",
    ];
    for command in ["xcodebuild", "expo run:ios"] {
        let (repo, app) = app_repo();
        common::write_ios_workspace(&app, "ios/Native.xcworkspace");
        if command == "xcodebuild" {
            configure_workspace(&app, "ios/Native.xcworkspace", "Native");
        }
        for file in PREPARED {
            let path = app.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, file).unwrap();
        }
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        if command == "xcodebuild" {
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        } else {
            common::script_ios_deps(&mut mock);
        }
        script_provision_build(&mut mock, command, common::IOS_NATIVE_FILES);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        let missing_at_build = std::sync::Arc::new(std::sync::Mutex::new(None));
        let seen = missing_at_build.clone();
        let project = app.clone();
        mock.observe = Some(Box::new(move |spec| {
            if matches!(spec.label.as_str(), "xcodebuild-ios" | "expo-run-ios") {
                let missing: Vec<&str> = PREPARED
                    .into_iter()
                    .filter(|file| !project.join(file).is_file())
                    .collect();
                *seen.lock().unwrap() = Some(missing);
            }
        }));

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(
            *missing_at_build.lock().unwrap(),
            Some(Vec::new()),
            "{command}"
        );
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        let plan = receipt.build.unwrap();
        assert_eq!(plan.decision, qaren::buildplan::BuildDecision::Clean);
        assert!(!plan.regenerate_native_dir);
        assert!(
            receipt.outcomes["clean_preparation"].starts_with("kept ios/"),
            "{}",
            receipt.outcomes["clean_preparation"]
        );
    }
}

#[test]
fn workspace_build_honours_configured_jobs_and_normal_priority() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/Native.xcworkspace");
    configure_workspace(&app, "ios/Native.xcworkspace", "Native");
    let config = app.join(".qaren/config.yaml");
    let yaml = std::fs::read_to_string(&config).unwrap();
    std::fs::write(
        &config,
        format!("{yaml}build:\n  jobs: 3\n  priority: normal\n"),
    )
    .unwrap();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    let build = mock
        .calls
        .iter()
        .find(|c| c.label == "xcodebuild-ios")
        .unwrap();
    assert_finite_build_priority(build, 0);
    let jobs = build.args.iter().position(|a| a == "-jobs").unwrap();
    assert_eq!(build.args[jobs + 1], "3");
    assert_eq!(
        receipt.outcomes["build_policy:xcodebuild-ios"],
        "priority normal; jobs 3 (build.jobs); arch all (not Apple silicon)"
    );
}

#[test]
fn workspace_products_are_retained_when_cache_publication_fails() {
    for failure in ["copy", "state"] {
        let (repo, app) = app_repo();
        common::write_ios_workspace(&app, "ios/Native.xcworkspace");
        configure_workspace(&app, "ios/Native.xcworkspace", "Native");
        let cache = qaren::buildplan::cache_dir(&repo);
        std::fs::create_dir_all(&cache).unwrap();
        if failure == "copy" {
            // Injected after the plan so admission still sees a safe absent root.
        } else {
            std::fs::create_dir(qaren::buildplan::state_path(
                &repo,
                "ios",
                "com.rndevagent.testapp",
            ))
            .unwrap();
        }
        let mut mock = MockRunner::new();
        if failure == "copy" {
            mock.cache_publication_fault = Some(repo.join(".native-store"));
        }
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        let note = if failure == "copy" {
            "artifact_cache"
        } else {
            "native_cache_state"
        };
        assert!(receipt.outcomes[note].starts_with(if failure == "copy" {
            "skipped:"
        } else {
            "could not persist"
        }));
        let run_dir = repo.join("runs").join(run_id());
        assert!(run_dir.join("ios-build/testapp.app").is_dir());
        assert_xcode_products_retained(&run_dir);
    }
}

#[test]
fn workspace_retirement_refuses_symlinked_roots_before_deleting_any_products() {
    for root in ["ios-build", "ios-derived-data"] {
        let (repo, app) = app_repo();
        common::write_ios_workspace(&app, "ios/Native.xcworkspace");
        configure_workspace(&app, "ios/Native.xcworkspace", "Native");
        let outside = repo.join("runs/outside-build");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("canary"), "keep").unwrap();
        let mut mock = MockRunner::new();
        mock.symlink_build_root = Some(root);
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        assert!(receipt.outcomes["ios_build_output"].starts_with("retained:"));
        let run_dir = repo.join("runs").join(run_id());
        assert!(run_dir.join(root).is_symlink());
        assert_eq!(
            std::fs::read_to_string(outside.join("canary")).unwrap(),
            "keep"
        );
        assert!(run_dir.join("ios-build/testapp.app").is_dir());
        assert_xcode_products_retained(&run_dir);
        let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        let artifact = record.build.unwrap().artifact.unwrap();
        assert_eq!(
            qaren::buildplan::hash_artifact(&artifact.path).unwrap(),
            artifact.sha256
        );
    }
}

#[test]
fn workspace_cache_persistence_reuses_only_the_same_workspace_and_scheme() {
    use qaren::buildplan::{self, BuildDecision, StateStatus};
    let (repo, app) = app_repo();
    for workspace in ["ios/First.xcworkspace", "ios/Second.xcworkspace"] {
        common::write_ios_workspace(&app, workspace);
    }
    let mut fingerprints = Vec::new();
    let mut artifacts = Vec::new();
    for (index, (workspace, scheme, reuse)) in [
        ("ios/First.xcworkspace", "Debug", false),
        ("ios/First.xcworkspace", "Debug", true),
        ("ios/First.xcworkspace", "Other Debug", false),
        ("ios/Second.xcworkspace", "Other Debug", false),
    ]
    .into_iter()
    .enumerate()
    {
        configure_workspace(&app, workspace, scheme);
        let mut req = request(&repo, &app, 30);
        req.runs_root = repo.join(format!("runs-{index}"));
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        if reuse {
            script_non_dev_probe(&mut mock);
            mock.expect_run("ls-files", CmdOutput::success(common::IOS_NATIVE_FILES));
            common::script_xcode(&mut mock);
            script_check_install_and_launch(&mut mock);
            script_ready_recheck(&mut mock, common::IOS_NATIVE_FILES);
        } else if index == 0 {
            script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
        } else {
            script_non_dev_probe(&mut mock);
            mock.expect_run("ls-files", CmdOutput::success(common::IOS_NATIVE_FILES));
            common::script_xcode(&mut mock);
            script_check_build_with(&mut mock, "xcodebuild", |m| {
                script_candidate_recheck(m);
                script_fingerprint_recheck(m, common::IOS_NATIVE_FILES)
            });
            script_ready_recheck(&mut mock, common::IOS_NATIVE_FILES);
        }
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        let position = |label: &str| mock.calls.iter().position(|c| c.label == label).unwrap();
        assert!(position("expo-start") < position("simctl-install"));
        assert!(position("simctl-install") < position("metro-status"));
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "expo-start")
                .count(),
            1
        );
        let plan = receipt.build.unwrap();
        assert_eq!(plan.decision == BuildDecision::Reuse, reuse);
        let StateStatus::Loaded(state) =
            buildplan::load_state(&repo, "ios", "com.rndevagent.testapp")
        else {
            panic!("successful build must persist reusable native state");
        };
        assert_eq!(state.fingerprint, plan.fingerprint);
        let artifact = common::stored_record(&req.native_cache_root, "ios", &state.fingerprint)
            .unwrap()
            .artifact;
        assert_eq!(
            artifact.sha256,
            buildplan::hash_artifact(&artifact.path).unwrap()
        );
        if reuse {
            assert!(!mock.calls.iter().any(|c| matches!(
                c.label.as_str(),
                "xcodebuild-ios" | "expo-run-ios" | "expo-prebuild"
            )));
            let install = mock
                .calls
                .iter()
                .find(|c| c.label == "simctl-install")
                .unwrap();
            assert_eq!(install.args[3], artifact.path.to_string_lossy());
        }
        fingerprints.push(state.fingerprint);
        artifacts.push(artifact.path);
    }
    assert_eq!(fingerprints[0], fingerprints[1]);
    assert_eq!(artifacts[0], artifacts[1]);
    assert_ne!(fingerprints[1], fingerprints[2]);
    assert_ne!(artifacts[1], artifacts[2]);
    assert_ne!(fingerprints[2], fingerprints[3]);
    assert_ne!(artifacts[2], artifacts[3]);
}

// The app process an earlier check left, as that check's run.json records it under another run id.
fn continue_from_kept_app(seed_runs: &Path, runs_root: &Path) -> &'static str {
    let mut source = RunRecord::load(seed_runs, &run_id()).unwrap();
    let mut recorded = source
        .app_process
        .clone()
        .expect("an iOS check records its app process");
    recorded.identity =
        qaren::continuation::AppIdentity::Known(qaren::continuation::ProcessIdentity {
            pid: 512,
            birth_seconds: 1_770_000_000,
            birth_micros: 5,
            executable: kept_executable(),
        });
    source.app_process = Some(recorded);
    source.run_id = "check-source".into();
    source.save(runs_root).unwrap();
    "check-source"
}

fn kept_executable() -> String {
    format!("/sims/CoreSimulator/Devices/{UDID}/data/Containers/Bundle/Application/K/TestApp.app/TestApp")
}

fn script_kept_app(mock: &mut MockRunner, pid: i32) {
    mock.expect_run(
        &format!("simctl spawn {UDID} launchctl list"),
        CmdOutput::success(&format!(
            "PID\tStatus\tLabel\n{pid}\t0\tUIKitApplication:com.rndevagent.testapp[abc]\n"
        )),
    );
    mock.expect_run(
        qaren::process_observation::HELPER_ARG,
        CmdOutput::success(&format!(
            r#"{{"v":1,"pid":{pid},"birth":{{"seconds":1770000000,"micros":5}},"executable":"{}"}}"#,
            kept_executable()
        )),
    );
}

// Seeds a reusable build and its check, then a check that continues from it: no install, no relaunch.
fn seeded_continue_check(
    relaunch_if_unproven: bool,
) -> (common::TempRepo, PathBuf, RunRequest, PathBuf) {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/First.xcworkspace");
    configure_workspace(&app, "ios/First.xcworkspace", "Debug");
    let mut seed = request(&repo, &app, 30);
    seed.runs_root = repo.join("runs-seed");
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let receipt = run(&mut mock, &seed);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    let fingerprint = receipt.build.unwrap().fingerprint;
    let artifact = common::stored_record(&seed.native_cache_root, "ios", &fingerprint)
        .unwrap()
        .artifact
        .path;

    let mut req = request(&repo, &app, 30);
    req.runs_root = repo.join("runs-continue");
    let from_run = continue_from_kept_app(&seed.runs_root, &req.runs_root);
    req.continuation = Some(qaren::continuation::Request {
        from_run: from_run.into(),
        relaunch_if_unproven,
    });
    (repo, app, req, artifact)
}

// Preflight through the build plan of a check whose reusable build is already in the store.
fn script_continue_until_decision(mock: &mut MockRunner, repo: &Path) {
    script_preflight(mock, repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_non_dev_probe(mock);
    mock.expect_run("ls-files", CmdOutput::success(common::IOS_NATIVE_FILES));
    common::script_xcode(mock);
    common::script_ios_app_verification(mock);
    common::script_ios_metro_spawn(mock);
}

// A check proven on the kept process 512 whose walk prints `stdout` and exits with `exit`; a failed walk is not
// held. With `cancel_after_report`, the cancellation arrives once the final report is written.
fn continued_walk(
    stdout: &str,
    exit: i32,
    cancel_after_report: bool,
) -> (common::TempRepo, RunRequest, MockRunner, qaren::receipt::Receipt) {
    continued_walk_from(stdout, exit, cancel_after_report, |_, _| {})
}

// The same walk, once `arrange` has changed the source run's record or the mock.
fn continued_walk_from(
    stdout: &str,
    exit: i32,
    cancel_after_report: bool,
    arrange: impl FnOnce(&mut qaren::continuation::AppProcessRecord, &mut MockRunner),
) -> (common::TempRepo, RunRequest, MockRunner, qaren::receipt::Receipt) {
    continued_walk_until(stdout, exit, cancel_after_report, arrange, script_teardown)
}

// The same walk, whose teardown `after_walk` scripts.
fn continued_walk_until(
    stdout: &str,
    exit: i32,
    cancel_after_report: bool,
    arrange: impl FnOnce(&mut qaren::continuation::AppProcessRecord, &mut MockRunner),
    after_walk: impl FnOnce(&mut MockRunner),
) -> (common::TempRepo, RunRequest, MockRunner, qaren::receipt::Receipt) {
    let (repo, _app, mut req, artifact) = seeded_continue_check(false);
    req.hold = Some(false);
    let mut mock = MockRunner::new();
    let mut source = RunRecord::load(&req.runs_root, "check-source").unwrap();
    arrange(source.app_process.as_mut().unwrap(), &mut mock);
    source.save(&req.runs_root).unwrap();
    if cancel_after_report {
        mock.cancel_once_exists =
            Some(RunRecord::run_dir(&req.runs_root, &run_id()).join("report.md"));
    }
    script_continue_until_decision(&mut mock, &repo);
    script_kept_app(&mut mock, 512);
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success(&format!("{}\n", artifact.display())),
    );
    script_check_inventory(&mut mock);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    common::script_metro_bind_ready(&mut mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_check_inventory(&mut mock);
    mock.expect_run(
        "simctl launch",
        CmdOutput::success("com.rndevagent.testapp: 512\n"),
    );
    script_kept_app(&mut mock, 512);
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run("simctl spawn", CmdOutput::success(common::APP_RUNNING));
    mock.expect_run("simctl spawn", CmdOutput::success(common::APP_RUNNING));
    script_kept_app(&mut mock, 512);
    mock.expect_run("ls-files", CmdOutput::success(common::IOS_NATIVE_FILES));
    common::script_xcode(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, stdout, Some(exit));
    script_core_identity(&mut mock);
    after_walk(&mut mock);

    let receipt = run(&mut mock, &req);
    (repo, req, mock, receipt)
}

#[test]
fn a_continued_check_walks_on_the_kept_app_without_installing_or_relaunching() {
    let (_repo, req, mock, receipt) = continued_walk(&pass_stdout(), 0, false);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, qaren::continuation::State::Continued);
    assert_eq!(continuation.from_run, "check-source");
    assert!(!labels(&mock).iter().any(|label| label == "simctl-install"));
    assert!(!mock.calls.iter().any(
        |call| call.rendered().contains("--terminate-running-process")
            || call.rendered().contains("defaults write")
    ));
    let sent: serde_json::Value =
        serde_json::from_str(mock.piped_stdin_text(mock.piped_stdin.len() - 1).trim()).unwrap();
    assert_eq!(
        sent["payload"]["continued"],
        serde_json::json!({"pid": 512})
    );
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.continuation.as_ref(), Some(continuation));
}

// Intent: the ask that a fixture's content never reaches a log. The kept app may still hold and print it, so the next
// check withholds from its first install on and says so to the one after. Private text alone keeps the logs readable.
#[test]
fn a_check_continued_from_answered_requests_withholds_its_logs_and_passes_that_on() {
    for answered in [true, false] {
        let modes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = modes.clone();
        let scope = std::sync::Arc::new(qaren::redact::InputValues::from_entries([]));
        let (_repo, req, mock, receipt) = qaren::redact::with_input_scope(scope, || {
            continued_walk_from(&pass_stdout(), 0, false, |source, mock| {
                source.private_history = true;
                source.answered_requests = answered;
                mock.observe = Some(Box::new(move |spec| {
                    seen.lock().unwrap().push((
                        spec.label.clone(),
                        qaren::redact::private_output_mode(),
                        qaren::redact::withholds_command_output(),
                    ));
                }));
            })
        });
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        let modes = modes.lock().unwrap();
        let from_install = modes
            .iter()
            .skip_while(|(label, ..)| label != "pnpm-install")
            .collect::<Vec<_>>();
        assert!(from_install.len() > 1, "{modes:?}");
        for (label, core_log, command_output) in from_install {
            assert_eq!((*core_log, *command_output), (answered, answered), "{label}");
        }
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        let kept = record.app_process.unwrap();
        assert_eq!((kept.answered_requests, kept.private_history), (answered, true));
    }
}

// The walk reports a process change at a field or press step as an ordinary failure, and a later refusal can
// supersede it; either way the continuation ends lost at the first line the app left the kept process. A capture
// snapshot counts the change earlier without a line, which still places the loss mid-walk.
#[test]
fn a_continued_walk_that_left_the_kept_process_records_it_lost_at_that_line_whatever_its_verdict() {
    let events = serde_json::json!([
        {"signal":"app-process-changed","atMs":103_000,"counted":true},
        {"signal":"runner-recovery","atMs":104_000,"line":2,"counted":false},
        {"signal":"app-process-changed","atMs":106_000,"line":4,"counted":true},
        {"signal":"app-process-changed","atMs":105_000,"line":3,"counted":true}
    ]);
    let failed = serde_json::json!({
        "verdict":"FAIL","path":"walk",
        "blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],
        "steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,
        "failure":{"step":3,"seen":"the app's process changed","kind":"step"},
        "continuityEvents": events
    });
    let refused = serde_json::json!({
        "verdict":"REFUSED","code":"REQUEST_FAULT_LAPSED","message":"the walk stopped",
        "requestFaults":{
            "rules":[{"line":2,"action":"status","status":503,"method":"POST","scope":"every","matched":0}],
            "cleanup":"cleared","leaseExpired":true
        },
        "continuityEvents": events
    });
    // Only line-less events: the refused step places the loss.
    let refused_row: serde_json::Value =
        serde_json::from_str(&row(3, "step").replace("\"outcome\":\"pass\"", "\"outcome\":\"fail\"")).unwrap();
    let changed = serde_json::json!({
        "verdict":"REFUSED","code":"APP_PROCESS_CHANGED","message":"the app's process changed",
        "steps":[refused_row],"refusedPlanLine":3,
        "failure":{"step":3,"seen":"the app's process changed"},
        "continuityEvents":[{"signal":"app-process-gone","atMs":103_000,"counted":true}]
    });
    // Nothing placed the loss: it is still mid-walk, never reported as before the walk.
    let unplaced = serde_json::json!({
        "verdict":"FAIL","path":"walk",
        "blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],
        "steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,
        "failure":{"step":3,"seen":"no Tasks","kind":"step"},
        "continuityEvents":[{"signal":"app-process-gone","atMs":103_000,"counted":true}],
        "continuityEventsDropped":2
    });
    for (result, exit, expected) in [
        (failed, 1, ReceiptResult::Fail),
        (refused, 4, ReceiptResult::Refused),
        (changed, 4, ReceiptResult::Refused),
        (unplaced, 1, ReceiptResult::Fail),
    ] {
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "admitted", "{}"),
            envelope(3, "result", &result.to_string())
        );
        let (_repo, req, mock, receipt) = continued_walk(&stdout, exit, false);

        assert_eq!(receipt.result, expected, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        if expected == ReceiptResult::Refused {
            let failure = receipt.failure.as_ref().unwrap();
            let code = result["code"].as_str().unwrap();
            assert!(failure.detail.as_str().starts_with(code), "{failure:?}");
        }
        let continuation = receipt.continuation.as_ref().unwrap();
        assert_eq!(continuation.state, qaren::continuation::State::Lost);
        let placed = result.get("continuityEventsDropped").is_none();
        assert_eq!(continuation.lost_at_line, placed.then_some(3), "{result}");
        assert_eq!(continuation.lost_in_walk, !placed, "{result}");
        let summary = continuation.summary();
        assert!(summary.starts_with("continued from check-source, but"), "{summary}");
        assert!(
            summary.contains(if placed { "replaced at line 3" } else { "during the walk" }),
            "{summary}"
        );
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.continuation.as_ref(), Some(continuation));
    }
}

// A cancellation that lands after the report keeps no app process, and a record that still names one, as an
// older run's might, is refused for its cancellation.
#[test]
fn a_check_cancelled_after_its_report_is_never_continued_from() {
    let (_repo, req, mock, receipt) = continued_walk(&pass_stdout(), 0, true);

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::RunCancelled);
    assert_eq!(mock.remaining(), 0);
    assert!(RunRecord::run_dir(&req.runs_root, &run_id()).join("report.md").exists());
    let mut record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.terminal.as_ref().unwrap().cancelled);
    assert!(record.app_process.is_none());
    let refused = qaren::continuation::source_process(&req.runs_root, &run_id()).unwrap_err();
    assert_eq!(refused.reason, qaren::continuation::Reason::NoAppRecord);

    let source = RunRecord::load(&req.runs_root, "check-source").unwrap();
    record.app_process = source.app_process;
    assert!(record.app_process.is_some());
    record.save(&req.runs_root).unwrap();
    let refused = qaren::continuation::source_process(&req.runs_root, &run_id()).unwrap_err();
    assert_eq!(refused.reason, qaren::continuation::Reason::NoAppRecord);
    assert!(
        refused.failure.evidence.iter().any(|seen| seen.as_str().contains("was cancelled")),
        "{:?}",
        refused.failure
    );
}

#[test]
fn a_continued_check_refuses_before_any_install_when_the_kept_app_is_gone() {
    let (repo, _app, req, _artifact) = seeded_continue_check(false);
    let mut mock = MockRunner::new();
    script_continue_until_decision(&mut mock, &repo);
    mock.expect_run(
        &format!("simctl spawn {UDID} launchctl list"),
        hosts_absent(),
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{:?}",
        receipt.failure
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ContinuationUnproven);
    assert!(
        failure.detail.as_str().contains("(app_not_running)"),
        "{failure:?}"
    );
    assert!(
        failure.next_action.contains("--relaunch-if-unproven"),
        "{failure:?} {:?}",
        receipt.cleanup
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).iter().any(|label| label == "simctl-install"));
    assert!(!mock
        .calls
        .iter()
        .any(|call| call.rendered().contains("simctl launch")));
}

// A foreground that lands on another process ends the continuation before any walk: the record says lost with no
// line, never continued beside a refusal.
#[test]
fn a_continued_check_whose_foregrounded_app_is_another_process_records_it_lost() {
    let (repo, _app, req, artifact) = seeded_continue_check(true);
    let mut mock = MockRunner::new();
    script_continue_until_decision(&mut mock, &repo);
    script_kept_app(&mut mock, 512);
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success(&format!("{}\n", artifact.display())),
    );
    script_check_inventory(&mut mock);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    common::script_metro_bind_ready(&mut mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_check_inventory(&mut mock);
    mock.expect_run(
        "simctl launch",
        CmdOutput::success("com.rndevagent.testapp: 513\n"),
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{:?}",
        receipt.failure
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ContinuationUnproven);
    assert!(failure.detail.as_str().contains("(app_process_changed)"));
    assert!(
        !failure.next_action.contains("--relaunch-if-unproven"),
        "{failure:?}"
    );
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, qaren::continuation::State::Lost);
    assert_eq!(
        continuation.reason,
        Some(qaren::continuation::Reason::AppProcessChanged)
    );
    assert_eq!(continuation.lost_at_line, None);
    assert!(!continuation.lost_in_walk);
    assert!(continuation.summary().starts_with("not continued from check-source"));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.continuation.as_ref(), Some(continuation));
    assert!(!mock.calls.iter().any(|call| call.label.contains("walk")));
}

// The kept app was not launched by this check, so readiness seeing it replaced is a lost continuation, not
// an app that failed to start.
#[test]
fn a_continued_check_whose_kept_app_is_replaced_during_readiness_records_it_lost() {
    let (repo, _app, req, artifact) = seeded_continue_check(true);
    let mut mock = MockRunner::new();
    script_continue_until_decision(&mut mock, &repo);
    script_kept_app(&mut mock, 512);
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success(&format!("{}\n", artifact.display())),
    );
    script_check_inventory(&mut mock);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    common::script_metro_bind_ready(&mut mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_check_inventory(&mut mock);
    mock.expect_run(
        "simctl launch",
        CmdOutput::success("com.rndevagent.testapp: 512\n"),
    );
    script_kept_app(&mut mock, 512);
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run("simctl spawn", CmdOutput::success(common::APP_RUNNING));
    mock.expect_run(
        "simctl spawn",
        CmdOutput::success("513\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
    );
    script_kept_app(&mut mock, 513);
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{:?}",
        receipt.failure
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ContinuationUnproven);
    assert!(failure.detail.as_str().contains("(app_process_changed)"));
    assert!(
        !failure.next_action.contains("--relaunch-if-unproven"),
        "{failure:?}"
    );
    assert!(
        failure
            .evidence
            .iter()
            .any(|seen| seen.as_str().contains("readiness probes saw the kept app")),
        "{failure:?}"
    );
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, qaren::continuation::State::Lost);
    assert_eq!(
        continuation.reason,
        Some(qaren::continuation::Reason::AppProcessChanged)
    );
    assert_eq!(continuation.lost_at_line, None);
    assert!(!continuation.lost_in_walk);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.continuation.as_ref(), Some(continuation));
    assert!(!mock.calls.iter().any(|call| call.label.contains("walk")));
}

// A failed session-open read loses the continuation even if teardown sees the same live app again.
#[test]
fn a_continued_ios_check_says_when_the_core_could_not_tell_the_kept_process() {
    use qaren::continuation::{Reason, State};
    let cause = "QaReN could not tell which process runs the kept app before the walk (app_identity_unknown): the app's processes could not be read";
    for message in [cause, "[private output withheld]"] {
        let unread = serde_json::json!({
            "verdict": "REFUSED", "code": "CONTINUATION_UNPROVEN",
            "message": message, "continuation": "app_identity_unknown"
        });
        let stdout = envelope(2, "result", &unread.to_string()) + "\n";
        let (_repo, req, mock, receipt) = continued_walk_until(
            &stdout,
            4,
            false,
            |_, _| {},
            |mock| {
                script_drift_status(mock);
                script_final_verification(mock);
                script_kept_app(mock, 512);
                script_teardown_resources_unrecorded(
                    mock,
                    CmdOutput::success("1 1 S\n6000 6000 S\n"),
                    false,
                    UDID,
                    Some(hosts_absent()),
                );
            },
        );
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{:?}",
            receipt.failure
        );
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ContinuationUnproven);
        assert!(
            failure.detail.as_str().contains("(app_identity_unknown)"),
            "{failure:?}"
        );
        assert!(
            failure
                .evidence
                .iter()
                .any(|seen| seen.as_str().ends_with(message)),
            "{failure:?}"
        );
        assert!(
            !failure.next_action.contains("--relaunch-if-unproven"),
            "{failure:?}"
        );
        let continuation = receipt.continuation.as_ref().unwrap();
        assert_eq!(continuation.state, State::Lost);
        assert_eq!(continuation.reason, Some(Reason::AppIdentityUnknown));
        assert!(!continuation.lost_in_walk);
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.continuation.as_ref(), Some(continuation));
        assert_eq!(record.app_process.unwrap().identity.pid(), Some(512));
    }
}

// The opt-in relaunch still masks what the source run typed, though this plan types none of it: the relaunched
// app can show values that run persisted. The core accepts them without a kept process to continue on.
#[test]
fn a_relaunched_check_carries_the_source_runs_inputs_without_a_kept_process() {
    // The core's own tier wins over the declarations: a test-pii input it promoted to secret at a private fill
    // target is recorded strict, so a later continued check withholds as this run did. A walk that ends without
    // its result line, or with a refusal, cannot rule a promotion out and is recorded strict too.
    // Private text other than inputs is carried as a value-free flag the same way: learned by this walk, inherited
    // from the source run (and sent to the core), or unreported.
    for case in [
        "declared",
        "promoted",
        "no-result",
        "refused",
        "learned",
        "inherited",
    ] {
        let (repo, _app, req, _artifact) = seeded_continue_check(true);
        let mut source = RunRecord::load(&req.runs_root, "check-source").unwrap();
        let email = "first.user@example.test";
        let mut recorded = qaren::continuation::InputRecord {
            names: vec!["USER_A_EMAIL".into()],
            strict: false,
            verifiers: Default::default(),
        };
        recorded.verify_values(
            qaren::continuation::verifier_key(&req.runs_root).as_ref(),
            |_| Some(email.to_string()),
        );
        assert_eq!(recorded.verifiers.len(), 1);
        let recorded_verifiers = recorded.verifiers.clone();
        source.app_process.as_mut().unwrap().inputs = recorded;
        source.app_process.as_mut().unwrap().private_history = case == "inherited";
        source.save(&req.runs_root).unwrap();
        let mut mock = MockRunner::new();
        script_continue_until_decision(&mut mock, &repo);
        mock.expect_run(
            &format!("simctl spawn {UDID} launchctl list"),
            hosts_absent(),
        );
        script_check_inventory(&mut mock);
        mock.expect_run("simctl install", CmdOutput::success(""));
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("S"));
        mock.expect_run("lsof", CmdOutput::success("6001"));
        mock.expect_run("ps", CmdOutput::success("6000"));
        common::script_metro_bind_ready(&mut mock);
        mock.expect_run("qaren-request-probe", CmdOutput::success(""));
        mock.expect_run("expo-platform", CmdOutput::success(""));
        mock.expect_run("expo-platform", CmdOutput::success(""));
        script_check_inventory(&mut mock);
        common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
        common::script_ios_launch(&mut mock);
        script_ready_recheck(&mut mock, common::IOS_NATIVE_FILES);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let (walk, exit) = match case {
            "promoted" => (
                pass_stdout().replace(
                    r#""recoveries":0}"#,
                    r#""recoveries":0,"strictInputs":true}"#,
                ),
                0,
            ),
            "no-result" => (
                pass_stdout()
                    .lines()
                    .filter(|line| !line.contains(r#""verdict":"PASS""#))
                    .map(|line| format!("{line}\n"))
                    .collect(),
                1,
            ),
            "refused" => (
                pass_stdout().replace(
                    r#""verdict":"PASS""#,
                    r#""verdict":"REFUSED","code":"CORE_REFUSED","message":"private run teardown refused","lease":"lease""#,
                ),
                4,
            ),
            "learned" => (
                pass_stdout().replace(
                    r#""recoveries":0}"#,
                    r#""recoveries":0,"privateHistory":true}"#,
                ),
                0,
            ),
            _ => (pass_stdout(), 0),
        };
        mock.expect_spawn_piped("walk.js", 9000, &walk, Some(exit));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
            std::ffi::OsString::from("QAREN_INPUT_USER_A_EMAIL"),
            std::ffi::OsString::from(email),
        )]));
        let receipt = qaren::redact::with_input_scope(inputs, || run(&mut mock, &req));

        if case == "no-result" {
            assert_eq!(receipt.result, ReceiptResult::Fail, "{case}");
            assert_eq!(
                receipt.failure.as_ref().map(|failure| failure.code),
                Some(FailureCode::CoreResultMissing)
            );
        } else if case == "refused" {
            assert_eq!(
                receipt.result,
                ReceiptResult::Refused,
                "{case}: {:?}",
                receipt.failure
            );
        } else {
            assert_eq!(
                receipt.result,
                ReceiptResult::Pass,
                "{case}: {:?}",
                receipt.failure
            );
        }
        assert_eq!(mock.remaining(), 0, "{case}");
        let continuation = receipt.continuation.as_ref().unwrap();
        assert_eq!(continuation.state, qaren::continuation::State::Relaunched);
        assert_eq!(
            continuation.reason,
            Some(qaren::continuation::Reason::AppNotRunning)
        );
        let sent: serde_json::Value =
            serde_json::from_str(mock.piped_stdin_text(mock.piped_stdin.len() - 1).trim()).unwrap();
        assert!(sent["payload"].get("continued").is_none(), "{sent}");
        assert_eq!(
            sent["payload"].get("privateHistory"),
            (case == "inherited").then_some(&serde_json::Value::Bool(true)),
            "{case}"
        );
        assert_eq!(
            sent["payload"]["inheritedInputs"],
            serde_json::json!([{"name": "USER_A_EMAIL", "value": email, "sensitivity": "test-pii"}])
        );
        assert!(!serde_json::to_string(&receipt).unwrap().contains(email));
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        let kept = &record.app_process.as_ref().unwrap().inputs;
        assert_eq!(kept.names, ["USER_A_EMAIL"]);
        assert_eq!(kept.verifiers, recorded_verifiers);
        assert_eq!(
            kept.strict,
            ["promoted", "no-result", "refused"].contains(&case),
            "{case}"
        );
        assert_eq!(
            record.app_process.as_ref().unwrap().private_history,
            ["no-result", "refused", "learned", "inherited"].contains(&case),
            "{case}"
        );
        let saved =
            std::fs::read_to_string(RunRecord::run_dir(&req.runs_root, &run_id()).join("run.json"))
                .unwrap();
        assert!(!saved.contains(email));
    }
}

// A source with no readable app record says nothing about what it typed or saw, and the relaunched app keeps its
// data, so the opt-in relaunch withholds as after private text and passes that on.
#[test]
fn a_relaunch_from_a_source_without_an_app_record_counts_as_private_history() {
    let (repo, _app, req, _artifact) = seeded_continue_check(true);
    let mut source = RunRecord::load(&req.runs_root, "check-source").unwrap();
    source.app_process = None;
    source.save(&req.runs_root).unwrap();
    let mut mock = MockRunner::new();
    script_continue_until_decision(&mut mock, &repo);
    script_check_inventory(&mut mock);
    mock.expect_run("simctl install", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    common::script_metro_bind_ready(&mut mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_check_inventory(&mut mock);
    common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
    common::script_ios_launch(&mut mock);
    script_ready_recheck(&mut mock, common::IOS_NATIVE_FILES);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, qaren::continuation::State::Relaunched);
    assert_eq!(
        continuation.reason,
        Some(qaren::continuation::Reason::NoAppRecord)
    );
    let sent: serde_json::Value =
        serde_json::from_str(mock.piped_stdin_text(mock.piped_stdin.len() - 1).trim()).unwrap();
    assert_eq!(sent["payload"]["privateHistory"], serde_json::json!(true));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    let kept = record.app_process.as_ref().unwrap();
    assert!(kept.private_history && kept.answered_requests);
}

// A recording cannot mask private text the source run learned, so a check inheriting it records nothing and says so
// with its typed reason, with or without --record and when the walk's publication was interrupted.
#[test]
fn a_check_inheriting_private_history_records_no_video() {
    for (record, interrupted) in [(true, false), (true, true), (false, false)] {
        let (repo, _app, mut req, _artifact) = seeded_continue_check(true);
        req.record = record;
        let mut source = RunRecord::load(&req.runs_root, "check-source").unwrap();
        source.app_process = None;
        source.save(&req.runs_root).unwrap();
        let mut mock = MockRunner::new();
        script_continue_until_decision(&mut mock, &repo);
        script_check_inventory(&mut mock);
        mock.expect_run("simctl install", CmdOutput::success(""));
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("S"));
        mock.expect_run("lsof", CmdOutput::success("6001"));
        mock.expect_run("ps", CmdOutput::success("6000"));
        common::script_metro_bind_ready(&mut mock);
        mock.expect_run("qaren-request-probe", CmdOutput::success(""));
        mock.expect_run("expo-platform", CmdOutput::success(""));
        mock.expect_run("expo-platform", CmdOutput::success(""));
        script_check_inventory(&mut mock);
        common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
        common::script_ios_launch(&mut mock);
        script_ready_recheck(&mut mock, common::IOS_NATIVE_FILES);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let stdout = pass_stdout()
            .lines()
            .map(|line| {
                let mut message: serde_json::Value = serde_json::from_str(line).unwrap();
                if interrupted && message["type"] == "result" {
                    message["payload"]["publicationInterrupted"] = true.into();
                }
                format!("{message}\n")
            })
            .collect::<String>();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let (receipt, events) = run_with_events(&mut mock, &req);

        let case = format!("record {record}, interrupted {interrupted}");
        assert_eq!(
            receipt.result,
            ReceiptResult::Pass,
            "{case}: {:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0, "{case}: {:?}", labels(&mock));
        assert!(
            !labels(&mock)
                .iter()
                .any(|l| l.contains("record") || l.contains("ffmpeg")),
            "{case}: {:?}",
            labels(&mock)
        );
        assert_eq!(recording_stages(&events), ["skipped"], "{case}");
        assert_eq!(
            receipt.outcomes["video"], "unavailable(inherited private history withholds recording)",
            "{case}"
        );
        assert_eq!(
            receipt.outcomes["videoReason"], "private-history-withheld",
            "{case}"
        );
        assert_eq!(
            receipt.outcomes["video_next_step"],
            "A check continuing from a run that typed or saw private text records no video. Record the journey in one check, without --continue-from.",
            "{case}"
        );
        let run_dir = req.runs_root.join(run_id());
        assert_eq!(
            check_video::video_lines(&run_dir),
            ["- Video unavailable: inherited private history withholds recording. Next step: A check continuing from a run that typed or saw private text records no video. Record the journey in one check, without --continue-from."],
            "{case}"
        );
        assert!(!run_dir.join("media").exists(), "{case}");
        assert!(
            RunRecord::load(&req.runs_root, &run_id())
                .unwrap()
                .app_process
                .unwrap()
                .private_history
        );
    }
}

const ANSWER_PLAN: &str =
    "1. Answer the next GET request to \"/items\" with fixture \"held.json\"\n2. Tap \"Tasks\"\n✓ \"Tasks\"\n";
const FIXTURE_TEXT: &str = "{ \"title\": \"PRIVATE-MARKER-ALPHA\" }\n";

fn assert_no_file_holds(dir: &Path, marker: &str) {
    for entry in std::fs::read_dir(dir).unwrap().map(Result::unwrap) {
        if entry.path().is_dir() {
            assert_no_file_holds(&entry.path(), marker);
        } else {
            let text = String::from_utf8_lossy(&std::fs::read(entry.path()).unwrap()).into_owned();
            assert!(!text.contains(marker), "{}", entry.path().display());
        }
    }
}

// Intent: the product choice that a run with fixture answers keeps no screenshot and no video, and the ask that a
// fixture's content reaches the core only through its private pipe.
#[test]
fn a_run_with_a_request_fixture_sends_it_privately_and_records_nothing() {
    for record in [true, false] {
        let (repo, app) = app_repo();
        std::fs::write(app.join("plan.md"), ANSWER_PLAN).unwrap();
        std::fs::create_dir_all(app.join(".qaren/fixtures")).unwrap();
        std::fs::write(app.join(".qaren/fixtures/held.json"), FIXTURE_TEXT).unwrap();
        let mut req = request(&repo, &app, 30);
        req.record = record;
        let rule = serde_json::json!({"line": 1, "action": "fixture", "status": 200, "fixtureFile": "held.json",
            "method": "GET", "scope": "next", "count": 1});
        let mut total = rule.clone();
        total["matched"] = 1.into();
        let result = serde_json::json!({"verdict": "PASS", "path": "walk", "blocks": [],
            "steps": [{"block": "b", "line": 1, "attempt": 1, "kind": "step", "resolvedBy": "exact", "t": 0,
                "outcome": "pass", "requestFault": rule}],
            "jev": {"calls": 0, "medianMs": 0}, "llmTurns": 0, "escapes": 0, "recoveries": 0,
            "requestFaults": {"rules": [total], "cleanup": "cleared"}});
        let mut mock = MockRunner::new();
        script_admitted_result(&mut mock, &repo, &result.to_string(), 0);
        script_teardown(&mut mock);
        let scope = std::sync::Arc::new(qaren::redact::InputValues::from_entries([]));
        let ((receipt, events), withheld) = qaren::redact::with_input_scope(scope, || {
            assert!(!qaren::redact::private_output_mode());
            let ran = run_with_events(&mut mock, &req);
            (
                ran,
                qaren::redact::private_output_mode() && qaren::redact::withholds_command_output(),
            )
        });
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert!(withheld, "command and core logs stay withheld");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.app_process.unwrap().answered_requests);
        let sent = core_request_payload(&mock);
        assert_eq!(
            sent["requestFixtures"],
            serde_json::json!({"held.json": FIXTURE_TEXT})
        );
        assert_eq!(recording_stages(&events), ["skipped"]);
        assert_eq!(
            receipt.outcomes["video"],
            "unavailable(request fixtures withhold recording)"
        );
        assert_eq!(receipt.outcomes["videoReason"], "request-fixture-withheld");
        assert_eq!(
            receipt.outcomes["video_next_step"],
            "Use a separate run without request fixtures for visual evidence."
        );
        let receipt = serde_json::to_string(&receipt).unwrap();
        assert!(
            receipt.contains("held.json") && !receipt.contains("PRIVATE-MARKER"),
            "{receipt}"
        );
        let run_dir = req.runs_root.join(run_id());
        assert!(!run_dir.join("media").exists());
        assert_no_file_holds(&run_dir, "PRIVATE-MARKER");
        assert_eq!(
            check_video::video_lines(&run_dir),
            ["- Video unavailable: request fixtures withhold recording. Next step: Use a separate run without request fixtures for visual evidence."]
        );
        let report = std::fs::read_to_string(run_dir.join("report.md")).unwrap();
        assert!(
            report.contains("line 1: 1 of 1 GET request matched fixture held.json (200); rules cleared in the app"),
            "{report}"
        );
    }
}

// Intent: the ask that a missing or invalid fixture refuses with a typed code before the walk; nothing was borrowed yet.
#[test]
fn a_missing_request_fixture_refuses_before_any_device_is_read() {
    let (repo, app) = app_repo();
    std::fs::write(app.join("plan.md"), ANSWER_PLAN).unwrap();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::RequestFixtureInvalid);
    assert_eq!(
        failure.detail.as_str(),
        "line 1: the request fixture \"held.json\" cannot be used: it is not in .qaren/fixtures"
    );
    assert!(!repo.join(".locks").exists());
    assert!(!repo.join("runs").exists());
}

// Intent: a pull request run uses the pull request's own file, never the one in the owner's checkout, and takes it from
// beside the selected config, as the README says, also when the run starts at the workspace root.
#[test]
fn a_pull_request_reads_its_fixture_at_the_head_and_refuses_a_checkout_that_differs() {
    let (repo, app) = app_repo();
    std::fs::write(app.join("plan.md"), ANSWER_PLAN).unwrap();
    std::fs::create_dir_all(app.join(".qaren/fixtures")).unwrap();
    std::fs::write(app.join(".qaren/fixtures/held.json"), FIXTURE_TEXT).unwrap();
    let mut req = pr_request(&repo, &app);
    let blob = "c".repeat(40);
    let missing = "it is not in .qaren/fixtures";
    let differs = "the checked-out file differs from the pull request's commit";
    for (from_root, committed, staged, reason) in [
        (false, false, false, missing),
        (false, true, false, missing),
        (true, false, false, missing),
        (true, true, true, differs),
    ] {
        req.project_root = if from_root {
            repo.to_path_buf()
        } else {
            app.clone()
        };
        if staged {
            std::fs::write(app.join("staged-fixture.json"), "{}").unwrap();
        }
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_fetch_head(mock, &repo);
        script_plan(mock, &repo);
        for path in ["test-app", "test-app/.qaren", "test-app/.qaren/fixtures"] {
            mock.expect_run(
                &format!("--literal-pathspecs ls-tree -z -l {PR_HEAD} -- {path}"),
                CmdOutput::success(&format!("040000 tree {PR_HEAD}       -\t{path}\0")),
            );
        }
        let file = "test-app/.qaren/fixtures/held.json";
        let entry = format!("100644 blob {blob}       2\t{file}\0");
        mock.expect_run(
            file,
            CmdOutput::success(if committed { &entry } else { "" }),
        );
        if committed {
            mock.expect_run(&format!("cat-file blob {blob}"), CmdOutput::success("[]"));
            mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
            // Without a staged file the checkout holds no fixture at all, as a sparse checkout could leave it.
            mock.expect_run("worktree add --detach", CmdOutput::success(""));
            script_pr_head_inputs_from(mock, &repo, from_root);
            mock.expect_run("du -sk", CmdOutput::success("4\n"));
            mock.expect_run("worktree remove --force", CmdOutput::success(""));
        }
        let receipt = run(&mut runner, &req);
        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{:?}",
            receipt.failure
        );
        assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::RequestFixtureInvalid);
        assert!(failure.detail.ends_with(reason), "{}", failure.detail);
        assert!(!repo.join(".locks").exists());
    }
}

#[test]
fn a_fresh_clone_reuses_another_clones_build_and_never_overwrites_the_store() {
    use qaren::buildplan::{self, BuildDecision, STORE_RECORD};
    use qaren::exec::Runner;
    let tmp = common::temp_repo();
    let store = tmp.join("machine-store");
    let mut record_bytes = Vec::new();
    for (index, case) in ["first", "second", "corrupted"].into_iter().enumerate() {
        let (repo, app) = app_repo();
        common::write_ios_workspace(&app, "ios/Native.xcworkspace");
        configure_workspace(&app, "ios/Native.xcworkspace", "Native");
        let mut req = request(&repo, &app, 30);
        req.native_cache_root = store.clone();
        let mut mock = MockRunner::new();
        mock.sleep(std::time::Duration::from_secs(60 * index as u64));
        let reuse = case == "second";
        if reuse {
            std::fs::create_dir_all(req.lock_root.join("native-build-slot")).unwrap();
        }
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        if reuse {
            script_non_dev_probe(&mut mock);
            mock.expect_run("ls-files", CmdOutput::success(common::IOS_NATIVE_FILES));
            common::script_xcode(&mut mock);
            script_check_install_and_launch(&mut mock);
            script_ready_recheck(&mut mock, common::IOS_NATIVE_FILES);
        } else {
            script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
        }
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let shifted = format!(
            "check-{}",
            qaren::timefmt::compact_utc(1_770_000_000_000 + 60_000 * index as u64)
        );
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &pass_stdout().replace(&run_id(), &shifted),
            Some(0),
        );
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let receipt = run(&mut mock, &req);

        assert_eq!(
            receipt.result,
            ReceiptResult::Pass,
            "{case}: {:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(!receipt.outcomes.contains_key("native_cache_state_source"));
        if reuse {
            assert!(receipt.build_lock_waits.is_empty());
            assert!(req.lock_root.join("native-build-slot").is_dir());
        }
        let plan = receipt.build.unwrap();
        assert_eq!(
            plan.decision == BuildDecision::Reuse,
            reuse,
            "{case}: {}",
            plan.reason
        );
        let entry =
            buildplan::store_dir(&store, "ios", "com.rndevagent.testapp", &plan.fingerprint);
        let stored = common::stored_record(&store, "ios", &plan.fingerprint).unwrap();
        match case {
            "first" => record_bytes = std::fs::read(entry.join(STORE_RECORD)).unwrap(),
            "second" => {
                assert!(
                    plan.evidence
                        .iter()
                        .any(|e| e.contains("no native cache state recorded")),
                    "{:?}",
                    plan.evidence
                );
                assert!(
                    plan.evidence.iter().any(|e| e.contains(&format!(
                        "artifact from machine store {}",
                        stored.artifact.path.display()
                    ))),
                    "{:?}",
                    plan.evidence
                );
                let install = mock
                    .calls
                    .iter()
                    .find(|c| c.label == "simctl-install")
                    .unwrap();
                assert_eq!(install.args[3], stored.artifact.path.to_string_lossy());
                std::fs::write(stored.artifact.path.join("binary"), b"corrupted").unwrap();
            }
            _ => {
                assert!(
                    receipt.outcomes["artifact_cache"].contains("already holds a build"),
                    "{:?}",
                    receipt.outcomes
                );
                assert_eq!(
                    std::fs::read(&stored.artifact.path.join("binary")).unwrap(),
                    b"corrupted"
                );
            }
        }
        assert_eq!(
            std::fs::read(entry.join(STORE_RECORD)).unwrap(),
            record_bytes,
            "{case}"
        );
    }
}

#[test]
fn invalid_or_missing_workspace_refuses_before_boot_reset_or_any_command() {
    for workspace in ["ios/Missing.xcworkspace", "../Escape.xcworkspace"] {
        let (repo, app) = app_repo();
        configure_workspace(&app, workspace, "Native Debug");
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.boot_device = true;
        req.fresh_install = true;
        let mut mock = MockRunner::new();
        let receipt = run(&mut mock, &req);
        assert_eq!(
            receipt.result,
            if workspace.starts_with("ios/") {
                ReceiptResult::Refused
            } else {
                ReceiptResult::Failed
            }
        );
        assert_eq!(
            receipt.failure.unwrap().code,
            if workspace.starts_with("ios/") {
                FailureCode::IosBuildCapabilityUnavailable
            } else {
                FailureCode::ScenarioInvalid
            }
        );
        assert!(mock.calls.is_empty());
        assert!(!req.runs_root.exists());
        assert!(!req.lock_root.exists());
    }
}

#[test]
fn a_misplaced_attach_limit_fails_before_the_node_check_and_the_receipt_states_the_key() {
    // The last case also has no plan file: the config is refused before the plan is read.
    for (platform, device, pr, plan) in [
        (Platform::Ios, UDID, false, true),
        (Platform::Android, "emulator-5554", false, true),
        (Platform::Ios, UDID, true, true),
        (Platform::Ios, UDID, false, false),
    ] {
        let (repo, app) = app_repo();
        std::fs::write(
            app.join(".qaren/config.yaml"),
            "appId: com.rndevagent.testapp\ndevClientScheme: testapp\nattach_seconds: 4271\n",
        )
        .unwrap();
        let mut req = request(&repo, &app, 30);
        req.platform = platform;
        req.device = Some(device.into());
        if pr {
            req.pr = Some(qaren::run::PrTarget { target: "1".into(), commit: None });
        }
        if !plan {
            req.plan_file = app.join("no-such-plan.md");
        }
        let mut mock = MockRunner::new();
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.verb, if pr { "pr" } else { "check" });
        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert_eq!(receipt.phase, "config");
        assert_eq!(receipt.run_id, "none");
        let fix = "in the config file, correct what the detail identifies; this qaren reads, at the top level: appId, video, packageManager, registryAuthEnv, metroPort, ios, android, installedApp, nodePath, devClientScheme, loginBlock, loginMarker, savePlans, proofInDescription, keepBlocksLocal, privateOnScreen, depsCache, build, deadlines; under `ios:`: deviceType, runtime, build, device; under `ios:` then `build:`: workspace, scheme; under `ios:` then `device:`: team; under `android:`: avd, playProtectAutoDecline; under `installedApp:`: screenContent, interaction, navigationTargets; under `loginMarker:`: id, text; under `privateOnScreen:`: texts; under `build:`: jobs, priority, arch; under `deadlines:`: install_deps_seconds, build_seconds, device_boot_seconds, manifest_warmup_seconds, attach_seconds; then run the same command again";
        assert_eq!(receipt.next_action, fix);
        let failure = receipt.failure.clone().unwrap();
        assert_eq!(failure.code, FailureCode::ScenarioInvalid);
        assert_eq!(failure.next_action.to_string(), fix);
        assert_eq!(
            failure.detail.to_string(),
            format!(
                "{} does not parse as check configuration: the top level has a key for `attach_seconds`, which is read only under `deadlines:`",
                req.config_path.display()
            )
        );
        // The temporary path carries numbers of its own; take it out before looking for the value.
        let json = receipt
            .to_json()
            .replace(&repo.display().to_string(), "<repo>");
        assert!(!json.contains("4271"), "{json}");
        // Nothing scripted ran: no Node check, no pull-request lookup, no device command.
        assert!(mock.calls.is_empty());
        assert!(!req.runs_root.exists());
        assert!(!req.lock_root.exists());
    }
}

#[test]
fn missing_ios_launch_scheme_refuses_before_boot_reset_or_any_command() {
    let (repo, app) = app_repo();
    std::fs::write(
        app.join(".qaren/config.yaml"),
        "appId: com.rndevagent.testapp\n",
    )
    .unwrap();
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.into());
    req.boot_device = true;
    req.fresh_install = true;
    let mut mock = MockRunner::new();
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        serde_json::to_value(receipt.failure.unwrap().code).unwrap(),
        "DEV_CLIENT_SCHEME_REQUIRED"
    );
    assert!(mock.calls.is_empty());
    assert!(!req.runs_root.exists());
    assert!(!req.lock_root.exists());
}

#[test]
fn invalid_ios_launch_scheme_refuses_before_any_command_without_echoing_input() {
    for scheme in [
        "private://log-payload",
        "private invalid",
        "private\npayload",
        &"a".repeat(129),
    ] {
        let (repo, app) = app_repo();
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.boot_device = true;
        req.fresh_install = true;
        std::fs::write(
            &req.config_path,
            format!(
                "appId: com.rndevagent.testapp\ndevClientScheme: {}\n",
                serde_json::to_string(scheme).unwrap()
            ),
        )
        .unwrap();
        let mut mock = MockRunner::new();
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::DevClientSchemeRequired
        );
        assert!(!receipt.to_json().contains("private"));
        assert!(!receipt.to_json().contains(&"a".repeat(129)));
        assert!(mock.calls.is_empty());
        assert!(!req.runs_root.exists());
        assert!(!req.lock_root.exists());
    }
}

#[test]
fn a_clean_ios_build_refuses_before_building_when_its_volume_is_short_of_space() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run(
        "df",
        CmdOutput::success(
            "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3 976490576 1 500000000 1% /\n/dev/disk4 976490576 1 4194304 99% /Volumes/apps\n",
        ),
    );

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DiskBudgetExceeded);
    assert!(
        failure
            .detail
            .starts_with("4.0 GiB free on the volume holding")
            && failure
                .detail
                .contains("a clean iOS build needs about 10 GiB"),
        "{}",
        failure.detail
    );
    assert!(
        failure.detail.ends_with("then re-run"),
        "{}",
        failure.detail
    );
    assert!(failure.detail.contains("DerivedData"), "{}", failure.detail);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.rendered().contains("expo prebuild") || c.rendered().contains("expo start")));
    assert!(!req.lock_root.join("native-build-ios").exists());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn an_ios_check_refuses_contention_when_its_slot_wait_expires() {
    let (repo, app) = app_repo();
    let config = app.join(".qaren/config.yaml");
    let mut yaml = std::fs::read_to_string(&config).unwrap();
    yaml.push_str("deadlines:\n  build_seconds: 30\n");
    std::fs::write(config, yaml).unwrap();
    let req = request(&repo, &app, 30);
    let holder = qaren::buildplan::LockHolder {
        holder: "foreign-build-token".into(),
        run_id: "check-foreign".into(),
        identity: Some(qaren::runrecord::PidIdentity {
            pid: 4242,
            started_at: LSTART.into(),
            started_utc: None,
            command: qaren::redact::OutputText::from_output("qaren check"),
        }),
        at: qaren::timefmt::iso8601_utc(1_770_000_000_000),
        home: None,
        qaren_home: Some(repo.join("foreign")),
        group: Some(777),
    };
    assert!(matches!(
        qaren::buildplan::claim_lock(
            &mut qaren::exec::MockRunner::new(),
            &req.lock_root,
            "native-build-slot",
            &holder,
            qaren::buildplan::LockPolicy::Strict,
        ),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    for _ in 0..30 {
        mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(LSTART));
        mock.expect_run("ps -p 4242 -o stat=", CmdOutput::success("S"));
        mock.expect_run("ps -A", CmdOutput::success("777 777 S\n"));
    }
    let platform_lock = req.lock_root.join("native-build-ios");
    mock.observe = Some(Box::new(move |spec| {
        if spec.rendered().contains("ps -p 4242") {
            assert_eq!(
                qaren::buildplan::read_holder(&platform_lock)
                    .unwrap()
                    .run_id,
                run_id()
            );
        }
    }));

    let (receipt, events) = run_with_events(&mut mock, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{:?}",
        receipt.failure
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildContended);
    assert_eq!(
        receipt.recovery.as_ref().unwrap().reason,
        qaren::failure::RecoveryReason::BudgetExhausted
    );
    for expected in ["native-build-slot", "check-foreign", "waited 30 s"] {
        assert!(failure.detail.contains(expected), "{failure:?}");
    }
    assert!(stage_trail(&events).contains(&"build_lock_wait failed BUILD_CONTENDED".into()));
    assert!(mock.spawned_logs.is_empty());
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!req.lock_root.join("native-build-ios").exists());
    assert_eq!(
        qaren::buildplan::read_holder(&req.lock_root.join("native-build-slot"))
            .unwrap()
            .run_id,
        "check-foreign"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_check_whose_candidate_moves_during_the_build_never_publishes_and_releases_the_lock() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    // HEAD moved during the build: the recheck under the lock refuses publication.
    mock.expect_run("rev-parse HEAD", CmdOutput::success(&"d".repeat(40)));

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CandidateDrifted,
        "{:?}",
        receipt.failure
    );
    assert!(!mock.calls.iter().any(|c| matches!(
        c.label.as_str(),
        "simctl-install" | "expo-start" | "core-walk"
    )));
    assert!(matches!(
        qaren::buildplan::load_state(&repo, "ios", "com.rndevagent.testapp"),
        qaren::buildplan::StateStatus::Missing
    ));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    let fingerprint = record.build.as_ref().unwrap().fingerprint.clone();
    assert!(
        common::stored_record(&req.native_cache_root, "ios", &fingerprint).is_none(),
        "no machine-store record was published"
    );
    assert!(record.resources.build_lock.is_none());
    assert!(!req.lock_root.join("native-build-ios").exists());
    assert_eq!(mock.remaining(), 0);
}

// AI-471 B6: a build cut for time reaches the check receipt with its limit and log pointer.
#[test]
fn b6_a_check_whose_build_stands_still_reports_what_ran_out() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    mock.expect_spawn_piped("expo run:ios", 5000, "", None);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    let limit = failure
        .limit
        .as_deref()
        .expect("limit facts reach the receipt");
    assert_eq!(limit.ended_by, qaren::failure::LimitEnd::NoProgress);
    assert_eq!(limit.elapsed_s, 2400);
    assert!(failure
        .detail
        .to_string()
        .starts_with("the native build was stopped after 2400 s"));
    common::canary::assert_pointer_not_evidence(serde_json::to_value(failure).unwrap());
    assert_eq!(
        failure.build_recovery().unwrap().reason,
        qaren::failure::RecoveryReason::BuildTimeLimit
    );
    assert!(!req.lock_root.join("native-build-ios").exists());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn pre_spawn_build_error_retires_pending_before_releasing_ownership() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    mock.build_spawn_fault = Some(common::BuildSpawnFault::Error);
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);

    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::BuildFailed);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.resources.build_process().is_none());
    assert!(record.resources.build_lock.is_none());
    assert!(record.resources.lease.is_none());
    assert!(!req.lock_root.join("native-build-ios").exists());
    assert!(!req
        .lock_root
        .join(qaren::lease::lock_name(Platform::Ios, UDID))
        .exists());
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(mock.piped_stdin.is_empty());
    assert_eq!(mock.remaining(), 0);
    assert!(!receipt.cleanup.contains_key("metro"));
}

#[test]
fn ios_check_withdraws_an_absent_generated_dir_before_expo_run() {
    for writable in [true, false] {
        if !writable && unsafe { libc::geteuid() } == 0 {
            continue;
        }
        let (repo, app) = app_repo();
        assert!(!app.join("ios").exists());
        let state_path = common::seed_generated_native_state(&repo, "ios", "rnfp1:previous");
        common::set_native_cache_writable(&repo, writable);
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        mock.build_spawn_fault = Some(common::BuildSpawnFault::Error);
        script_preflight(&mut mock, &repo);
        common::script_ios_deps(&mut mock);
        script_non_dev_probe(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.failure.unwrap().code, FailureCode::BuildFailed);
        assert_eq!(mock.remaining(), 0);
        assert!(labels(&mock).iter().any(|label| label == "expo-run-ios"));
        let state = common::native_cache_state(&state_path);
        if writable {
            assert!(state.generated_native_dirs.is_empty());
        } else {
            assert_eq!(state.generated_native_dirs, ["ios"]);
            assert!(receipt.outcomes["native_cache_state_withdrawal"]
                .contains("the state could not be removed either"));
        }
    }
}

#[test]
fn unproven_metro_after_the_build_refuses_install_and_retains_its_lease() {
    for workspace in [false, true] {
        let (repo, app) = app_repo();
        if workspace {
            common::write_ios_workspace(&app, "ios/Native.xcworkspace");
            configure_workspace(&app, "ios/Native.xcworkspace", "Native");
        }
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        if workspace {
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        } else {
            common::script_ios_deps(&mut mock);
        }
        script_non_dev_probe(&mut mock);
        mock.expect_run(
            "ls-files",
            CmdOutput::success(if workspace {
                common::IOS_NATIVE_FILES
            } else {
                ""
            }),
        );
        script_clean_build_plan(&mut mock);
        let native_files = if workspace {
            common::IOS_NATIVE_FILES
        } else {
            ""
        };
        common::script_finite_ios_build_only(
            &mut mock,
            if workspace {
                "xcodebuild"
            } else {
                "expo run:ios"
            },
        );
        script_candidate_recheck(&mut mock);
        script_fingerprint_recheck(&mut mock, native_files);
        common::script_ios_app_verification(&mut mock);
        mock.expect_run(
            "pnpm config get node-options",
            CmdOutput::success("undefined\n"),
        );
        mock.expect_spawn(
            "expo start",
            Spawned {
                pid: 6000,
                pgid: 6000,
            },
        );
        mock.expect_run("ps", CmdOutput::failed(1, ""));
        mock.expect_run("ps", CmdOutput::failed(1, ""));
        mock.expect_run("lsof", free_port());

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert_eq!(receipt.failure.unwrap().code, FailureCode::BuildFailed);
        assert!(receipt.cleanup["metro"].starts_with("unresolved:"));
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved:"));
        assert!(!mock.calls.iter().any(|c| matches!(
            c.label.as_str(),
            "simctl-install" | "simctl-launch" | "core-walk" | "kill-group"
        )));
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.metro.unwrap().identity.is_none());
        assert!(record.resources.lease.unwrap().lock_dir.exists());
        // The build lock was released before Metro started.
        assert!(record.resources.build_lock.is_none());
        assert!(!req.lock_root.join("native-build-ios").exists());
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn unreadable_preinstall_inventory_after_build_refuses_without_installing() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    script_candidate_recheck(&mut mock);
    script_fingerprint_recheck(&mut mock, "");
    common::script_ios_app_verification(&mut mock);
    common::script_ios_metro_spawn(&mut mock);
    for _ in 0..3 {
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(r#"{"devices":{"runtime":null}}"#),
        );
    }
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::SimulatorInventoryUnavailable
    );
    assert!(!mock.calls.iter().any(|spec| matches!(
        spec.label.as_str(),
        "simctl-install" | "simctl-launch" | "core-walk"
    )));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_simulator_shut_down_during_the_build_refuses_device_not_booted_before_install() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    let selected_at = qaren::timefmt::iso8601_utc(mock.now_epoch_ms());
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    script_candidate_recheck(&mut mock);
    script_fingerprint_recheck(&mut mock, "");
    common::script_ios_app_verification(&mut mock);
    common::script_ios_metro_spawn(&mut mock);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Shutdown")),
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DeviceNotBooted);
    assert_eq!(failure.phase, "install");
    assert!(
        failure.detail.starts_with(&format!(
            "the simulator was observed Booted at {selected_at} and Shutdown at "
        )),
        "{failure:?}"
    );
    assert!(failure.detail.ends_with(
        "before install; booting it was not authorised for this run; boot it and re-run, or pass --boot-device"
    ));
    assert!(receipt
        .next_action
        .ends_with("boot it and re-run, or pass --boot-device"));
    assert!(!mock.calls.iter().any(|spec| matches!(
        spec.label.as_str(),
        "simctl-bootstatus" | "simctl-install" | "simctl-launch" | "core-walk"
    )));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let sim = RunRecord::load(&req.runs_root, &run_id())
        .unwrap()
        .resources
        .ios_simulator
        .unwrap();
    assert!(!sim.boot_authorized && !sim.owned_by_run);
    assert_eq!(sim.booted_proven_at.as_deref(), Some(selected_at.as_str()));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn metro_exit_after_install_prevents_launch_and_cleans_up_both_stages() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    script_candidate_recheck(&mut mock);
    script_fingerprint_recheck(&mut mock, "");
    common::script_ios_app_verification(&mut mock);
    common::script_ios_metro_spawn(&mut mock);
    script_check_inventory(&mut mock);
    mock.expect_run("simctl install", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::BuildFailed);
    assert_eq!(receipt.cleanup["metro"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!mock
        .calls
        .iter()
        .any(|c| matches!(c.label.as_str(), "simctl-launch" | "core-walk")));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.resources.metro.is_none());
    assert!(record.resources.build_process().is_none());
    assert!(record.resources.build_lock.is_none());
    assert!(record.resources.lease.is_none());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn invalid_spawned_build_group_retains_pending_and_both_locks_without_starting() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    mock.expect_spawn_piped("expo run:ios", 1, "", Some(0));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Failed);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(matches!(
        record.resources.build_process(),
        Some(qaren::runrecord::BuildProcess::SpawnPending)
    ));
    assert!(record.resources.build_lock.unwrap().lock_dir.exists());
    assert!(record.resources.lease.unwrap().lock_dir.exists());
    assert!(receipt.cleanup["build_process"].starts_with("unresolved"));
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved"));
    assert_eq!(mock.piped_stdin_text(0), "");
    assert!(!mock.calls.iter().any(|c| matches!(
        c.label.as_str(),
        "simctl-install" | "simctl-launch" | "core-walk"
    )));
    assert!(!mock.calls.iter().any(|c| c.label == "kill-group"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn failed_spawn_retirement_save_or_interruption_retains_pending_and_both_locks() {
    use common::BuildSpawnFault;
    for fault in [
        BuildSpawnFault::ErrorWithSaveFailure,
        BuildSpawnFault::Interrupted,
    ] {
        let (repo, app) = app_repo();
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        mock.build_spawn_fault = Some(fault);
        script_preflight(&mut mock, &repo);
        common::script_ios_deps(&mut mock);
        script_non_dev_probe(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_clean_build_plan(&mut mock);
        let outcome =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&mut mock, &req)));
        match fault {
            BuildSpawnFault::Interrupted => assert!(outcome.is_err()),
            _ => {
                let receipt = outcome.unwrap();
                assert_eq!(receipt.result, ReceiptResult::Failed);
                assert!(receipt.cleanup["build_process"].starts_with("unresolved"));
                assert!(receipt.cleanup["device_lease"].starts_with("unresolved"));
                assert_eq!(
                    receipt.outcomes["build_policy:expo-run-ios"],
                    "priority nice 10; jobs uncapped (machine size unknown); arch all (not Apple silicon)"
                );
            }
        }
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(matches!(
            record.resources.build_process(),
            Some(qaren::runrecord::BuildProcess::SpawnPending)
        ));
        assert!(record.resources.build_lock.unwrap().lock_dir.exists());
        assert!(record.resources.lease.unwrap().lock_dir.exists());
        assert!(mock.piped_stdin.is_empty());
        assert_eq!(mock.remaining(), 0);
        assert!(mock.calls.iter().any(|c| c.label == "expo-run-ios"));
    }
}

#[test]
fn finite_build_failures_never_install_or_walk_and_unproven_groups_retain_both_locks() {
    let modes = [
        "missing",
        "ambiguous",
        "wrong_bundle",
        "unsupported_launcher",
        "nonzero",
        "timeout",
        "unknown_group",
        "dead_leader",
        "unknown_identity",
    ];
    for (workspace, mode) in [false, true]
        .into_iter()
        .flat_map(|workspace| modes.map(|mode| (workspace, mode)))
    {
        let (repo, app) = app_repo();
        if workspace {
            common::write_ios_workspace(&app, "ios/Native.xcworkspace");
            configure_workspace(&app, "ios/Native.xcworkspace", "Native");
        }
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        mock.omit_app = mode == "missing";
        mock.ambiguous_app = mode == "ambiguous";
        script_preflight(&mut mock, &repo);
        if workspace {
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        } else {
            common::script_ios_deps(&mut mock);
        }
        script_non_dev_probe(&mut mock);
        mock.expect_run(
            "ls-files",
            CmdOutput::success(if workspace {
                common::IOS_NATIVE_FILES
            } else {
                ""
            }),
        );
        script_clean_build_plan(&mut mock);
        mock.expect_spawn_piped(
            if workspace {
                "xcodebuild"
            } else {
                "expo run:ios"
            },
            5000,
            "",
            match mode {
                "timeout" => None,
                "nonzero" => Some(65),
                _ => Some(0),
            },
        );
        mock.expect_run(
            "ps",
            if mode == "unknown_identity" {
                CmdOutput::failed(1, "")
            } else {
                CmdOutput::success(LSTART)
            },
        );
        mock.expect_run("ps", CmdOutput::success("qaren-build"));
        let retained = matches!(mode, "unknown_group" | "dead_leader");
        if mode == "timeout" {
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5000 5000 S\n"));
            mock.expect_run("ps -p 5000 -o lstart=", CmdOutput::success(LSTART));
            mock.expect_run("ps -p 5000 -o stat=", CmdOutput::success("S"));
            mock.expect_run("lstart=", CmdOutput::success(LSTART));
            mock.expect_run("stat=", CmdOutput::success("S"));
            mock.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
            mock.expect_run("lstart=", CmdOutput::success(LSTART));
            mock.expect_run("stat=", CmdOutput::success("S"));
            mock.expect_run("/bin/kill -KILL -- -5000", CmdOutput::success(""));
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        } else if mode == "dead_leader" {
            for _ in 0..2 {
                mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5001 5000 S\n"));
                mock.expect_run("ps -p 5000", CmdOutput::failed(1, ""));
                mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5001 5000 S\n"));
            }
        } else {
            for _ in 0..if retained { 2 } else { 1 } {
                mock.expect_run(
                    "ps -A",
                    if retained {
                        CmdOutput::failed(1, "inventory unavailable")
                    } else {
                        CmdOutput::success("1 1 S\n")
                    },
                );
            }
        }
        if mode == "wrong_bundle" {
            mock.expect_run(
                "plutil",
                CmdOutput::success("{\"CFBundleIdentifier\":\"wrong.app\"}"),
            );
        }
        if mode == "unsupported_launcher" {
            mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
            mock.expect_run("vtool", CmdOutput::success("platform IOSSIMULATOR\n"));
            mock.expect_run("otool -L", CmdOutput::success("test.app/binary:\n"));
            mock.expect_run("nm", CmdOutput::success(""));
        }
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Failed, "{mode}");
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::BuildFailed, "{mode}");
        if mode == "unsupported_launcher" {
            assert!(
                failure.detail.contains("--initialUrl: binary has no Expo dev launcher code"),
                "{failure:?}"
            );
        }
        // Xcode succeeded here, so its log holds no cause: the settings that choose the app do.
        if workspace && matches!(mode, "missing" | "ambiguous") {
            assert!(
                failure.next_action.contains("appId and the iOS build scheme"),
                "{mode}: {failure:?}"
            );
        }
        assert_eq!(mock.remaining(), 0, "{mode}");
        assert!(!mock.calls.iter().any(|c| matches!(
            c.label.as_str(),
            "simctl-install" | "simctl-launch" | "core-walk"
        )));
        if workspace {
            assert!(!labels(&mock)
                .iter()
                .any(|l| matches!(l.as_str(), "expo-run-ios" | "expo-ios-build-help")));
        }
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(
            record.resources.build_process().is_some(),
            retained,
            "{mode}"
        );
        assert_eq!(record.resources.lease.is_some(), retained, "{mode}");
        assert_eq!(record.resources.build_lock.is_some(), retained, "{mode}");
        assert_eq!(
            req.lock_root.join("native-build-ios").exists(),
            retained,
            "{mode}"
        );
        assert!(record.resources.metro.is_none());
        assert_eq!(
            mock.piped_stdin_text(0),
            if mode == "unknown_identity" {
                ""
            } else {
                "start\n"
            }
        );
        if mode == "timeout" {
            assert!(
                receipt.timings_ms["total"]
                    >= qaren::scenario::Deadlines::default().build_seconds * 1000
            );
            assert!(
                receipt.timings_ms["total"]
                    < (qaren::scenario::Deadlines::default().build_seconds + 5) * 1000
            );
        }
        assert!(record.build.unwrap().artifact.is_none());
        if workspace && mode != "unknown_identity" {
            let run_dir = req.runs_root.join(run_id());
            assert_xcode_products_retained(&run_dir);
        }
    }
}

#[test]
fn compiler_cause_and_recovery_survive_clean_and_incomplete_check_teardown() {
    for incomplete in [false, true] {
        let (repo, app) = app_repo();
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        mock.build_log = Some(include_str!("fixtures/ios-toolchain-mismatch.txt").into());
        script_preflight(&mut mock, &repo);
        common::script_ios_deps(&mut mock);
        script_non_dev_probe(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_clean_build_plan(&mut mock);
        mock.expect_spawn_piped("expo run:ios", 5000, "", Some(65));
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("qaren-build"));
        for _ in 0..if incomplete { 2 } else { 1 } {
            mock.expect_run(
                "ps -A",
                if incomplete {
                    CmdOutput::failed(1, "inventory unavailable")
                } else {
                    CmdOutput::success("1 1 S\n")
                },
            );
        }
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::BuildFailed);
        assert_eq!(
            receipt.outcomes["build_failure_cause"],
            "toolchain-newer-than-prebuilt"
        );
        assert_eq!(receipt.next_action, failure.next_action.to_string());
        assert!(receipt.next_action.contains("host Swift 6.4"));
        assert!(receipt.next_action.contains("expo-modules-core"));
        assert!(receipt
            .next_action
            .contains("EXPO_USE_PRECOMPILED_MODULES=0"));
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.resources.lease.is_some(), incomplete);
        assert_eq!(record.resources.build_lock.is_some(), incomplete);
        assert!(record.resources.metro.is_none());
        if incomplete {
            assert!(receipt
                .next_action
                .starts_with(&format!("qaren cleanup {} --json", receipt.run_id)));
        } else {
            assert_eq!(receipt.cleanup["device_lease"], "removed");
        }
        assert!(!mock
            .calls
            .iter()
            .any(|c| matches!(c.label.as_str(), "simctl-install" | "core-walk")));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn workspace_changed_by_clean_prebuild_refuses_before_creating_output_or_building() {
    for symlink in [false, true] {
        let (repo, app) = app_repo();
        common::write_ios_workspace(&app, "ios/Native.xcworkspace");
        configure_workspace(&app, "ios/Native.xcworkspace", "Native");
        let req = request(&repo, &app, 30);
        common::append_registry_config(&req.config_path);
        let mut mock = MockRunner::new();
        let path = app.join("ios/Native.xcworkspace");
        mock.workspace_mutation = Some(if symlink {
            common::WorkspaceMutation::Symlink(path)
        } else {
            common::WorkspaceMutation::Remove(path)
        });
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        script_non_dev_probe(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_clean_build_plan(&mut mock);
        mock.expect_spawn_piped("expo prebuild", 5000, "", Some(0));
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("qaren-build"));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

        let receipt = run(&mut mock, &req);

        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{:?}",
            receipt.failure
        );
        assert_eq!(
            receipt.failure.unwrap().code,
            FailureCode::IosBuildCapabilityUnavailable
        );
        assert_eq!(mock.remaining(), 0);
        common::assert_registry_specs(&mock.calls);
        assert_eq!(mock.piped_stdin_text(0), "start\n");
        assert!(!req.runs_root.join(run_id()).join("ios-build").exists());
        assert!(!labels(&mock).iter().any(|l| matches!(
            l.as_str(),
            "xcodebuild-ios" | "expo-run-ios" | "simctl-install" | "expo-start" | "simctl-launch"
        )));
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.lease.is_none());
        assert!(record.resources.build_lock.is_none());
    }
}

fn booted_json() -> String {
    format!(
        r#"{{"devices":{{"com.apple.CoreSimulator.SimRuntime.iOS-26-5":[{{"udid":"{UDID}","name":"qa-company-app","state":"Booted","deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"}}]}}}}"#
    )
}

fn df_ok() -> CmdOutput {
    CmdOutput::success(
        "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3 976490576 400000000 500000000 45% /\n",
    )
}

const IOS_TOOLS: &[&str] = &["git", "pnpm", "node", "lsof", "curl", "ps", "xcrun"];

// Everything up to and including the lease: preflight, device, candidate, prereqs, port, disk, self identity.
fn script_preflight(mock: &mut MockRunner, repo: &Path) {
    script_preflight_inventory(mock, repo, "simctl list devices -j", &booted_json());
}

fn script_preflight_inventory(mock: &mut MockRunner, repo: &Path, command: &str, inventory: &str) {
    script_preflight_inventory_until_lease(mock, repo, command, inventory);
    mock.expect_run("lsof", free_port());
}

fn script_preflight_until_lease(mock: &mut MockRunner, repo: &Path) {
    script_preflight_inventory_until_lease(mock, repo, "simctl list devices -j", &booted_json());
}

// Everything up to the lease claim; the Metro port is checked only after the lease is held.
fn script_preflight_inventory_until_lease(
    mock: &mut MockRunner,
    repo: &Path,
    command: &str,
    inventory: &str,
) {
    script_preflight_with_status(mock, repo, command, inventory, UNTRACKED_PLAN);
}

const UNTRACKED_PLAN: &str = "?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0";

fn script_preflight_with_status(
    mock: &mut MockRunner,
    repo: &Path,
    command: &str,
    inventory: &str,
    status: &str,
) {
    script_preflight_to_pnpm(
        mock,
        repo,
        command,
        inventory,
        status,
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n")); // self lstart
    mock.expect_run("ps", CmdOutput::success("qaren check\n")); // self command
}

fn script_preflight_to_pnpm(
    mock: &mut MockRunner,
    repo: &Path,
    command: &str,
    inventory: &str,
    status: &str,
    pnpm_output: CmdOutput,
) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(mock, repo);
    mock.expect_run(command, CmdOutput::success(inventory));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display()))); // toplevel of cwd
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display()))); // explicit worktree
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(status));
    for tool in IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run("QAREN_PNPM_LAUNCH_GROUP", pnpm_output);
}

#[test]
fn incompatible_pnpm_refuses_before_claim_install_or_metro_launch() {
    for output in [CmdOutput::failed(1, ""), CmdOutput::success("unproven\n")] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight_to_pnpm(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &booted_json(),
            UNTRACKED_PLAN,
            output,
        );
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert!(FailureCode::PnpmProcessGroupUnsupported.is_refusal());
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::PnpmProcessGroupUnsupported);
        assert!(failure.next_action.contains("installed pnpm executable"));
        assert_eq!(mock.remaining(), 0);
        assert!(mock.spawned_logs.is_empty());
        assert!(!repo.join(".locks").exists());
        assert!(!mock.calls.iter().any(|spec| spec.label == "pnpm-install"));
    }
}

#[test]
fn a_missing_private_terminal_refuses_with_its_own_code_and_no_pnpm_advice() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.no_terminal = Some("cannot give the command a private terminal (No space left on device)".into());
    script_preflight_to_pnpm(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &booted_json(),
        UNTRACKED_PLAN,
        CmdOutput::failed(1, ""),
    );
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(serde_json::to_value(failure.code).unwrap(), "PRIVATE_TERMINAL_UNAVAILABLE");
    assert!(failure.code.is_refusal());
    assert!(failure.detail.contains("No space left on device"), "{}", failure.detail);
    assert!(failure.next_action.contains("terminal sessions"));
    assert!(!failure.next_action.contains("pnpm version"));
    assert!(mock.spawned_logs.is_empty());
    assert!(!repo.join(".locks").exists());
}

fn probe_timed_out() -> CmdOutput {
    CmdOutput {
        timed_out: true,
        duration_ms: 30_000,
        ..Default::default()
    }
}

#[test]
fn busy_host_probe_timeout_refuses_with_its_own_code() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.advance_on = Some(("QAREN_PNPM_LAUNCH_GROUP".into(), 30_000));
    script_preflight_to_pnpm(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &booted_json(),
        UNTRACKED_PLAN,
        probe_timed_out(),
    );
    mock.expect_run("QAREN_PNPM_LAUNCH_GROUP", probe_timed_out());
    mock.expect_run("QAREN_PNPM_LAUNCH_GROUP", probe_timed_out());
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(FailureCode::PnpmProbeTimedOut.is_refusal());
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        serde_json::to_value(failure.code).unwrap(),
        "PNPM_PROBE_TIMED_OUT"
    );
    assert!(failure.detail.contains("3 attempt"), "{}", failure.detail);
    assert!(failure.next_action.contains("less loaded"));
    assert!(!failure.next_action.contains("pnpm version"));
    let probe_bounds: Vec<u64> = mock
        .calls
        .iter()
        .filter(|spec| spec.label == "pnpm-group-probe")
        .map(|spec| spec.timeout_seconds)
        .collect();
    assert_eq!(probe_bounds, [30, 60, 120]);
    assert_eq!(mock.remaining(), 0);
    assert!(!repo.join(".locks").exists());
    assert!(!mock.calls.iter().any(|spec| spec.label == "pnpm-install"));
}

#[test]
fn probe_timeout_once_then_proved_continues_and_records_the_retry() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_to_pnpm(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &booted_json(),
        UNTRACKED_PLAN,
        probe_timed_out(),
    );
    mock.expect_run(
        "QAREN_PNPM_LAUNCH_GROUP",
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n")); // self lstart
    mock.expect_run("ps", CmdOutput::success("qaren check\n")); // self command
    mock.expect_run("lsof", free_port());
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.outcomes["pnpm-group-probe_attempt_1"].starts_with("timed out after 30000ms"));
    assert_eq!(
        receipt.outcomes["pnpm-group-probe_attempt_2"],
        "process group proved; timeout_seconds=60"
    );
    assert_eq!(receipt.timings_ms["pnpm-group-probe_attempt_1"], 30_000);
}

#[test]
fn what_a_command_left_running_is_told_in_the_receipt_and_owes_no_cleanup() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_to_pnpm(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &booted_json(),
        UNTRACKED_PLAN,
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    let left = "unresolved: 1 still running outside the process group QaReN stops, not signalled: 4242 (from metro)";
    mock.left = Some(left.into());
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n")); // self lstart
    mock.expect_run("ps", CmdOutput::success("qaren check\n")); // self command
    mock.expect_run("lsof", free_port());
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["left_running"], left);
    assert!(!receipt.cleanup.contains_key("left_running"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
}

#[test]
fn probe_budget_exhaustion_stops_before_the_last_attempt() {
    let (repo, app) = app_repo();
    let config = app.join(".qaren").join("config.yaml");
    let mut yaml = std::fs::read_to_string(&config).unwrap();
    yaml.push_str("deadlines:\n  install_deps_seconds: 60\n");
    std::fs::write(&config, yaml).unwrap();
    let mut mock = MockRunner::new();
    mock.advance_on = Some(("QAREN_PNPM_LAUNCH_GROUP".into(), 30_000));
    script_preflight_to_pnpm(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &booted_json(),
        UNTRACKED_PLAN,
        probe_timed_out(),
    );
    mock.expect_run("QAREN_PNPM_LAUNCH_GROUP", probe_timed_out());
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PnpmProbeTimedOut);
    assert!(failure.detail.contains("2 attempt"), "{}", failure.detail);
    let probe_bounds: Vec<u64> = mock
        .calls
        .iter()
        .filter(|spec| spec.label == "pnpm-group-probe")
        .map(|spec| spec.timeout_seconds)
        .collect();
    assert_eq!(probe_bounds, [30, 29]);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn installed_dependencies_can_replace_a_compatible_cli_and_refuse_before_boot_or_reset() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    qaren::adapters::ios::require_build(&mut mock, &app, None).unwrap();
    script_preflight_inventory(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &available_inventory("Shutdown"),
    );
    script_admission(&mut mock);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success("--no-bundler\n--device [device]\n"),
    );
    let mut runner = LeaseObservedRunner {
        mock,
        repo: repo.to_path_buf(),
        wire: None,
        observed: Vec::new(),
        expect_fresh_install: true,
    };
    let mut req = request(&repo, &app, 30);
    req.boot_device = true;
    req.fresh_install = true;
    req.device = Some(UDID.into());

    let receipt = run(&mut runner, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::IosBuildCapabilityUnavailable
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(runner.mock.remaining(), 0);
    assert_eq!(
        runner.observed,
        [
            "fresh-install-admission",
            "pnpm-install",
            "expo-ios-build-help"
        ]
    );
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(record.resources.lease.is_none());
    assert!(record.resources.fresh_install.is_none());
    assert!(record.build.is_none());
}

#[test]
fn missing_ios_build_capability_after_install_refuses_before_reset_or_boot() {
    for output in [
        CmdOutput::success("--no-bundler\n-d, --device [device]\n"),
        CmdOutput::failed(127, "PRIVATE_CLI_MISSING"),
        CmdOutput {
            timed_out: true,
            stdout: "PRIVATE_PROMPT".into(),
            ..Default::default()
        },
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight_inventory(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &available_inventory("Shutdown"),
        );
        script_admission(&mut mock);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("expo run:ios --help", output);
        let mut req = request(&repo, &app, 30);
        req.boot_device = true;
        req.fresh_install = true;
        req.device = Some(UDID.into());
        let config = std::fs::read(&req.config_path).unwrap();
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            serde_json::to_value(receipt.failure.as_ref().unwrap().code).unwrap(),
            "IOS_BUILD_CAPABILITY_UNAVAILABLE"
        );
        assert_eq!(mock.remaining(), 0);
        assert!(!receipt.to_json().contains("PRIVATE_"));
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.lease.is_none());
        assert!(record.resources.fresh_install.is_none());
        assert!(record.build.is_none());
        assert!(!labels(&mock).iter().any(|l| matches!(
            l.as_str(),
            "simctl-bootstatus" | "simctl-listapps" | "simctl-uninstall" | "expo-run-ios"
        )));
        assert_eq!(std::fs::read(&req.config_path).unwrap(), config);
    }
}

// deps → build plan → build → readiness → provenance recheck, then the core child spawn identity.
fn script_check_inventory(mock: &mut qaren::exec::MockRunner) {
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Booted")),
    );
}

// Install, Metro start and the first wait turn's proof that the port is ours, before the bind observation.
fn script_check_install_until_metro_owned(mock: &mut qaren::exec::MockRunner) {
    common::script_ios_app_verification(mock);
    common::script_ios_metro_spawn(mock);
    script_check_inventory(mock);
    mock.expect_run("simctl install", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
}

// A cold candidate's build, then its Metro wait, whose bind observation the caller scripts.
fn script_candidate_until_metro_owned(mock: &mut MockRunner, head: &str, status: &str) {
    script_non_dev_probe(mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(mock);
    common::script_finite_ios_build_only(mock, "expo run:ios");
    mock.expect_run("rev-parse HEAD", CmdOutput::success(head));
    mock.expect_run("--porcelain", CmdOutput::success(status));
    script_fingerprint_recheck(mock, "");
    script_check_install_until_metro_owned(mock);
}

fn script_check_install_and_launch(mock: &mut qaren::exec::MockRunner) {
    script_check_until_launch(mock);
    common::script_ios_launch(mock);
}

fn script_check_until_launch(mock: &mut qaren::exec::MockRunner) {
    script_check_install_until_metro_owned(mock);
    common::script_metro_bind_ready(mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_check_inventory(mock);
    common::script_devmenu_defaults(mock, CmdOutput::success(""));
}

fn script_check_build_with(
    mock: &mut qaren::exec::MockRunner,
    command: &str,
    prepublish: impl FnOnce(&mut qaren::exec::MockRunner),
) {
    common::script_finite_ios_build_only(mock, command);
    prepublish(mock);
    script_check_install_and_launch(mock);
}

fn script_provision(mock: &mut MockRunner) {
    common::script_ios_deps(mock);
    script_provision_after_deps(mock);
}

fn script_provision_after_deps(mock: &mut MockRunner) {
    script_provision_build(mock, "expo run:ios", "");
}

fn script_provision_build(mock: &mut MockRunner, command: &str, native_files: &str) {
    script_provision_candidate(mock, command, native_files, &"b".repeat(40), UNTRACKED_PLAN);
}

// A default iOS check's lookup of an installed build before reset or build; this one finds none.
fn script_non_dev_probe(mock: &mut MockRunner) {
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::failed(2, "No such file or directory"),
    );
}

fn script_provision_candidate(
    mock: &mut MockRunner,
    command: &str,
    native_files: &str,
    head: &str,
    status: &str,
) {
    script_non_dev_probe(mock);
    script_provision_candidate_after_probe(mock, command, native_files, head, status);
}

fn script_provision_after_probe(mock: &mut MockRunner) {
    script_provision_candidate_after_probe(
        mock,
        "expo run:ios",
        "",
        &"b".repeat(40),
        UNTRACKED_PLAN,
    );
}

fn script_provision_candidate_after_probe(
    mock: &mut MockRunner,
    command: &str,
    native_files: &str,
    head: &str,
    status: &str,
) {
    mock.expect_run("ls-files", CmdOutput::success(native_files));
    script_clean_build_plan(mock);
    script_check_build_with(mock, command, |m| {
        m.expect_run("rev-parse HEAD", CmdOutput::success(head));
        m.expect_run("--porcelain", CmdOutput::success(status));
        script_fingerprint_recheck(m, native_files)
    });
    script_ready_recheck(mock, native_files);
}

fn script_candidate_recheck(mock: &mut qaren::exec::MockRunner) {
    script_changed_candidate_recheck(mock, "");
}

// `changed` is the status of the files that changed since the checkout was recorded.
fn script_changed_candidate_recheck(mock: &mut qaren::exec::MockRunner, changed: &str) {
    mock.expect_run("rev-parse HEAD", CmdOutput::success(&"b".repeat(40)));
    let status = format!("{UNTRACKED_PLAN}{changed}");
    mock.expect_run("--porcelain", CmdOutput::success(&status));
}

fn script_fingerprint_recheck(mock: &mut qaren::exec::MockRunner, native_files: &str) {
    mock.expect_run("ls-files", CmdOutput::success(native_files));
    common::script_xcode(mock);
}

// A clean iOS build re-reads free disk after the build plan.
fn script_clean_build_plan(mock: &mut MockRunner) {
    common::script_xcode(mock);
    mock.expect_run("df", df_ok());
}

fn script_ready_recheck(mock: &mut MockRunner, native_files: &str) {
    script_ready_recheck_with(mock, native_files, common::script_xcode);
}

fn script_ready_recheck_with(
    mock: &mut MockRunner,
    native_files: &str,
    fingerprint: impl FnOnce(&mut qaren::exec::MockRunner),
) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n"))); // liveness probe
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n")); // port owner pgid
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run(
        "simctl spawn",
        CmdOutput::success("512\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
    );
    mock.expect_run("simctl spawn", CmdOutput::success(common::APP_RUNNING));
    mock.expect_run("ls-files", CmdOutput::success(native_files)); // fingerprint recheck
    fingerprint(mock);
}

// The app-root status the walk's worktree drift is measured against, before and after the core.
fn script_drift_status(mock: &mut MockRunner) {
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
}

fn script_core_identity(mock: &mut MockRunner) {
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:02:00 2026\n")); // core lstart
    mock.expect_run("ps", CmdOutput::success("node walk.js\n")); // core command
}

// Drift report (git head + status), then the Metro group teardown: alive, TERM, KILL, gone, port free.
fn script_teardown(mock: &mut MockRunner) {
    script_teardown_core(mock, CmdOutput::success("1 1 S\n6000 6000 S\n"), false);
}

fn hosts_absent() -> CmdOutput {
    CmdOutput::success("PID\tStatus\tLabel\n1\t0\tcom.apple.SpringBoard\n")
}

fn script_host_probe(mock: &mut MockRunner, udid: &str, output: CmdOutput) {
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Booted")),
    );
    mock.expect_run(&format!("simctl spawn {udid} launchctl list"), output);
}

fn script_teardown_core(mock: &mut MockRunner, inventory: CmdOutput, probe_dead_leader: bool) {
    script_teardown_core_host(
        mock,
        inventory,
        probe_dead_leader,
        UDID,
        Some(hosts_absent()),
    );
}

// After the core and Metro groups, observe both hosts on the exact leased simulator.
fn script_teardown_core_host(
    mock: &mut MockRunner,
    inventory: CmdOutput,
    probe_dead_leader: bool,
    udid: &str,
    runner_host: Option<CmdOutput>,
) {
    script_drift_status(mock);
    script_teardown_after_drift(mock, inventory, probe_dead_leader, udid, runner_host);
}

fn script_teardown_after_drift(
    mock: &mut MockRunner,
    inventory: CmdOutput,
    probe_dead_leader: bool,
    udid: &str,
    runner_host: Option<CmdOutput>,
) {
    script_teardown_with_status(
        mock,
        UNTRACKED_PLAN,
        inventory,
        probe_dead_leader,
        udid,
        runner_host,
    );
}

fn script_teardown_with_status(
    mock: &mut MockRunner,
    status: &str,
    inventory: CmdOutput,
    probe_dead_leader: bool,
    udid: &str,
    runner_host: Option<CmdOutput>,
) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(status));
    script_teardown_resources(mock, inventory, probe_dead_leader, udid, runner_host);
}

fn script_final_verification(mock: &mut MockRunner) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
}

fn script_teardown_resources(
    mock: &mut MockRunner,
    inventory: CmdOutput,
    probe_dead_leader: bool,
    udid: &str,
    runner_host: Option<CmdOutput>,
) {
    script_app_process_record(mock, udid);
    script_teardown_resources_unrecorded(mock, inventory, probe_dead_leader, udid, runner_host);
}

// A cancelled or pull-request walk records no app process, so its teardown starts with the core group.
fn script_teardown_resources_unrecorded(
    mock: &mut MockRunner,
    inventory: CmdOutput,
    probe_dead_leader: bool,
    udid: &str,
    runner_host: Option<CmdOutput>,
) {
    mock.expect_run("ps -A", inventory.clone());
    if probe_dead_leader {
        mock.expect_run("ps -p 9000", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", inventory);
    }
    script_metro_teardown(mock, udid, runner_host);
}

// An iOS walk reads the app's process before teardown for a later --continue-from; these walks leave none running.
fn script_app_process_record(mock: &mut MockRunner, udid: &str) {
    let simulator = udid.len() == 36 && udid.matches('-').count() == 4;
    if simulator {
        mock.expect_run(
            &format!("simctl spawn {udid} launchctl list"),
            hosts_absent(),
        );
    }
}

fn script_metro_teardown(mock: &mut MockRunner, udid: &str, runner_host: Option<CmdOutput>) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    if let Some(runner_host) = runner_host {
        script_host_probe(mock, udid, runner_host);
    }
}

fn envelope(seq: u64, kind: &str, payload: &str) -> String {
    format!(
        r#"{{"v":1,"runId":"{}","seq":{seq},"type":"{kind}","payload":{payload}}}"#,
        run_id()
    )
}

fn row(line: u64, kind: &str) -> String {
    format!(
        r#"{{"block":"plan","origin":"plan","line":{line},"attempt":1,"kind":"{kind}","resolvedBy":"exact","screenshot":"screenshots/{line:02}.png","t":{},"outcome":"pass"}}"#,
        line * 100
    )
}

// Streamed rows are value-free; only the result ledger carries the core's projected text.
fn projected(row: &str, text: &str) -> String {
    format!(
        "{},\"text\":{}}}",
        row.trim_end_matches('}'),
        serde_json::to_string(text).unwrap()
    )
}

fn pass_stdout() -> String {
    let rows = [row(1, "step"), row(2, "check")];
    let steps = [
        projected(&rows[0], "1. Tap \"Tasks\""),
        projected(&rows[1], "✓ \"Tasks\""),
    ];
    let ledger = format!(
        r#"{{"verdict":"PASS","path":"walk","blocks":[{{"key":"plan","outcome":"pass","source":"discovered"}}],"steps":[{}],"jev":{{"calls":0,"medianMs":0}},"llmTurns":0,"escapes":0,"recoveries":0}}"#,
        steps.join(",")
    );
    format!(
        "{}\n{}\n{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "row", &rows[0]),
        envelope(4, "row", &rows[1]),
        envelope(5, "result", &ledger)
    )
}

fn labels(mock: &MockRunner) -> Vec<String> {
    mock.calls.iter().map(|c| c.label.clone()).collect()
}

fn assert_subsequence(haystack: &[String], needles: &[&str]) {
    let mut at = 0;
    for needle in needles {
        match haystack[at..].iter().position(|l| l == needle) {
            Some(i) => at += i + 1,
            None => panic!("{needle} missing after position {at} in {haystack:?}"),
        }
    }
}

fn assert_direct_ios_launch(mock: &MockRunner) {
    let position = |label: &str| mock.calls.iter().position(|c| c.label == label).unwrap();
    assert!(position("ios-app-info") < position("simctl-install"));
    assert!(position("ios-app-platform") < position("simctl-install"));
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.args.iter().any(|a| a == "openurl")));
    let launch = mock
        .calls
        .iter()
        .find(|c| c.label == "simctl-launch")
        .unwrap();
    assert_eq!(
        launch.args,
        vec![
            "simctl",
            "launch",
            "--terminate-running-process",
            UDID,
            "com.rndevagent.testapp",
            "--initialUrl",
            "http://127.0.0.1:8791/?disableOnboarding=1"
        ]
    );
    assert_subsequence(
        &labels(mock),
        &[
            "expo-start",
            "simctl-install",
            "metro-status",
            "simctl-launch",
            "metro-status",
            "simctl-app-container",
            "simctl-launchctl",
            "core-walk",
        ],
    );
}

fn script_recipe_walk(mock: &mut MockRunner, repo: &Path, ledger: &str, exit: i32) {
    script_preflight(mock, repo);
    script_recipe_walk_after_preflight(mock, ledger, exit, UNTRACKED_PLAN);
}

fn script_recipe_walk_on_default_branch(
    mock: &mut MockRunner,
    repo: &Path,
    ledger: &str,
    exit: i32,
) {
    script_preflight_with_status(mock, repo, "simctl list devices -j", &booted_json(), "");
    mock.expect_run("lsof", free_port());
    script_recipe_walk_after_preflight(mock, ledger, exit, "");
    mock.expect_run(
        "refs/remotes/origin/HEAD",
        CmdOutput::success(&format!("{}\n", "b".repeat(40))),
    );
}

fn script_recipe_walk_after_preflight(
    mock: &mut MockRunner,
    ledger: &str,
    exit: i32,
    status: &str,
) {
    common::script_ios_deps(mock);
    script_provision_candidate(mock, "expo run:ios", "", &"b".repeat(40), status);
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", ledger)),
        Some(exit),
    );
    script_core_identity(mock);
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
    script_teardown_with_status(
        mock,
        status,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(hosts_absent()),
    );
}

fn run_saved_plan_on_default_branch(
    failure: &str,
) -> (qaren::receipt::Receipt, String, &'static str) {
    let (repo, app) = app_repo();
    let book = app.join(".qaren/plans");
    std::fs::create_dir_all(&book).unwrap();
    let plan = "1. Tap \"Tasks\"\n✓ \"Tasks\"\n";
    let saved = book.join("tasks.md");
    std::fs::write(&saved, plan).unwrap();
    let mut mock = MockRunner::new();
    let ledger = format!(
        r#"{{"verdict":"FAIL","path":"walk","blocks":[{{"key":"plan","outcome":"fail","source":"discovered"}}],"steps":[],"jev":{{"calls":0,"medianMs":0}},"llmTurns":0,"escapes":0,"recoveries":0,"failure":{failure}}}"#
    );
    script_recipe_walk_on_default_branch(&mut mock, &repo, &ledger, 1);
    let mut req = request(&repo, &app, 30);
    req.plan_file = saved.clone();

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    (receipt, std::fs::read_to_string(&saved).unwrap(), plan)
}

#[test]
fn a_saved_plan_whose_step_fails_on_the_default_branch_is_flagged_for_that_platform() {
    let (receipt, saved, plan) =
        run_saved_plan_on_default_branch(r#"{"step":2,"seen":"no Tasks","kind":"step"}"#);

    assert_eq!(
        receipt.recipe.map(|recipe| recipe.outcome),
        Some(qaren::recipes::Outcome::Flagged)
    );
    assert_eq!(saved, format!("<!-- qaren:broken ios -->\n{plan}"));
}

#[test]
fn a_saved_plan_that_fails_without_a_step_failure_on_the_default_branch_is_left_unmarked() {
    let (receipt, saved, plan) = run_saved_plan_on_default_branch(
        r#"{"step":1,"seen":"JEV_UNAVAILABLE: the judgment service is unavailable"}"#,
    );

    assert_eq!(
        receipt.recipe,
        Some(qaren::recipes::RecipeOutcome {
            outcome: qaren::recipes::Outcome::NotMarked,
            path: None,
            reason: Some("not a definite step failure".into()),
        })
    );
    assert_eq!(saved, plan);
}

#[test]
fn a_flagged_saved_plan_that_passes_on_the_default_branch_is_cleared_not_resaved() {
    let (repo, app) = app_repo();
    let book = app.join(".qaren/plans");
    std::fs::create_dir_all(&book).unwrap();
    let plan = "## QA\n\n### plan\n1. Tap \"Tasks\"\n";
    let saved = book.join("tasks.md");
    let flagged = format!("<!-- qaren:broken ios -->\n{plan}");
    std::fs::write(&saved, &flagged).unwrap();
    std::fs::write(app.join("plan.md"), &flagged).unwrap();
    let mut mock = MockRunner::new();
    let ledger = r###"{"verdict":"PASS","path":"walk","blocks":[{"key":"plan","outcome":"pass","source":"discovered"}],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,"recipe":{"slug":"plan","markdown":"## QA\n\n### plan\n1. Tap \"Tasks\"\n"}}"###;
    script_recipe_walk_on_default_branch(&mut mock, &repo, ledger, 0);
    let mut req = request(&repo, &app, 30);
    req.plan_file = saved.clone();

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.recipe.map(|recipe| recipe.outcome),
        Some(qaren::recipes::Outcome::Cleared)
    );
    assert_eq!(std::fs::read_to_string(&saved).unwrap(), plan);
    assert!(!book.join("plan.md").exists());
}

#[test]
fn a_fully_passing_draft_is_saved_into_the_plan_book_and_kept_out_of_run_evidence() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    let ledger = r###"{"verdict":"PASS","path":"walk","blocks":[{"key":"plan","outcome":"pass","source":"discovered"}],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,"recipe":{"slug":"plan","markdown":"## QA\n\n### plan\n1. Tap \"Tasks\"\n"}}"###;
    script_recipe_walk(&mut mock, &repo, ledger, 0);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let saved = app.canonicalize().unwrap().join(".qaren/plans/plan.md");
    assert_eq!(
        receipt.recipe,
        Some(qaren::recipes::RecipeOutcome {
            outcome: qaren::recipes::Outcome::Saved,
            path: Some(saved.clone()),
            reason: None,
        })
    );
    assert_eq!(
        std::fs::read_to_string(&saved).unwrap(),
        "## QA\n\n### plan\n1. Tap \"Tasks\"\n"
    );
    let evidence = std::fs::read_to_string(&receipt.artifacts["ledger"]).unwrap();
    assert!(!evidence.contains("recipe"), "{evidence}");
}

#[test]
fn a_saved_plan_that_fails_on_local_changes_is_left_unmarked() {
    let (repo, app) = app_repo();
    let book = app.join(".qaren/plans");
    std::fs::create_dir_all(&book).unwrap();
    let plan = "1. Tap \"Tasks\"\n✓ \"Tasks\"\n";
    std::fs::write(book.join("tasks.md"), plan).unwrap();
    let mut mock = MockRunner::new();
    let ledger = r#"{"verdict":"FAIL","path":"walk","blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,"failure":{"step":2,"seen":"no Tasks"}}"#;
    script_recipe_walk(&mut mock, &repo, ledger, 1);
    let mut req = request(&repo, &app, 30);
    req.plan_file = book.join("tasks.md");

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.recipe,
        Some(qaren::recipes::RecipeOutcome {
            outcome: qaren::recipes::Outcome::NotMarked,
            path: None,
            reason: Some("local changes".into()),
        })
    );
    assert_eq!(
        std::fs::read_to_string(book.join("tasks.md")).unwrap(),
        plan
    );
}

#[test]
fn the_receipt_names_written_blocks_and_paths_the_walk_changed_outside_them() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    mock.expect_run(
        "(exclude).qaren/actions",
        CmdOutput::success(" M test-app/dirty.ts\0"),
    );
    let ledger = r#"{"verdict":"PASS","path":"replay","blocks":[{"key":"plan","outcome":"pass","source":"replayed"},{"key":"pin","outcome":"pass","source":"replayed","saved":false,"unsavable":"line 4: fills a private input"}],"blocksWritten":["plan"],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0}"#;
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", ledger)),
        Some(0),
    );
    script_core_identity(&mut mock);
    mock.expect_run(
        "(exclude).qaren/actions",
        CmdOutput::success(" M test-app/dirty.ts\0?? test-app/src/new.ts\0"),
    );
    script_final_verification(&mut mock);
    mock.expect_run(
        "--git-common-dir",
        CmdOutput::failed(128, "not a git checkout"),
    );
    script_teardown_resources(
        &mut mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(hosts_absent()),
    );

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.blocks_written, vec!["plan".to_string()]);
    assert_eq!(
        receipt.blocks_not_saved,
        vec![qaren::receipt::BlockNotSaved {
            block: "pin".to_string(),
            reason: "line 4: fills a private input".to_string(),
        }]
    );
    assert_eq!(
        receipt.worktree_drift,
        vec!["test-app/src/new.ts".to_string()]
    );
    assert_eq!(receipt.ledger.as_ref().unwrap().path, "replay");
    assert_eq!(
        serde_json::to_value(&receipt).unwrap()["ledger"]["blocks"],
        serde_json::json!({
            "replayed": 2, "patched": 0, "discovered": 0,
        })
    );
    let status = mock
        .calls
        .iter()
        .find(|c| c.rendered().contains("(exclude).qaren/actions"))
        .unwrap();
    assert!(status
        .rendered()
        .contains(&app.canonicalize().unwrap().to_string_lossy().into_owned()));
}

#[test]
fn checks_started_three_milliseconds_apart_claim_separate_runs() {
    let (first_repo, first_app) = app_repo();
    let runs_root = first_repo.join("runs");
    let fixtures = [(first_repo, first_app), app_repo()];
    let mut receipts = Vec::new();
    for (index, (repo, app)) in (0..).zip(&fixtures) {
        let mut req = request(repo, app, 30);
        req.runs_root = runs_root.clone();
        let mut mock = MockRunner::new();
        mock.sleep(std::time::Duration::from_millis(index * 3));
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let expected_id = if index == 0 {
            run_id()
        } else {
            format!("{}-000001", run_id())
        };
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &pass_stdout().replace(&run_id(), &expected_id),
            Some(0),
        );
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        receipts.push(receipt);
    }
    assert_ne!(receipts[0].run_id, receipts[1].run_id);
    for receipt in receipts {
        let record = RunRecord::load(&runs_root, &receipt.run_id).unwrap();
        assert_eq!(record.phase, Phase::Cleaned);
        assert_eq!(record.terminal.unwrap().verdict, "PASS");
        assert!(Path::new(&receipt.artifacts["report"]).is_file());
        let mut reader = qaren::exec::MockRunner::new();
        let status = qaren::commands::status::status(&mut reader, &runs_root, &receipt.run_id);
        assert_eq!(status.result, ReceiptResult::Cleaned);
        let cleanup = qaren::commands::cleanup::cleanup(&mut reader, &runs_root, &receipt.run_id);
        assert_eq!(
            cleanup.result,
            ReceiptResult::Cleaned,
            "{:?}",
            cleanup.failure
        );
    }
}

#[test]
fn simultaneous_checks_on_distinct_devices_do_not_collide_at_the_same_millisecond() {
    let root = common::temp_repo();
    let occupied = root.join("runs").join(run_id());
    std::fs::create_dir_all(&occupied).unwrap();
    std::fs::write(occupied.join("canary"), "foreign evidence").unwrap();
    let occupied_file = root.join("runs").join(format!("{}-000001", run_id()));
    std::fs::write(&occupied_file, "foreign occupant").unwrap();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    let mut workers = Vec::new();
    for index in 0..8 {
        let (repo, app) = app_repo();
        let udid = format!("{index:08}-51DA-4C4F-ACA1-39881C916FDD");
        let mut req = request(&repo, &app, 30);
        req.runs_root = root.join("runs");
        req.lock_root = root.join("locks");
        req.device = Some(udid.clone());
        let mut mock = MockRunner::new();
        script_preflight_inventory(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &booted_json().replace(UDID, &udid),
        );
        mock.expect_run(
            "pnpm install --frozen-lockfile",
            CmdOutput::failed(1, "fixture stop"),
        );
        let barrier = barrier.clone();
        workers.push(std::thread::spawn(move || {
            let _repo = repo;
            barrier.wait();
            let receipt = run(&mut mock, &req);
            assert_eq!(
                receipt.failure.as_ref().unwrap().code,
                FailureCode::DepsInstallFailed
            );
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert_eq!(mock.remaining(), 0);
            RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
            receipt.run_id
        }));
    }
    let ids: std::collections::BTreeSet<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(ids.len(), 8);
    assert_eq!(
        std::fs::read_to_string(occupied.join("canary")).unwrap(),
        "foreign evidence"
    );
    assert_eq!(
        std::fs::read_to_string(occupied_file).unwrap(),
        "foreign occupant"
    );
}

#[test]
fn check_ignores_new_watchman_cookies_but_rejects_other_changes_after_the_walk() {
    for (entry, expected) in [
        ("?? .watchman-cookie-host-123-4\0", ReceiptResult::Pass),
        ("?? stray.txt\0", ReceiptResult::Fail),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        mock.expect_run("(exclude).qaren/actions", CmdOutput::success(entry));
        script_teardown_with_status(
            &mut mock,
            &format!("{UNTRACKED_PLAN}{entry}"),
            CmdOutput::success("1 1 S\n6000 6000 S\n"),
            false,
            UDID,
            Some(hosts_absent()),
        );

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(receipt.result, expected, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        if expected == ReceiptResult::Pass {
            assert_eq!(receipt.outcomes["candidate_drift"], "none");
            assert!(receipt.worktree_drift.is_empty());
        } else {
            assert_eq!(receipt.failure.unwrap().code, FailureCode::CandidateDrifted);
            assert_eq!(receipt.worktree_drift, vec!["stray.txt"]);
        }
    }
}

#[test]
fn an_unreadable_candidate_after_the_walk_is_a_verify_refusal_whatever_the_walk_said() {
    const CANARY: &str = "synthetic-private-canary";
    let admission = serde_json::json!({
        "verdict":"REFUSED","code":"CDP_NOT_CONNECTED","message":"admission refused",
        "admission":{
            "attempt":2,"lastStarted":"attach","lastCompleted":"retry_wait",
            "inner":"no_dev_target_unknown","relaunches":0,"relaunchFailed":false,
            "liveness":"not_probed","elapsedMs":120000,"remainingMs":1080000,
            "budgetMs":1200000,"attachBudgetMs":120000,"walkBudgetMs":1200000,
            "targetsTotal":1,"devTrue":0,"devFalse":0,"devUndefined":0,"devUnknown":1
        }
    });
    let cancelled =
        serde_json::json!({"verdict":"REFUSED","code":"RUN_CANCELLED","message":"cancelled"});
    let fail = serde_json::json!({
        "verdict":"FAIL", "path":"walk",
        "blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],
        "steps":[
            {"origin":"plan","block":"plan","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":100,"outcome":"pass","text":"Tap Tasks"},
            {"origin":"plan","block":"plan","line":2,"attempt":1,"kind":"check","resolvedBy":"exact","t":200,"outcome":"fail","text":"Tasks"}
        ],
        "jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,
        "failure":{"step":2,"seen":"no Tasks","kind":"step","screenshot":"screenshots/failed-tasks.png"}
    });
    for (label, stdout, exit) in [
        ("pass", pass_stdout(), Some(0)),
        (
            "fail",
            envelope(2, "admitted", "{}") + "\n" + &envelope(3, "result", &fail.to_string()) + "\n",
            Some(1),
        ),
        (
            "admission",
            envelope(2, "result", &admission.to_string()) + "\n",
            Some(4),
        ),
        (
            "cancelled",
            envelope(2, "result", &cancelled.to_string()) + "\n",
            Some(4),
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &stdout, exit);
        script_core_identity(&mut mock);
        script_drift_status(&mut mock);
        mock.expect_run(
            "git",
            CmdOutput::failed(
                128,
                &format!("fatal: not a git repository: /Volumes/{CANARY}/app"),
            ),
        );
        script_teardown_resources(
            &mut mock,
            CmdOutput::success("1 1 S\n6000 6000 S\n"),
            false,
            UDID,
            Some(hosts_absent()),
        );
        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
            std::ffi::OsString::from("QAREN_INPUT_VOLUME"),
            std::ffi::OsString::from(CANARY),
        )]));
        let req = request(&repo, &app, 30);
        let receipt = qaren::redact::with_input_scope(inputs, || run(&mut mock, &req));

        assert_eq!(mock.remaining(), 0, "{label}");
        assert_eq!(receipt.result, ReceiptResult::Refused, "{label}");
        let failure = receipt.failure.as_ref().unwrap();
        let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        let terminal = record.terminal.as_ref().unwrap();
        assert!(!terminal.final_verification.matched, "{label}");
        assert_eq!(
            terminal.final_verification.classification,
            Some(qaren::candidate::VerificationClass::Unreadable),
            "{label}"
        );
        if label == "cancelled" {
            assert_eq!(failure.code, FailureCode::RunCancelled);
            assert!(terminal.cancelled);
            assert!(receipt.outcomes["candidate_drift"].contains("git rev-parse HEAD failed"));
        } else {
            assert_eq!(failure.code, FailureCode::CandidateUnavailable, "{label}");
            assert_eq!(failure.phase, "verify", "{label}");
            let unreadable = "the candidate could not be read (git reports not a repository, or the path is missing); nothing is known to have changed";
            // Both walks passed authored steps; the replaced app failure cannot supply a line.
            assert_eq!(
                failure.detail.as_str(),
                if label == "pass" {
                    format!("{unreadable}. Before this refusal the walk passed 2 steps, the last at line 2; the app may no longer be in the state the plan started from.")
                } else if label == "fail" {
                    format!("{unreadable}. Before this refusal the walk passed 1 step, the last at line 1; the app may no longer be in the state the plan started from.")
                } else {
                    unreadable.to_string()
                },
                "{label}"
            );
            // The walk itself refused no line, so the progress names none.
            let progress = serde_json::to_value(failure).unwrap()["progress"].clone();
            if matches!(label, "pass" | "fail") {
                assert_eq!(progress["steps_passed"], if label == "pass" { 2 } else { 1 });
                assert!(progress.get("refused_line").is_none(), "{progress}");
                assert_eq!(progress["refused_line_sent"], false);
            } else {
                assert!(progress.is_null(), "{label}: {progress}");
            }
            assert_eq!(
                failure.next_action.as_str(),
                "check that the candidate's volume or path is available again, then re-run; QaReN does not recreate or move the candidate"
            );
            assert!(failure.recovery.is_none(), "{label}: no admission overlay");
            assert_eq!(receipt.ledger.as_ref().unwrap().verdict, "REFUSED");
            assert_eq!(terminal.verdict, "REFUSED");
            assert!(!terminal.cancelled);
            let durable: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&receipt.artifacts["ledger"]).unwrap())
                    .unwrap();
            assert_eq!(durable["verdict"], "REFUSED");
            assert!(durable.get("failure").is_none());
            assert!(receipt.ledger.as_ref().unwrap().failed_step.is_none());
            assert_eq!(serde_json::to_value(record.failure.as_ref().unwrap()).unwrap(), serde_json::to_value(failure).unwrap());
            let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
            assert!(report.contains("CANDIDATE_UNAVAILABLE"));
            assert!(!report.contains("failed-tasks.png") && !report.contains("Step 2:"), "{report}");
            if let Some(progress) = &failure.progress {
                assert_eq!(report.matches(&progress.sentence()).count(), 1, "{report}");
            }
            if matches!(label, "pass" | "fail") {
                assert_eq!(durable["steps"].as_array().unwrap().len(), 2, "rows kept");
            }
            assert_eq!(
                receipt.outcomes["candidate_unavailable"],
                "git rev-parse HEAD failed: [private output withheld]"
            );
            assert!(!receipt.outcomes.contains_key("candidate_drift"));
        }
        assert_eq!(receipt.cleanup["metro"], "removed", "{label}");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{label}");
        assert_eq!(record.phase, Phase::Cleaned);
        assert!(record.resources.lease.is_none());
        let persisted =
            std::fs::read_to_string(repo.join("runs").join(run_id()).join("run.json")).unwrap();
        let persisted_json: serde_json::Value = serde_json::from_str(&persisted).unwrap();
        assert_eq!(
            persisted_json["terminal"]["finalVerification"]["classification"], "unreadable",
            "{label}"
        );
        for text in [
            serde_json::to_string(&receipt).unwrap(),
            persisted,
            std::fs::read_to_string(&receipt.artifacts["ledger"]).unwrap(),
        ] {
            assert!(!text.contains(CANARY), "{label}: private value leaked");
        }
    }
}

// U3/U4 through a run: the default expo run:ios build compiles arm64 only on Apple silicon
// and finds the job-capping xcodebuild first on its PATH; the mock never runs the wrapper,
// so the receipt reports the cap as missing, and the wrapper leaves with the build.
#[test]
fn default_ios_build_narrows_to_arm64_and_routes_xcodebuild_through_the_job_cap() {
    use std::os::unix::fs::PermissionsExt;
    let (repo, app) = app_repo();
    let config = app.join(".qaren/config.yaml");
    let yaml = std::fs::read_to_string(&config).unwrap();
    std::fs::write(&config, format!("{yaml}build:\n  jobs: 3\n")).unwrap();
    let bin = repo.join("xcode-bin");
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(bin.join("xcodebuild"), "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(
        bin.join("xcodebuild"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let mut mock = MockRunner::new();
    mock.environment
        .insert("PATH".into(), bin.to_string_lossy().into_owned());
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    mock.expect_run("hw.optional.arm64", CmdOutput::success("1\n"));
    script_check_build_with(&mut mock, "expo run:ios", |m| {
        m.expect_run("rev-parse HEAD", CmdOutput::success(&"b".repeat(40)));
        m.expect_run("--porcelain", CmdOutput::success(UNTRACKED_PLAN));
        script_fingerprint_recheck(m, "")
    });
    script_ready_recheck(&mut mock, "");
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let build = mock
        .calls
        .iter()
        .find(|c| c.label == "expo-run-ios")
        .unwrap();
    assert!(build
        .env
        .contains(&("EXCLUDED_ARCHS".to_string(), "x86_64".to_string())));
    let wrapper_dir = repo
        .join("runs")
        .join(run_id())
        .join("ios-build")
        .join(qaren::adapters::ios::JOBS_WRAPPER_DIR);
    assert!(build.env.contains(&(
        "PATH".to_string(),
        format!("{}:{}", wrapper_dir.display(), bin.display())
    )));
    assert!(!wrapper_dir.exists());
    assert_eq!(
        receipt.outcomes["build_policy:expo-run-ios"],
        "priority nice 10; jobs uncapped (the xcodebuild wrapper did not run); arch arm64"
    );
}

#[test]
fn check_runs_the_phases_in_order_and_ends_pass_with_a_report() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert_direct_ios_launch(&mock);
    assert_eq!(receipt.verb, "check");
    let build = mock
        .calls
        .iter()
        .find(|c| c.label == "expo-run-ios")
        .unwrap();
    assert_eq!(build.program, "/bin/bash");
    assert_eq!(
        build.timeout_seconds,
        (qaren::scenario::Deadlines::default().build_seconds * 3).min(7200)
    );
    assert_finite_build_priority(build, 10);
    assert!(build.env.contains(&("BASH_ENV".into(), "/dev/null".into())));
    assert!(build.env.contains(&("TYPESAFE_API_KEY".into(), "".into())));
    assert_eq!(receipt.run_id, run_id());
    assert!(!labels(&mock).iter().any(|l| matches!(
        l.as_str(),
        "fresh-install-admission" | "simctl-listapps" | "simctl-uninstall" | "simctl-bootstatus"
    )));
    assert_subsequence(
        &labels(&mock),
        &[
            "node-version",
            "plan-preflight",
            "simctl-list",
            "git-toplevel",
            "which",
            "df",
            "ps-lstart",
            "lsof-port",
            "pnpm-install",
            "expo-ios-build-help",
            "git-ls-files",
            "expo-run-ios",
            "metro-status",
            "core-walk",
            "kill-group",
        ],
    );
    let ledger = receipt.ledger.as_ref().unwrap();
    assert_eq!(ledger.verdict, "PASS");
    assert_eq!(ledger.steps, 2);
    assert_eq!(ledger.jev_calls, 0);
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(
        receipt.cleanup.get("core").map(String::as_str),
        Some("absent")
    );
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert_eq!(receipt.cleanup["simulator_log"], "kept");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(receipt.outcomes["candidate_drift"], "none");
    assert!(!receipt.outcomes.contains_key("pnpm-group-probe_attempt_1"));

    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    assert!(report.starts_with("# QaReN check: PASS"));
    assert!(!report.contains("Tested the installed app"), "{report}");
    assert!(!report.contains("Started on the installed app"), "{report}");
    assert!(
        report.contains("- ✓ line 1: 1. Tap \"Tasks\"\n"),
        "{report}"
    );
    assert!(report.contains("- ✓ line 2: ✓ \"Tasks\"\n"), "{report}");
    assert!(
        report.contains("  ![line 1](screenshots/01.png)\n"),
        "{report}"
    );
    assert!(report.contains("jev.calls 0"));

    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    let evidence = record.resources.core_cleanup.as_ref().unwrap();
    assert_eq!(evidence.run_id, run_id());
    assert_eq!(evidence.pgid, 9000);
    assert_eq!(
        evidence.outcome,
        qaren::runrecord::GroupCleanupResult::Absent
    );
    assert_eq!(
        serde_json::to_value(&receipt.core_cleanup).unwrap(),
        serde_json::to_value(evidence).unwrap()
    );
    assert!(record.resources.core.is_none());
    assert!(record.resources.device_borrowed);
    assert!(
        record.resources.lease.is_none(),
        "the lease is released after teardown"
    );
    assert!(record.resources.metro.is_none());
    assert_eq!(record.resources.ios_simulator.as_ref().unwrap().udid, UDID);
    assert!(!repo
        .join(".locks")
        .join(qaren::lease::lock_name(Platform::Ios, UDID))
        .exists());

    // The child ran in the app root with the lease in its environment; the Metro port travels in the request line.
    let core = mock.calls.iter().find(|c| c.label == "core-walk").unwrap();
    assert_eq!(core.cwd.as_deref(), Some(app.as_path()));
    assert!(core.env.iter().any(|(k, _)| k == "QAREN_DEVICE_LEASE"));
    let request_line: serde_json::Value =
        serde_json::from_str(mock.piped_stdin_text(1).trim()).unwrap();
    assert_eq!(request_line["payload"]["target"]["metroPort"], 8791);
    assert_eq!(request_line["payload"]["appId"], "com.rndevagent.testapp");
    assert_eq!(request_line["payload"]["target"]["deviceId"], UDID);
    assert_eq!(
        request_line["payload"]["target"]["deviceName"],
        "qa-company-app"
    );
    assert!(request_line["payload"]["target"]
        .get("androidLaunchUrl")
        .is_none());
    let bundle_requests = &request_line["payload"]["target"]["metroBundleRequests"];
    assert_eq!(bundle_requests["atLaunch"], 0, "{bundle_requests}");
    assert!(bundle_requests["path"]
        .as_str()
        .unwrap()
        .ends_with("/logs/metro.bundle-requests"));
    assert!(bundle_requests["outcomesPath"]
        .as_str()
        .unwrap()
        .ends_with("/logs/metro.bundle-outcomes"));
    assert_eq!(bundle_requests["completedAtLaunch"], 0, "{bundle_requests}");
    assert_eq!(bundle_requests["failedAtLaunch"], 0, "{bundle_requests}");
    assert_eq!(
        request_line["payload"]["target"]["manifestWarm"],
        serde_json::json!({ "ms": 0, "attempts": 2 })
    );
    // Without an explicit lane opt-in the booted simulator's settings are never read or written.
    assert!(request_line["payload"]["target"].get("warmLane").is_none());
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.label.starts_with("simctl-lane")));
    assert!(receipt.lane.is_none());
    assert_eq!(
        request_line["payload"]["preflightCalls"],
        probe_json()["callDetails"]
    );
    assert_eq!(receipt.preflight_jev.as_ref().unwrap().calls, 1);
    for call in &mock.calls {
        assert!(!call.rendered().contains(TEST_KEY));
        assert!(!serde_json::to_string(call).unwrap().contains(TEST_KEY));
    }
    assert!(!mock.piped_stdin_text(1).contains(TEST_KEY));
    assert!(!receipt.to_json().contains(TEST_KEY));
    assert_eq!(
        request_line["payload"]["plan"],
        "1. Tap \"Tasks\"\n✓ \"Tasks\"\n"
    );
}

#[test]
fn a_deadline_overrun_fails_naming_the_walk_phase_and_still_tears_down() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    let one_row = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "row", &row(1, "step"))
    );
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &one_row, None);
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let (receipt, events) = run_with_events(&mut mock, &request(&repo, &app, 5));

    assert_eq!(receipt.result, ReceiptResult::Fail);
    let trail = stage_trail(&events);
    assert_eq!(
        trail[trail.len() - 4..],
        [
            "steps running",
            "steps failed WALK_DEADLINE_EXCEEDED",
            "cleanup running",
            "cleanup passed",
        ],
        "{trail:?}"
    );
    let end = &events.last().unwrap()["payload"];
    assert_eq!(end["failureCode"], "WALK_DEADLINE_EXCEEDED");
    assert_eq!(end["cleanup"]["device_lease"], "removed");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::WalkDeadlineExceeded);
    assert_eq!(failure.phase, "walk");
    assert!(failure.detail.contains("no ledger row within 5s"));
    assert!(
        failure.detail.contains("after line 1"),
        "{}",
        failure.detail
    );
    assert_eq!(mock.remaining(), 0);
    assert!(*mock.piped_killed[1].lock().unwrap());
    assert_eq!(receipt.ledger.as_ref().unwrap().failed_step, Some(1));
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.resources.lease.is_none());
}

#[test]
fn a_cancelled_walk_is_a_refusal_that_still_tears_down_and_releases_the_lease() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    let evidence = serde_json::json!({"subreason":"selection_unverified","heldPress":"not_tried_unsafe","outsideTargetChange":false,"captures":2});
    let result =
        serde_json::json!({"verdict":"REFUSED","code":"RUN_CANCELLED","pressEvidence":evidence});
    let one_row = format!(
        "{}\n{}\n",
        envelope(2, "row", &row(1, "step")),
        envelope(3, "result", &result.to_string())
    );
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &one_row, None);
    script_core_identity(&mut mock);
    script_teardown_resources_unrecorded(
        &mut mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(hosts_absent()),
    );
    mock.cancel_after = Some(("-p 9000".into(), "received SIGTERM".into()));

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::RunCancelled);
    assert_eq!(failure.phase, "walk");
    assert_eq!(failure.next_action.as_str(), "rerun_when_ready");
    assert!(failure.recovery.is_some());
    let durable: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&receipt.artifacts["ledger"]).unwrap()).unwrap();
    assert_eq!(durable["pressEvidence"], evidence);
    assert!(
        failure.detail.contains("received SIGTERM"),
        "{}",
        failure.detail
    );
    assert!(
        *mock.piped_terminated[1].lock().unwrap(),
        "the core gets SIGTERM first so it can close its device session"
    );
    assert!(*mock.piped_killed[1].lock().unwrap());
    assert_eq!(receipt.ledger.as_ref().unwrap().verdict, "REFUSED");
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.resources.lease.is_none());
    // Cancellation cuts the final git reads short; the cancellation, not unavailability, stays the cause.
    let terminal = record.terminal.as_ref().unwrap();
    assert!(terminal.cancelled);
    assert_eq!(
        terminal.final_verification.classification,
        Some(qaren::candidate::VerificationClass::Unreadable)
    );
}

fn script_cancelled_walk(mock: &mut MockRunner, repo: &Path, runner_host: CmdOutput) {
    script_preflight(mock, repo);
    script_provision(mock);
    let one_row = format!("{}\n", envelope(2, "row", &row(1, "step")));
    script_drift_status(mock);
    script_host_probe(mock, UDID, runner_host.clone());
    mock.expect_spawn_piped("walk.js", 9000, &one_row, None);
    script_core_identity(mock);
    script_teardown_resources_unrecorded(
        mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(runner_host),
    );
    mock.cancel_after = Some(("-p 9000".into(), "received SIGKILL of the caller".into()));
}

#[test]
fn absent_runner_hosts_release_the_lease_without_termination() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_cancelled_walk(&mut mock, &repo, hosts_absent());

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.cleanup["runner_host"], "absent");
    assert!(!receipt.outcomes.contains_key("runner_host_probe"));
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.args.iter().any(|a| a == "terminate")));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn an_unknown_runner_host_inventory_keeps_the_lease_for_cleanup() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_cancelled_walk(
        &mut mock,
        &repo,
        CmdOutput::failed(1, "CoreSimulatorService connection interrupted"),
    );
    for _ in 0..2 {
        script_host_probe(
            &mut mock,
            UDID,
            CmdOutput::failed(1, "CoreSimulatorService connection interrupted"),
        );
    }

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.outcomes["runner_host_probe"], "unknown");
    assert!(receipt.cleanup["runner_host"].starts_with("unresolved"));
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved"));
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert!(
        record.resources.lease.is_some(),
        "the lease waits for qaren cleanup"
    );
}

fn host_present() -> CmdOutput {
    CmdOutput::success(
        "PID Status Label\n42 0 UIKitApplication:dev.lykhoyda.rndevagent.fastrunner[abc][rb-legacy]\n",
    )
}

// The host was absent when the core started, so the one that survives a cancelled walk is the run's.
#[test]
fn a_cancelled_walk_waits_for_its_runner_host_without_terminating_it() {
    for (after, reads, runner_host, lease) in [
        (hosts_absent(), 1, "absent", "removed"),
        (host_present(), 3, "unresolved", "unresolved"),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let one_row = format!("{}\n", envelope(2, "row", &row(1, "step")));
        mock.expect_spawn_piped("walk.js", 9000, &one_row, None);
        script_core_identity(&mut mock);
        script_teardown_resources_unrecorded(
            &mut mock,
            CmdOutput::success("1 1 S\n6000 6000 S\n"),
            false,
            UDID,
            Some(host_present()),
        );
        for _ in 0..reads {
            script_host_probe(&mut mock, UDID, after.clone());
        }
        mock.cancel_after = Some(("-p 9000".into(), "received SIGTERM".into()));

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::RunCancelled
        );
        assert!(receipt.cleanup["runner_host"].starts_with(runner_host));
        assert!(receipt.cleanup["device_lease"].starts_with(lease));
        assert!(mock
            .calls
            .iter()
            .all(|spec| spec.label != "simctl-terminate"));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn present_shared_runner_hosts_are_not_terminated_by_check_or_cleanup() {
    for bundle in [
        "dev.lykhoyda.rndevagent.fastrunner",
        "dev.lykhoyda.rndevagent.fastrunner.uitests.xctrunner",
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        let present = CmdOutput::success(&format!(
            "PID Status Label\n42 0 UIKitApplication:{bundle}[abc][rb-legacy]\n"
        ));
        script_cancelled_walk(&mut mock, &repo, present.clone());
        let req = request(&repo, &app, 30);
        let receipt = run(&mut mock, &req);
        assert!(receipt.cleanup["runner_host"].starts_with("unresolved"));
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved"));
        assert!(!mock
            .calls
            .iter()
            .any(|c| c.args.iter().any(|a| a == "terminate")));
        assert_eq!(mock.remaining(), 0);
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        let owner_pid = record.prepare.as_ref().unwrap().pid;
        let lease = record.resources.lease.unwrap();
        let mut cleanup = MockRunner::new();
        cleanup.expect_run(
            &format!("ps -p {owner_pid} -o lstart="),
            CmdOutput::success(""),
        );
        script_host_probe(&mut cleanup, UDID, present);
        let receipt = qaren::commands::cleanup::cleanup(&mut cleanup, &req.runs_root, &run_id());
        assert!(receipt.cleanup["runner_host"].starts_with("unresolved"));
        assert!(lease.lock_dir.exists());
        assert!(cleanup
            .calls
            .iter()
            .all(|c| c.program != "/bin/kill" && !c.args.iter().any(|a| a == "terminate")));
        cleanup.expect_run(
            &format!("ps -p {owner_pid} -o lstart="),
            CmdOutput::success(""),
        );
        script_host_probe(&mut cleanup, UDID, hosts_absent());
        let receipt = qaren::commands::cleanup::cleanup(&mut cleanup, &req.runs_root, &run_id());
        assert_eq!(receipt.cleanup["runner_host"], "absent");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert!(!lease.lock_dir.exists());
        assert_eq!(cleanup.remaining(), 0);
    }
}

#[test]
fn reclaiming_a_run_that_reached_the_walk_requires_scoped_host_absence() {
    let (repo, app) = app_repo();
    let held = plant_holder(&repo, |r| {
        r.resources.ios_simulator = Some(qaren::runrecord::IosSimResource {
            udid: UDID.into(),
            name: "qaren-check".into(),
            device_type: "iPhone 17".into(),
            runtime: "iOS 26.5".into(),
            ..Default::default()
        });
        r.resources.core_cleanup = Some(qaren::runrecord::CoreCleanupEvidence {
            run_id: "check-earlier".into(),
            pgid: 9000,
            at: "2026-08-12T16:05:00Z".into(),
            outcome: qaren::runrecord::GroupCleanupResult::Absent,
        });
    });
    let mut mock = MockRunner::new();
    script_preflight_until_lease(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(""));
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_run("lsof", free_port());
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    script_unknown_admission(&mut mock);
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.outcomes["recovered_run"], "check-earlier");
    assert_eq!(mock.remaining(), 0);
    assert!(!held.lock_dir.exists());
}

#[test]
fn a_cancel_during_the_build_stops_it_with_proof_and_releases_both_locks() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut mock);
    mock.expect_spawn_piped("expo run:ios", 5000, "", None);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5000 5000 S\n"));
    mock.expect_run("ps -p 5000 -o lstart=", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 5000 -o stat=", CmdOutput::success("S"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -KILL -- -5000", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.cancel_after = Some(("-p 5000".into(), "received SIGINT".into()));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::RunCancelled);
    assert_eq!(failure.phase, "build");
    assert!(failure.detail.contains("received SIGINT"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    assert!(!req.lock_root.join("native-build-ios").exists());
}

const EXPO_SETUP_BEFORE: &str = include_str!("fixtures/expo-setup/default-59-before.json");
const EXPO_SETUP_AFTER: &str = include_str!("fixtures/expo-setup/default-59-after.json");
const EXPO_SETUP_PUT_BACK: &str = r#"Expo's native setup changed the "android" and "ios" scripts in package.json; QaReN put the file back as it was"#;

// Writes Expo's edit of package.json while the command `label` runs.
fn expo_setup_at(mock: &mut MockRunner, label: &'static str, package: &Path) {
    let package = package.to_path_buf();
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == label {
            std::fs::write(&package, EXPO_SETUP_AFTER).unwrap();
        }
    }));
}

// pnpm 11+ installs again before `exec` once package.json is newer than its last install, unless verifyDepsBeforeRun is false.
fn assert_no_pnpm_exec_installs(mock: &MockRunner, reached: &[&str]) {
    let off = ("pnpm_config_verify_deps_before_run", "false");
    let execs: Vec<_> = mock
        .calls
        .iter()
        .filter(|spec| {
            let words = spec.rendered();
            words.contains("pnpm ") && words.contains(" exec ")
        })
        .map(|spec| {
            let mut env = spec.env.iter().map(|(k, v)| (k.as_str(), v.as_str()));
            (spec.label.as_str(), env.any(|pair| pair == off))
        })
        .collect();
    for label in reached {
        assert!(execs.iter().any(|(l, _)| l == label), "{label}: {execs:?}");
    }
    assert!(execs.iter().all(|(_, kept)| *kept), "{execs:?}");
}

fn script_expo_app_fingerprint(mock: &mut qaren::exec::MockRunner) {
    common::script_expo_fingerprint(mock, "abcdef0123456789", common::XCODE_VERSION);
}

// Dependencies and the build plan of an app that declares Expo, up to its first iOS build.
fn script_expo_app_until_build(mock: &mut MockRunner) {
    common::script_ios_deps(mock);
    script_non_dev_probe(mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_expo_app_fingerprint(mock);
    for package in ["expo-modules-core", "expo-modules-jsi"] {
        mock.expect_run(package, CmdOutput::success("null"));
    }
    mock.expect_run("df", df_ok());
}

// Source: the first check of a fresh, committed Expo app must not fail on Expo's own edit of package.json,
// nor on pnpm writing pnpm-lock.yaml again because that file was put back.
#[test]
fn expo_setup_on_ios_is_put_back_and_named_in_a_passing_receipt() {
    let (repo, app) = app_repo();
    let package = app.join("package.json");
    std::fs::write(&package, EXPO_SETUP_BEFORE).unwrap();
    let mut mock = MockRunner::new();
    expo_setup_at(&mut mock, "expo-run-ios", &package);
    script_preflight(&mut mock, &repo);
    script_expo_app_until_build(&mut mock);
    script_check_build_with(&mut mock, "expo run:ios", |m| {
        script_candidate_recheck(m);
        m.expect_run("ls-files", CmdOutput::success(""));
        script_expo_app_fingerprint(m);
    });
    script_ready_recheck_with(&mut mock, "", script_expo_app_fingerprint);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["expo_setup"], EXPO_SETUP_PUT_BACK);
    assert_no_pnpm_exec_installs(&mock, &["expo-run-ios", "expo-fingerprint", "expo-start"]);
    assert_eq!(
        std::fs::read_to_string(&package).unwrap(),
        EXPO_SETUP_BEFORE
    );
}

// Source: a failed first build must not leave Expo's edit behind either, and keeps its own failure.
#[test]
fn expo_setup_is_put_back_after_a_build_that_fails_times_out_or_is_cancelled() {
    for (mode, code) in [
        ("nonzero", FailureCode::BuildFailed),
        ("timeout", FailureCode::BuildFailed),
        ("cancel", FailureCode::RunCancelled),
    ] {
        let (repo, app) = app_repo();
        let package = app.join("package.json");
        std::fs::write(&package, EXPO_SETUP_BEFORE).unwrap();
        let mut mock = MockRunner::new();
        expo_setup_at(&mut mock, "expo-run-ios", &package);
        script_preflight(&mut mock, &repo);
        script_expo_app_until_build(&mut mock);
        let exit = (mode == "nonzero").then_some(65);
        mock.expect_spawn_piped("expo run:ios", 5000, "", exit);
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("qaren-build"));
        if exit.is_none() {
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5000 5000 S\n"));
            mock.expect_run("ps -p 5000 -o lstart=", CmdOutput::success(LSTART));
            mock.expect_run("ps -p 5000 -o stat=", CmdOutput::success("S"));
            for signal in ["TERM", "KILL"] {
                mock.expect_run("lstart=", CmdOutput::success(LSTART));
                mock.expect_run("stat=", CmdOutput::success("S"));
                mock.expect_run(
                    &format!("/bin/kill -{signal} -- -5000"),
                    CmdOutput::success(""),
                );
            }
        }
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        if mode == "cancel" {
            mock.cancel_after = Some(("-p 5000".into(), "received SIGINT".into()));
        }

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(receipt.failure.as_ref().unwrap().code, code, "{mode}");
        assert_eq!(mock.remaining(), 0, "{mode}");
        assert_eq!(
            receipt.outcomes.get("expo_setup").map(String::as_str),
            Some(EXPO_SETUP_PUT_BACK),
            "{mode}"
        );
        assert_eq!(
            std::fs::read_to_string(&package).unwrap(),
            EXPO_SETUP_BEFORE,
            "{mode}"
        );
    }
}

#[test]
fn a_cancel_between_phases_stops_before_the_next_phase_and_releases_the_lease() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    mock.cancel_after = Some((
        "expo run:ios --help".into(),
        "the calling process exited".into(),
    ));

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::RunCancelled);
    assert_eq!(failure.phase, "build");
    assert!(failure.detail.contains("the calling process exited"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert!(record.resources.lease.is_none());
}

#[test]
fn a_leased_device_refuses_before_any_provisioning() {
    for boot in [false, true] {
        let (repo, app) = app_repo();
        let lock_root = repo.join(".locks");
        let mut holder = qaren::exec::MockRunner::new();
        let held = qaren::lease::acquire(
            &mut holder,
            &lock_root,
            Platform::Ios,
            UDID,
            "check-earlier",
            Some(common::identity(4242, "Wed Aug 12 15:00:00 2026")),
        )
        .unwrap();

        let mut mock = MockRunner::new();
        if boot {
            script_preflight_inventory_until_lease(
                &mut mock,
                &repo,
                "simctl list devices -j",
                &available_inventory("Shutdown"),
            );
        } else {
            script_preflight_until_lease(&mut mock, &repo);
        }
        mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:00:00 2026\n")); // holder alive
        mock.expect_run("ps", CmdOutput::success("S\n"));

        let mut req = request(&repo, &app, 30);
        req.fresh_install = true;
        req.boot_device = boot;
        req.device = Some(UDID.to_lowercase()).filter(|_| boot);
        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::DeviceBusy
        );
        assert_eq!(receipt.run_id, "none");
        assert_eq!(mock.remaining(), 0);
        assert!(!labels(&mock).iter().any(|l| l == "pnpm-install"));
        assert!(!labels(&mock).iter().any(|l| matches!(
            l.as_str(),
            "fresh-install-admission"
                | "simctl-listapps"
                | "simctl-uninstall"
                | "simctl-bootstatus"
        )));
        assert!(
            !repo.join("runs").exists()
                || std::fs::read_dir(repo.join("runs"))
                    .unwrap()
                    .next()
                    .is_none()
        );
        assert_eq!(
            qaren::buildplan::read_holder(&held.lock_dir)
                .unwrap()
                .run_id,
            "check-earlier"
        );
    }
}

const EARLIER_BIRTH: &str = "Wed Aug 12 15:00:00 2026";

fn plant_holder(repo: &Path, edit: impl FnOnce(&mut RunRecord)) -> qaren::lease::Lease {
    let identity = common::identity(4242, EARLIER_BIRTH);
    let held = qaren::lease::acquire(
        &mut qaren::exec::MockRunner::new(),
        &repo.join(".locks"),
        Platform::Ios,
        UDID,
        "check-earlier",
        Some(identity.clone()),
    )
    .unwrap();
    let mut record = common::base_record(
        repo,
        &common::ios_scenario_yaml(8791),
        "check-earlier",
        Phase::Walking,
    );
    record.prepare = Some(identity);
    record.resources.lease = Some(held.clone());
    record.resources.device_borrowed = true;
    edit(&mut record);
    record.save(&repo.join("runs")).unwrap();
    held
}

fn script_unknown_admission(mock: &mut MockRunner) {
    mock.expect_run(
        "fresh-install-preflight.js --platform ios --device",
        CmdOutput::success(
            &serde_json::json!({"v":1,"platform":"ios","deviceId":UDID,"status":"unknown"})
                .to_string(),
        ),
    );
}

#[test]
fn a_dead_holders_run_is_cleaned_up_and_its_lease_reclaimed_without_a_manual_step() {
    for holder_ps in ["", "Thu Aug 13 09:00:07 2026\n"] {
        let (repo, app) = app_repo();
        let held = plant_holder(&repo, |_| {});
        let mut mock = MockRunner::new();
        script_preflight_until_lease(&mut mock, &repo);
        mock.expect_run("ps", CmdOutput::success(holder_ps));
        mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(holder_ps));
        mock.expect_run("lsof", free_port());
        mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
        script_unknown_admission(&mut mock);
        let mut req = request(&repo, &app, 30);
        req.fresh_install = true;

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.failure.as_ref().unwrap().phase, "fresh_install");
        assert_eq!(receipt.outcomes["recovered_run"], "check-earlier");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_eq!(mock.remaining(), 0);
        let earlier = RunRecord::load(&req.runs_root, "check-earlier").unwrap();
        assert_eq!(earlier.phase, Phase::Cleaned);
        assert!(earlier.resources.lease.is_none());
        assert!(!held.lock_dir.exists());
    }
}

#[test]
fn a_dead_holder_without_a_matching_record_or_clean_proof_keeps_its_lease() {
    type Plant = Box<dyn Fn(&Path)>;
    let cases: [(&str, Plant); 3] = [
        (
            "no run record",
            Box::new(|repo: &Path| {
                plant_holder(repo, |_| {});
                std::fs::remove_dir_all(repo.join("runs/check-earlier")).unwrap();
            }),
        ),
        (
            "record owned by another process",
            Box::new(|repo: &Path| {
                plant_holder(repo, |r| {
                    r.prepare = Some(common::identity(5555, EARLIER_BIRTH));
                });
            }),
        ),
        (
            "unproven build process",
            Box::new(|repo: &Path| {
                plant_holder(repo, |r| r.resources.begin_build().unwrap());
            }),
        ),
    ];
    for (case, plant) in cases {
        let (repo, app) = app_repo();
        plant(&repo);
        let lock_dir = repo
            .join(".locks")
            .join(qaren::lease::lock_name(Platform::Ios, UDID));
        let mut mock = MockRunner::new();
        script_preflight_until_lease(&mut mock, &repo);
        mock.expect_run("ps", CmdOutput::success(""));
        if case == "unproven build process" {
            mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(""));
        }
        let mut req = request(&repo, &app, 30);
        req.fresh_install = true;

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::DeviceBusy, "{case}");
        assert!(
            failure.detail.contains("check-earlier"),
            "{case}: {}",
            failure.detail
        );
        assert!(
            failure.next_action.contains("qaren cleanup check-earlier"),
            "{case}: {}",
            failure.next_action
        );
        assert_eq!(receipt.run_id, "none", "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
        assert_eq!(
            qaren::buildplan::read_holder(&lock_dir).unwrap().run_id,
            "check-earlier",
            "{case}"
        );
        if case == "record owned by another process" {
            let earlier = RunRecord::load(&req.runs_root, "check-earlier").unwrap();
            assert_eq!(earlier.phase, Phase::Walking, "{case}: nothing was cleaned");
        }
    }
}

#[test]
fn a_dead_native_suite_holder_names_the_suite_recovery_command() {
    let (repo, app) = app_repo();
    let held = qaren::lease::acquire(
        &mut qaren::exec::MockRunner::new(),
        &repo.join(".locks"),
        Platform::Ios,
        UDID,
        "native-ios-1790000000000-4242",
        Some(common::identity(4242, EARLIER_BIRTH)),
    )
    .unwrap();
    let mut mock = MockRunner::new();
    script_preflight_until_lease(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;

    let failure = run(&mut mock, &req).failure.unwrap();

    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert!(
        failure.next_action.contains(
            "--example native-ios-suite -- recover --run-id native-ios-1790000000000-4242"
        ),
        "{}",
        failure.next_action
    );
    assert!(held.lock_dir.exists());
}

#[test]
fn a_holder_with_unknown_liveness_is_never_cleaned_up() {
    let (repo, app) = app_repo();
    plant_holder(&repo, |_| {});
    let mut mock = MockRunner::new();
    script_preflight_until_lease(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::failed(1, "ps: operation not permitted"));
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert!(failure.next_action.contains("qaren cleanup check-earlier"));
    assert_eq!(mock.remaining(), 0);
    let earlier = RunRecord::load(&req.runs_root, "check-earlier").unwrap();
    assert_eq!(earlier.phase, Phase::Walking);
    assert!(!req.runs_root.join(run_id()).exists());
}

#[test]
fn every_plan_problem_names_the_file_line_and_repair_before_device_access() {
    let cases: serde_json::Value = serde_json::from_str(include_str!(
        "../../qaren-core/test/fixtures/plan-errors.json"
    ))
    .unwrap();
    for entry in cases.as_array().unwrap() {
        for (pr, phase) in [false, true]
            .into_iter()
            .flat_map(|pr| ["input-inventory", "plan-preflight"].map(|phase| (pr, phase)))
        {
            let (repo, app) = app_repo();
            let req = if pr {
                pr_request(&repo, &app)
            } else {
                request(&repo, &app, 30)
            };
            std::fs::write(&req.plan_file, entry["plan"].as_str().unwrap()).unwrap();
            let mut mock = MockRunner::new();
            mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
            if pr {
                mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
                mock.expect_run("gh pr view", pr_view_json(PR_HEAD));
                mock.expect_run("fetch origin pull/12/head", CmdOutput::success(""));
                mock.expect_run(
                    "rev-parse refs/qaren/pr/",
                    CmdOutput::success(&format!("{PR_HEAD}\n")),
                );
                mock.expect_run("update-ref -d", CmdOutput::success(""));
            }
            if phase == "plan-preflight" {
                script_inventory(&mut mock);
            }
            mock.expect_run("walk.js --preflight-stdin", CmdOutput {
                exit_code: Some(4),
                stdout: serde_json::json!({"ok":false,"code":"PLAN_UNPARSEABLE","refused":[{
                    "line":entry["line"],"reason":entry["reason"],"nextAction":entry["nextAction"]
                }]}).to_string(),
                ..Default::default()
            });
            let receipt = run(&mut mock, &req);
            assert_eq!(receipt.result, ReceiptResult::Refused, "{entry} {phase}");
            let failure = receipt.failure.unwrap();
            assert_eq!(
                failure.code,
                FailureCode::PlanUnparseable,
                "{entry} {phase}"
            );
            assert!(
                failure.detail.contains(&format!(
                    "{}: line {}: {}",
                    req.plan_file.display(),
                    entry["line"],
                    entry["reason"].as_str().unwrap()
                )),
                "{}",
                failure.detail
            );
            assert!(
                failure
                    .next_action
                    .contains(entry["nextAction"].as_str().unwrap()),
                "{}",
                failure.next_action
            );
            assert!(failure
                .next_action
                .contains(&req.plan_file.display().to_string()));
            assert!(failure.next_action.ends_with("; then re-run"));
            assert!(!failure.next_action.contains("qaren check"));
            assert_eq!(mock.remaining(), 0);
            assert!(mock.calls.iter().all(|c| {
                Path::new(&c.program) == req.node.as_deref().unwrap()
                    || (pr && ["git", "gh"].contains(&c.program.as_str()))
            }));
        }
    }
}

#[test]
fn a_plan_refusal_without_a_repair_is_a_malformed_core_reply() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.environment
        .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_inventory(&mut mock);
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput {
            exit_code: Some(4),
            stdout: r#"{"ok":false,"code":"PLAN_UNPARSEABLE","refused":[{"line":3,"text":"Frobnicate","reason":"no verb"}]}"#.to_string(),
            ..Default::default()
        },
    );
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CoreRefused
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn an_old_node_refuses_at_preflight() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v22.11.0\n"));
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::NodeUnsupported
    );
}

#[test]
fn a_blocked_runner_install_is_a_device_refusal_with_its_cause_and_next_step() {
    // Session-open refuses during admission, so no `admitted` line precedes the result; the
    // mapping does not depend on the platform.
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let refusal = serde_json::json!({
        "verdict": "REFUSED",
        "code": "RUNNER_INSTALL_BLOCKED",
        "message": "QaReN's runner apps on the device block the install (signature: INSTALL_FAILED_UPDATE_INCOMPATIBLE) and could not be replaced: the one reinstall failed too: INSTALL_FAILED_UPDATE_INCOMPATIBLE"
    });
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &refusal.to_string())),
        Some(4),
    );
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(failure.subreason.as_deref(), Some("runner-install-blocked"));
    assert!(
        failure
            .detail
            .starts_with("RUNNER_INSTALL_BLOCKED: QaReN's runner apps on the device block the install (signature: INSTALL_FAILED_UPDATE_INCOMPATIBLE)"),
        "{}",
        failure.detail
    );
    assert_eq!(
        failure.next_action,
        "QaReN could not replace its own runner apps on the device (adb's reason is in the detail); only if nothing else is using the device, remove them with `adb -s <serial> uninstall dev.lykhoyda.qaren.androidrunner` and the same for `dev.lykhoyda.qaren.androidrunner.test`, then re-run"
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn an_unproven_packaged_runner_pair_is_a_device_refusal_that_asks_for_a_fresh_install() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let refusal = serde_json::json!({
        "verdict": "REFUSED",
        "code": "ANDROID_RUNNER_ARTIFACT_UNAVAILABLE",
        "message": "this QaReN runtime's packaged Android runner apps are missing or changed (app-debug-androidTest.apk does not match the runtime manifest); nothing was installed and QaReN does not rebuild them"
    });
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &refusal.to_string())),
        Some(4),
    );
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(failure.subreason.as_deref(), Some("runner-artifact-unavailable"));
    assert!(
        failure
            .detail
            .starts_with("ANDROID_RUNNER_ARTIFACT_UNAVAILABLE: this QaReN runtime's packaged Android runner apps are missing or changed"),
        "{}",
        failure.detail
    );
    assert!(
        failure.next_action.starts_with("this QaReN runtime's packaged Android runner apps are missing or changed, and QaReN does not rebuild them; reinstall this QaReN release"),
        "{}",
        failure.next_action
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_runner_build_failed_refuses_with_its_own_next_step() {
    // QaReN's own runner build refuses before the attach clock with its own next step.
    let (req, mut mock, _repo) = android_reuse_check();
    let refusal = serde_json::json!({
        "verdict": "REFUSED",
        "code": "ANDROID_RUNNER_BUILD_FAILED",
        "message": "qaren-android-runner source build failed (gradlew assembleDebug assembleDebugAndroidTest in /checkout/packages/qaren-android-runner). Ensure the Android SDK + a JDK are installed and on PATH. Command failed: ./gradlew"
    });
    script_android_launch_refused(&mut mock, &refusal);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert!(failure.detail.starts_with("ANDROID_RUNNER_BUILD_FAILED: "), "{}", failure.detail);
    assert!(
        failure.next_action.starts_with("QaReN could not build its own Android runner from source; Gradle's reason is in the detail. Check that a JDK 17 is installed"),
        "{}",
        failure.next_action
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_runner_build_timeout_refuses_with_its_own_next_step() {
    // QaReN's own runner build refuses before the attach clock with its own next step.
    let (req, mut mock, _repo) = android_reuse_check();
    let refusal = serde_json::json!({
        "verdict": "REFUSED",
        "code": "ANDROID_RUNNER_BUILD_TIMEOUT",
        "message": "QaReN's own Android runner build stopped in gradle build after 600.0 s at the 600 s build ceiling; last Gradle step seen: > Task :app:compileDebugKotlin; the app was not attached yet"
    });
    script_android_launch_refused(&mut mock, &refusal);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert!(failure.detail.starts_with("ANDROID_RUNNER_BUILD_TIMEOUT: "), "{}", failure.detail);
    assert!(
        failure.next_action.starts_with("QaReN's own Android runner build stopped at its bound before the app was attached; the detail names the bound, the time spent and the last Gradle step. Re-run once"),
        "{}",
        failure.next_action
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_play_protect_prompt_refusal_is_a_device_refusal_named_by_its_code_and_next_step() {
    // The runner install is held inside session-open, so no `admitted` line precedes the result and
    // no admission facts travel: the refusal keeps its own code, cause and next step.
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let refusal = serde_json::json!({
        "verdict": "REFUSED",
        "code": "ANDROID_PLAY_PROTECT_PROMPT",
        "message": "a Google Play Protect prompt to send an app for a security check was in front while QaReN prepared its device runner, and Android waits for its answer; QaReN could not prove which control of the prompt is \"Don't send\" (another language, layout or kind of Play Protect prompt, or the device could not be read), so it pressed nothing"
    });
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &refusal.to_string())),
        Some(4),
    );
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(failure.subreason.as_deref(), Some("play-protect-prompt"));
    assert_eq!(failure.phase, "prove");
    assert!(
        failure.detail.starts_with(
            "ANDROID_PLAY_PROTECT_PROMPT: a Google Play Protect prompt to send an app for a security check was in front"
        ),
        "{}",
        failure.detail
    );
    assert!(
        !failure.detail.contains("CDP_NOT_CONNECTED"),
        "{}",
        failure.detail
    );
    assert_eq!(
        failure.next_action,
        "QaReN answers the Google Play Protect prompt that holds its runner install with \"Don't send\" only, and the detail says why it did not this time; re-run once; if it refuses again, report the code with the run id. QaReN never sends the app, presses no other control and changes no Play Protect setting"
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

// Teardown after a Metro exit: the drift report, the core group's inventory, then a Metro that cleanup
// finds already gone (its launcher is an uncollected zombie with the recorded birth, the port is free, the
// group is empty), so no signal is sent; last, the runner hosts on the leased simulator.
fn script_teardown_after_metro_exit(mock: &mut MockRunner) {
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    script_app_process_record(mock, UDID);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    // The launcher exited but is not collected yet: its row is a zombie with the recorded birth.
    mock.expect_run("ps -p 6000 -o lstart=", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 6000 -o stat=", CmdOutput::success("Z"));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    script_host_probe(mock, UDID, hosts_absent());
}

// F1 (AI-72): the core's connection to Metro's target list was refused; the run then proves its Metro gone
// and names the refusal. The two answers of that proof are not commands, so the base behaviour runs the same
// script to its receipt and fails there: CORE_REFUSED, "resolve the refusal, then re-run".
// The facts are the ones the core row "without a count signal the request is unknown" prints for iOS (this
// scripted run has no count files), with this request's 600 s walk budget less the core's reserve.
// The later passes declare a runtime input whose value is a closed word of the receipt.
#[test]
fn a_refused_target_list_with_metro_gone_is_a_bundle_load_refusal_with_a_log_pointer() {
    // The last pass is privacy mode (`video: strict`): the same receipt, the same closed words.
    for (input, strict) in [
        (None, false),
        (Some("target_list_unreachable"), false),
        (Some("metro_exited"), false),
        (Some("inspect_metro_exit"), false),
        (None, true),
    ] {
        let (repo, app) = app_repo();
        if strict {
            let config = app.join(".qaren").join("config.yaml");
            let text = std::fs::read_to_string(&config).unwrap();
            std::fs::write(&config, format!("{text}video: strict\n")).unwrap();
        }
        let mut mock = MockRunner::new();
        // A line an app could print, kept in the Metro log: it must reach neither the receipt nor the record.
        mock.metro_log = Some(format!("{}\n", common::canary::line()));
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let facts = serde_json::json!({
            "attempt": 1, "lastStarted": "attach", "lastCompleted": "none",
            "inner": "target_list_unreachable", "relaunches": 0, "relaunchFailed": false,
            "liveness": "alive", "bundleRequest": "unknown",
            "elapsedMs": 42, "remainingMs": 598458, "budgetMs": 598500
        });
        let refusal = serde_json::json!({
            "verdict": "REFUSED", "code": "CDP_NOT_CONNECTED",
            "message": "cannot attach to the dev client through Metro 8791: Failed to list CDP targets on port 8791: fetch failed (observed attach: target_list_unreachable; app alive; bundle request unknown; host 1-minute load 1.0)",
            "admission": facts
        });
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &(envelope(2, "result", &refusal.to_string()) + "\n"),
            Some(4),
        );
        script_core_identity(&mut mock);
        // The proof, read once after the refusal: the launcher has exited and the port refuses a connection.
        mock.exited_children.push((6000, 0));
        mock.refusing_ports.push(8791);
        script_teardown_after_metro_exit(&mut mock);

        let req = request(&repo, &app, 30);
        // The text a caller reads, printed inside the input scope as the CLI prints it.
        let mut check = || {
            let (receipt, events) = run_with_events(&mut mock, &req);
            let json = receipt.to_json();
            (receipt, events, json)
        };
        let (receipt, events, json) = match input {
            Some(value) => {
                let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
                    std::ffi::OsString::from("QAREN_INPUT_STATE"),
                    std::ffi::OsString::from(value),
                )]));
                qaren::redact::with_input_scope(inputs, check)
            }
            None => check(),
        };

        assert_eq!(mock.remaining(), 0, "{input:?} strict={strict}");
        assert_eq!(receipt.result, ReceiptResult::Refused);
        if strict {
            assert_eq!(
                receipt.outcomes.get("video_policy").map(String::as_str),
                Some("strict"),
                "privacy mode is on for this pass"
            );
        }
        let printed: serde_json::Value = serde_json::from_str(&json).unwrap();
        // The code and the phase are closed words that no declared input can mask.
        assert_eq!(printed["failure"]["code"], "BUNDLE_LOAD_FAILED", "{json}");
        assert_eq!(printed["failure"]["phase"], "attach");
        assert!(!json.contains("fetch failed"), "the generic message is gone: {json}");
        assert!(printed["failure"].get("evidence").is_none(), "no log line is quoted");
        let recovery = &printed["failure"]["recovery"];
        assert_eq!(recovery["next_rung"], 1);
        for flag in ["automatic", "destroys_state", "requires_user_ok"] {
            assert_eq!(recovery[flag], false, "{flag}");
        }
        assert_eq!(recovery["ladder"].as_array().unwrap().len(), 5);
        assert_eq!(mock.child_reads, [6000], "one look was enough");
        assert!(
            !mock.calls.iter().any(|spec| spec.program == "/bin/kill"),
            "nothing is signalled"
        );
        let failed_attach = events
            .iter()
            .find(|e| {
                e["event"] == "stage"
                    && e["payload"]["name"] == "attach"
                    && e["payload"]["state"] == "failed"
            })
            .expect("the attach stage fails");
        assert_eq!(failed_attach["payload"]["code"], "BUNDLE_LOAD_FAILED");
        let end = events.iter().find(|e| e["event"] == "end").unwrap();
        assert_eq!(end["payload"]["failureCode"], "BUNDLE_LOAD_FAILED");
        assert_eq!(end["payload"]["failurePhase"], "attach");
        assert_eq!(receipt.cleanup["metro"], "absent");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        let ledger =
            std::fs::read_to_string(req.runs_root.join(run_id()).join("ledger.json")).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&ledger).unwrap();
        assert_eq!(saved["verdict"], "REFUSED");
        match input {
            None => {
                assert_eq!(printed["next_action"], "inspect_metro_exit");
                assert_eq!(recovery["cause"], "metro_exited");
                assert_eq!(recovery["action"], "inspect_metro_exit");
                assert_eq!(recovery["admission"], facts);
                assert_eq!(
                    printed["failure"]["log"]["file"],
                    req.runs_root
                        .join(run_id())
                        .join("logs/metro.log")
                        .display()
                        .to_string()
                );
                let detail = printed["failure"]["detail"].as_str().unwrap();
                assert!(
                    detail.starts_with("metro_exited: before admission the core's connection to Metro's target list on port 8791 was refused; QaReN then found its Metro gone"),
                    "{detail}"
                );
                assert!(saved.get("failure").is_none());
                let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
                assert_eq!(record.failure.unwrap().detail.as_str(), detail);
                let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
                assert!(report.contains("BUNDLE_LOAD_FAILED"), "{report}");
                assert!(!report.contains("Step 0:"), "{report}");
                assert!(receipt.outcomes.get("metro_exit_check").is_none());
                // The kept log holds the app's line; the receipt and the record point at it and hold none of it.
                common::canary::assert_absent("receipt", &json);
                common::canary::assert_absent("ledger", &ledger);
                let kept = std::fs::read_to_string(
                    req.runs_root.join(run_id()).join("logs/metro.log"),
                )
                .unwrap();
                assert!(kept.contains(common::canary::VALUES[0]), "{kept}");
            }
            // A declared value is masked wherever it occurs, as for every admission cause today.
            Some(value) => {
                assert!(!json.contains(value), "{json}");
                assert!(!ledger.contains(value), "{ledger}");
                // The other closed words are still there; the declared one is masked like any other value.
                if value != "metro_exited" {
                    assert_eq!(recovery["cause"], "metro_exited");
                }
                if value != "inspect_metro_exit" {
                    assert_eq!(printed["next_action"], "inspect_metro_exit");
                }
            }
        }
    }
}

// F3 (AI-72): the same refusal, but Metro is not proven gone (its launcher is not reported exited). The core's
// refusal stands as it is today, and the receipt says in fixed words what the three looks found.
// On the base behaviour there is no such note; a build that renames without proof fails at the code.
#[test]
fn a_refused_target_list_with_metro_not_proven_gone_keeps_the_refusal_and_says_what_was_found() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let refusal = serde_json::json!({
        "verdict": "REFUSED", "code": "CDP_NOT_CONNECTED", "message": "admission refused",
        "admission": {
            "attempt": 1, "lastStarted": "attach", "lastCompleted": "none",
            "inner": "target_list_unreachable", "relaunches": 0, "relaunchFailed": false,
            "liveness": "alive", "bundleRequest": "unknown",
            "elapsedMs": 42, "remainingMs": 598458, "budgetMs": 598500
        }
    });
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &(envelope(2, "result", &refusal.to_string()) + "\n"),
        Some(4),
    );
    script_core_identity(&mut mock);
    // The port refuses, but the kernel does not report the launcher as exited.
    mock.refusing_ports.push(8791);
    script_teardown(&mut mock);

    let req = request(&repo, &app, 30);
    let (receipt, _) = run_with_events(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_eq!(mock.child_reads, [6000, 6000, 6000], "three looks");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert!(failure.detail.starts_with("CDP_NOT_CONNECTED: "), "{}", failure.detail);
    assert_eq!(
        receipt.outcomes.get("metro_exit_check").map(String::as_str),
        Some("not proven: launcher not known to have exited, port refused a connection")
    );
}

#[test]
fn a_child_refusal_is_a_typed_refusal_with_the_child_code() {
    for admitted in [false, true] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        let refusal = r#"{"verdict":"REFUSED","code":"TARGET_AMBIGUOUS","message":"scriptURL port 8081 != 8791"}"#;
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let stdout = if admitted {
            format!(
                "{}\n{}\n",
                envelope(2, "admitted", "{}"),
                envelope(3, "result", refusal)
            )
        } else {
            format!("{}\n", envelope(2, "result", refusal))
        };
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        mock.environment.insert("CLAUDECODE".into(), "1".into());
        mock.environment.insert(
            "CLAUDE_CODE_SESSION_ID".into(),
            "/private/session key".into(),
        );
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        // An admitted target-class refusal would hold; this test pins the normal teardown.
        // Before admission the default policy must tear down on its own.
        req.hold = admitted.then_some(false);
        let (receipt, events) = run_with_events(&mut mock, &req);
        let identity = &events.iter().find(|e| e["event"] == "run").unwrap()["payload"];
        assert_eq!(identity["harness"], "claude");
        assert_eq!(identity["markers"], serde_json::json!(["claude"]));
        assert_eq!(identity["flags"], serde_json::json!(["device"]));
        assert!(identity.get("harnessSession").is_none());
        assert!(!identity.to_string().contains(UDID));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        let failed_steps: Vec<_> = events
            .iter()
            .filter(|e| {
                e["event"] == "stage"
                    && e["payload"]["name"] == "steps"
                    && e["payload"]["state"] == "failed"
            })
            .collect();
        assert_eq!(failed_steps.len(), 1, "admitted={admitted}: {events:?}");
        assert_eq!(failed_steps[0]["payload"]["code"], "TARGET_AMBIGUOUS");
        assert_eq!(failed_steps[0]["payload"]["ms"].is_u64(), admitted);
        let cleanup = events
            .iter()
            .find(|e| e["event"] == "stage" && e["payload"]["name"] == "cleanup")
            .unwrap();
        assert!(failed_steps[0]["seq"].as_u64().unwrap() < cleanup["seq"].as_u64().unwrap());
        assert_direct_ios_launch(&mock);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused);
        assert!(failure.detail.contains("8081"));
        assert_eq!(mock.remaining(), 0);
        assert_eq!(receipt.cleanup["device_lease"], "removed");
    }
}

// Intent: a run asked for a pace either walked at that pace or is refused, and its record, receipt and report name it.
#[test]
fn a_pace_is_sent_confirmed_and_named_or_the_run_is_refused() {
    for (echo, confirmed) in [
        (r#","paceMs":4000"#, true),
        (r#","paceMs":3000"#, false),
        ("", false),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let walked = pass_stdout().replace(
            r#""recoveries":0}"#,
            &format!(r#""recoveries":0{echo}}}"#),
        );
        mock.expect_spawn_piped("walk.js", 9000, &walked, Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        let mut req = request(&repo, &app, 30);
        req.pace_ms = Some(4_000);
        req.hold = Some(false);

        let receipt = run(&mut mock, &req);

        let sent: serde_json::Value =
            serde_json::from_str(mock.piped_stdin_text(mock.piped_stdin.len() - 1).trim()).unwrap();
        assert_eq!(sent["payload"]["paceMs"], 4_000);
        if confirmed {
            assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        } else {
            assert_eq!(receipt.result, ReceiptResult::Refused, "{echo}");
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.code, FailureCode::CoreRefused);
            assert!(failure.detail.contains("did not confirm the --pace"));
            assert!(failure.next_action.contains("run qaren update"));
        }
        assert_eq!(receipt.pace_ms, Some(4_000));
        let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
        assert_eq!(record.pace_ms, Some(4_000));
        let report = std::fs::read_to_string(
            RunRecord::run_dir(&req.runs_root, &receipt.run_id).join("report.md"),
        )
        .unwrap();
        // The walk may not have kept it, so the report says only what was asked.
        assert!(
            report.contains("Asked for with --pace: before each tap, scroll, swipe, Back, Open link or dialog step of the plan, wait until 4 s have passed"),
            "{report}"
        );
    }
}

const HELD_FAIL: &str = r#"{"verdict":"FAIL","path":"walk","blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,"failure":{"step":2,"seen":"no Tasks","kind":"step"}}"#;

fn script_held_walk(mock: &mut MockRunner, repo: &Path) {
    script_held_result(mock, repo, HELD_FAIL, 1);
}

fn script_admitted_result(mock: &mut MockRunner, repo: &Path, result: &str, exit: i32) {
    script_preflight(mock, repo);
    script_provision(mock);
    script_drift_status(mock);
    script_host_probe(mock, UDID, hosts_absent());
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", result)
    );
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(exit));
    script_core_identity(mock);
}

fn script_held_result(mock: &mut MockRunner, repo: &Path, result: &str, exit: i32) {
    script_admitted_result(mock, repo, result, exit);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    script_app_process_record(mock, UDID);
    // The core group only; Metro is held, so none of its probes or signals run.
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_host_probe(mock, UDID, hosts_absent());
}

#[test]
fn a_failed_ios_check_holds_metro_the_simulator_and_the_lease_for_inspection() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_held_walk(&mut mock, &repo);

    let (receipt, events) = run_with_events(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let release = format!(
        "qaren cleanup {} can retry the release once the resources that gate the lease are accounted for",
        run_id()
    );
    assert_eq!(
        receipt.cleanup["metro"],
        format!("held: retained for inspection; {release}")
    );
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert_eq!(
        receipt.cleanup["device_lease"],
        format!("held: retained for inspection; {release}")
    );
    assert_eq!(
        receipt.next_action,
        format!("qaren cleanup {} --json", run_id())
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert!(
        failure
            .next_action
            .contains(&format!("metro, simulator, device_lease were retained at the last observed screen: look, run qaren status {} for live probes", run_id())),
        "{}",
        failure.next_action
    );
    let held = receipt.held.as_ref().unwrap();
    assert_eq!(held.reason, "retained for inspection");
    assert_eq!(held.retained, ["metro", "simulator", "device_lease"]);
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Walking);
    assert_eq!(record.held.as_ref(), Some(held));
    assert!(record.resources.metro.is_some());
    assert!(record.resources.lease.is_some());
    let end = events.iter().find(|e| e["event"] == "end").unwrap();
    assert_eq!(end["payload"]["held"], true);
    assert_eq!(end["payload"]["cleanup"]["metro"], "held");
    assert_eq!(receipt.cleanup["simulator_log"], "kept");
    assert_eq!(end["payload"]["cleanup"]["simulator_log"], "kept");
}

#[test]
fn a_held_run_with_shutdown_on_exit_reports_its_owed_log_store_as_retained() {
    let (repo, app) = app_repo();
    let data = sim_log_store_fixture(&repo);
    let mut mock = MockRunner::new();
    script_preflight_inventory(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &available_inventory("Booted"),
    );
    script_admission(&mut mock);
    common::script_ios_deps(&mut mock);
    script_admission(&mut mock);
    script_provision_after_deps(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", HELD_FAIL)
    );
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(1));
    script_core_identity(&mut mock);
    script_drift_status(&mut mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    script_app_process_record(&mut mock, UDID);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_host_probe(&mut mock, UDID, hosts_absent());
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.into());
    req.shutdown_device_on_exit = true;
    req.hold = Some(true);

    let (receipt, events) = run_with_events(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(receipt.held.is_some());
    assert!(receipt.cleanup["simulator"].starts_with("held:"));
    assert_eq!(
        receipt.cleanup["simulator_log"],
        "unresolved: log store retained with the simulator"
    );
    let end = events.iter().find(|e| e["event"] == "end").unwrap();
    assert_eq!(end["payload"]["cleanup"]["simulator_log"], "unresolved");
    assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file());
    assert!(!mock.calls.iter().any(|c| c.label == "simctl-shutdown"));
}

#[test]
fn a_duplicate_id_wait_failure_from_the_core_reaches_the_receipt_with_its_inspect_recovery() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    let suggestion = "Multiple captured elements carry the quoted testID (other at 0,0,402,874; other at 0,116,402,758). Give the intended view a unique testID and quote it in the Wait, or quote exact visible text that identifies it on this screen.";
    let result = HELD_FAIL.replace(
        r#""seen":"no Tasks","kind":"step"}"#,
        &format!(
            r#""seen":"target did not appear; 2 elements carry the identifier \"twin-screen\"","kind":"step","subreason":"duplicate-id","suggestion":"{suggestion}"}}"#
        ),
    );
    script_held_result(&mut mock, &repo, &result, 1);

    let (receipt, events) = run_with_events(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PlanStepFailed);
    assert_eq!(failure.step, Some(2));
    assert_eq!(failure.subreason.as_deref(), Some("duplicate-id"));
    assert_eq!(failure.suggestion.as_ref().unwrap().as_str(), suggestion);
    assert!(
        failure.next_action.starts_with(suggestion),
        "{}",
        failure.next_action
    );
    let wire = serde_json::to_value(&receipt).unwrap();
    let recovery = &wire["failure"]["recovery"];
    assert_eq!(recovery["reason"], "duplicate_wait_target");
    assert_eq!(recovery["action"], "inspect_last_observed_screen");
    assert_eq!(recovery["automatic"], false);
    assert_eq!(recovery["destroys_state"], false);
    let rungs = recovery["ladder"].as_array().unwrap();
    assert_eq!(rungs.len(), 5);
    assert!(rungs.iter().all(|rung| rung["applicable"] == false));
    let end = events.iter().find(|e| e["event"] == "end").unwrap();
    assert_eq!(end["payload"]["result"], "fail");
}

#[test]
fn a_held_target_failure_keeps_its_plan_edit_ahead_of_the_inspection_steps() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    let suggestion = "the target of line 2 was not on the last observed screen; consider inserting the missing step before line 2";
    let result = HELD_FAIL.replace(
        r#""kind":"step"}"#,
        &format!(r#""kind":"step","subreason":"absent","suggestion":"{suggestion}"}}"#),
    );
    script_held_result(&mut mock, &repo, &result, 1);

    let (receipt, _) = run_with_events(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert!(receipt.held.is_some());
    assert_eq!(
        receipt.next_action,
        format!("qaren cleanup {} --json", run_id())
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.suggestion.as_ref().unwrap().as_str(), suggestion);
    assert!(
        failure.next_action.starts_with(&format!(
            "{suggestion}; metro, simulator, device_lease were retained at the last observed screen"
        )),
        "{}",
        failure.next_action
    );
}

#[test]
fn an_uncertain_step_failure_from_the_core_puts_its_explanation_in_front_of_the_next_action() {
    let cases = [
        (
            "keyboard-visible",
            "The device runner refused the tap because of the on-screen keyboard",
        ),
        ("gremlins", ""),
    ];
    for (word, words) in cases {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        let result = HELD_FAIL.replace(
            r#""seen":"no Tasks","kind":"step"}"#,
            &format!(
                r#""seen":"ACTION_OUTCOME_UNCERTAIN; last observed on screen: PRIVATE-label","kind":"step","subreason":"{word}"}}"#
            ),
        );
        script_held_result(&mut mock, &repo, &result, 1);

        let (receipt, _) = run_with_events(&mut mock, &request(&repo, &app, 30));

        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.subreason.as_deref(), Some(word));
        assert!(failure.repeat.is_none());
        assert_eq!(failure.recovery.is_some(), !words.is_empty());
        let next = failure.next_action.as_str();
        assert!(!next.contains("PRIVATE-label"), "{next}");
        if words.is_empty() {
            assert!(
                next.starts_with("read the report, fix the app or the plan, then re-run"),
                "{next}"
            );
        } else {
            assert!(
                next.starts_with(&format!(
                    "{words}; review any available evidence without repeating the action"
                )),
                "{next}"
            );
        }
        let stored = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        let kept = stored.failure.unwrap();
        assert_eq!(kept.subreason.as_deref(), Some(word));
        // The record keeps the walk failure; only the receipt carries the final guidance.
        let walk = if words.is_empty() {
            "read the report, fix the app or the plan, then re-run".to_string()
        } else {
            format!("{words}; read the report, fix the app or the plan, then re-run")
        };
        assert_eq!(kept.next_action.as_str(), walk);
        assert!(kept.recovery.is_none());
        assert!(!kept.next_action.as_str().contains("PRIVATE-label"));
    }
}

#[test]
fn cancellation_after_held_cleanup_releases_resources_and_clears_the_hold() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_held_walk(&mut mock, &repo);
    script_metro_teardown(&mut mock, UDID, Some(hosts_absent()));

    let mut runner = CancelAfterRunSave(mock, repo.join("runs"), |r: &RunRecord| r.held.is_some());
    let receipt = run(&mut runner, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert!(receipt.held.is_none());
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(receipt.cleanup["simulator"], "kept");
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.held.is_none());
    assert!(record.resources.metro.is_none());
    assert!(record.resources.lease.is_none());
    assert!(record.terminal.unwrap().cancelled);
    assert_eq!(runner.0.remaining(), 0);
}

#[test]
fn cancellation_after_a_held_terminal_save_releases_resources() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_held_walk(&mut mock, &repo);
    script_metro_teardown(&mut mock, UDID, Some(hosts_absent()));
    let mut runner = CancelAfterRunSave(mock, repo.join("runs"), |r: &RunRecord| r.terminal.is_some());

    let receipt = run(&mut runner, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert!(receipt.held.is_none());
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.held.is_none());
    assert!(record.resources.metro.is_none());
    assert!(record.resources.lease.is_none());
    assert!(record.terminal.unwrap().cancelled);
    assert_eq!(runner.0.remaining(), 0);
}

#[test]
fn only_a_target_class_refusal_holds() {
    let target =
        r#"{"verdict":"REFUSED","code":"TARGET_AMBIGUOUS","message":"two controls match"}"#;
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_held_result(&mut mock, &repo, target, 4);
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(receipt.cleanup["metro"].starts_with("held: "));
    assert!(receipt.held.is_some());

    let origin = r#"{"verdict":"REFUSED","code":"METRO_ORIGIN_MISMATCH","message":"scriptURL port 8081 != 8791"}"#;
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_admitted_result(&mut mock, &repo, origin, 4);
    script_teardown(&mut mock);
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(receipt.held.is_none());
}

#[test]
fn an_admitted_press_not_registered_refusal_holds() {
    let refusal = r#"{"verdict":"REFUSED","code":"PRESS_NOT_REGISTERED","message":"selection remains unobservable"}"#;
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_held_result(&mut mock, &repo, refusal, 4);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(receipt.cleanup["metro"].starts_with("held: "));
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert!(receipt.cleanup["device_lease"].starts_with("held: "));
    assert!(receipt.held.is_some());
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert!(record.resources.metro.is_some());
    assert!(record.resources.lease.is_some());
    assert_eq!(record.held, receipt.held);
}

#[test]
fn qaren_cleanup_releases_a_held_run() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_held_walk(&mut mock, &repo);
    let req = request(&repo, &app, 30);
    let receipt = run(&mut mock, &req);
    assert!(receipt.held.is_some());
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    let owner_pid = record.prepare.as_ref().unwrap().pid;
    let lease = record.resources.lease.unwrap();

    let mut cleanup = MockRunner::new();
    cleanup.expect_run(
        &format!("ps -p {owner_pid} -o lstart="),
        CmdOutput::success(""),
    );
    script_metro_teardown(&mut cleanup, UDID, Some(hosts_absent()));
    let receipt = qaren::commands::cleanup::cleanup(&mut cleanup, &req.runs_root, &run_id());

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(cleanup.remaining(), 0, "{:?}", labels(&cleanup));
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lease.lock_dir.exists());
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
}

#[test]
fn a_stale_held_port_record_preserves_foreign_listener_advice() {
    let (held_repo, held_app) = app_repo();
    let mut holder = MockRunner::new();
    script_held_walk(&mut holder, &held_repo);
    let held_req = request(&held_repo, &held_app, 30);
    assert!(run(&mut holder, &held_req).held.is_some());

    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_until_lease(&mut mock, &repo);
    mock.expect_run("lsof", CmdOutput::success("12345\n"));
    let mut req = request(&repo, &app, 30);
    req.runs_root = held_req.runs_root;

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::MetroPortOccupied
    );
    assert!(receipt
        .failure
        .unwrap()
        .next_action
        .contains("foreign listener"));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(holder.remaining(), 0);
}

#[test]
fn status_reports_a_held_run_and_its_release_command() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_held_walk(&mut mock, &repo);
    let req = request(&repo, &app, 30);
    run(&mut mock, &req);

    // Metro died meanwhile: the live probes say so while the record still names the hold.
    let mut probes = MockRunner::new();
    probes.expect_run("lsof", free_port());
    probes.expect_run("simctl list devices -j", CmdOutput::failed(1, ""));
    let receipt = qaren::commands::status::status(&mut probes, &req.runs_root, &run_id());

    assert_eq!(probes.remaining(), 0, "{:?}", labels(&probes));
    assert_eq!(receipt.outcomes["metro_port_owned"], "fail");
    assert_eq!(receipt.outcomes["device_lease_held"], "pass");
    assert!(
        receipt.outcomes["held"].starts_with("retained for inspection since ")
            && receipt.outcomes["held"].ends_with(": metro, simulator, device_lease"),
        "{}",
        receipt.outcomes["held"]
    );
    assert!(receipt.held.is_some());
    assert!(
        receipt.next_action.ends_with(&format!(
            "qaren cleanup {} --json. It attempts to release this run's recorded resources; check the cleanup receipt for the result.",
            run_id()
        )),
        "{}",
        receipt.next_action
    );
}

#[test]
fn no_hold_keeps_the_normal_teardown_after_a_failed_check() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_admitted_result(&mut mock, &repo, HELD_FAIL, 1);
    script_teardown(&mut mock);
    let mut req = request(&repo, &app, 30);
    req.hold = Some(false);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(receipt.held.is_none());
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.held.is_none());
}

#[test]
fn every_core_refusal_code_ends_through_teardown() {
    for (code, expected) in [
        ("METRO_ORIGIN_MISMATCH", FailureCode::MetroOriginMismatch),
        ("PLAN_UNPARSEABLE", FailureCode::PlanUnparseable),
        ("BLOCK_START_MISSING", FailureCode::BlockStartMissing),
        ("LANE_NOT_WARM", FailureCode::LaneNotWarm),
        ("JEV_AUTH_FAILED", FailureCode::JevAuthFailed),
        ("JEV_REQUEST_INVALID", FailureCode::JevRequestInvalid),
        ("JEV_UNREACHABLE", FailureCode::JevUnreachable),
        ("RUN_CANCELLED", FailureCode::RunCancelled),
        ("OTHER", FailureCode::CoreRefused),
        ("DEV_MENU_HIDE_UNVERIFIED", FailureCode::CoreRefused),
        (
            "DEV_MENU_HIDE_UNVERIFIED_READ_FAILED",
            FailureCode::CoreRefused,
        ),
        (
            "DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN",
            FailureCode::CoreRefused,
        ),
        (
            "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_TIMEOUT",
            FailureCode::CoreRefused,
        ),
        (
            "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED",
            FailureCode::CoreRefused,
        ),
        (
            "DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD",
            FailureCode::CoreRefused,
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let refusal = serde_json::json!({
            "verdict": "REFUSED", "code": code, "message": "walk refused"
        });
        let stdout = if code == "DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD" {
            format!(
                "{}\n{}\n",
                envelope(2, "row", &row(0, "step")),
                envelope(3, "result", &refusal.to_string())
            )
        } else {
            format!(
                "{}\n{}\n",
                envelope(2, "admitted", "{}"),
                envelope(3, "result", &refusal.to_string())
            )
        };
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let (receipt, events) = run_with_events(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, expected, "{code}");
        assert_eq!(failure.detail, format!("{code}: walk refused"), "{code}");
        let expected_action = match code {
            "DEV_MENU_HIDE_UNVERIFIED_READ_FAILED" | "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_TIMEOUT" =>
                "re-run once without --fresh-install or --restart-device; if build work is active, wait for it to finish first",
            "DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN" | "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED" =>
                "re-run once without --fresh-install; if it persists, report the value-free refusal",
            "DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD" =>
                "re-run once without --fresh-install or --restart-device; if it refuses again, open the app's dev menu on this install and switch the tools button off (it stays off), then re-run",
            _ => "resolve the refusal, then re-run",
        };
        assert_eq!(failure.next_action, expected_action, "{code}");

        assert_eq!(receipt.cleanup["device_lease"], "removed", "{code}");
        let cleanup = events
            .iter()
            .position(|event| {
                event["event"] == "stage"
                    && event["payload"]["name"] == "cleanup"
                    && event["payload"]["state"] == "passed"
            })
            .unwrap_or_else(|| panic!("{code}: no completed cleanup stage"));
        let end = events
            .iter()
            .position(|event| event["event"] == "end")
            .unwrap();
        assert!(cleanup < end, "{code}");
        assert_eq!(mock.remaining(), 0, "{code}");
    }
}

// AI-515: a walk-time runner-down refusal from the core child reaches the receipt with the ordered
// recovery ladder naming QaReN's runner; an open-time runner-start refusal under the same code keeps
// the generic next step.
#[test]
fn a_walk_time_runner_down_refusal_carries_the_recovery_ladder_on_the_receipt() {
    let walk_time = "QaReN's own device runner stopped answering before this step sent anything, and QaReN could not bring it back; nothing was sent to the app, and neither the app nor the plan is the cause";
    for (code, message, ladder, device_rung) in [
        ("RN_FAST_RUNNER_DOWN", walk_time, true, "restart the simulator"),
        ("RN_ANDROID_RUNNER_DOWN", walk_time, true, "restart it ("),
        (
            "RN_FAST_RUNNER_START_TIMEOUT",
            "QaReN's own iOS runner did not finish starting; the app and the plan are not the cause. Start 1: XCTest had not started the runner's test after 30.0 s. QaReN did not start it again: the interrupted start had not exited 30.0 s after its interrupt.",
            true,
            "restart the simulator",
        ),
        (
            "RN_FAST_RUNNER_START_TIMEOUT",
            "[private output withheld]",
            true,
            "restart the simulator",
        ),
        (
            "RN_FAST_RUNNER_DOWN",
            "Failed to start device runner: iOS runner did not become ready",
            false,
            "",
        ),
        (
            "RN_ANDROID_RUNNER_DOWN",
            "Failed to start device runner: qaren-android-runner source build failed",
            false,
            "",
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let refusal = serde_json::json!({ "verdict": "REFUSED", "code": code, "message": message });
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "admitted", "{}"),
            envelope(3, "result", &refusal.to_string())
        );
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.detail, format!("{code}: {message}"), "{code}");
        let next = failure.next_action.as_str();
        if ladder {
            assert!(next.starts_with("QaReN's own"), "{code}: {next}");
            let rungs = [
                "re-run once",
                device_rung,
                "rebuilding the app does not help",
                "qaren cleanup",
            ];
            let positions: Vec<usize> = rungs
                .iter()
                .map(|rung| {
                    next.find(rung)
                        .unwrap_or_else(|| panic!("{code}: missing {rung:?} in {next}"))
                })
                .collect();
            assert!(positions.windows(2).all(|w| w[0] < w[1]), "{code}: {next}");
            assert!(next.contains("ask the user first"), "{code}");
            if code == "RN_FAST_RUNNER_START_TIMEOUT" {
                assert_eq!(failure.code, FailureCode::CoreRefused, "{code}");
                assert!(next.contains("deadlines.attach_seconds"), "{next}");
                assert!(!next.contains("RN_FAST_RUNNER_READY_TIMEOUT_MS"), "{next}");
            }
        } else {
            assert_eq!(next, "resolve the refusal, then re-run", "{code}");
        }
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{code}");
        assert_eq!(mock.remaining(), 0, "{code}");
    }
}

#[test]
fn keyboard_refusal_carries_submit_control_advice_even_with_private_prose_withheld() {
    for (code, message) in [
        ("KEYBOARD_ENTER_UNAVAILABLE", "[private output withheld]"),
        (
            "KEYBOARD_PLATFORM_UNSUPPORTED",
            "Keyboard Enter and Keyboard Done are unavailable. Tap the app's own submit control.",
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let refusal = serde_json::json!({
            "verdict": "REFUSED", "code": code, "message": message, "videoPublication": "unknown"
        });
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "row", &row(0, "step")),
            envelope(3, "result", &refusal.to_string())
        );
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused, "{code}");
        assert_eq!(failure.detail, format!("{code}: {message}"));
        assert_eq!(failure.next_action, "Tap the app's own submit control.");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{code}");
        assert_eq!(mock.remaining(), 0, "{code}");
    }
}

const KEYBOARD_REFUSAL_MESSAGE: &str =
    "Keyboard Enter and Keyboard Done are unavailable. Tap the app's own submit control.";

fn keyboard_preflight_refusal(code: &str, message: &str) -> CmdOutput {
    CmdOutput {
        exit_code: Some(4),
        stdout: serde_json::json!({
            "ok": false, "code": code, "message": message, "jev": probe_json()
        })
        .to_string(),
        ..Default::default()
    }
}

// Only the preflight children are scripted, so the first device, build or session call panics.
fn script_keyboard_preflight(mock: &mut MockRunner, required: &[&str], refusal: CmdOutput) {
    mock.environment
        .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(
            &serde_json::json!({"ok":true,"inputProtocol":1,"requiredInputs":required}).to_string(),
        ),
    );
    mock.expect_run("walk.js --preflight-stdin", refusal);
}

#[test]
fn keyboard_steps_refuse_at_preflight_before_any_device_preparation() {
    for (platform, code) in [
        (Platform::Ios, "KEYBOARD_PLATFORM_UNSUPPORTED"),
        (Platform::Android, "KEYBOARD_ENTER_UNAVAILABLE"),
    ] {
        for path in ["warm", "cold", "cold-restart", "installed-app", "strict-input"] {
            if platform == Platform::Android && ["cold-restart", "installed-app"].contains(&path) {
                continue;
            }
            let (repo, app) = app_repo();
            let (mut req, mut mock) = if platform == Platform::Android {
                (android_request(&repo, &app), android_mock())
            } else {
                (request(&repo, &app, 30), MockRunner::new())
            };
            match (platform, path) {
                (Platform::Ios, "cold") => {
                    req.device = Some(UDID.into());
                    req.boot_device = true;
                    req.shutdown_device_on_exit = true;
                    req.fresh_install = true;
                }
                (Platform::Ios, "cold-restart") => {
                    req.device = Some(UDID.into());
                    req.restart_device = true;
                    req.fresh_install = true;
                }
                (Platform::Android, "cold") => {
                    req.device = Some("emulator-5554".into());
                    req.fresh_install = true;
                }
                (_, "installed-app") => req.installed_app = true,
                _ => {}
            }
            let required: &[&str] = if path == "strict-input" {
                &["PIN"]
            } else {
                &[]
            };
            script_keyboard_preflight(
                &mut mock,
                required,
                keyboard_preflight_refusal(code, KEYBOARD_REFUSAL_MESSAGE),
            );
            let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(
                required
                    .iter()
                    .map(|name| (format!("QAREN_INPUT_{name}").into(), "synthetic-pin".into())),
            ));
            let receipt = qaren::redact::with_input_scope(inputs, || run(&mut mock, &req));

            assert_eq!(receipt.result, ReceiptResult::Refused, "{code} {path}");
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.phase, "preflight", "{code} {path}");
            assert_eq!(failure.code, FailureCode::CoreRefused, "{code} {path}");
            assert_eq!(
                failure.detail,
                format!("{code}: {KEYBOARD_REFUSAL_MESSAGE}"),
                "{path}"
            );
            assert_eq!(failure.next_action, "Tap the app's own submit control.");
            assert_eq!(receipt.run_id, "none", "{code} {path}");
            assert_eq!(receipt.preflight_jev.as_ref().map(|jev| jev.calls), Some(1));
            assert_eq!(mock.remaining(), 0, "{code} {path}");
            assert_eq!(mock.calls.len(), 3, "{code} {path}");
            assert!(!repo.join(".locks").exists());
            assert!(!repo.join("runs").exists());
            assert!(!receipt.to_json().contains("synthetic-pin"));
            let sent: serde_json::Value =
                serde_json::from_slice(&mock.private_inputs[1]).unwrap();
            assert_eq!(sent["phase"], "plan-preflight", "{code} {path}");
            let name = if platform == Platform::Ios { "ios" } else { "android" };
            assert_eq!(sent["platform"], name, "{code} {path}");
            assert_eq!(
                sent["quotedOnly"].as_bool(),
                (path == "installed-app").then_some(true)
            );
            let expected = if path == "strict-input" {
                serde_json::json!({"PIN": "synthetic-pin"})
            } else {
                serde_json::json!({})
            };
            assert_eq!(sent["inputs"], expected, "{code} {path}");
            assert!(sent.get("physicalIphone").is_none(), "{code} {path}");
        }
    }
}

#[test]
fn keyboard_preflight_refusals_need_the_platform_code_and_an_untimed_typed_reply() {
    let valid = keyboard_preflight_refusal("KEYBOARD_ENTER_UNAVAILABLE", KEYBOARD_REFUSAL_MESSAGE);
    let mut cases = vec![
        (
            Platform::Android,
            keyboard_preflight_refusal("KEYBOARD_PLATFORM_UNSUPPORTED", KEYBOARD_REFUSAL_MESSAGE),
        ),
        (Platform::Ios, valid.clone()),
        (
            Platform::Android,
            CmdOutput {
                timed_out: true,
                ..valid.clone()
            },
        ),
        (
            Platform::Android,
            CmdOutput {
                exit_code: Some(0),
                ..valid.clone()
            },
        ),
    ];
    let fields: serde_json::Value = serde_json::from_str(&valid.stdout).unwrap();
    for (field, value) in [
        ("ok", Some(serde_json::json!(true))),
        ("message", Some(serde_json::json!(7))),
        ("message", None),
        ("prepared", Some(serde_json::json!({"blocks": []}))),
    ] {
        let mut changed = fields.clone();
        match value {
            Some(value) => changed[field] = value,
            None => drop(changed.as_object_mut().unwrap().remove(field)),
        }
        cases.push((
            Platform::Android,
            CmdOutput {
                stdout: changed.to_string(),
                ..valid.clone()
            },
        ));
    }
    for (platform, refusal) in cases {
        let (repo, app) = app_repo();
        let (req, mut mock) = if platform == Platform::Android {
            (android_request(&repo, &app), android_mock())
        } else {
            (request(&repo, &app, 30), MockRunner::new())
        };
        script_keyboard_preflight(&mut mock, &[], refusal);
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::JevUnreachable, "{:?}", failure);
        assert!(!failure.detail.contains("KEYBOARD_"), "{:?}", failure);
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn a_preflight_keyboard_refusal_renders_only_the_cli_copy_for_its_code() {
    let (repo, app) = app_repo();
    let mut mock = android_mock();
    script_keyboard_preflight(
        &mut mock,
        &[],
        keyboard_preflight_refusal("KEYBOARD_ENTER_UNAVAILABLE", "synthetic-private-prose"),
    );
    let receipt = run(&mut mock, &android_request(&repo, &app));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert_eq!(
        failure.detail,
        format!("KEYBOARD_ENTER_UNAVAILABLE: {KEYBOARD_REFUSAL_MESSAGE}")
    );
    assert_eq!(failure.next_action, "Tap the app's own submit control.");
    assert!(!receipt.to_json().contains("synthetic-private-prose"));
    assert_eq!(mock.remaining(), 0);
}

const DOUBLE_TAP_ANDROID_MESSAGE: &str = "Double tap is available on iOS only; nothing was sent.";

#[test]
fn an_android_double_tap_refuses_at_preflight_before_any_device_preparation() {
    let (repo, app) = app_repo();
    let mut mock = android_mock();
    script_keyboard_preflight(
        &mut mock,
        &[],
        keyboard_preflight_refusal("DOUBLE_TAP_UNSUPPORTED", DOUBLE_TAP_ANDROID_MESSAGE),
    );
    let receipt = run(&mut mock, &android_request(&repo, &app));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.phase, "preflight");
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert_eq!(
        failure.detail,
        format!("DOUBLE_TAP_UNSUPPORTED: {DOUBLE_TAP_ANDROID_MESSAGE}")
    );
    assert_eq!(
        failure.next_action,
        "Double tap runs on iOS only. On Android, remove the Double tap line or run the plan on an iOS simulator."
    );
    assert_eq!(receipt.run_id, "none");
    assert_eq!(mock.remaining(), 0);
    assert_eq!(mock.calls.len(), 3);
    assert!(!repo.join(".locks").exists());
    assert!(!repo.join("runs").exists());
}

#[test]
fn a_double_tap_preflight_reply_counts_only_on_android_with_its_fixed_copy() {
    for (platform, message) in [
        (Platform::Ios, DOUBLE_TAP_ANDROID_MESSAGE),
        (Platform::Android, "synthetic-private-prose"),
    ] {
        let (repo, app) = app_repo();
        let (req, mut mock) = if platform == Platform::Android {
            (android_request(&repo, &app), android_mock())
        } else {
            (request(&repo, &app, 30), MockRunner::new())
        };
        script_keyboard_preflight(
            &mut mock,
            &[],
            keyboard_preflight_refusal("DOUBLE_TAP_UNSUPPORTED", message),
        );
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::JevUnreachable, "{:?}", failure);
        assert!(!receipt.to_json().contains("synthetic-private-prose"));
        assert_eq!(mock.remaining(), 0);
    }
}

const KEYBOARD_HIDE_IOS_MESSAGE: &str =
    "Hide the keyboard is not available on iOS; nothing was sent.";
const KEYBOARD_HIDE_IOS_NEXT: &str =
    "Hide the keyboard runs on Android only. On iOS, tap plain text on the screen, such as a heading, or a control that closes the keyboard.";

#[test]
fn an_ios_hide_plan_refuses_at_preflight_with_hide_advice_before_any_device_preparation() {
    for (path, plan) in [
        (
            "warm",
            "1. Tap \"Name\"\n2. Hide the keyboard\n✓ \"Saved\"\n",
        ),
        (
            "cold",
            "### Open\n1. Tap \"Tasks\"\n### Close\n1. Hide the keyboard\n2. Tap \"Done\"\n",
        ),
        ("cold-restart", "1. Hide the keyboard\n"),
        ("installed-app", "1. Tap \"Name\"\n2. Hide the keyboard\n"),
        (
            "strict-input",
            "1. Fill \"pin\" with input PIN\n2. Hide the keyboard\n",
        ),
    ] {
        let (repo, app) = app_repo();
        std::fs::write(app.join("plan.md"), plan).unwrap();
        let mut req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        match path {
            "cold" => {
                req.device = Some(UDID.into());
                req.boot_device = true;
                req.shutdown_device_on_exit = true;
                req.fresh_install = true;
            }
            "cold-restart" => {
                req.device = Some(UDID.into());
                req.restart_device = true;
                req.fresh_install = true;
            }
            "installed-app" => req.installed_app = true,
            _ => {}
        }
        let required: &[&str] = if path == "strict-input" {
            &["PIN"]
        } else {
            &[]
        };
        script_keyboard_preflight(
            &mut mock,
            required,
            keyboard_preflight_refusal("KEYBOARD_PLATFORM_UNSUPPORTED", KEYBOARD_HIDE_IOS_MESSAGE),
        );
        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(
            required
                .iter()
                .map(|name| (format!("QAREN_INPUT_{name}").into(), "synthetic-pin".into())),
        ));
        let receipt = qaren::redact::with_input_scope(inputs, || run(&mut mock, &req));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{path}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.phase, "preflight", "{path}");
        assert_eq!(failure.code, FailureCode::CoreRefused, "{path}");
        assert_eq!(
            failure.detail,
            format!("KEYBOARD_PLATFORM_UNSUPPORTED: {KEYBOARD_HIDE_IOS_MESSAGE}"),
            "{path}"
        );
        assert_eq!(failure.next_action, KEYBOARD_HIDE_IOS_NEXT, "{path}");
        assert_eq!(receipt.run_id, "none", "{path}");
        assert_eq!(receipt.preflight_jev.as_ref().map(|jev| jev.calls), Some(1));
        assert_eq!(mock.remaining(), 0, "{path}");
        assert_eq!(mock.calls.len(), 3, "{path}");
        assert!(!repo.join(".locks").exists());
        assert!(!repo.join("runs").exists());
        assert!(!receipt.to_json().contains("synthetic-pin"));
        let sent: serde_json::Value = serde_json::from_slice(&mock.private_inputs[1]).unwrap();
        assert_eq!(sent["phase"], "plan-preflight", "{path}");
        assert_eq!(sent["platform"], "ios", "{path}");
        assert_eq!(sent["plan"], plan, "{path}");
    }
}

#[test]
fn only_the_fixed_ios_hide_reply_earns_hide_advice() {
    // Any other iOS prose keeps the Enter/Done copy and advice, and is never echoed.
    for message in [
        "synthetic-private-prose".to_string(),
        format!("{KEYBOARD_HIDE_IOS_MESSAGE} synthetic-suffix"),
        format!("{KEYBOARD_HIDE_IOS_MESSAGE} "),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_keyboard_preflight(
            &mut mock,
            &[],
            keyboard_preflight_refusal("KEYBOARD_PLATFORM_UNSUPPORTED", &message),
        );
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused, "{message}");
        assert_eq!(
            failure.detail,
            format!("KEYBOARD_PLATFORM_UNSUPPORTED: {KEYBOARD_REFUSAL_MESSAGE}")
        );
        assert_eq!(failure.next_action, "Tap the app's own submit control.");
        let json = receipt.to_json();
        assert!(!json.contains("synthetic-private-prose"));
        assert!(!json.contains("synthetic-suffix"));
        assert_eq!(mock.remaining(), 0, "{message}");
    }

    // The Hide reply is iOS-only: Android with either code earns no Hide advice.
    for code in [
        "KEYBOARD_PLATFORM_UNSUPPORTED",
        "KEYBOARD_ENTER_UNAVAILABLE",
    ] {
        let (repo, app) = app_repo();
        let mut mock = android_mock();
        script_keyboard_preflight(
            &mut mock,
            &[],
            keyboard_preflight_refusal(code, KEYBOARD_HIDE_IOS_MESSAGE),
        );
        let receipt = run(&mut mock, &android_request(&repo, &app));
        let failure = receipt.failure.as_ref().unwrap();
        if code == "KEYBOARD_ENTER_UNAVAILABLE" {
            assert_eq!(
                failure.detail,
                format!("KEYBOARD_ENTER_UNAVAILABLE: {KEYBOARD_REFUSAL_MESSAGE}")
            );
            assert_eq!(failure.next_action, "Tap the app's own submit control.");
        } else {
            assert_eq!(failure.code, FailureCode::JevUnreachable, "{:?}", failure);
            assert!(!failure.detail.contains("KEYBOARD_"), "{:?}", failure);
        }
        assert_eq!(mock.remaining(), 0, "{code}");
    }
}

#[test]
fn an_unresolved_metro_group_retains_the_device_lease_for_cleanup() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_admission(&mut mock);
    common::script_ios_deps(&mut mock);
    script_admission(&mut mock);
    script_non_dev_probe(&mut mock);
    script_app_presence(&mut mock, false);
    script_provision_after_probe(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    // Drift report, then the Metro group: alive, TERM, KILL, and the leader survives both.
    script_drift_status(&mut mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    script_app_process_record(&mut mock, UDID);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n"))); // leader survived
    mock.expect_run("ps", CmdOutput::success("S\n"));
    script_host_probe(&mut mock, UDID, hosts_absent());

    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;
    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(
        receipt.cleanup["metro"].starts_with("unresolved"),
        "{}",
        receipt.cleanup["metro"]
    );
    assert!(
        receipt.cleanup["device_lease"].starts_with("unresolved: retained: metro"),
        "{}",
        receipt.cleanup["device_lease"]
    );
    assert_eq!(
        receipt.next_action,
        format!("qaren cleanup {} --json", run_id())
    );
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Walking);
    assert!(
        record.resources.lease.is_some(),
        "the lease stays with the run until Metro is proven gone"
    );
    assert!(record.resources.metro.is_some());
    assert!(repo
        .join(".locks")
        .join(qaren::lease::lock_name(Platform::Ios, UDID))
        .exists());
}

#[test]
fn an_unreadable_disk_budget_fails_closed_before_any_claim() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    for tool in IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run(
        "QAREN_PNPM_LAUNCH_GROUP",
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", CmdOutput::failed(1, "df: No such file or directory"));

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_ne!(receipt.result, ReceiptResult::Pass);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PrereqMissing);
    assert_eq!(failure.phase, "preflight");
    assert!(
        failure.detail.contains("df could not report"),
        "{}",
        failure.detail
    );
    assert_eq!(receipt.run_id, "none");
    assert_eq!(mock.remaining(), 0);
    assert!(!repo
        .join(".locks")
        .join(qaren::lease::lock_name(Platform::Ios, UDID))
        .exists());
}

#[test]
fn a_core_group_survivor_retains_the_device_lease() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped_holding(
        "walk.js",
        9000,
        &pass_stdout(),
        Some(0),
        HoldStdout::Forever,
    );
    script_core_identity(&mut mock);
    script_drift_status(&mut mock);
    script_teardown_after_drift(
        &mut mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        None,
    );

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(
        receipt.cleanup["core"].starts_with("unresolved"),
        "{}",
        receipt.cleanup["core"]
    );
    assert_eq!(receipt.cleanup["metro"], "removed");
    assert!(receipt.cleanup["runner_host"].starts_with("refused: core quiescence"));
    assert!(!mock
        .calls
        .iter()
        .any(|spec| spec.rendered().contains("simctl terminate")));
    assert!(
        receipt.cleanup["device_lease"].starts_with("unresolved: retained: core"),
        "{}",
        receipt.cleanup["device_lease"]
    );
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert!(record.resources.lease.is_some());
    assert_eq!(record.phase, Phase::Walking);
}

const OTHER_UDID: &str = "76709EFC-0104-4A66-8908-F4F85A76F025";

fn booted_json_two() -> String {
    format!(
        r#"{{"devices":{{"com.apple.CoreSimulator.SimRuntime.iOS-26-5":[{{"udid":"{UDID}","name":"qa-company-app","state":"Booted","deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"}},{{"udid":"{OTHER_UDID}","name":"other","state":"Booted","deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"}}]}}}}"#
    )
}

fn script_preflight_booted(mock: &mut MockRunner, repo: &Path, booted: &str) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(mock, repo);
    mock.expect_run("simctl list devices -j", CmdOutput::success(booted));
}

#[test]
fn two_booted_simulators_refuse_without_a_device_and_borrow_the_named_one_with_it() {
    let (repo, app) = app_repo();
    let mut refusing = MockRunner::new();
    script_preflight_booted(&mut refusing, &repo, &booted_json_two());
    let receipt = run(&mut refusing, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::DeviceUnavailable
    );
    assert!(receipt
        .failure
        .as_ref()
        .unwrap()
        .detail
        .contains("2 booted"));
    assert_eq!(refusing.remaining(), 0);

    let mut mock = MockRunner::new();
    script_preflight_booted(&mut mock, &repo, &booted_json_two());
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    for tool in IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run(
        "QAREN_PNPM_LAUNCH_GROUP",
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren check\n"));
    mock.expect_run("lsof", free_port());
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, OTHER_UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown_core_host(
        &mut mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        OTHER_UDID,
        Some(hosts_absent()),
    );

    let mut req = request(&repo, &app, 30);
    req.device = Some(OTHER_UDID.to_string());
    let receipt = run(&mut mock, &req);
    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(
        record.resources.ios_simulator.as_ref().unwrap().udid,
        OTHER_UDID
    );
    assert!(
        repo.join(".locks")
            .join(qaren::lease::lock_name(Platform::Ios, UDID))
            .exists()
            == false
    );
}

#[test]
fn a_named_device_that_is_not_booted_refuses() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_booted(&mut mock, &repo, &booted_json());
    let mut req = request(&repo, &app, 30);
    req.device = Some(OTHER_UDID.to_string());
    let receipt = run(&mut mock, &req);
    assert_ne!(receipt.result, ReceiptResult::Pass);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(failure.detail.contains(OTHER_UDID), "{}", failure.detail);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn boot_device_requires_ios_and_an_exact_uuid_before_any_preflight() {
    for (boot, restart, shutdown_on_exit) in [
        (true, false, false),
        (false, true, false),
        (false, false, true),
    ] {
        for (platform, device, expected) in [
            (
                Platform::Android,
                Some(UDID),
                FailureCode::PlatformUnsupported,
            ),
            (Platform::Ios, None, FailureCode::DeviceUnavailable),
            (
                Platform::Ios,
                Some("booted"),
                FailureCode::DeviceUnavailable,
            ),
            (
                Platform::Ios,
                Some("qa-company-app"),
                FailureCode::DeviceUnavailable,
            ),
            (
                Platform::Ios,
                Some("1DC408C4-51DA-4C4F-ACA1-39881C916FDG"),
                FailureCode::DeviceUnavailable,
            ),
        ] {
            let (repo, app) = app_repo();
            let mut req = request(&repo, &app, 30);
            req.platform = platform;
            req.device = device.map(str::to_string);
            req.boot_device = boot;
            req.restart_device = restart;
            req.shutdown_device_on_exit = shutdown_on_exit;
            let mut mock = MockRunner::new();
            let receipt = run(&mut mock, &req);
            assert_eq!(receipt.result, ReceiptResult::Refused);
            assert_eq!(receipt.failure.unwrap().code, expected);
            assert!(mock.calls.is_empty());
            assert!(!req.lock_root.exists());
            assert!(!req.runs_root.exists());
        }
    }
    let (repo, app) = app_repo();
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.to_string());
    req.boot_device = true;
    req.restart_device = true;
    let mut mock = MockRunner::new();
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::DeviceUnavailable
    );
    assert!(mock.calls.is_empty());
    assert!(!req.lock_root.exists());
    assert!(!req.runs_root.exists());
}

const ADB_CLIENT_41: &str = "Android Debug Bridge version 1.0.41\nVersion 36.0.0-13206524\nInstalled as /sdk/platform-tools/adb\n";
const EMULATOR: &str = "emulator-5554";
const ANDROID_TOOLS: &[&str] = &["git", "pnpm", "node", "lsof", "curl", "ps", "java"];
const ONE_EMULATOR: &str = "List of devices attached\nemulator-5554\tdevice\n\n";
const EMULATOR_OFFLINE: &str = "List of devices attached\nemulator-5554\toffline\n\n";
const NO_DEVICES: &str = "List of devices attached\n\n";

// A real platform-tools/adb file: the borrow and the prereq check both require it on disk.
fn android_request(repo: &Path, app: &Path) -> RunRequest {
    let home = repo.join("sdk");
    std::fs::create_dir_all(home.join("platform-tools")).unwrap();
    std::fs::write(home.join("platform-tools/adb"), "").unwrap();
    let mut req = request(repo, app, 30);
    req.platform = Platform::Android;
    req.android_home = Some(home.to_string_lossy().into_owned());
    req
}

fn android_mock() -> MockRunner {
    let mut mock = MockRunner::new();
    mock.adb_servers.push((5037, 41));
    mock
}

fn script_borrow(mock: &mut MockRunner, devices: &str, serial: &str) {
    script_borrow_api(mock, devices, serial, 37);
}

fn script_borrow_api(mock: &mut MockRunner, devices: &str, serial: &str, api: u16) {
    script_borrow_abi(mock, devices, serial, api, "x86_64");
}

fn script_borrow_abi(mock: &mut MockRunner, devices: &str, serial: &str, api: u16, abi: &str) {
    script_borrow_until_lock_read(mock, devices, serial, api, abi);
    script_lock_read(mock, POWER, WINDOW_POLICY);
}

fn script_borrow_until_lock_read(mock: &mut MockRunner, devices: &str, serial: &str, api: u16, abi: &str) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb devices", CmdOutput::success(devices));
    mock.expect_run(
        &format!("-s {serial} shell getprop sys.boot_completed"),
        CmdOutput::success("1\n"),
    );
    mock.expect_run(
        "getprop ro.build.version.sdk",
        CmdOutput::success(&format!("{api}\n")),
    );
    mock.expect_run(
        "getprop ro.product.cpu.abi",
        CmdOutput::success(&format!("{abi}\n")),
    );
    mock.expect_run(
        &format!("-s {serial} emu avd name"),
        CmdOutput::success("Pixel_9_API_37\r\nOK\r\n"),
    );
}

// `dumpsys power` and `dumpsys window policy` in the Android 11 layout, awake with the keyguard hidden.
const POWER: &str = include_str!("fixtures/android-dumpsys-power.txt");
const WINDOW_POLICY: &str = include_str!("fixtures/android-window-policy.txt");

// The two reads of the lock check, at selection and again just before the install.
fn script_lock_read(mock: &mut MockRunner, power: &str, window: &str) {
    mock.expect_run("shell dumpsys power", CmdOutput::success(power));
    mock.expect_run("shell dumpsys window policy", CmdOutput::success(window));
}

// A lock state that refuses is believed once it has read that way for 10 s: at once, then every 2 s.
fn script_refusing_lock_reads(mock: &mut MockRunner, power: &str, window: &str) {
    for _ in 0..6 {
        script_lock_read(mock, power, window);
    }
}

// Node, plan preflight, the borrow, candidate, prereqs, disk and self identity, then the Metro port after the lease.
fn script_android_preflight(mock: &mut MockRunner, repo: &Path, devices: &str, serial: &str) {
    script_android_preflight_requiring(mock, repo, devices, serial, &[], &[]);
}

fn script_android_preflight_requiring(
    mock: &mut MockRunner,
    repo: &Path,
    devices: &str,
    serial: &str,
    required: &[&str],
    non_secret: &[&str],
) {
    script_android_preflight_api(mock, repo, devices, serial, required, non_secret, 37);
}

fn script_android_preflight_api(
    mock: &mut MockRunner,
    repo: &Path,
    devices: &str,
    serial: &str,
    required: &[&str],
    non_secret: &[&str],
    api: u16,
) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan_requiring(mock, repo, required, non_secret);
    script_borrow_api(mock, devices, serial, api);
    script_android_after_borrow(mock, repo);
}

// Candidate, prereqs, disk and self identity, then the Metro port after the lease.
fn script_android_after_borrow(mock: &mut MockRunner, repo: &Path) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    for tool in ANDROID_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run(
        "QAREN_PNPM_LAUNCH_GROUP",
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren check\n"));
    mock.expect_run("lsof", free_port());
}

fn adb_calls(mock: &MockRunner) -> Vec<String> {
    mock.calls
        .iter()
        .filter(|c| c.program.ends_with("/adb"))
        .map(|c| c.args.join(" "))
        .collect()
}

// A second `qaren cleanup` of a borrowed run that cleaned itself reports clean and touches no device.
fn assert_a_repeat_cleanup_is_clean_and_silent(runs_root: &Path, run_id: &str) {
    let record = RunRecord::load(runs_root, run_id).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.resources.lease.is_none());
    let mut again = MockRunner::new();
    // A phone record makes cleanup prove its owner gone first; an emulator record no longer needs to.
    if record.resources.android_device.is_some() {
        let owner_pid = record.prepare.as_ref().unwrap().pid;
        again.expect_run(
            &format!("ps -p {owner_pid} -o lstart="),
            CmdOutput::success(""),
        );
    }

    let receipt = qaren::commands::cleanup::cleanup(&mut again, runs_root, run_id);

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert!(receipt.failure.is_none(), "{:?}", receipt.failure);
    assert!(adb_calls(&again).is_empty(), "{:?}", adb_calls(&again));
    assert_eq!(again.remaining(), 0);
    assert_eq!(
        RunRecord::load(runs_root, run_id).unwrap().phase,
        Phase::Cleaned
    );
}

fn no_ios_or_expo_android_build(mock: &MockRunner) {
    for call in &mock.calls {
        let rendered = call.rendered();
        assert!(
            !rendered.contains("xcrun") && !rendered.contains("run:android"),
            "{rendered}"
        );
    }
}

// Install by serial → reverse → Metro → deeplink → readiness → verify → walk → teardown.
fn script_android_launch_walk_teardown(mock: &mut MockRunner) {
    script_android_launch_walk_release(mock, false);
}

fn script_android_launch_walk_release(mock: &mut MockRunner, runner_running: bool) {
    script_android_launch(mock, 0);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
    script_android_walk_release(mock, runner_running);
}

// Install, reverse, Metro and the deeplink, then `no_pid_ticks` readiness ticks without the app process.
fn script_android_launch(mock: &mut MockRunner, no_pid_ticks: usize) {
    script_lock_read(mock, POWER, WINDOW_POLICY);
    script_android_install_launch(mock, no_pid_ticks);
}

fn script_android_app_not_installed(mock: &mut MockRunner) {
    mock.expect_run(REUSE_PATH_COMMAND, CmdOutput::failed(1, ""));
}

fn script_android_reuse_launch(mock: &mut MockRunner, no_pid_ticks: usize) {
    script_lock_read(mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(mock);
    script_android_install_launch(mock, no_pid_ticks);
}

fn script_android_reuse_walk_release(mock: &mut MockRunner, runner_running: bool) {
    script_android_reuse_launch(mock, 0);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
    script_android_walk_release(mock, runner_running);
}

fn script_android_reuse_walk_teardown(mock: &mut MockRunner) {
    script_android_reuse_walk_release(mock, false);
}

// The dev-client button is already off: the user read, one process read, one preference read, no write.
fn script_android_dev_button_hidden(mock: &mut MockRunner) {
    mock.expect_run("get-current-user", CmdOutput::success("0\n"));
    mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
    mock.expect_run(
        "run-as",
        CmdOutput::success(
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
        ),
    );
}

fn script_android_install_launch(mock: &mut MockRunner, no_pid_ticks: usize) {
    script_android_install_launch_probe(
        mock,
        no_pid_ticks,
        Some(CmdOutput::success("")),
        script_android_dev_button_hidden,
    );
}

// `probe` answers Metro's request probe before the manifest request; `None` when none is issued.
fn script_android_install_launch_probe(
    mock: &mut MockRunner,
    no_pid_ticks: usize,
    probe: Option<CmdOutput>,
    dev_button: impl FnOnce(&mut MockRunner),
) {
    mock.expect_run(
        "install -r -d",
        CmdOutput::success("Performing Streamed Install\nSuccess\n"),
    );
    script_android_after_install(mock, no_pid_ticks, probe, dev_button);
}

// How the Android Metro start reads the effective pnpm options, and what the listener reads after
// Metro answered show.
struct AndroidMetro {
    options: CmdOutput,
    // The reads that prove the port's owner is in Metro's group, by command hint.
    owner: Vec<(&'static str, CmdOutput)>,
    listeners: Vec<CmdOutput>,
    // Reads that place a listener beyond loopback in a process group, by command hint.
    wider_owner: Vec<(&'static str, CmdOutput)>,
    dev_button: fn(&mut MockRunner),
    launch: CmdOutput,
}

impl Default for AndroidMetro {
    fn default() -> Self {
        AndroidMetro {
            options: CmdOutput::success("undefined\n"),
            owner: vec![
                ("lsof", CmdOutput::success("6001")),
                ("ps", CmdOutput::success("6000")),
            ],
            listeners: vec![common::listening(&[(6001, "127.0.0.1:8791")])],
            wider_owner: Vec::new(),
            dev_button: script_android_dev_button_hidden,
            launch: CmdOutput::success("Starting: Intent"),
        }
    }
}

fn script_android_after_install(
    mock: &mut MockRunner,
    no_pid_ticks: usize,
    probe: Option<CmdOutput>,
    dev_button: impl FnOnce(&mut MockRunner),
) {
    script_android_after_install_metro(
        mock,
        no_pid_ticks,
        probe,
        dev_button,
        AndroidMetro::default(),
    );
}

// The reuse route through the first app tick that finds the app's process, with this Metro.
fn script_android_reuse_launch_metro(mock: &mut MockRunner, metro: AndroidMetro) {
    script_lock_read(mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(mock);
    mock.expect_run(
        "install -r -d",
        CmdOutput::success("Performing Streamed Install\nSuccess\n"),
    );
    let dev_button = metro.dev_button;
    script_android_after_install_metro(mock, 0, Some(CmdOutput::success("")), dev_button, metro);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
}

fn script_android_after_install_metro(
    mock: &mut MockRunner,
    no_pid_ticks: usize,
    probe: Option<CmdOutput>,
    dev_button: impl FnOnce(&mut MockRunner),
    metro: AndroidMetro,
) {
    let launch = metro.launch.clone();
    script_android_reverse_and_metro(mock, probe, metro);
    dev_button(mock);
    mock.expect_run("am start", launch);
    for _ in 0..no_pid_ticks {
        script_android_app_tick(mock, CmdOutput::failed(1, ""));
    }
}

// The Metro reverse, Metro's start and readiness, through the manifest warm-up.
fn script_android_reverse_and_metro(
    mock: &mut MockRunner,
    probe: Option<CmdOutput>,
    metro: AndroidMetro,
) {
    mock.expect_run(
        "reverse --no-rebind tcp:8791 tcp:8791",
        CmdOutput::success("8791\n"),
    );
    mock.expect_run("pnpm config get node-options", metro.options);
    mock.expect_spawn(
        "expo start",
        Spawned {
            pid: 6000,
            pgid: 6000,
        },
    );
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("node expo start"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("S"));
    for (hint, read) in metro.owner {
        mock.expect_run(hint, read);
    }
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    for read in metro.listeners {
        mock.expect_run(common::LISTEN_READ, read);
    }
    for (hint, read) in metro.wider_owner {
        mock.expect_run(hint, read);
    }
    if let Some(probe) = probe {
        mock.expect_run("qaren-request-probe", probe);
    }
    mock.expect_run("expo-platform", CmdOutput::success(""));
}

fn script_android_app_tick(mock: &mut MockRunner, pidof: CmdOutput) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "pm path com.rndevagent.testapp",
        CmdOutput::success("package:/data/app/~~x/com.rndevagent.testapp/base.apk\n"),
    );
    mock.expect_run("pidof com.rndevagent.testapp", pidof);
}

fn script_android_walk_release(mock: &mut MockRunner, runner_running: bool) {
    script_android_walk(mock);
    script_borrowed_release(mock, runner_running);
}

// The walk, then teardown up to the borrowed-emulator release.
fn script_android_walk(mock: &mut MockRunner) {
    script_android_walk_result(mock, &pass_stdout(), 0);
}

fn script_android_walk_result(mock: &mut MockRunner, stdout: &str, exit: i32) {
    script_android_walk_exit(mock, stdout, Some(exit));
}

fn script_android_walk_exit(mock: &mut MockRunner, stdout: &str, exit: Option<i32>) {
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_drift_status(mock);
    mock.expect_spawn_piped("walk.js", 9000, stdout, exit);
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    // No later check may continue from a mocked run, so nothing reads which app process it left.
    if mock.built_core.is_none() {
        script_android_app_identity(mock, 4242, &hex_sha256(b"built apk"));
    }
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
}

// Read from an API 30 emulator running the Test App, with the pid put in its place.
const BOOT_ID: &str = "c3ddc3f6-1eaf-4363-9222-c8aa37183ff0";
const INSTALLED_APK: &str = "/data/app/~~x/com.rndevagent.testapp/base.apk";

fn app_stat(pid: i32, start_ticks: u64) -> String {
    format!("{pid} (evagent.testapp) S 300 300 0 0 -1 1077936448 894290 285 119845 1 11072 1285 0 0 10 -10 38 0 {start_ticks} 20204216320 204354 18446744073709551615 1 1 0 0 0 0 4612 1 1073775864 0 0 0 17 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n")
}

fn hex_sha256(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

// The six reads that name the app's Android process: boot id, pid, start ticks, base APK, its hash, pid again.
fn script_android_app_identity(mock: &mut MockRunner, pid: i32, apk_sha256: &str) {
    script_android_app_identity_on(mock, pid, 56366, BOOT_ID, apk_sha256);
}

fn script_android_app_identity_on(
    mock: &mut MockRunner,
    pid: i32,
    start_ticks: u64,
    boot_id: &str,
    apk_sha256: &str,
) {
    mock.expect_run(
        "random/boot_id",
        CmdOutput::success(&format!("{boot_id}\n")),
    );
    mock.expect_run(
        "pidof com.rndevagent.testapp",
        CmdOutput::success(&format!("{pid}\n")),
    );
    mock.expect_run(
        &format!("/proc/{pid}/stat"),
        CmdOutput::success(&app_stat(pid, start_ticks)),
    );
    mock.expect_run(
        "pm path com.rndevagent.testapp",
        CmdOutput::success(&format!("package:{INSTALLED_APK}\n")),
    );
    mock.expect_run(
        "sha256sum",
        CmdOutput::success(&format!("{apk_sha256}  {INSTALLED_APK}\n")),
    );
    mock.expect_run(
        "pidof com.rndevagent.testapp",
        CmdOutput::success(&format!("{pid}\n")),
    );
}

// `dumpsys activity processes <runner>` on an API 37 emulator, runner instrumenting and stopped.
const RUNNER_PROCESSES: &str = include_str!("fixtures/android-runner-processes-running.txt");
const NO_RUNNER_PROCESS: &str = include_str!("fixtures/android-runner-processes-stopped.txt");

// Teardown's borrowed-emulator release: the Metro reverse, then the core's runner.
fn script_borrowed_release(mock: &mut MockRunner, runner_running: bool) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(mock);
    if runner_running {
        // Real adb bytes: a trailing blank line when non-empty, a lone newline when empty.
        mock.expect_run(
            "forward --list",
            CmdOutput::success(&format!("{EMULATOR} tcp:41234 tcp:22089\n\n")),
        );
        mock.expect_run("activity processes", CmdOutput::success(RUNNER_PROCESSES));
        mock.expect_run("forward --remove tcp:41234", CmdOutput::success(""));
        mock.expect_run("am force-stop", CmdOutput::success(""));
        mock.expect_run("am force-stop", CmdOutput::success(""));
    }
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));
}

// One finite build: the gated spawn, its group identity, then its group proven gone.
fn script_android_finite_build(mock: &mut MockRunner, command: &str, pid: i32, exit: i32) {
    mock.expect_spawn_piped(command, pid, "", Some(exit));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

// A passing Gradle build, then the read that proves the native inputs unchanged before the APK is stored.
fn script_android_gradle_build(mock: &mut MockRunner, command: &str) {
    script_android_finite_build(mock, command, 5001, 0);
    mock.expect_run("ls-files", CmdOutput::success(""));
}

const PREBUILD: &str = "expo prebuild --platform android --clean";
const GRADLE: &str =
    "./gradlew :app:assembleDebug -PreactNativeArchitectures=x86_64 --no-daemon --console=plain";

#[test]
fn android_finite_build_host_peak_samples_each_command_in_process() {
    const GIB: u64 = 1 << 30;
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.scripted_host_readings = [
        (2.0, Pressure::Normal, 0),
        (2.6, Pressure::Normal, 0),
        (3.0, Pressure::Normal, GIB),
        (16.5, Pressure::Warning, 3 * GIB),
        (11.0, Pressure::Critical, 2 * GIB),
        (9.0, Pressure::Critical, 2 * GIB),
    ]
    .into_iter()
    .map(|(load, pressure, swap)| {
        Some(HostReading {
            load_1m: Some(load),
            cores: Some(8),
            pressure: Some(pressure),
            swap_used_bytes: Some(swap),
        })
    })
    .collect();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    mock.expect_spawn_piped_exiting_after(GRADLE, 5001, 0, 12_300);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(
        receipt.outcomes["build_policy:expo-prebuild"],
        "priority nice 10; jobs none"
    );
    assert_eq!(
        receipt.outcomes["build_host_peak:expo-prebuild"],
        "load 2.6 on 8 cores, pressure normal (0 s warning, 0 s critical), swap +0.0 GiB"
    );
    let peak = "load 16.5 on 8 cores, pressure critical (5 s warning, 2 s critical), swap +2.0 GiB";
    assert_eq!(receipt.outcomes["build_host_peak:gradle-assemble"], peak);
    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    assert!(report.contains(&format!("Host during gradle-assemble: peak {peak}.")));
    assert!(mock.scripted_host_readings.is_empty());
    let [_, _, start, warning, critical, end] = mock.host_read_times.as_slice() else {
        panic!("expected two prebuild readings and four Gradle readings");
    };
    assert_eq!(warning - start, 5000);
    assert_eq!(critical - warning, 5000);
    assert_eq!(end - start, 12_300);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_finite_build_host_peak_reaches_the_receipt_through_the_deadline() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.scripted_host_readings.push_back(Some(HostReading {
        load_1m: Some(4.5),
        cores: Some(8),
        pressure: Some(Pressure::Warning),
        swap_used_bytes: Some(0),
    }));
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(
        receipt.outcomes["build_host_peak:expo-run-ios"],
        "load 4.5 on 8 cores, pressure warning (0 s warning, 0 s critical), swap +0.0 GiB"
    );
    assert_eq!(mock.host_read_times.len(), 2);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_check_installs_and_keeps_the_verified_apk_when_the_build_output_is_replaced() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    let build_output = app.join("android/app/build/outputs/apk/debug/app-debug.apk");
    let replaced = build_output.clone();
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "adb-install" {
            std::fs::write(&replaced, b"replacement apk").unwrap();
        }
    }));
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert!(!receipt
        .outcomes
        .keys()
        .any(|key| key.starts_with("build_host_peak:")));
    assert_eq!(mock.host_read_times.len(), 4);
    assert_eq!(std::fs::read(&build_output).unwrap(), b"replacement apk");
    // CLI README, Android cache hits: a fresh build installs without reading the installed APK.
    assert_eq!(
        receipt.outcomes.get("install_reuse").map(String::as_str),
        Some("no (fresh-build)")
    );
    assert!(!receipt.outcomes.contains_key("install_reuse_check_ms"));
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.label == "adb-install-reuse-path"));
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    let installed = record.resources.app_install.unwrap().artifact;
    assert_eq!(installed.sha256, qaren::candidate::sha256_hex(b"built apk"));
    assert_eq!(std::fs::read(&installed.path).unwrap(), b"built apk");
    assert!(adb_calls(&mock).contains(&format!(
        "-s {EMULATOR} install -r -d {}",
        installed.path.display()
    )));
    let state = common::native_cache_state(&qaren::buildplan::state_path(
        &repo,
        "android",
        "com.rndevagent.testapp",
    ));
    assert_eq!(state.artifact.as_ref(), Some(&installed));
    // An emulator run's record keeps today's shape: no phone key, and no lock note on an awake emulator.
    let raw = std::fs::read_to_string(
        RunRecord::run_dir(&req.runs_root, &receipt.run_id).join("run.json"),
    )
    .unwrap();
    assert!(raw.contains("android_emulator") && !raw.contains("android_device"));
    assert!(!receipt.outcomes.contains_key("device_lock"));
}

#[test]
fn android_check_prebuilds_an_absent_android_dir_before_gradle() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(
        &req.config_path,
        format!("{config}registryAuthEnv: [CANDIDATE_REGISTRY_TOKEN]\n"),
    )
    .unwrap();
    req.config_path = repo.join("operator-config.yaml");
    std::fs::write(
        &req.config_path,
        format!("{config}registryAuthEnv: [PRIVATE_REGISTRY_TOKEN]\nbuild:\n  jobs: 3\n"),
    )
    .unwrap();
    let mut mock = android_mock();
    mock.environment
        .insert("GRADLE_OPTS".into(), "-Xmx2g -Dorg.gradle.workers.max=32".into());
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let (receipt, events) = run_with_events(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    common::assert_registry_specs(&mock.calls);
    let prebuild = mock
        .calls
        .iter()
        .find(|spec| spec.label == "expo-prebuild")
        .unwrap();
    assert_eq!(prebuild.program, "/bin/bash");
    assert!(prebuild.unset.contains(&"CI".into()));
    assert_eq!(mock.piped_stdin_text(0), "start\n");
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(
        record.scenario.deps.registry_auth_env,
        ["PRIVATE_REGISTRY_TOKEN"]
    );
    assert_subsequence(
        &labels(&mock),
        &[
            "expo-prebuild",
            "gradle-assemble",
            "adb-install",
            "adb-reverse",
            "adb-devmenu-user",
            "adb-devmenu-pidof",
            "adb-devmenu-prefs-read",
            "adb-am-start",
        ],
    );
    let gradle = mock
        .calls
        .iter()
        .find(|c| c.label == "gradle-assemble")
        .unwrap();
    assert_eq!(
        gradle.cwd.as_deref(),
        Some(app.canonicalize().unwrap().join("android").as_path())
    );
    assert!(gradle.env.contains(&("CI".to_string(), "1".to_string())));
    for build in [prebuild, gradle] {
        assert_finite_build_priority(build, 10);
    }
    assert_eq!(gradle.args[5], "./gradlew");
    assert!(gradle.env.contains(&(
        "GRADLE_OPTS".to_string(),
        "-Xmx2g -Dorg.gradle.workers.max=32 -Dorg.gradle.workers.max=3".to_string()
    )));
    // R1: the run's own cap script and marker; the scripted Gradle writes no marker, so nothing is claimed.
    let cap = RunRecord::run_dir(&req.runs_root, &receipt.run_id)
        .join(qaren::adapters::android::NATIVE_CAP_DIR);
    let script = cap.join("qaren-native-cap.gradle");
    let marker = format!("-Dqaren.nativeCap.marker={}", cap.join("marker").display());
    assert_eq!(
        gradle.args[gradle.args.len() - 3..],
        ["--init-script", script.to_str().unwrap(), marker.as_str()]
    );
    // G2: removed after the build.
    assert!(!cap.exists());
    assert_eq!(
        receipt.outcomes["build_policy:gradle-assemble"],
        "priority nice 10; jobs 3 (build.jobs), set as org.gradle.workers.max over any value in the user's GRADLE_OPTS; native compile uncapped (the Gradle cap script did not run)"
    );
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.rendered().contains("run:android")));
    let trail = stage_trail(&events);
    let at = |stage: &str| {
        trail
            .iter()
            .position(|s| s == stage)
            .unwrap_or_else(|| panic!("{stage} not in {trail:?}"))
    };
    assert!(at("native_build passed") < at("install_launch_ready running"));
    assert!(at("install_launch_ready running") < at("install_launch_ready passed"));
    assert!(
        !trail
            .iter()
            .any(|s| s.starts_with("install_launch_ready skipped")),
        "{trail:?}"
    );
}

#[test]
fn only_ios_runs_with_runtime_inputs_disclose_the_simulator_log() {
    for non_secret in [false, true] {
        let (repo, app) = app_repo();
        let annotation = if non_secret { " (non-secret)" } else { "" };
        std::fs::write(
            app.join("plan.md"),
            format!("1. Fill \"password\" with input PASSWORD{annotation}\n"),
        )
        .unwrap();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_android_preflight_requiring(
            &mut mock,
            &repo,
            ONE_EMULATOR,
            EMULATOR,
            &["PASSWORD"],
            if non_secret { &["PASSWORD"] } else { &[] },
        );
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
        script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
        script_android_gradle_build(&mut mock, GRADLE);
        script_android_launch_walk_teardown(&mut mock);
        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
            "QAREN_INPUT_PASSWORD".into(),
            "android-synthetic".into(),
        )]));
        let receipt =
            qaren::redact::with_input_scope(inputs, || run_with_events(&mut mock, &req)).0;
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert!(!receipt.outcomes.contains_key("platform_log"));
    }
}

#[test]
fn android_check_refuses_to_generate_an_android_dir_git_would_track() {
    for (case, ignore, detail) in [
        (
            "tracked",
            CmdOutput::failed(1, ""),
            "android/ is absent and not git-ignored",
        ),
        (
            "git_failed",
            CmdOutput::failed(128, "fatal"),
            "cannot tell whether git ignores android/",
        ),
    ] {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        mock.expect_run("check-ignore -q android/", ignore);

        let receipt = run(&mut mock, &req);

        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::BuildFailed, "{case}");
        assert!(
            failure.detail.contains(detail),
            "{case}: {}",
            failure.detail
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(
            !labels(&mock)
                .iter()
                .any(|l| l == "expo-prebuild" || l == "gradle-assemble" || l == "adb-install"),
            "{case}"
        );
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
    }
}

#[test]
fn android_check_prebuild_failure_is_build_failed() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    common::append_registry_config(&req.config_path);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 1);

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed
    );
    assert_eq!(mock.remaining(), 0);
    assert!(receipt
        .failure
        .as_ref()
        .unwrap()
        .next_action
        .contains("output was withheld"));
    assert!(receipt
        .failure
        .as_ref()
        .unwrap()
        .next_action
        .contains("registry setup"));
    assert_eq!(mock.piped_stdin_text(0), "start\n");
    assert!(!labels(&mock).iter().any(|l| l == "gradle-assemble"));
    let devices: Vec<String> = adb_calls(&mock)
        .into_iter()
        .filter(|c| {
            !c.contains("getprop")
                && !c.contains("emu avd name")
                && !c.contains("shell dumpsys")
                && c != "devices"
                && c != "version"
        })
        .collect();
    assert!(devices.is_empty(), "{devices:?}");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
}

// Intent: a stop belongs to a start QaReN runs through pnpm. Direct Gradle runs the app's own script, so one that prints
// the same line and ends the same way is a failed build, never QaReN's refusal of a pnpm launch.
#[test]
fn a_gradle_build_that_ends_like_a_stopped_pnpm_start_is_a_failed_build() {
    use std::os::unix::fs::PermissionsExt;
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.real_piped = Some((
        "gradle-assemble".into(),
        qaren::exec::RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into()),
    ));
    let gradlew = app.join("android/gradlew");
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "gradle-assemble" {
            std::fs::write(&gradlew, "#!/bin/sh\necho 'qaren-stop search_path_lost: made up' >&2\nexit 78\n").unwrap();
            std::fs::set_permissions(&gradlew, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }));
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0, "{:?}", receipt.failure);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((receipt.result, failure.code), (ReceiptResult::Failed, FailureCode::BuildFailed), "{failure:?}");
    assert!(failure.subreason.is_none(), "{failure:?}");
    let log = RunRecord::run_dir(&req.runs_root, &receipt.run_id).join("logs/gradle-assemble.log");
    assert!(std::fs::read_to_string(log).unwrap().contains("qaren-stop search_path_lost: made up"));
}

#[test]
fn android_check_present_android_dir_skips_prebuild() {
    use qaren::buildplan::{save_json, state_path, NativeCacheState, CACHE_SCHEMA};
    let (repo, app) = app_repo();
    std::fs::create_dir_all(app.join("android")).unwrap();
    std::fs::write(app.join("android/gradlew"), "#!/bin/sh\n").unwrap();
    let mut fp_runner = qaren::exec::MockRunner::new();
    fp_runner.expect_run("ls-files", CmdOutput::success(""));
    let fp = qaren::fingerprint::compute(&mut fp_runner, &repo, &app, "android").unwrap();
    save_json(
        &state_path(&repo, "android", "com.rndevagent.testapp"),
        &NativeCacheState {
            schema: CACHE_SCHEMA.to_string(),
            fingerprint_parts: fp.parts.clone(),
            platform: "android".to_string(),
            app_id: "com.rndevagent.testapp".to_string(),
            worktree_root: repo.canonicalize().unwrap(),
            fingerprint: fp.value,
            built_at: "2026-10-11T00:00:00Z".to_string(),
            candidate_sha: "b".repeat(40),
            lockfile_sha256: String::new(),
            generated_native_dirs: vec!["android".to_string()],
            artifact: None,
        },
    )
    .unwrap();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(
        receipt.build.as_ref().unwrap().decision,
        qaren::buildplan::BuildDecision::Incremental
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).iter().any(|l| l == "expo-prebuild"));
}

#[test]
fn android_check_records_generated_android_dir_then_reuses() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);
    let first = run(&mut mock, &req);
    assert_eq!(first.result, ReceiptResult::Pass, "{:?}", first.failure);
    assert_eq!(mock.remaining(), 0);
    let state = qaren::buildplan::state_path(&repo, "android", "com.rndevagent.testapp");
    let state: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(state).unwrap()).unwrap();
    assert_eq!(
        state["generated_native_dirs"],
        serde_json::json!(["android"])
    );

    req.runs_root = repo.join("runs-2");
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_walk_teardown(&mut mock);
    let second = run(&mut mock, &req);
    assert_eq!(second.result, ReceiptResult::Pass, "{:?}", second.failure);
    assert_eq!(
        second.build.as_ref().unwrap().decision,
        qaren::buildplan::BuildDecision::Reuse
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock)
        .iter()
        .any(|l| l == "expo-prebuild" || l == "gradle-assemble"));
    let build = second.build.unwrap();
    let cached = build.artifact.unwrap().path;
    let (_, hash) = build.fingerprint.split_once(':').unwrap();
    assert!(
        cached.ends_with(format!(
            ".qaren/native-cache/artifacts/android/com.rndevagent.testapp-f1{}/{}/app-debug.apk",
            &hash[..14],
            run_id()
        )),
        "{}",
        cached.display()
    );
    assert!(!req.native_cache_root.exists());
}

#[test]
fn android_never_reads_or_writes_the_machine_store() {
    use qaren::buildplan::{store_dir, ArtifactKind, BuildDecision, STORE_RECORD};
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut fp_runner = qaren::exec::MockRunner::new();
    fp_runner.expect_run("ls-files", CmdOutput::success(""));
    let fp = qaren::fingerprint::compute(&mut fp_runner, &repo, &app, "android").unwrap();
    let apk = repo.join("elsewhere/app-debug.apk");
    std::fs::create_dir_all(apk.parent().unwrap()).unwrap();
    std::fs::write(&apk, b"another clone's apk").unwrap();
    let entry = store_dir(
        &req.native_cache_root,
        "android",
        "com.rndevagent.testapp",
        &fp.value,
    );
    std::fs::create_dir_all(&entry).unwrap();
    std::fs::create_dir(entry.join("seed-run")).unwrap();
    std::fs::copy(&apk, entry.join("seed-run/app-debug.apk")).unwrap();
    std::fs::write(
        entry.join(STORE_RECORD),
        serde_json::to_vec(&qaren::buildplan::StoreRecord {
            artifact: qaren::buildplan::CachedArtifact {
                path: apk.clone(),
                sha256: qaren::buildplan::hash_artifact(&apk).unwrap(),
                kind: ArtifactKind::Apk,
            },
            built_at: "fixture".into(),
            candidate_sha: "a".repeat(40),
        })
        .unwrap(),
    )
    .unwrap();
    let record = std::fs::read(entry.join(STORE_RECORD)).unwrap();
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let plan = receipt.build.unwrap();
    assert_eq!(plan.decision, BuildDecision::Clean, "{}", plan.reason);
    assert!(!plan.evidence.iter().any(|e| e.contains("machine store")));
    assert_eq!(std::fs::read(entry.join(STORE_RECORD)).unwrap(), record);
    let entries: Vec<_> = std::fs::read_dir(&entry)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(entries.len(), 2, "{entries:?}");
    assert!(entries.contains(&"seed-run".to_string()), "{entries:?}");
}

#[test]
fn android_check_does_not_require_the_shared_configs_ios_workspace() {
    let (repo, app) = app_repo();
    configure_workspace(&app, "ios/Missing.xcworkspace", "Native");
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    no_ios_or_expo_android_build(&mock);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    let emulator = record.resources.android_emulator.as_ref().unwrap();
    assert_eq!(
        (
            emulator.serial.as_str(),
            emulator.avd.as_str(),
            emulator.server_port
        ),
        (EMULATOR, "Pixel_9_API_37", 5037)
    );
    assert_eq!((emulator.api_level, emulator.abi.as_str()), (37, "x86_64"));
    assert!(record.resources.adb_server.is_none());
    assert_eq!(
        record.scenario.android_emulator.as_ref().unwrap().serial,
        EMULATOR
    );
    assert!(record.scenario.build.ios_workspace.is_none());
}

#[test]
fn android_check_reuses_the_same_abi_apk_on_an_emulator_and_after_a_phone_reset() {
    let (repo, app) = app_repo();
    let apk = common::seed_cached_apk_for(&repo, &app, Some("arm64-v8a"));
    let mut req = android_request(&repo, &app);
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_borrow_abi(&mut mock, ONE_EMULATOR, EMULATOR, 37, "arm64-v8a");
    script_android_after_borrow(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_walk_teardown(&mut mock);

    let emulator = run(&mut mock, &req);
    assert_eq!(
        emulator.result,
        ReceiptResult::Pass,
        "{:?}",
        emulator.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(adb_calls(&mock)
        .iter()
        .any(|c| c == &format!("-s {EMULATOR} install -r -d {}", apk.display())));

    req.runs_root = repo.join("runs-phone");
    req.fresh_install = true;
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &repo);
    script_android_admission_for(&mut mock, PHONE, "clear");
    android_package_list(&mut mock, APP_PACKAGE_LISTED);
    mock.expect_run(
        &format!("-s {PHONE} uninstall com.rndevagent.testapp"),
        CmdOutput::success("Success\n"),
    );
    android_package_list(&mut mock, "");
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);
    the_runner_pair_is_listed(&mut mock, true);

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "{:?} {:?}",
        receipt.failure,
        receipt.build
    );
    assert_eq!(mock.remaining(), 0);
    let emulator_build = emulator.build.unwrap();
    let phone_build = receipt.build.unwrap();
    for build in [&emulator_build, &phone_build] {
        assert_eq!(build.decision, qaren::buildplan::BuildDecision::Reuse);
    }
    assert_eq!(emulator_build.fingerprint, phone_build.fingerprint);
    assert_eq!(receipt.outcomes["fresh_install"], "proven_absent");
    assert!(!labels(&mock)
        .iter()
        .any(|l| l == "expo-prebuild" || l == "gradle-assemble"));
    assert!(adb_calls(&mock)
        .iter()
        .any(|c| c == &format!("-s {PHONE} install -r -d {}", apk.display())));
}

#[test]
fn android_check_reuse_installs_the_cached_apk_by_serial() {
    let (repo, app) = app_repo();
    let apk = seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_walk_teardown(&mut mock);

    let (receipt, events) = run_with_events(&mut mock, &req);

    for prefix in ["plan", "verify"] {
        let expo_key = format!("{prefix}_fp_expo");
        assert!(!receipt.timings_ms.contains_key(&expo_key));
        assert!(events.last().unwrap()["payload"]["timingsMs"]
            .get(&expo_key)
            .is_none());
        for part in ["total", "list", "toolchain", "hash"] {
            let key = format!("{prefix}_fp_{part}");
            assert_eq!(
                events.last().unwrap()["payload"]["timingsMs"][&key],
                receipt.timings_ms[&key]
            );
        }
    }

    assert_eq!(
        receipt.result,
        ReceiptResult::Pass,
        "{:?} {:?}",
        receipt.failure,
        receipt.build
    );
    assert_eq!(mock.remaining(), 0);
    no_ios_or_expo_android_build(&mock);
    assert!(!labels(&mock)
        .iter()
        .any(|l| l == "expo-prebuild" || l == "gradle-assemble"));
    let adb = adb_calls(&mock);
    let position = |needle: &str| {
        adb.iter()
            .position(|c| c.contains(needle))
            .unwrap_or_else(|| panic!("{needle} not in {adb:?}"))
    };
    assert_eq!(
        adb[position("install")],
        format!("-s {EMULATOR} install -r -d {}", apk.display())
    );
    assert!(
        position("install") < position("reverse") && position("reverse") < position("am start")
    );
    for call in mock
        .calls
        .iter()
        .filter(|c| c.program.ends_with("/adb") && c.label != "adb-version")
    {
        assert!(
            call.env.contains(&(
                "ADB_SERVER_SOCKET".to_string(),
                "tcp:127.0.0.1:5037".to_string()
            )),
            "{}",
            call.rendered()
        );
    }
    let walk = mock.calls.iter().find(|c| c.label == "core-walk").unwrap();
    assert!(walk
        .env
        .contains(&("ANDROID_SERIAL".to_string(), EMULATOR.to_string())));
    assert!(!mock.piped_stdin_text(0).contains("\"adb\""));
    let request: serde_json::Value = serde_json::from_str(mock.piped_stdin_text(0).trim()).unwrap();
    assert!(request["payload"]["target"]
        .get("metroBundleRequests")
        .is_none());
    assert_eq!(
        receipt
            .outcomes
            .get("bundle_request_count")
            .map(String::as_str),
        Some("unavailable")
    );
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.resources.adb_reverse_port, Some(8791));
    let install = record.resources.app_install.as_ref().unwrap();
    assert_eq!(
        (install.serial.as_str(), install.via.as_str()),
        (EMULATOR, "adb-install")
    );
    assert!(record.resources.runner_host.is_none());
    assert_a_repeat_cleanup_is_clean_and_silent(&req.runs_root, &run_id());
}

#[test]
fn android_check_borrows_the_named_emulator_among_two() {
    const TWO: &str = "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n";
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb devices", CmdOutput::success(TWO));
    for serial in ["emulator-5554", "emulator-5556"] {
        mock.expect_run(
            &format!("-s {serial} shell getprop sys.boot_completed"),
            CmdOutput::success("1\n"),
        );
    }
    let receipt = run(&mut mock, &req);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(
        failure.detail.starts_with("2 booted emulators"),
        "{}",
        failure.detail
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!req.lock_root.exists());

    req.device = Some("emulator-5556".into());
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, TWO, "emulator-5556");
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(
        record.resources.adb_local_serial.as_deref(),
        Some("emulator-5556")
    );
    assert!(adb_calls(&mock)
        .iter()
        .filter(|c| c.starts_with("-s "))
        .all(|c| c.starts_with("-s emulator-5556 ")));
}

#[test]
fn android_check_auto_selects_the_only_boot_completed_emulator() {
    const TWO: &str = "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n";
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb devices", CmdOutput::success(TWO));
    mock.expect_run(
        "-s emulator-5554 shell getprop sys.boot_completed",
        CmdOutput::success("\n"),
    );
    mock.expect_run(
        "-s emulator-5556 shell getprop sys.boot_completed",
        CmdOutput::success("1\n"),
    );
    mock.expect_run("getprop ro.build.version.sdk", CmdOutput::success("37\n"));
    mock.expect_run("getprop ro.product.cpu.abi", CmdOutput::success("x86_64\n"));
    mock.expect_run(
        "-s emulator-5556 emu avd name",
        CmdOutput::success("Pixel_9_API_37\r\nOK\r\n"),
    );
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    // Stop right after the borrow: the candidate read refuses, proving which emulator was taken.
    mock.expect_run("git", CmdOutput::failed(128, "not a git repository"));
    let receipt = run(&mut mock, &req);
    assert_ne!(
        receipt.failure.as_ref().map(|f| f.code),
        Some(FailureCode::DeviceUnavailable),
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(adb_calls(&mock)
        .iter()
        .filter(|c| c.starts_with("-s ") && !c.ends_with("sys.boot_completed"))
        .all(|c| c.starts_with("-s emulator-5556 ")));
}

#[test]
fn android_check_refuses_an_adb_client_newer_than_the_server() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    mock.expect_run(
        "adb version",
        CmdOutput::success(&ADB_CLIENT_41.replace("1.0.41", "1.0.42")),
    );
    let receipt = run(&mut mock, &req);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(
        failure
            .detail
            .contains("is version 42, the running server is 41"),
        "{}",
        failure.detail
    );
    assert_eq!(adb_calls(&mock), ["version"]);
    assert_eq!(mock.remaining(), 0);
    assert!(!req.lock_root.exists());
}

#[test]
fn android_check_refuses_an_unreadable_adb_client_version() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    mock.expect_run("adb version", CmdOutput::success("not adb\n"));
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::PrereqMissing);
    assert_eq!(adb_calls(&mock), ["version"]);
    assert!(!req.lock_root.exists());
}

#[test]
fn android_check_starts_a_missing_adb_server_once_and_refuses_when_it_still_does_not_answer() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run(
        "adb start-server",
        CmdOutput::failed(1, "could not install *smartsocket* listener"),
    );
    let receipt = run(&mut mock, &req);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(failure.subreason.as_deref(), Some("adb-server-not-started"));
    for said in [
        "ran `adb start-server` once",
        "could not install *smartsocket* listener",
        "the port still does not answer",
    ] {
        assert!(failure.detail.contains(said), "{said}: {}", failure.detail);
    }
    assert!(
        failure.next_action.contains("ADB_SERVER_SOCKET=tcp:5037 "),
        "{}",
        failure.next_action
    );
    assert_eq!(adb_calls(&mock), ["version", "start-server"]);
    let start = mock
        .calls
        .iter()
        .find(|c| c.label == "adb-start-server")
        .unwrap();
    // The bare port: adb passes this to the server it launches as `-L`, which rejects a host.
    assert_eq!(
        start
            .env
            .iter()
            .filter(|(name, _)| name == "ADB_SERVER_SOCKET")
            .collect::<Vec<_>>(),
        [&("ADB_SERVER_SOCKET".to_string(), "tcp:5037".to_string())]
    );
    assert!(!receipt.outcomes.contains_key("adb_server"));
    assert_eq!(mock.remaining(), 0);
    assert!(!req.lock_root.exists());
}

#[test]
fn android_check_refuses_unborrowable_devices_without_a_lease() {
    for (case, devices, boot_completed, detail) in [(
        "booting",
        ONE_EMULATOR,
        Some(""),
        "emulator-5554 has not finished booting",
    )] {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_plan(&mut mock, &repo);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("adb devices", CmdOutput::success(devices));
        if let Some(value) = boot_completed {
            mock.expect_run("getprop sys.boot_completed", CmdOutput::success(value));
        }
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::DeviceUnavailable, "{case}");
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert!(
            failure.detail.starts_with(detail),
            "{case}: {}",
            failure.detail
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(!req.lock_root.exists(), "{case}");
    }
}

#[test]
fn android_check_refuses_a_remote_adb_socket() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.environment
        .insert("ADB_SERVER_SOCKET".into(), "tcp:10.0.0.5:5037".into());
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    let receipt = run(&mut mock, &req);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(
        failure.detail.contains("not a loopback adb server"),
        "{}",
        failure.detail
    );
    assert!(adb_calls(&mock).is_empty());
    assert!(!req.lock_root.exists());
}

const PHONE: &str = "0A1B2C3D";
const PHONE_BESIDE_OFFLINE_EMULATOR: &str =
    "List of devices attached\n0A1B2C3D\tdevice\nemulator-5556\toffline\n";
const GRADLE_ARM64: &str =
    "./gradlew :app:assembleDebug -PreactNativeArchitectures=arm64-v8a --no-daemon --console=plain";

// A phone with a screen lock configured but unlocked: the keyguard is secure and hidden.
fn secure_hidden() -> String {
    WINDOW_POLICY.replace("      secure=false", "      secure=true")
}

fn script_phone_facts(mock: &mut MockRunner) {
    mock.expect_run(
        &format!("-s {PHONE} shell getprop sys.boot_completed"),
        CmdOutput::success("1\n"),
    );
    mock.expect_run(
        &format!("-s {PHONE} shell getprop ro.build.version.sdk"),
        CmdOutput::success("30\n"),
    );
    mock.expect_run(
        "getprop ro.product.cpu.abi",
        CmdOutput::success("arm64-v8a\n"),
    );
    mock.expect_run(
        "getprop ro.product.model",
        CmdOutput::success("Test Phone 5\n"),
    );
    script_lock_read(mock, POWER, &secure_hidden());
}

fn script_phone_borrow(mock: &mut MockRunner, devices: &str) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb devices", CmdOutput::success(devices));
    script_phone_facts(mock);
}

fn android_until_borrow(repo: &Path, mock: &mut MockRunner) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(mock, repo);
}

// Stop right after the borrow: the candidate read refuses, proving the borrow passed.
fn stop_after_borrow(mock: &mut MockRunner) {
    mock.expect_run("git", CmdOutput::failed(128, "not a git repository"));
}

fn the_two_runner_packages_are_removed(mock: &mut MockRunner) {
    for package in qaren::adapters::android::RUNNER_PACKAGES {
        mock.expect_run(
            &format!("uninstall {package}"),
            CmdOutput::success("Success\n"),
        );
        mock.expect_run(
            &format!("pm list packages {package}"),
            CmdOutput::success(""),
        );
    }
}

// `pm list packages <id>` matches by substring, so the base package's listing names the test package
// too; a partial pair lists only the test package.
fn the_runner_pair_is_listed(mock: &mut MockRunner, complete: bool) {
    let [test, app] = qaren::adapters::android::RUNNER_PACKAGES;
    let listed = if complete {
        format!("package:{app}\npackage:{test}\n")
    } else {
        format!("package:{test}\n")
    };
    mock.expect_run(&format!("pm list packages {app}"), CmdOutput::success(&listed));
}

// A phone check up to the walk: borrow, build, launch and one app tick.
fn phone_check_until_walk(repo: &Path, app: &Path) -> MockRunner {
    // The earlier x86_64 emulator build differs from the phone's arm64-v8a build.
    seed_cached_apk(repo, app);
    let mut mock = android_mock();
    android_until_borrow(repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE_ARM64);
    script_android_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    mock
}

#[test]
fn android_check_borrows_the_only_ready_phone_and_keeps_only_the_app_and_the_stopped_runner_pair() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = phone_check_until_walk(&repo, &app);
    script_android_walk_release(&mut mock, false);
    the_runner_pair_is_listed(&mut mock, true);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.device.as_ref().unwrap().usb_serial.as_deref(),
        Some(PHONE)
    );
    for (leg, outcome) in [
        ("adb_reverse", "removed"),
        ("android_runner", "absent"),
        ("android_runner_packages", "kept"),
        ("usb_device_claim", "removed"),
        ("device_lease", "removed"),
    ] {
        assert_eq!(receipt.cleanup[leg], outcome, "{leg}");
    }
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert!(record.resources.android_runner_packages_kept);
    let phone = record.scenario.android_device.as_ref().unwrap();
    assert_eq!(
        (phone.serial.as_str(), phone.model.as_str()),
        (PHONE, "Test_Phone_5")
    );
    assert!(record.scenario.android_emulator.is_none());
    let borrowed = record.resources.borrowed_android().unwrap();
    assert!(borrowed.physical);
    assert_eq!(
        (borrowed.api_level, borrowed.abi.as_str()),
        (30, "arm64-v8a")
    );
    assert!(record.resources.lease.is_none());
    let claim = record.resources.usb_device.as_ref().unwrap();
    assert!(!claim.lock_dir.exists());
    let adb = adb_calls(&mock);
    assert!(adb.iter().all(|c| !c.contains(" emu ")), "{adb:?}");
    assert!(adb.iter().all(|c| !c.contains("emulator-5556")), "{adb:?}");
    // The app under test and the runner pair stay; nothing is erased, reset, slept or locked.
    for never in [
        " uninstall ",
        "pm clear",
        "KEYCODE_SLEEP",
        "settings put",
        "reboot",
    ] {
        assert!(adb.iter().all(|c| !c.contains(never)), "{never}: {adb:?}");
    }
    assert!(!receipt.outcomes.contains_key("adb_server"));
    assert_a_repeat_cleanup_is_clean_and_silent(&req.runs_root, &receipt.run_id);
}

#[test]
fn a_phone_uninstalls_the_runner_pair_after_a_partial_pair_a_failed_walk_or_a_cancellation() {
    let fail = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", HELD_FAIL)
    );
    for case in [
        "partial pair",
        "failed walk",
        "cancelled",
        "cancelled during the pair read",
    ] {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        let mut mock = phone_check_until_walk(&repo, &app);
        match case {
            "partial pair" => {
                script_android_walk_release(&mut mock, false);
                the_runner_pair_is_listed(&mut mock, false);
            }
            "failed walk" => {
                script_android_walk_result(&mut mock, &fail, 1);
                script_borrowed_release(&mut mock, false);
            }
            "cancelled" => {
                script_android_walk_release(&mut mock, false);
                mock.cancel_after = Some(("activity processes".into(), "SIGTERM".into()));
            }
            _ => {
                script_android_walk_release(&mut mock, false);
                the_runner_pair_is_listed(&mut mock, true);
                let [_, runner_app] = qaren::adapters::android::RUNNER_PACKAGES;
                mock.cancel_after =
                    Some((format!("pm list packages {runner_app}"), "SIGTERM".into()));
            }
        }
        the_two_runner_packages_are_removed(&mut mock);

        let receipt = run(&mut mock, &req);

        assert_eq!(mock.remaining(), 0, "{case}");
        assert_eq!(receipt.cleanup["android_runner_packages"], "removed", "{case}");
        assert_eq!(receipt.cleanup["usb_device_claim"], "removed", "{case}");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
        let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
        assert!(!record.resources.android_runner_packages_kept, "{case}");
        let adb = adb_calls(&mock);
        assert!(adb.iter().all(|c| !c.contains("uninstall com.rndevagent.testapp")), "{case}");
        let expected = match case {
            "failed walk" => ReceiptResult::Fail,
            "partial pair" => ReceiptResult::Pass,
            _ => ReceiptResult::Refused,
        };
        assert_eq!(receipt.result, expected, "{case}: {:?}", receipt.failure);
        if case.starts_with("cancelled") {
            assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::RunCancelled);
        }
    }
}

#[test]
fn android_check_prefers_a_ready_emulator_and_names_an_attached_phone_in_its_refusals() {
    const WITH_PHONE: &str = "List of devices attached\nemulator-5554\tdevice\n0A1B2C3D\tdevice\n";
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_borrow(&mut mock, WITH_PHONE, EMULATOR);
    stop_after_borrow(&mut mock);
    let receipt = run(&mut mock, &req);
    assert_ne!(
        receipt.failure.as_ref().map(|f| f.code),
        Some(FailureCode::DeviceUnavailable)
    );
    assert_eq!(mock.remaining(), 0);
    assert!(adb_calls(&mock).iter().all(|c| !c.contains(PHONE)));

    // A named emulator that is not there keeps today's refusal, with the new tail.
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.device = Some("emulator-5556".into());
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb devices", CmdOutput::success(WITH_PHONE));
    let failure = run(&mut mock, &req).failure.unwrap();
    assert_eq!(
        failure.detail.to_string(),
        "emulator-5556 is not a booted emulator on the adb server at port 5037 (1 booted; 1 physical device(s) also attached; pass --device <serial> to use one)"
    );
    assert_eq!(failure.subreason, None);
}

#[test]
fn android_check_phone_refusals_name_the_cause_and_take_no_lease() {
    const UNAUTHORIZED: &str = "List of devices attached\n0A1B2C3D\tunauthorized\n";
    // The probe's line, with the serial replaced; adb words the parenthesis by group membership.
    const NO_PERMISSIONS: &str = "List of devices attached\n????????????\tno permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]\n";
    const TWO_PHONES: &str = "List of devices attached\n0A1B2C3D\tdevice\n9Z8Y7X6W\tdevice\n";
    const PHONE_AND_BOOTING_EMULATOR: &str =
        "List of devices attached\n0A1B2C3D\tdevice\nemulator-5554\tdevice\n";
    type Script = fn(&mut MockRunner);
    let cases: [(&str, &str, Script, Option<&str>, &str); 6] = [
        (
            "unauthorized",
            UNAUTHORIZED,
            |_| {},
            Some("usb-unauthorized"),
            "accept 'Allow USB debugging'",
        ),
        (
            "no permissions, unreadable serial",
            NO_PERMISSIONS,
            |_| {},
            Some("usb-no-permissions"),
            "",
        ),
        (
            "two ready phones",
            TWO_PHONES,
            |mock| {
                mock.expect_run(
                    "-s 0A1B2C3D shell getprop sys.boot_completed",
                    CmdOutput::success("1\n"),
                );
                mock.expect_run(
                    "-s 9Z8Y7X6W shell getprop sys.boot_completed",
                    CmdOutput::success("1\n"),
                );
            },
            Some("several-devices"),
            "pass --device <serial>: 0A1B2C3D, 9Z8Y7X6W",
        ),
        (
            "phone still booting",
            "List of devices attached\n0A1B2C3D\tdevice\n",
            |mock| {
                mock.expect_run(
                    "-s 0A1B2C3D shell getprop sys.boot_completed",
                    CmdOutput::success("\n"),
                );
            },
            None,
            "wait for the device to finish booting",
        ),
        (
            "booting emulator beside a phone: the emulator decides",
            PHONE_AND_BOOTING_EMULATOR,
            |mock| {
                mock.expect_run(
                    "-s emulator-5554 shell getprop sys.boot_completed",
                    CmdOutput::success("\n"),
                );
            },
            None,
            "wait for the emulator to finish booting",
        ),
        (
            "secure lock screen showing",
            "List of devices attached\n0A1B2C3D\tdevice\n",
            |mock| {
                mock.expect_run(
                    "-s 0A1B2C3D shell getprop sys.boot_completed",
                    CmdOutput::success("1\n"),
                );
                mock.expect_run("getprop ro.build.version.sdk", CmdOutput::success("30\n"));
                mock.expect_run(
                    "getprop ro.product.cpu.abi",
                    CmdOutput::success("arm64-v8a\n"),
                );
                mock.expect_run(
                    "getprop ro.product.model",
                    CmdOutput::success("Test Phone 5\n"),
                );
                let showing = secure_hidden().replace("      showing=false", "      showing=true");
                script_refusing_lock_reads(mock, POWER, &showing);
            },
            Some("device-locked"),
            "unlock the device",
        ),
    ];
    for (case, devices, script, subreason, next) in cases {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        android_until_borrow(&repo, &mut mock);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("adb devices", CmdOutput::success(devices));
        script(&mut mock);
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::DeviceUnavailable, "{case}");
        assert_eq!(failure.subreason.as_deref(), subreason, "{case}");
        assert!(
            failure.next_action.contains(next),
            "{case}: {}",
            failure.next_action
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(!req.lock_root.exists(), "{case}");
        // Selection only reads: the placeholder serial is never addressed, and nothing wakes or dismisses.
        let adb = adb_calls(&mock);
        assert!(adb.iter().all(|c| !c.contains('?')), "{case}: {adb:?}");
        assert!(
            adb.iter()
                .all(|c| !c.contains("keyevent") && !c.contains("dismiss-keyguard")),
            "{case}: {adb:?}"
        );
    }
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb devices", CmdOutput::success(NO_PERMISSIONS));
    let failure = run(&mut mock, &req).failure.unwrap();
    assert!(
        failure
            .detail
            .contains("an attached device whose serial adb cannot read")
            && failure.detail.contains("no USB permission"),
        "{}",
        failure.detail
    );
}

#[test]
fn android_check_rereads_a_named_phone_that_is_still_connecting() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.device = Some(PHONE.into());
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    for state in ["offline", "offline", "device"] {
        mock.expect_run(
            "adb devices",
            CmdOutput::success(&format!("List of devices attached\n{PHONE}\t{state}\n")),
        );
    }
    script_phone_facts(&mut mock);
    stop_after_borrow(&mut mock);
    let started = mock.now_epoch_ms();
    let receipt = run(&mut mock, &req);
    assert_ne!(
        receipt.failure.as_ref().map(|f| f.code),
        Some(FailureCode::DeviceUnavailable),
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(mock.now_epoch_ms() - started >= 4_000);
}

#[test]
fn android_check_names_an_absent_phone_or_the_server_that_holds_it_after_five_rereads() {
    const EMPTY: &str = "List of devices attached\n\n";
    // (the run's port, what 5037 lists as `device`): only this phone there makes it held.
    for (port, on_default) in [(5037, None), (5038, Some(PHONE)), (5038, Some("9Z8Y7X6W"))] {
        let held_on_default = on_default == Some(PHONE);
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.device = Some(PHONE.into());
        let mut mock = MockRunner::new();
        if port != 5037 {
            mock.environment
                .insert("ANDROID_ADB_SERVER_PORT".into(), port.to_string());
            mock.adb_devices
                .push((5037, format!("{}\tdevice\n", on_default.unwrap())));
        }
        mock.adb_servers.push((port, 41));
        android_until_borrow(&repo, &mut mock);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        for _ in 0..6 {
            mock.expect_run("adb devices", CmdOutput::success(EMPTY));
        }
        let failure = run(&mut mock, &req).failure.unwrap();
        assert_eq!(mock.remaining(), 0, "{port} {on_default:?}");
        if held_on_default {
            assert_eq!(
                failure.subreason.as_deref(),
                Some("device-held-by-other-server")
            );
            assert!(failure
                .detail
                .contains("adb server on port 5037, not to the one on port 5038"));
            assert!(failure.next_action.contains("ANDROID_ADB_SERVER_PORT=5037"));
        } else {
            assert_eq!(failure.subreason.as_deref(), Some("device-not-attached"));
            assert!(failure.next_action.contains("attach the phone over USB"));
        }
        // The refusal says what QaReN already tried.
        assert!(
            failure
                .detail
                .contains("QaReN re-read the device list 5 times, 2 s apart"),
            "{}",
            failure.detail
        );
        assert!(!req.lock_root.exists());
    }
}

// The run's server on 5038 while the server on 5037 lists `default` (raw host:devices rows).
fn held_mock(default: &str) -> MockRunner {
    let mut mock = MockRunner::new();
    mock.environment
        .insert("ANDROID_ADB_SERVER_PORT".into(), "5038".into());
    mock.adb_servers.push((5038, 41));
    mock.adb_devices.push((5037, default.to_string()));
    mock
}

// Plan section 7.5: a phone the server on 5037 has as `device` has that one cause here, whatever it
// lists as here; states that refuse at once take it at once.
#[test]
fn android_check_gives_a_phone_another_server_holds_one_cause_whatever_it_lists_as_here() {
    const HELD: &str = "adb server on port 5037, not to the one on port 5038";
    let no_permissions = |serial: &str| {
        format!("{serial}\tno permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]\n")
    };
    let on_default = format!("{PHONE}\tdevice\n");
    // (case, --device, the run's rows, 5037's rows, the expected sub-reason)
    let cases = [
        (
            "named, no permissions here",
            Some(PHONE),
            no_permissions(PHONE),
            on_default.clone(),
            "device-held-by-other-server",
        ),
        (
            "named, unauthorized here",
            Some(PHONE),
            format!("{PHONE}\tunauthorized\n"),
            on_default.clone(),
            "device-held-by-other-server",
        ),
        (
            "alone, no permissions here",
            None,
            no_permissions(PHONE),
            on_default.clone(),
            "device-held-by-other-server",
        ),
        (
            "nothing listed here",
            None,
            String::new(),
            on_default.clone(),
            "device-held-by-other-server",
        ),
        (
            "two with causes here: the first listed decides",
            None,
            format!("{PHONE}\tunauthorized\n{}", no_permissions("9Z8Y7X6W")),
            "9Z8Y7X6W\tdevice\n".to_string(),
            "usb-unauthorized",
        ),
    ];
    for (case, device, here, default, subreason) in cases {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.device = device.map(String::from);
        let mut mock = held_mock(&default);
        android_until_borrow(&repo, &mut mock);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        // One read: none of these is re-read.
        mock.expect_run(
            "adb devices",
            CmdOutput::success(&format!("List of devices attached\n{here}\n")),
        );

        let failure = run(&mut mock, &req).failure.unwrap();

        assert_eq!(failure.code, FailureCode::DeviceUnavailable, "{case}");
        assert_eq!(failure.subreason.as_deref(), Some(subreason), "{case}");
        let held = subreason == "device-held-by-other-server";
        assert_eq!(
            failure.detail.contains(HELD),
            held,
            "{case}: {}",
            failure.detail
        );
        assert!(failure.detail.contains(PHONE), "{case}: {}", failure.detail);
        assert!(
            !failure.detail.contains("re-read") && !failure.detail.contains("no booted emulator"),
            "{case}: {}",
            failure.detail
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(!req.lock_root.exists(), "{case}");
    }

    // A phone ready here is selected; another one held on 5037 changes nothing.
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = held_mock("9Z8Y7X6W\tdevice\n");
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(
        &mut mock,
        &format!(
            "List of devices attached\n{PHONE}\tdevice\n{}",
            no_permissions("9Z8Y7X6W")
        ),
    );
    stop_after_borrow(&mut mock);
    let receipt = run(&mut mock, &req);
    assert_ne!(
        receipt.failure.as_ref().map(|f| f.code),
        Some(FailureCode::DeviceUnavailable),
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(adb_calls(&mock).iter().all(|c| !c.contains("9Z8Y7X6W")));
}

#[test]
fn android_check_starts_a_missing_adb_server_once_and_says_so_on_every_receipt() {
    // (case, environment, resolved port, what start-server reports, devices after the start)
    let cases = [
        (
            "default port, run proceeds",
            vec![],
            5037,
            CmdOutput::success(""),
            ONE_EMULATOR,
        ),
        (
            "start reports a failure but the server answers",
            vec![],
            5037,
            CmdOutput::failed(1, "daemon not running; starting now"),
            ONE_EMULATOR,
        ),
        (
            "ADB_SERVER_SOCKET wins over ANDROID_ADB_SERVER_PORT, then selection refuses",
            vec![
                ("ADB_SERVER_SOCKET", "tcp:127.0.0.1:5199"),
                ("ANDROID_ADB_SERVER_PORT", "5300"),
            ],
            5199,
            CmdOutput::success(""),
            "List of devices attached\n\n",
        ),
    ];
    for (case, env, port, started, devices) in cases {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        let mut mock = MockRunner::new();
        for (name, value) in env {
            mock.environment.insert(name.into(), value.into());
        }
        mock.adb_server_after_start = Some((port, 41));
        android_until_borrow(&repo, &mut mock);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("adb start-server", started);
        if devices == ONE_EMULATOR {
            mock.expect_run("adb devices", CmdOutput::success(devices));
            mock.expect_run("getprop sys.boot_completed", CmdOutput::success("1\n"));
            mock.expect_run("getprop ro.build.version.sdk", CmdOutput::success("37\n"));
            mock.expect_run("getprop ro.product.cpu.abi", CmdOutput::success("x86_64\n"));
            mock.expect_run(
                "emu avd name",
                CmdOutput::success("Pixel_9_API_37\r\nOK\r\n"),
            );
            script_lock_read(&mut mock, POWER, WINDOW_POLICY);
            // A failure after the borrow and before the run record exists.
            stop_after_borrow(&mut mock);
        } else {
            // The server just started: an empty list is re-read 5 times, then refused as before.
            for _ in 0..6 {
                mock.expect_run("adb devices", CmdOutput::success(devices));
            }
        }
        let started_ms = mock.now_epoch_ms();
        let receipt = run(&mut mock, &req);
        assert_eq!(mock.remaining(), 0, "{case}");
        if devices != ONE_EMULATOR {
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.detail.as_str(), "no booted emulator", "{case}");
            assert!(mock.now_epoch_ms() - started_ms >= 10_000, "{case}");
        }
        assert_eq!(
            receipt.outcomes["adb_server"],
            format!("started the adb server on port {port} because none was running; it is left running"),
            "{case}"
        );
        let starts: Vec<_> = mock
            .calls
            .iter()
            .filter(|c| c.label == "adb-start-server")
            .collect();
        assert_eq!(starts.len(), 1, "{case}");
        assert!(
            starts[0]
                .env
                .contains(&("ADB_SERVER_SOCKET".into(), format!("tcp:{port}"))),
            "{case}"
        );
        assert_eq!(
            adb_calls(&mock).iter().filter(|c| *c == "version").count(),
            1,
            "{case}"
        );
    }
}

#[test]
fn android_check_starts_no_server_when_one_answers_or_the_probe_cannot_tell() {
    // An inconclusive probe (a timeout, not a refused connect) refuses as before and starts nothing.
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = MockRunner::new();
    mock.adb_inconclusive.push(5037);
    android_until_borrow(&repo, &mut mock);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    let failure = run(&mut mock, &req).failure.unwrap();
    assert!(failure
        .detail
        .contains("no adb server is running on port 5037"));
    assert_eq!(adb_calls(&mock), ["version"]);

    // An unreadable client starts nothing: it is read before the probe.
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = MockRunner::new();
    android_until_borrow(&repo, &mut mock);
    mock.expect_run("adb version", CmdOutput::success("not adb\n"));
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::PrereqMissing);
    assert_eq!(adb_calls(&mock), ["version"]);
    assert!(!receipt.outcomes.contains_key("adb_server"));
}

#[test]
fn android_check_rereads_an_empty_list_from_the_server_it_just_started() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = MockRunner::new();
    mock.adb_server_after_start = Some((5037, 41));
    android_until_borrow(&repo, &mut mock);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb start-server", CmdOutput::success(""));
    mock.expect_run(
        "adb devices",
        CmdOutput::success("List of devices attached\n\n"),
    );
    mock.expect_run(
        "adb devices",
        CmdOutput::success(&format!("List of devices attached\n{PHONE}\tdevice\n")),
    );
    // The phone's own reads prove it was selected.
    script_phone_facts(&mut mock);
    stop_after_borrow(&mut mock);
    let started = mock.now_epoch_ms();
    let receipt = run(&mut mock, &req);
    assert_ne!(
        receipt.failure.as_ref().map(|f| f.code),
        Some(FailureCode::DeviceUnavailable),
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.outcomes["adb_server"].starts_with("started the adb server on port 5037"));
    assert!(mock.now_epoch_ms() - started >= 2_000);
}

#[test]
fn android_pr_starts_a_missing_adb_server_the_same_way() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.pr = pr_request(&repo, &app).pr;
    let mut mock = MockRunner::new();
    mock.adb_server_after_start = Some((5037, 41));
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("gh pr view", pr_view_json(PR_HEAD));
    mock.expect_run("fetch origin pull/12/head", CmdOutput::success(""));
    mock.expect_run(
        "rev-parse refs/qaren/pr/",
        CmdOutput::success(&format!("{PR_HEAD}\n")),
    );
    mock.expect_run("update-ref -d", CmdOutput::success(""));
    script_plan(&mut mock, &repo);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("adb start-server", CmdOutput::success(""));
    for _ in 0..6 {
        mock.expect_run(
            "adb devices",
            CmdOutput::success("List of devices attached\n\n"),
        );
    }
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.verb, "pr");
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::DeviceUnavailable
    );
    assert!(receipt.outcomes["adb_server"].starts_with("started the adb server on port 5037"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_check_on_a_phone_another_route_claims_refuses_before_touching_it() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let lock_dir = req.lock_root.join(format!("usb-{PHONE}"));
    std::fs::create_dir_all(&lock_dir).unwrap();
    std::fs::write(
        lock_dir.join("holder.json"),
        serde_json::to_vec(&serde_json::json!({
            "holder": "qaren-other-run",
            "run_id": "other-run",
            "at": "2026-08-01T00:00:00Z"
        }))
        .unwrap(),
    )
    .unwrap();
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &repo);

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceClaimContended);
    assert!(
        failure.detail.contains("held for run other-run"),
        "{}",
        failure.detail
    );
    assert_eq!(mock.remaining(), 0);
    // Only the selection's reads reached the phone.
    let adb = adb_calls(&mock);
    assert_eq!(adb.len(), 8, "{adb:?}");
    assert!(
        adb.iter()
            .all(|c| ["version", "devices", "getprop", "dumpsys"]
                .iter()
                .any(|read| c.contains(read))),
        "{adb:?}"
    );
    assert!(lock_dir.join("holder.json").is_file());
    assert_eq!(receipt.cleanup["usb_device_claim"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
}

#[test]
fn android_check_wakes_and_dismisses_a_swipe_keyguard_once_and_decides_on_the_read_back() {
    let asleep = POWER.replace("mWakefulness=Awake", "mWakefulness=Asleep");
    let showing = WINDOW_POLICY.replace("      showing=false", "      showing=true");
    let secure_showing = secure_hidden().replace("      showing=false", "      showing=true");
    let unknown_power = "POWER MANAGER (dumpsys power)\n".to_string();
    let cases = [
        (
            "unknown wakefulness gets one wake and a readback",
            (unknown_power.clone(), WINDOW_POLICY.to_string()),
            Some((unknown_power, WINDOW_POLICY.to_string())),
            true,
        ),
        (
            "swipe keyguard on a sleeping emulator",
            (asleep.clone(), showing.clone()),
            Some((POWER.to_string(), WINDOW_POLICY.to_string())),
            true,
        ),
        (
            "secure keyguard stays after wake and dismiss",
            (asleep.clone(), secure_showing.clone()),
            Some((POWER.to_string(), secure_showing.clone())),
            false,
        ),
        (
            "keyguard block missing: unknown proceeds",
            (
                POWER.to_string(),
                "WINDOW MANAGER POLICY STATE (dumpsys window policy)\n".to_string(),
            ),
            None,
            true,
        ),
    ];
    for (case, (power, window), read_back, passes) in cases {
        let (repo, app) = app_repo();
        seed_cached_apk(&repo, &app);
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_lock_read(&mut mock, &power, &window);
        if let Some((read_power, read_window)) = &read_back {
            mock.expect_run("input keyevent KEYCODE_WAKEUP", CmdOutput::success(""));
            if window.contains("      showing=true") {
                mock.expect_run("wm dismiss-keyguard", CmdOutput::success(""));
            }
            if passes {
                script_lock_read(&mut mock, read_power, read_window);
            } else {
                script_refusing_lock_reads(&mut mock, read_power, read_window);
            }
        }
        if passes {
            script_android_app_not_installed(&mut mock);
            script_android_install_launch(&mut mock, 0);
            script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
            script_android_walk_release(&mut mock, false);
        }

        let receipt = run(&mut mock, &req);

        assert_eq!(mock.remaining(), 0, "{case}");
        if passes {
            assert_eq!(
                receipt.result,
                ReceiptResult::Pass,
                "{case}: {:?}",
                receipt.failure
            );
            assert!(receipt.outcomes.contains_key("device_lock"), "{case}");
        } else {
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(
                failure.subreason.as_deref(),
                Some("device-locked"),
                "{case}"
            );
            for said in [
                "showing=true secure=true",
                "QaReN woke the device once and dismissed its keyguard once and read this back",
            ] {
                assert!(failure.detail.contains(said), "{case}: {}", failure.detail);
            }
            assert!(
                adb_calls(&mock).iter().all(|c| !c.contains("install -r")),
                "{case}"
            );
            assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
        }
        let adb = adb_calls(&mock);
        assert!(
            adb.iter().filter(|c| c.contains("KEYCODE_WAKEUP")).count()
                == usize::from(read_back.is_some()),
            "{case}"
        );
        assert!(
            adb.iter()
                .all(|c| !c.contains("KEYCODE_SLEEP") && !c.contains("settings put")),
            "{case}"
        );
    }
}

fn script_android_admission(mock: &mut MockRunner, status: &str) {
    script_android_admission_for(mock, EMULATOR, status);
}

fn script_android_admission_for(mock: &mut MockRunner, serial: &str, status: &str) {
    mock.expect_run(
        &format!("fresh-install-preflight.js --platform android --device {serial}"),
        CmdOutput {
            exit_code: Some(if status == "clear" { 0 } else { 4 }),
            stdout: serde_json::json!({
                "v": 1, "platform": "android", "deviceId": serial, "status": status
            })
            .to_string(),
            ..Default::default()
        },
    );
}

const APP_PACKAGE_LISTED: &str = "package:com.rndevagent.testapp\n";

fn android_package_list(mock: &mut MockRunner, stdout: &str) {
    mock.expect_run(
        "shell pm list packages -u com.rndevagent.testapp",
        CmdOutput::success(stdout),
    );
}

#[test]
fn android_fresh_install_with_clear_admission_uninstalls_and_proves_absence() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let mut req = android_request(&repo, &app);
    req.fresh_install = true;
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    script_android_admission(&mut mock, "clear");
    android_package_list(&mut mock, APP_PACKAGE_LISTED);
    mock.expect_run(
        "uninstall com.rndevagent.testapp",
        CmdOutput::success("Success\n"),
    );
    android_package_list(&mut mock, "");
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["fresh_install"], "proven_absent");
    assert_eq!(mock.remaining(), 0);
    let admission = mock
        .calls
        .iter()
        .find(|c| c.label == "fresh-install-admission")
        .unwrap();
    assert!(!admission.args.iter().any(|a| a == "--process-observer"));
    for (key, value) in [
        ("ANDROID_SERIAL", EMULATOR),
        ("ADB_SERVER_SOCKET", "tcp:127.0.0.1:5037"),
    ] {
        assert!(
            admission
                .env
                .contains(&(key.to_string(), value.to_string())),
            "{key}"
        );
    }
    let adb = adb_calls(&mock);
    let position = |needle: &str| adb.iter().position(|c| c.contains(needle)).unwrap();
    assert_eq!(
        adb[position("uninstall")],
        format!("-s {EMULATOR} uninstall com.rndevagent.testapp")
    );
    assert!(position("uninstall") < position("install -r -d"));
    // CLI README, Android cache hits: explicit reset bypasses identity checking even on a cache hit.
    assert_eq!(
        receipt.outcomes.get("install_reuse").map(String::as_str),
        Some("no (fresh-install)")
    );
    assert!(!receipt.outcomes.contains_key("install_reuse_check_ms"));
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.label == "adb-install-reuse-path"));
    let labels = labels(&mock);
    let at = |label: &str| labels.iter().position(|l| l == label).unwrap();
    assert!(at("fresh-install-admission") < at("adb-pm-list-packages"));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    let evidence = record.resources.fresh_install.as_ref().unwrap();
    assert_eq!(
        (evidence.device_id.as_str(), evidence.app_id.as_str()),
        (EMULATOR, "com.rndevagent.testapp")
    );
}

#[test]
fn android_fresh_install_skips_uninstall_when_the_app_is_proven_absent() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let mut req = android_request(&repo, &app);
    req.fresh_install = true;
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    script_android_admission(&mut mock, "clear");
    android_package_list(&mut mock, "package:com.rndevagent.testapp.other\n");
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["fresh_install"], "proven_absent");
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).iter().any(|l| l == "adb-uninstall"));
}

#[test]
fn android_fresh_install_refuses_busy_or_unknown_admission_before_any_uninstall() {
    for (status, code) in [
        ("busy", FailureCode::DeviceBusy),
        ("unknown", FailureCode::FreshInstallAdmissionUnknown),
    ] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.fresh_install = true;
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        script_android_admission(&mut mock, status);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{status}");
        let failure = receipt.failure.unwrap();
        assert_eq!(
            (failure.phase.as_str(), failure.code),
            ("fresh_install", code)
        );
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{status}");
        assert_eq!(mock.remaining(), 0, "{status}");
        assert!(
            !adb_calls(&mock)
                .iter()
                .any(|c| c.contains("pm list packages") || c.contains("uninstall")),
            "{status}"
        );
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.fresh_install.is_none(), "{status}");
        assert!(record.resources.lease.is_none(), "{status}");
    }
}

// AI-511: a scan that keeps timing out refuses out of time after the scans the allowance holds. The check's own
// teardown releases the lease and nothing is uninstalled; the advice and recovery are those of an unknown refusal.
#[test]
fn android_fresh_install_out_of_time_admission_releases_the_lease() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.fresh_install = true;
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    for _ in 0..53 {
        mock.expect_run(
            &format!("fresh-install-preflight.js --platform android --device {EMULATOR}"),
            CmdOutput {
                exit_code: Some(4),
                stdout: serde_json::json!({
                    "v": 1, "platform": "android", "deviceId": EMULATOR, "status": "unknown",
                    "evidence": { "reason": "scan_timeout" }
                })
                .to_string(),
                ..Default::default()
            },
        );
    }

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(receipt
        .next_action
        .starts_with("run qaren doctor; restore process observation"));
    let failure = receipt.failure.unwrap();
    assert!(failure.detail.contains("; attempts=53; scan_timeouts_ms=2000,4000,8000,16000,"));
    assert_eq!(
        (failure.phase.as_str(), failure.code),
        ("fresh_install", FailureCode::FreshInstallAdmissionUnknown)
    );
    assert!(failure
        .detail
        .starts_with("the process-table read timed out before admission could prove the device clear; "));
    let recovery = failure.build_recovery().unwrap();
    assert_eq!(recovery.action, qaren::failure::RecoveryAction::RestoreProcessObservation);
    assert!(!recovery.own_cleanup_required && recovery.own_run_id.is_none());
    assert!(!adb_calls(&mock)
        .iter()
        .any(|c| c.contains("pm list packages") || c.contains("uninstall")));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.resources.fresh_install.is_none() && record.resources.lease.is_none());
}

// The same on a borrowed iOS simulator. Its record keeps the simulator's description, so the recovery names the
// run's own cleanup, as it does for every other admission refusal of an iOS check; the lease is released.
#[test]
fn ios_fresh_install_out_of_time_admission_releases_the_lease() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    let answer = |reason: &str| CmdOutput {
        exit_code: Some(4),
        stdout: serde_json::json!({
            "v": 1, "platform": "ios", "deviceId": UDID, "status": "unknown",
            "evidence": { "reason": reason }
        })
        .to_string(),
        ..Default::default()
    };
    for _ in 0..53 {
        mock.expect_run("fresh-install-preflight.js", answer("scan_timeout"));
    }
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;
    let mut runner = LeaseObservedRunner {
        mock,
        repo: repo.to_path_buf(),
        wire: None,
        observed: Vec::new(),
        expect_fresh_install: true,
    };

    let receipt = run(&mut runner, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(runner.mock.remaining(), 0);
    assert_eq!(runner.observed, vec!["fresh-install-admission"; 53]);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(receipt
        .next_action
        .starts_with("run qaren doctor; restore process observation"));
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::FreshInstallAdmissionUnknown);
    assert!(failure
        .detail
        .starts_with("the process-table read timed out before admission could prove the device clear; "));
    let timed_out = failure.build_recovery().unwrap().clone();
    assert_eq!(timed_out.action, qaren::failure::RecoveryAction::RestoreProcessObservation);
    // The borrowed simulator's description stays in the record, so the recovery names this run's cleanup.
    assert!(timed_out.own_cleanup_required);
    assert_eq!(timed_out.own_run_id.as_deref(), Some(run_id().as_str()));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(record.resources.lease.is_none());

    // The recovery object is what a scan that failed for another reason gets on the same simulator.
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    mock.expect_run("fresh-install-preflight.js", answer("scan_failed"));
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;
    let mut runner = LeaseObservedRunner {
        mock,
        repo: repo.to_path_buf(),
        wire: None,
        observed: Vec::new(),
        expect_fresh_install: true,
    };
    let other = run(&mut runner, &req).failure.unwrap();
    assert_eq!(&timed_out, other.build_recovery().unwrap());
}

// AI-469: a UI driver already on the device is found right after the lease, before dependencies and the build.
fn driver_check_answer(platform: &str, status: &str, evidence: Option<serde_json::Value>) -> CmdOutput {
    let device = if platform == "ios" { UDID } else { EMULATOR };
    let mut answer = serde_json::json!({
        "v": 1, "platform": platform, "deviceId": device, "check": "driver", "status": status
    });
    if let Some(evidence) = evidence {
        answer["evidence"] = evidence;
    }
    CmdOutput {
        exit_code: Some(if status == "clear" { 0 } else { 4 }),
        stdout: answer.to_string(),
        ..Default::default()
    }
}

// The answer a real scanner gives for a driver on each platform: a host pid on iOS, none on Android.
fn driver_found(platform: &str) -> CmdOutput {
    driver_check_answer(
        platform,
        "busy",
        Some(if platform == "ios" {
            serde_json::json!({"reason": "driver_on_selected_device", "pid": 4242, "driver": "maestro_ios_runner"})
        } else {
            serde_json::json!({"reason": "driver_on_selected_device", "driver": "uiautomator"})
        }),
    )
}

fn script_driver_check(mock: &mut MockRunner, platform: &str, answer: CmdOutput) {
    let device = if platform == "ios" { UDID } else { EMULATOR };
    mock.expect_run(
        &format!("fresh-install-preflight.js --platform {platform} --device {device} --check driver"),
        answer,
    );
}

// A plain check up to the held lease and the free Metro port: the driver check is the next command.
fn driver_preflight_check(platform: &str) -> (RunRequest, MockRunner, common::TempRepo) {
    let (repo, app) = app_repo();
    if platform == "android" {
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        (req, mock, repo)
    } else {
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        (request(&repo, &app, 30), mock, repo)
    }
}

fn driver_check_scans(mock: &MockRunner) -> usize {
    mock.calls.iter().filter(|c| c.label == "driver-preflight").count()
}

#[test]
fn check_refuses_a_foreign_driver_before_dependencies_and_releases_the_lease() {
    for (platform, opening) in [
        (
            "ios",
            "a Maestro iOS UI-test runner (host process 4242) was found on the selected device before dependencies and no later scan proved it gone; driver=maestro_ios_runner; driver_pid=4242; scans=3; driver_scans=3; last_answer=driver; observed_ms=",
        ),
        (
            "android",
            "a UIAutomator process was found on the selected device before dependencies and no later scan proved it gone; driver=uiautomator; scans=3; driver_scans=3; last_answer=driver; observed_ms=",
        ),
    ] {
        let (req, mut mock, repo) = driver_preflight_check(platform);
        for _ in 0..3 {
            script_driver_check(&mut mock, platform, driver_found(platform));
        }
        // On iOS every scan is dispatched while the saved record and the lock hold this run's lease.
        let mut runner = LeaseObservedRunner {
            mock,
            repo: repo.to_path_buf(),
            wire: None,
            observed: Vec::new(),
            expect_fresh_install: false,
        };
        let receipt = if platform == "ios" {
            let receipt = run(&mut runner, &req);
            assert_eq!(runner.observed, vec!["driver-preflight"; 3]);
            receipt
        } else {
            run(&mut runner.mock, &req)
        };
        let mock = &runner.mock;

        assert_eq!(receipt.result, ReceiptResult::Refused, "{platform}");
        assert_eq!(mock.remaining(), 0);
        assert_eq!(driver_check_scans(mock), 3);
        let ran = labels(mock);
        for later in ["pnpm-install", "expo-ios-build-help", "expo-run-ios", "metro", "core-walk", "fresh-install-admission"] {
            assert!(!ran.iter().any(|l| l == later), "{platform}: {later} ran after the refusal");
        }
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        for stage in ["preflight", "deps", "plan", "build_and_ready", "walk"] {
            assert!(!receipt.timings_ms.contains_key(stage), "{platform}: {stage} was timed");
        }
        assert!(!receipt.outcomes.contains_key("driver_preflight"));
        assert_eq!(
            receipt.next_action.as_str(),
            "wait for the other automation session on this device to finish, then run the same command again; QaReN did not stop it and did not restart the device"
        );
        let failure = receipt.failure.unwrap();
        assert_eq!(
            (failure.phase.as_str(), failure.code, failure.subreason.as_deref()),
            ("preflight", FailureCode::DeviceBusy, Some("foreign-driver"))
        );
        assert!(failure.detail.starts_with(opening), "{}", failure.detail);
        let recovery = failure.build_recovery().unwrap();
        assert_eq!(recovery.action, qaren::failure::RecoveryAction::WaitForOwner);
        assert_eq!(recovery.next_rung, Some(0));
        // As for every refusal at this point: an iOS record keeps the simulator's description, an emulator's nothing.
        assert_eq!(recovery.own_cleanup_required, platform == "ios");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.phase, Phase::Failed);
        assert!(record.resources.lease.is_none());
    }
}

#[test]
fn check_goes_on_to_dependencies_when_the_driver_check_finds_no_driver() {
    for platform in ["ios", "android"] {
        let unknown = |reason: &str| {
            driver_check_answer(platform, "unknown", Some(serde_json::json!({ "reason": reason })))
        };
        let cases: [(&str, Vec<CmdOutput>, &str, &str); 5] = [
            ("clear", vec![driver_check_answer(platform, "clear", None)], "clear", "clear"),
            (
                "a driver that leaves",
                vec![driver_found(platform), driver_check_answer(platform, "clear", None)],
                "clear_after_recheck",
                "clear",
            ),
            (
                "identity unproven",
                vec![unknown("driver_identity_unproven")],
                "unproven",
                "driver_identity_unproven",
            ),
            ("a read stopped for time", vec![unknown("scan_timeout")], "unproven", "scan_timeout"),
            // A fixture that scripts no scan gets the mock's failed command.
            ("not scripted", vec![], "unproven", "invalid_response"),
        ];
        for (case, answers, result, last) in cases {
            let (req, mut mock, _repo) = driver_preflight_check(platform);
            let scans = answers.len();
            for answer in answers {
                script_driver_check(&mut mock, platform, answer);
            }
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::failed(1, "fixture stop"));

            let receipt = run(&mut mock, &req);

            assert_eq!(mock.remaining(), 0, "{platform} {case}");
            assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::DepsInstallFailed, "{platform} {case}");
            assert_eq!(receipt.outcomes["driver_preflight"], result, "{platform} {case}");
            let detail = &receipt.outcomes["driver_preflight_detail"];
            assert!(detail.starts_with("scans=1; ") || detail.starts_with("scans=2; "), "{detail}");
            assert!(detail.ends_with(&format!("; last_answer={last}")), "{platform} {case}: {detail}");
            assert_eq!(driver_check_scans(&mock), scans, "{platform} {case}");
            if scans > 0 {
                assert_subsequence(&labels(&mock), &["driver-preflight", "pnpm-install"]);
            }
            assert!(receipt.timings_ms.contains_key("preflight"));
            assert_eq!(receipt.cleanup["device_lease"], "removed");
        }
    }
}

#[test]
fn a_check_cancelled_between_two_driver_scans_ends_cancelled_and_releases_the_lease() {
    for platform in ["ios", "android"] {
        let (req, mut mock, _repo) = driver_preflight_check(platform);
        script_driver_check(&mut mock, platform, driver_found(platform));
        // The signal arrives during the two-second pause; no second scan is dispatched.
        mock.cancel_at_ms = Some((mock.now_epoch_ms() + 1_000, "SIGINT".into()));

        let receipt = run(&mut mock, &req);

        assert_eq!(mock.remaining(), 0, "{platform}");
        assert_eq!(driver_check_scans(&mock), 1);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!((failure.phase.as_str(), failure.code), ("preflight", FailureCode::RunCancelled));
        assert!(failure.subreason.is_none());
        assert!(!labels(&mock).iter().any(|l| l == "pnpm-install"));
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.lease.is_none());
    }
}

#[test]
fn a_run_with_its_own_strict_admission_makes_no_driver_check() {
    let strict_unknown = |platform: &str, device: &str| CmdOutput {
        exit_code: Some(4),
        stdout: serde_json::json!({"v": 1, "platform": platform, "deviceId": device, "status": "unknown"})
            .to_string(),
        ..Default::default()
    };
    // (platform, fresh install, boot, restart, shutdown on exit)
    for (platform, fresh, boot, restart, shutdown) in [
        ("ios", true, false, false, false),
        ("ios", false, true, false, false),
        ("ios", false, false, true, false),
        ("ios", false, false, false, true),
        ("android", true, false, false, false),
    ] {
        let (repo, app) = app_repo();
        let (mut req, mut mock) = if platform == "android" {
            let mut mock = android_mock();
            script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
            (android_request(&repo, &app), mock)
        } else {
            let mut mock = MockRunner::new();
            if boot || restart || shutdown {
                script_preflight_inventory(
                    &mut mock,
                    &repo,
                    "simctl list devices -j",
                    &available_inventory(if boot { "Shutdown" } else { "Booted" }),
                );
            } else {
                script_preflight(&mut mock, &repo);
            }
            (request(&repo, &app, 30), mock)
        };
        let device = if platform == "ios" { UDID } else { EMULATOR };
        mock.expect_run(
            &format!("fresh-install-preflight.js --platform {platform} --device {device}"),
            strict_unknown(platform, device),
        );
        req.fresh_install = fresh;
        req.boot_device = boot;
        req.restart_device = restart;
        req.shutdown_device_on_exit = shutdown;
        if boot || restart || shutdown {
            req.device = Some(UDID.to_string());
        }

        let receipt = run(&mut mock, &req);

        let flags = format!("{platform} fresh={fresh} boot={boot} restart={restart} shutdown={shutdown}");
        assert_eq!(mock.remaining(), 0, "{flags}");
        assert_eq!(driver_check_scans(&mock), 0, "{flags}");
        assert_eq!(labels(&mock).iter().filter(|l| *l == "fresh-install-admission").count(), 1, "{flags}");
        assert!(!mock.calls.iter().any(|c| c.args.iter().any(|a| a == "--check")), "{flags}");
        assert!(!receipt.outcomes.contains_key("driver_preflight"), "{flags}");
        let failure = receipt.failure.unwrap();
        assert_eq!(
            (failure.phase.as_str(), failure.code),
            ("fresh_install", FailureCode::FreshInstallAdmissionUnknown),
            "{flags}"
        );
    }
}

// AI-469: on a USB phone every driver scan is dispatched while the run holds both the lease and the phone's claim.
struct ClaimObservedRunner {
    mock: MockRunner,
    runs: PathBuf,
    claims: Vec<PathBuf>,
}

impl Runner for ClaimObservedRunner {
    fn env_var(&self, name: &str) -> Option<String> {
        self.mock.env_var(name)
    }
    fn env_names(&self) -> Vec<String> {
        self.mock.env_names()
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.mock.adb_server_absent(port)
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.mock.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.mock.adb_server_devices(port)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.label == "driver-preflight" {
            let record = RunRecord::load(&self.runs, &run_id()).unwrap();
            let lease = record.resources.lease.as_ref().expect("lease held at the driver check");
            assert_eq!(qaren::buildplan::read_holder(&lease.lock_dir).unwrap().run_id, run_id());
            let usb = record.resources.usb_device.as_ref().expect("phone claimed before the driver check");
            assert_eq!(qaren::buildplan::read_holder(&usb.lock_dir).unwrap().run_id, run_id());
            self.claims.push(usb.lock_dir.clone());
        }
        self.mock.execute(spec, interruptible)
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.mock.execute_private(spec, input, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.mock.start_held(pid)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: std::time::Duration) {
        self.mock.sleep(duration);
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.mock.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.mock.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        self.mock.cancellation()
    }
}

#[test]
fn a_phone_check_scans_under_its_lease_and_claim_and_releases_both_on_refusal() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &repo);
    for _ in 0..3 {
        mock.expect_run(
            &format!("fresh-install-preflight.js --platform android --device {PHONE} --check driver"),
            CmdOutput {
                exit_code: Some(4),
                stdout: serde_json::json!({
                    "v": 1, "platform": "android", "deviceId": PHONE, "check": "driver", "status": "busy",
                    "evidence": {"reason": "driver_on_selected_device", "driver": "uiautomator"}
                })
                .to_string(),
                ..Default::default()
            },
        );
    }
    let mut runner = ClaimObservedRunner { mock, runs: req.runs_root.clone(), claims: Vec::new() };

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.mock.remaining(), 0, "{:?}", labels(&runner.mock));
    assert_eq!(runner.claims.len(), 3);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        (failure.phase.as_str(), failure.code, failure.subreason.as_deref()),
        ("preflight", FailureCode::DeviceBusy, Some("foreign-driver"))
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(qaren::buildplan::read_holder(&runner.claims[0]).is_none(), "the phone claim was released");
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.resources.lease.is_none());
}

#[test]
fn android_fresh_install_failures_use_the_ios_reset_codes() {
    let failed_list = CmdOutput::failed(1, "error: device offline");
    let cases: [(&str, Vec<(&str, CmdOutput)>, FailureCode); 4] = [
        (
            "unreadable inventory",
            vec![("shell pm list packages -u", failed_list.clone())],
            FailureCode::AppPresenceUnknown,
        ),
        (
            "uninstall failed",
            vec![
                (
                    "shell pm list packages -u",
                    CmdOutput::success(APP_PACKAGE_LISTED),
                ),
                (
                    "uninstall com.rndevagent.testapp",
                    CmdOutput::success("Failure [DELETE_FAILED_INTERNAL_ERROR]\n"),
                ),
            ],
            FailureCode::AppResetFailed,
        ),
        (
            "still installed",
            vec![
                (
                    "shell pm list packages -u",
                    CmdOutput::success(APP_PACKAGE_LISTED),
                ),
                (
                    "uninstall com.rndevagent.testapp",
                    CmdOutput::success("Success\n"),
                ),
                (
                    "shell pm list packages -u",
                    CmdOutput::success(APP_PACKAGE_LISTED),
                ),
            ],
            FailureCode::AppResetFailed,
        ),
        (
            "absence unreadable",
            vec![
                (
                    "shell pm list packages -u",
                    CmdOutput::success(APP_PACKAGE_LISTED),
                ),
                (
                    "uninstall com.rndevagent.testapp",
                    CmdOutput::success("Success\n"),
                ),
                ("shell pm list packages -u", failed_list.clone()),
            ],
            FailureCode::AppPresenceUnknown,
        ),
    ];
    for (case, script, code) in cases {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.fresh_install = true;
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        script_android_admission(&mut mock, "clear");
        for (hint, output) in script {
            mock.expect_run(hint, output);
        }

        let receipt = run(&mut mock, &req);

        let failure = receipt.failure.unwrap();
        assert_eq!(
            (failure.phase.as_str(), failure.code),
            ("fresh_install", code),
            "{case}"
        );
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(!labels(&mock).iter().any(|l| l == "pnpm-install"), "{case}");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.fresh_install.is_none(), "{case}");
    }
}

#[test]
fn android_check_requires_dev_client_scheme() {
    let (repo, app) = app_repo();
    std::fs::write(
        app.join(".qaren/config.yaml"),
        "appId: com.rndevagent.testapp\nmetroPort: 8791\n",
    )
    .unwrap();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    let receipt = run(&mut mock, &req);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DevClientSchemeRequired);
    assert!(!failure.detail.contains("iOS"), "{}", failure.detail);
    assert!(mock.calls.is_empty());
}

#[test]
fn missing_or_rejected_key_refuses_before_device_or_lease() {
    for supplied in [false, true] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        // The core decides whether the plan needs Jev; a missing or rejected key fails its probe.
        if supplied {
            mock.environment
                .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
        }
        script_inventory(&mut mock);
        mock.expect_run("walk.js --preflight-stdin", CmdOutput {
            exit_code: Some(4),
            stdout: serde_json::json!({"ok":false,"code":"JEV_UNREACHABLE","message":TEST_KEY,
                "jev":{"calls":1,"medianMs":5,"inputTokens":0,"callDetails":[{
                    "scope":"preflight","questionIds":["preflight"],"inputTokens":null,"ms":5,"outcome":"http","status":401
                }]}}).to_string(),
            ..Default::default()
        });
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::JevUnreachable
        );
        assert_eq!(receipt.run_id, "none");
        assert!(!repo.join(".locks").exists());
        assert!(!repo.join("runs").exists());
        assert_eq!(mock.remaining(), 0);
        assert!(!receipt.to_json().contains(TEST_KEY));
        assert!(!labels(&mock).iter().any(|l| l == "simctl-list"));
    }
}

#[test]
fn walk_jev_refusals_preserve_prior_passes_and_the_complete_failure_evidence() {
    for (code, expected, status) in [
        ("JEV_AUTH_FAILED", FailureCode::JevAuthFailed, 401),
        ("JEV_REQUEST_INVALID", FailureCode::JevRequestInvalid, 422),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        let jev = serde_json::json!({"calls":2,"medianMs":25,"inputTokens":10,"callDetails":[
            probe_json()["callDetails"][0],
            {"scope":"walk","questionIds":["front"],"inputTokens":null,"ms":38,"outcome":"http","status":status}
        ]});
        let steps = serde_json::json!([
            {"origin":"plan","block":"navigation","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":10,"outcome":"pass","text":"Open tasks","screenshot":"screenshots/open-tasks.png"},
            {"origin":"plan","block":"navigation","line":4,"attempt":1,"kind":"check","resolvedBy":"jev","t":20,"outcome":"pass","text":"Check home","screenshot":"screenshots/home.png"},
            {"origin":"plan","block":"account","line":9,"attempt":1,"kind":"check","resolvedBy":"jev","t":30,"outcome":"fail","text":"Check account","reason":"judgment refused","screenshot":"screenshots/row-nine.png"}
        ]);
        let blocks = serde_json::json!([
            {"key":"navigation","outcome":"pass","source":"discovered"},
            {"key":"account","outcome":"fail","source":"discovered"}
        ]);
        let failure = serde_json::json!({"step":9,"seen":format!("{code}: distinct account screen evidence"),"screenshot":"screenshots/refusal-evidence.png"});
        let refusal = serde_json::json!({"verdict":"REFUSED","code":code,"message":"judgment refused","lease":"fixture-lease",
            "path":"walk","steps":steps,"blocks":blocks,"refusedPlanLine":9,"failure":failure,"jev":jev,"llmTurns":1,"escapes":2,"recoveries":3});
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!(
                "{}\n{}\n{}\n{}\n{}\n",
                envelope(2, "row", &row(0, "step")),
                envelope(3, "row", &steps[0].to_string()),
                envelope(4, "row", &steps[1].to_string()),
                envelope(5, "row", &steps[2].to_string()),
                envelope(6, "result", &refusal.to_string())
            ),
            Some(4),
        );
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        let receipt = run(&mut mock, &request(&repo, &app, 5));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(receipt.outcomes["core_exit"], "4");
        assert_eq!(receipt.failure.as_ref().unwrap().code, expected);
        assert_eq!(receipt.ledger.as_ref().unwrap().verdict, "REFUSED");
        assert_eq!(receipt.ledger.as_ref().unwrap().steps, 3);
        assert_eq!(receipt.ledger.as_ref().unwrap().failed_step, Some(9));
        assert_eq!(receipt.ledger.as_ref().unwrap().jev_calls, 2);
        assert_eq!(receipt.ledger.as_ref().unwrap().jev_input_tokens, 10);
        assert_eq!(receipt.ledger.as_ref().unwrap().jev_median_ms, 25);
        let ledger: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&receipt.artifacts["ledger"]).unwrap()).unwrap();
        assert_eq!(ledger["jev"], jev);
        assert_eq!(ledger["failure"], failure);
        assert_eq!(ledger["steps"], steps);
        assert_eq!(ledger["blocks"], blocks);
        assert_eq!(ledger["path"], "walk");
        assert_eq!(ledger["llmTurns"], 1);
        assert_eq!(ledger["escapes"], 2);
        assert_eq!(ledger["recoveries"], 3);
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(report.starts_with("# QaReN check: REFUSED"));
        assert!(report.contains("- ✓ line 1: Open tasks"));
        assert!(report.contains("- ✓ line 4: Check home"));
        assert!(report.contains("- ✗ line 9: Check account — judgment refused"));
        assert!(report.contains("![line 9](screenshots/row-nine.png)"));
        assert!(report.contains("![failure](screenshots/refusal-evidence.png)"));
        assert!(report.contains(&format!(
            "Step 9: {}: distinct account screen evidence",
            code.replace('_', "\\_")
        )));
        assert!(report.contains("- navigation: pass (discovered)"));
        assert!(report.contains("- account: fail (discovered)"));
        assert!(report.contains(&code.replace('_', "\\_")), "{report}");
        assert!(report.contains("jev.calls 2 · jev.medianMs 25 · jev.inputTokens 10"));
        assert!(report.contains("llmTurns 1 · escapes 2 · recoveries 3 · path walk"));
        assert_eq!(
            RunRecord::load(&repo.join("runs"), &run_id())
                .unwrap()
                .failure
                .unwrap()
                .code,
            expected
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn literal_plan_without_key_proceeds_past_preflight() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    let plan = std::fs::read(repo.join("test-app/plan.md")).unwrap();
    let output = serde_json::json!({"ok":true,"jevRequired":false,"prepared":{
        "hash":qaren::candidate::sha256_hex(&plan),"blocks":[]
    },"jev":{"calls":0,"medianMs":0,"inputTokens":0,"callDetails":[]}});
    script_inventory(&mut mock);
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(&private_preflight(output).to_string()),
    );
    // No booted simulator ends the run at device selection, just past preflight.
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(r#"{"devices":{}}"#),
    );
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert!(labels(&mock).iter().any(|l| l == "simctl-list"));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.preflight_jev.as_ref().unwrap().calls, 0);
    assert_ne!(
        receipt.failure.as_ref().map(|f| f.code.clone()),
        Some(FailureCode::JevUnreachable)
    );
}

#[test]
fn missing_jev_required_flag_is_treated_as_required() {
    for required in [None, Some(true)] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        let plan = std::fs::read(repo.join("test-app/plan.md")).unwrap();
        let mut output = serde_json::json!({"ok":true,"prepared":{
            "hash":qaren::candidate::sha256_hex(&plan),"blocks":[]
        },"jev":{"calls":0,"medianMs":0,"inputTokens":0,"callDetails":[]}});
        if let Some(required) = required {
            output["jevRequired"] = required.into();
        }
        script_inventory(&mut mock);
        mock.expect_run(
            "walk.js --preflight-stdin",
            CmdOutput::success(&private_preflight(output).to_string()),
        );
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.failure.unwrap().code, FailureCode::JevUnreachable);
        assert!(!repo.join(".locks").exists());
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn invalid_preflight_payload_cannot_claim_a_device() {
    for output in [
        "not json",
        r#"{"ok":true,"inputProtocol":1,"requiredInputs":[]}"#,
        r#"{"ok":true,"inputProtocol":1,"requiredInputs":[],"prepared":{"hash":"wrong","blocks":[]},"jev":{"calls":0,"medianMs":0}}"#,
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.environment
            .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_inventory(&mut mock);
        mock.expect_run("walk.js --preflight-stdin", CmdOutput::success(output));
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.failure.unwrap().code, FailureCode::JevUnreachable);
        assert!(!repo.join(".locks").exists());
    }
}

#[test]
fn fresh_install_refuses_unknown_foreign_admission_before_mutation() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    mock.expect_run(
        "fresh-install-preflight.js --platform ios --device",
        CmdOutput::success(
            &serde_json::json!({"v":1,"platform":"ios","deviceId":UDID,"status":"unknown"})
                .to_string(),
        ),
    );
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.failure.unwrap().phase, "fresh_install");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(record.resources.lease.is_none());
}

struct LeaseObservedRunner {
    mock: MockRunner,
    repo: PathBuf,
    wire: Option<String>,
    observed: Vec<String>,
    expect_fresh_install: bool,
}

impl LeaseObservedRunner {
    fn observe(&mut self, spec: &CmdSpec) {
        if spec.label == "host-sample" {
            return;
        }
        // AI-469: the check before dependencies is dispatched under the durable lease too.
        if !matches!(spec.label.as_str(), "fresh-install-admission" | "driver-preflight")
            && self.wire.is_none()
        {
            return;
        }
        let record = RunRecord::load(&self.repo.join("runs"), &run_id()).unwrap();
        let lease = record
            .resources
            .lease
            .as_ref()
            .expect("durable lease during every owned phase");
        let holder = qaren::buildplan::read_holder(&lease.lock_dir).expect("lease lock present");
        assert_eq!(holder.run_id, record.run_id);
        assert_eq!(holder.holder, lease.holder);
        assert_eq!(record.resources.ios_simulator.as_ref().unwrap().udid, UDID);
        assert!(record.resources.device_borrowed);
        if matches!(spec.label.as_str(), "simctl-install" | "expo-run-ios") {
            assert_eq!(
                record.resources.fresh_install.is_some(),
                self.expect_fresh_install
            );
        }
        if self.expect_fresh_install
            && matches!(spec.label.as_str(), "simctl-install" | "expo-run-ios")
        {
            let stored = serde_json::to_value(&record).unwrap();
            assert_eq!(
                stored["resources"]["fresh_install"]["status"],
                "proven_absent"
            );
            assert_eq!(stored["resources"]["fresh_install"]["run_id"], run_id());
            assert_eq!(stored["resources"]["fresh_install"]["device_id"], UDID);
            assert_eq!(
                stored["resources"]["fresh_install"]["app_id"],
                "com.rndevagent.testapp"
            );
        }
        if let Some(wire) = &self.wire {
            assert_eq!(wire, &lease.wire(), "same lease spans all phases");
        } else {
            self.wire = Some(lease.wire());
        }
        self.observed.push(spec.label.clone());
    }
}

impl Runner for LeaseObservedRunner {
    fn env_var(&self, name: &str) -> Option<String> {
        self.mock.env_var(name)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        self.observe(spec);
        self.mock.execute(spec, interruptible)
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.observe(spec);
        assert!(!RunRecord::run_dir(&self.repo.join("runs"), &run_id())
            .join("installed-apps.plist")
            .exists());
        self.mock.execute_private(spec, input, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.mock.start_held(pid)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.observe(spec);
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.observe(spec);
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: std::time::Duration) {
        self.mock.sleep(duration);
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.mock.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.mock.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        self.mock.cancellation()
    }
}

fn script_admission(mock: &mut MockRunner) {
    mock.expect_run(
        "fresh-install-preflight.js --platform ios --device",
        CmdOutput::success(
            &serde_json::json!({"v":1,"platform":"ios","deviceId":UDID,"status":"clear"})
                .to_string(),
        ),
    );
}

#[test]
fn driver_appearing_during_deps_refuses_before_boot_or_reset_and_releases_the_lease() {
    for (fresh, boot) in [(true, false), (false, true), (true, true)] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        if boot {
            script_preflight_inventory(
                &mut mock,
                &repo,
                "simctl list devices -j",
                &available_inventory("Shutdown"),
            );
        } else {
            script_preflight(&mut mock, &repo);
        }
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        mock.expect_run(
            &format!("fresh-install-preflight.js --platform ios --device {UDID}"),
            CmdOutput {
                exit_code: Some(4),
                stdout: serde_json::json!({
                    "v": 1, "platform": "ios", "deviceId": UDID, "status": "busy"
                })
                .to_string(),
                ..Default::default()
            },
        );
        let mut req = request(&repo, &app, 30);
        req.fresh_install = fresh;
        req.boot_device = boot;
        req.device = Some(if boot {
            UDID.to_lowercase()
        } else {
            UDID.into()
        });
        let mut runner = LeaseObservedRunner {
            mock,
            repo: repo.to_path_buf(),
            wire: None,
            observed: Vec::new(),
            expect_fresh_install: fresh,
        };

        let receipt = run(&mut runner, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(receipt.failure.unwrap().code, FailureCode::DeviceBusy);
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_eq!(receipt.cleanup["simulator"], "kept");
        assert_eq!(runner.mock.remaining(), 0);
        assert_eq!(
            runner.observed,
            [
                "fresh-install-admission",
                "pnpm-install",
                "expo-ios-build-help",
                "fresh-install-admission",
            ]
        );
        for scan in runner
            .mock
            .calls
            .iter()
            .filter(|c| c.label == "fresh-install-admission")
        {
            assert!(scan.args.windows(2).any(|args| args == ["--device", UDID]));
        }
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.phase, Phase::Failed);
        assert_eq!(record.failure.unwrap().code, FailureCode::DeviceBusy);
        assert!(record.resources.device_borrowed);
        assert!(record.resources.lease.is_none());
        assert!(record.resources.fresh_install.is_none());
        assert!(record.build.is_none());
        assert!(!req
            .lock_root
            .join(qaren::lease::lock_name(Platform::Ios, UDID))
            .exists());
    }
}

fn script_app_presence(mock: &mut MockRunner, installed: bool) {
    mock.expect_run(
        &format!("simctl listapps {UDID}"),
        CmdOutput::success(include_str!("fixtures/installed-apps.plist")),
    );
    mock.expect_run(
        "plutil -convert json -o -",
        CmdOutput::success(if installed {
            r#"{"com.rndevagent.testapp":{"CFBundleIdentifier":"com.rndevagent.testapp"}}"#
        } else {
            "{}"
        }),
    );
}

#[test]
fn fresh_install_reset_build_readiness_walk_and_teardown_share_one_durable_lease() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_admission(&mut mock);
    common::script_ios_deps(&mut mock);
    script_admission(&mut mock);
    script_non_dev_probe(&mut mock);
    script_app_presence(&mut mock, true);
    mock.expect_run(
        &format!("simctl uninstall {UDID} com.rndevagent.testapp"),
        CmdOutput::success(""),
    );
    script_app_presence(&mut mock, false);
    script_provision_after_probe(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let mut runner = LeaseObservedRunner {
        mock,
        repo: repo.to_path_buf(),
        wire: None,
        observed: Vec::new(),
        expect_fresh_install: true,
    };
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;
    let receipt = run(&mut runner, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["fresh_install"], "proven_absent");
    for key in ["admission_before_deps", "admission_before_mutation"] {
        let summary: serde_json::Value = serde_json::from_str(&receipt.outcomes[key]).unwrap();
        assert_eq!(summary["attempts"], 1);
        assert_eq!(summary["terminalReason"], "clear");
    }
    let lane = receipt
        .lane
        .as_ref()
        .expect("auto-selected fresh install owns the lane");
    assert_eq!(lane.device_id, UDID);
    assert_eq!(lane.hardware_keyboard, Some(false));
    assert_eq!(lane.first_screen, Some(true));
    assert!(runner
        .mock
        .calls
        .iter()
        .filter(|c| c.label == "simctl-lane-read")
        .all(|c| c.args[2] == UDID));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(runner.mock.remaining(), 0);
    assert_direct_ios_launch(&runner.mock);
    assert_subsequence(
        &runner.observed,
        &[
            "fresh-install-admission",
            "pnpm-install",
            "expo-ios-build-help",
            "fresh-install-admission",
            "simctl-listapps",
            "simctl-uninstall",
            "simctl-listapps",
            "expo-run-ios",
            "metro-status",
            "core-walk",
            "kill-group",
        ],
    );
    let child_request: serde_json::Value =
        serde_json::from_str(runner.mock.piped_stdin_text(1).trim()).unwrap();
    assert_eq!(child_request["payload"]["lease"], runner.wire.unwrap());
    assert_eq!(child_request["payload"]["target"]["warmLane"], true);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.resources.lease.is_none());
    assert_eq!(
        serde_json::to_value(&receipt.fresh_install).unwrap(),
        serde_json::to_value(&record.resources.fresh_install).unwrap()
    );
    let stored = std::fs::read_to_string(RunRecord::path(&req.runs_root, &run_id())).unwrap();
    for output in [
        stored,
        receipt.to_json(),
        serde_json::to_string(&runner.mock.calls).unwrap(),
    ] {
        assert!(!output.contains("com.private.unrelated"));
        assert!(!output.contains("/private/fixture"));
    }
}

#[test]
fn fresh_install_resets_or_proves_absence_before_cached_install_under_the_same_lease() {
    use qaren::buildplan::{self, ArtifactKind, NativeCacheState, CACHE_SCHEMA};
    for installed in [false, true] {
        let (repo, app) = app_repo();
        std::fs::write(
            app.join(".qaren/config.yaml"),
            "appId: com.rndevagent.testapp\nmetroPort: 8791\ndevClientScheme: rndatest\n",
        )
        .unwrap();
        let cached = repo.join("cached/testapp.app");
        common::write_ios_app(&cached);
        let mut fp_mock = MockRunner::new();
        fp_mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut fp_mock);
        let fp = qaren::fingerprint::compute(&mut fp_mock, &repo, &app, "ios").unwrap();
        common::seed_store(
            &repo.join(".native-store"),
            "ios",
            &fp.value,
            &cached,
            ArtifactKind::AppBundle,
        );
        buildplan::save_json(
            &buildplan::state_path(&repo, "ios", "com.rndevagent.testapp"),
            &NativeCacheState {
                schema: CACHE_SCHEMA.to_string(),
                fingerprint_parts: Default::default(),
                platform: "ios".into(),
                app_id: "com.rndevagent.testapp".into(),
                worktree_root: repo.canonicalize().unwrap(),
                fingerprint: fp.value,
                built_at: "2026-08-13T00:00:00Z".into(),
                candidate_sha: "a".repeat(40),
                lockfile_sha256: "c".repeat(64),
                generated_native_dirs: vec!["ios".into()],
                artifact: None,
            },
        )
        .unwrap();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        script_non_dev_probe(&mut mock);
        if installed {
            script_app_presence(&mut mock, true);
            mock.expect_run(
                &format!("simctl uninstall {UDID} com.rndevagent.testapp"),
                CmdOutput::success(""),
            );
        }
        script_app_presence(&mut mock, false);
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        common::script_ios_app_verification(&mut mock);
        mock.expect_run(
            "pnpm config get node-options",
            CmdOutput::success("undefined\n"),
        );
        mock.expect_spawn(
            "expo start",
            Spawned {
                pid: 6000,
                pgid: 6000,
            },
        );
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("node expo start"));
        script_check_inventory(&mut mock);
        mock.expect_run(&format!("simctl install {UDID}"), CmdOutput::success(""));
        for launch in [true, false] {
            mock.expect_run("ps", CmdOutput::success(LSTART));
            mock.expect_run("ps", CmdOutput::success("S"));
            mock.expect_run("lsof", CmdOutput::success("6001"));
            mock.expect_run("ps", CmdOutput::success("6000"));
            // The Metro wait observes the bind; the later readiness probe does not.
            if launch {
                common::script_metro_bind_ready(&mut mock);
            } else {
                mock.expect_run("curl", CmdOutput::success("packager-status:running"));
            }
            if launch {
                mock.expect_run("qaren-request-probe", CmdOutput::success(""));
                mock.expect_run("expo-platform", CmdOutput::success(""));
                mock.expect_run("expo-platform", CmdOutput::success(""));
                script_check_inventory(&mut mock);
                common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
                mock.expect_run(
                    &format!("simctl launch --terminate-running-process {UDID}"),
                    CmdOutput::success(""),
                );
            }
        }
        mock.expect_run(
            "simctl get_app_container",
            CmdOutput::success("/containers/app"),
        );
        mock.expect_run(
            "simctl spawn",
            CmdOutput::success("512\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
        );
        mock.expect_run("simctl spawn", CmdOutput::success(common::APP_RUNNING));
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        let mut runner = LeaseObservedRunner {
            mock,
            repo: repo.to_path_buf(),
            wire: None,
            observed: Vec::new(),
            expect_fresh_install: true,
        };
        let mut req = request(&repo, &app, 30);
        req.fresh_install = true;
        let receipt = run(&mut runner, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(
            receipt.build.unwrap().decision,
            buildplan::BuildDecision::Reuse
        );
        assert_eq!(receipt.outcomes["fresh_install"], "proven_absent");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_eq!(runner.mock.remaining(), 0);
        assert_direct_ios_launch(&runner.mock);
        assert_subsequence(
            &runner.observed,
            &[
                "fresh-install-admission",
                "pnpm-install",
                "expo-ios-build-help",
                "fresh-install-admission",
                "simctl-listapps",
                "simctl-install",
                "metro-status",
                "core-walk",
                "kill-group",
            ],
        );
        assert_eq!(
            runner
                .observed
                .iter()
                .filter(|label| *label == "simctl-uninstall")
                .count(),
            usize::from(installed)
        );
        assert!(!runner.observed.iter().any(|label| label == "expo-run-ios"));
    }
}

#[test]
fn fresh_install_and_boot_device_require_valid_matching_clear_admission_with_success_exit() {
    let response = |status: &str, device: &str| {
        serde_json::json!({
            "v":1, "platform":"ios", "deviceId":device, "status":status,
        })
        .to_string()
    };
    for (fresh, boot, after_deps) in [
        (true, false, false),
        (false, true, false),
        (true, true, false),
        (true, false, true),
        (false, true, true),
        (true, true, true),
    ] {
        for (output, expected) in [
            (
                CmdOutput::failed(1, "entry point missing"),
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput::success("not json"),
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput::success(&response("clear", OTHER_UDID)),
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput::success(&response("cleared", UDID)),
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput {
                    exit_code: Some(4),
                    stdout: response("clear", UDID),
                    ..Default::default()
                },
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput {
                    timed_out: true,
                    ..CmdOutput::success(&response("clear", UDID))
                },
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput {
                    exit_code: Some(4),
                    stdout: response("unknown", UDID),
                    ..Default::default()
                },
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput {
                    exit_code: Some(4),
                    stdout: serde_json::json!({
                        "v": 1, "platform": "ios", "deviceId": UDID, "status": "unknown",
                        "evidence": { "reason": "scan_row_invalid" }
                    })
                    .to_string(),
                    ..Default::default()
                },
                FailureCode::FreshInstallAdmissionUnknown,
            ),
            (
                CmdOutput {
                    exit_code: Some(4),
                    stdout: response("busy", UDID),
                    ..Default::default()
                },
                FailureCode::DeviceBusy,
            ),
        ] {
            let reported_scan_reason = output.stdout.contains("scan_row_invalid");
            let (repo, app) = app_repo();
            let mut mock = MockRunner::new();
            if boot {
                script_preflight_inventory(
                    &mut mock,
                    &repo,
                    "simctl list devices -j",
                    &available_inventory("Shutdown"),
                );
            } else {
                script_preflight(&mut mock, &repo);
            }
            if after_deps {
                script_admission(&mut mock);
                common::script_ios_deps(&mut mock);
            }
            mock.expect_run("fresh-install-preflight.js", output);
            let mut req = request(&repo, &app, 30);
            req.fresh_install = fresh;
            req.boot_device = boot;
            req.device = Some(UDID.to_string()).filter(|_| boot);
            let mut runner = LeaseObservedRunner {
                mock,
                repo: repo.to_path_buf(),
                wire: None,
                observed: Vec::new(),
                expect_fresh_install: fresh,
            };
            let receipt = run(&mut runner, &req);
            assert_eq!(receipt.result, ReceiptResult::Refused);
            if reported_scan_reason {
                assert!(receipt
                    .failure
                    .as_ref()
                    .unwrap()
                    .detail
                    .as_str()
                    .contains("scan_row_invalid"));
            }
            assert_eq!(receipt.failure.unwrap().code, expected);
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            let expected_phases = if after_deps {
                vec![
                    "fresh-install-admission",
                    "pnpm-install",
                    "expo-ios-build-help",
                    "fresh-install-admission",
                ]
            } else {
                vec!["fresh-install-admission"]
            };
            assert_eq!(runner.observed, expected_phases);
            assert_eq!(runner.mock.remaining(), 0);
            let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
            assert_eq!(record.phase, Phase::Failed);
            if reported_scan_reason {
                assert!(record
                    .failure
                    .as_ref()
                    .unwrap()
                    .detail
                    .as_str()
                    .contains("scan_row_invalid"));
            }
            assert_eq!(record.failure.unwrap().code, expected);
        }
    }
}

#[test]
fn fresh_install_unknown_inventory_never_authorizes_install_or_build() {
    for after_uninstall in [false, true] {
        for (list, converted) in [
            (CmdOutput::failed(1, "simulator unavailable"), None),
            (
                CmdOutput {
                    stderr: "incomplete inventory".into(),
                    ..CmdOutput::success("{}")
                },
                None,
            ),
            (
                CmdOutput {
                    timed_out: true,
                    ..CmdOutput::success("{}")
                },
                None,
            ),
            (
                CmdOutput::success("bad plist"),
                Some(CmdOutput::failed(1, "invalid plist")),
            ),
            (
                CmdOutput::success("plist"),
                Some(CmdOutput::success("not json")),
            ),
            (CmdOutput::success("plist"), Some(CmdOutput::success("[]"))),
            (
                CmdOutput::success("plist"),
                Some(CmdOutput::success(r#"{"error":{}}"#)),
            ),
            (
                CmdOutput::success("plist"),
                Some(CmdOutput {
                    stderr: "incomplete conversion".into(),
                    ..CmdOutput::success("{}")
                }),
            ),
            (
                CmdOutput::success("plist"),
                Some(CmdOutput {
                    timed_out: true,
                    ..CmdOutput::success("{}")
                }),
            ),
        ] {
            let (repo, app) = app_repo();
            let mut mock = MockRunner::new();
            script_preflight(&mut mock, &repo);
            script_admission(&mut mock);
            common::script_ios_deps(&mut mock);
            script_admission(&mut mock);
            script_non_dev_probe(&mut mock);
            if after_uninstall {
                script_app_presence(&mut mock, true);
                mock.expect_run("simctl uninstall", CmdOutput::success(""));
            }
            mock.expect_run("simctl listapps", list);
            if let Some(output) = converted {
                mock.expect_run("plutil -convert json", output);
            }
            let mut req = request(&repo, &app, 30);
            req.fresh_install = true;
            let receipt = run(&mut mock, &req);
            assert_eq!(receipt.result, ReceiptResult::Refused);
            assert_eq!(
                receipt.failure.unwrap().code,
                FailureCode::AppPresenceUnknown
            );
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert_eq!(mock.remaining(), 0);
            let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
            assert_eq!(record.phase, Phase::Failed);
            assert_eq!(
                record.failure.unwrap().code,
                FailureCode::AppPresenceUnknown
            );
        }
    }
}

#[test]
fn fresh_install_requires_uninstall_success_and_proven_absence() {
    for output in [
        CmdOutput::failed(1, "denied"),
        CmdOutput {
            timed_out: true,
            ..Default::default()
        },
        CmdOutput::success(""),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        script_non_dev_probe(&mut mock);
        script_app_presence(&mut mock, true);
        let ok = output.ok();
        mock.expect_run("simctl uninstall", output);
        if ok {
            script_app_presence(&mut mock, true);
        }
        let mut req = request(&repo, &app, 30);
        req.fresh_install = true;
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert_eq!(receipt.failure.unwrap().code, FailureCode::AppResetFailed);
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            RunRecord::load(&req.runs_root, &run_id()).unwrap().phase,
            Phase::Failed
        );
    }
}

fn available_inventory(state: &str) -> String {
    let mut inventory: serde_json::Value = serde_json::from_str(&booted_json_two()).unwrap();
    let sims = inventory["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-26-5"]
        .as_array_mut()
        .unwrap();
    for sim in sims.iter_mut() {
        sim["isAvailable"] = true.into();
    }
    sims[0]["state"] = state.into();
    inventory.to_string()
}

#[test]
fn boot_device_selection_refuses_unknown_inventory_without_claiming_or_falling_back() {
    let available = available_inventory("Shutdown");
    for restart in [false, true] {
        for (case, output) in [
            CmdOutput::failed(1, "unavailable"),
            CmdOutput::success("not json"),
            CmdOutput::success("{}"),
            CmdOutput::success(&available.replace(UDID, &UDID.to_lowercase())),
            CmdOutput::success(&available.replace(UDID, OTHER_UDID)),
            CmdOutput::success(&available.replace(OTHER_UDID, UDID)),
            CmdOutput::success(&available.replace("Shutdown", "Booting")),
            CmdOutput::success(&available.replace("iOS-26-5", "watchOS-26-5")),
            CmdOutput::success(&available.replace("\"isAvailable\":true", "\"isAvailable\":false")),
            CmdOutput {
                stderr: "incomplete".into(),
                ..CmdOutput::success(&available)
            },
            CmdOutput {
                timed_out: true,
                ..CmdOutput::success(&available)
            },
        ]
        .into_iter()
        .enumerate()
        {
            let (repo, app) = app_repo();
            let mut req = request(&repo, &app, 30);
            req.device = Some(UDID.into());
            req.boot_device = !restart;
            req.restart_device = restart;
            let mut mock = MockRunner::new();
            mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
            script_plan(&mut mock, &repo);
            let unusable = matches!(case, 0 | 1 | 2 | 9 | 10);
            for _ in 0..if unusable { 3 } else { 1 } {
                mock.expect_run("simctl list devices -j", output.clone());
            }
            let receipt = run(&mut mock, &req);
            assert_eq!(
                receipt.failure.unwrap().code,
                if unusable {
                    FailureCode::SimulatorInventoryUnavailable
                } else {
                    FailureCode::DeviceUnavailable
                },
                "restart={restart}"
            );
            assert_eq!(mock.remaining(), 0);
            assert!(!req.lock_root.exists());
            assert!(!req.runs_root.exists());
        }
    }
}

#[test]
fn without_boot_device_a_shutdown_selection_still_refuses_even_with_a_booted_ambient_simulator() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_booted(&mut mock, &repo, &available_inventory("Shutdown"));
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.into());
    let receipt = run(&mut mock, &req);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::DeviceUnavailable
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!req.lock_root.exists());
    assert!(!req.runs_root.exists());
}

#[test]
fn boot_device_failure_or_timeout_stops_before_readback_reset_install_or_walk() {
    for fresh in [false, true] {
        for output in [
            CmdOutput::failed(1, "boot failed"),
            CmdOutput {
                timed_out: true,
                ..CmdOutput::success("")
            },
        ] {
            let (repo, app) = app_repo();
            let mut mock = MockRunner::new();
            script_preflight_inventory(
                &mut mock,
                &repo,
                "simctl list devices -j",
                &available_inventory("Shutdown"),
            );
            script_admission(&mut mock);
            common::script_ios_deps(&mut mock);
            script_admission(&mut mock);
            mock.expect_run(&format!("simctl bootstatus {UDID} -b"), output);
            let mut runner = LeaseObservedRunner {
                mock,
                repo: repo.to_path_buf(),
                wire: None,
                observed: Vec::new(),
                expect_fresh_install: fresh,
            };
            let mut req = request(&repo, &app, 30);
            req.device = Some(UDID.into());
            req.boot_device = true;
            req.fresh_install = fresh;
            let receipt = run(&mut runner, &req);
            assert_eq!(receipt.result, ReceiptResult::Failed);
            assert_eq!(
                receipt.failure.unwrap().code,
                FailureCode::SimulatorBootFailed
            );
            assert_eq!(
                runner.observed,
                [
                    "fresh-install-admission",
                    "pnpm-install",
                    "expo-ios-build-help",
                    "fresh-install-admission",
                    "simctl-bootstatus"
                ]
            );
            assert_eq!(runner.mock.remaining(), 0);
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert_eq!(receipt.cleanup["simulator"], "kept");
            let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
            assert_eq!(record.phase, Phase::Failed);
            assert_eq!(
                record.failure.unwrap().code,
                FailureCode::SimulatorBootFailed
            );
            assert!(record.resources.device_borrowed);
            assert!(record.resources.lease.is_none());
            assert!(record.resources.fresh_install.is_none());
        }
    }
}

#[test]
fn boot_device_readback_must_prove_exact_booted_target_and_unchanged_runtime_and_type() {
    let ready = available_inventory("Booted");
    for fresh in [false, true] {
        for initial in ["Shutdown", "Booted"] {
            for (index, output) in [
                CmdOutput::failed(1, "inventory failed"),
                CmdOutput::success("not json"),
                CmdOutput::success(&available_inventory("Shutdown")),
                CmdOutput::success(&ready.replace(UDID, OTHER_UDID)),
                CmdOutput::success(&ready.replace(OTHER_UDID, UDID)),
                CmdOutput::success(&ready.replace(UDID, &UDID.to_lowercase())),
                CmdOutput::success(&ready.replace("iOS-26-5", "iOS-26-4")),
                CmdOutput::success(&ready.replace("iPhone-17", "iPhone-16")),
                CmdOutput::success(&ready.replace("\"isAvailable\":true", "\"isAvailable\":false")),
                CmdOutput {
                    timed_out: true,
                    ..CmdOutput::success(&ready)
                },
                CmdOutput {
                    stderr: "incomplete".into(),
                    ..CmdOutput::success(&ready)
                },
            ]
            .into_iter()
            .enumerate()
            {
                let (repo, app) = app_repo();
                let mut mock = MockRunner::new();
                mock.advance_on = Some(("simctl list devices -j".into(), 1200));
                script_preflight_inventory(
                    &mut mock,
                    &repo,
                    "simctl list devices -j",
                    &available_inventory(initial),
                );
                script_admission(&mut mock);
                common::script_ios_deps(&mut mock);
                script_admission(&mut mock);
                if initial == "Shutdown" {
                    mock.expect_run(
                        &format!("simctl bootstatus {UDID} -b"),
                        CmdOutput::success(""),
                    );
                }
                let attempts = if matches!(index, 0 | 1 | 9 | 10) {
                    3
                } else {
                    1
                };
                for _ in 0..attempts {
                    mock.expect_run("simctl list devices -j", output.clone());
                }
                let mut runner = LeaseObservedRunner {
                    mock,
                    repo: repo.to_path_buf(),
                    wire: None,
                    observed: Vec::new(),
                    expect_fresh_install: fresh,
                };
                let mut req = request(&repo, &app, 30);
                req.device = Some(UDID.into());
                req.boot_device = true;
                req.fresh_install = fresh;
                let receipt = run(&mut runner, &req);
                assert_eq!(receipt.result, ReceiptResult::Failed);
                let failure = receipt.failure.as_ref().unwrap();
                assert_eq!(failure.code, FailureCode::SimulatorBootFailed);
                if attempts == 3 {
                    assert!(failure.detail.contains("3 attempts"));
                }
                if index == 2 {
                    assert!(failure
                        .detail
                        .contains("state seen: Shutdown; read latency 1.2 s"));
                }
                assert!(!failure.detail.contains("inventory failed"));
                assert!(!failure.detail.contains("incomplete"));
                let mut expected = if initial == "Shutdown" {
                    vec![
                        "fresh-install-admission",
                        "pnpm-install",
                        "expo-ios-build-help",
                        "fresh-install-admission",
                        "simctl-bootstatus",
                        "simctl-list",
                    ]
                } else {
                    vec![
                        "fresh-install-admission",
                        "pnpm-install",
                        "expo-ios-build-help",
                        "fresh-install-admission",
                        "simctl-list",
                    ]
                };
                expected.extend(std::iter::repeat_n("simctl-list", attempts - 1));
                assert_eq!(runner.observed, expected);
                assert_eq!(runner.mock.remaining(), 0);
                assert_eq!(receipt.cleanup["device_lease"], "removed");
                assert_eq!(receipt.cleanup["simulator"], "kept");
                let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
                assert_eq!(
                    record.failure.unwrap().code,
                    FailureCode::SimulatorBootFailed
                );
                assert!(record.resources.device_borrowed);
                assert!(record.resources.lease.is_none());
                assert!(record.resources.fresh_install.is_none());
            }
        }
    }
}

#[test]
fn boot_device_refreshes_the_selected_state_after_reclaim_shuts_down_the_simulator() {
    use qaren::runrecord::{BorrowedIosStop, IosSimResource};
    let (repo, app) = app_repo();
    plant_holder(&repo, |record| {
        record.phase = Phase::Ready;
        record.scenario.ios = Some(qaren::scenario::IosSpec {
            device_type: "com.apple.CoreSimulator.SimDeviceType.iPhone-17".into(),
            runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-5".into(),
            max_devices: None,
            physical: false,
        });
        record.resources.ios_simulator = Some(IosSimResource {
            udid: UDID.into(),
            name: "qa-company-app".into(),
            device_type: "com.apple.CoreSimulator.SimDeviceType.iPhone-17".into(),
            runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-5".into(),
            ..Default::default()
        });
        record.resources.arm_borrowed_ios_stop().unwrap();
    });
    let mut mock = MockRunner::new();
    script_preflight_inventory_until_lease(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &available_inventory("Booted"),
    );
    mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(""));
    mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(""));
    script_admission(&mut mock);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Booted")),
    );
    mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Shutdown")),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Shutdown")),
    );
    script_admission(&mut mock);
    common::script_ios_deps(&mut mock);
    script_admission(&mut mock);
    mock.expect_run(
        &format!("simctl bootstatus {UDID} -b"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Booted")),
    );
    script_provision_after_deps(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.into());
    req.boot_device = true;
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["recovered_run"], "check-earlier");
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    assert_subsequence(
        &labels(&mock),
        &[
            "simctl-shutdown",
            "simctl-list",
            "simctl-list",
            "simctl-bootstatus",
            "simctl-list",
            "core-walk",
        ],
    );
    for label in ["simctl-shutdown", "simctl-bootstatus"] {
        let calls: Vec<_> = mock
            .calls
            .iter()
            .filter(|spec| spec.label == label)
            .collect();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].args.contains(&UDID.to_string()));
    }
    assert!(!mock
        .calls
        .iter()
        .any(|spec| matches!(spec.label.as_str(), "simctl-delete" | "simctl-uninstall")));
    let earlier = RunRecord::load(&req.runs_root, "check-earlier").unwrap();
    assert_eq!(earlier.phase, Phase::Cleaned);
    assert_eq!(
        earlier.resources.borrowed_ios_stop(),
        BorrowedIosStop::Completed
    );
    assert!(earlier.resources.lease.is_none());
    let current = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(
        current.resources.borrowed_ios_stop(),
        BorrowedIosStop::NotArmed
    );
    assert!(current.resources.lease.is_none());
}

#[test]
fn a_cold_first_screen_refuses_the_leg_before_row_one_and_is_recorded_once() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_inventory(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &available_inventory("Booted"),
    );
    script_admission(&mut mock);
    common::script_ios_deps(&mut mock);
    script_admission(&mut mock);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Booted")),
    );
    script_provision_after_deps(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let refusal = serde_json::json!({"verdict":"REFUSED","code":"LANE_NOT_WARM",
        "message":"no text was observed on the app's first screen","lease":"fixture-lease"});
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &refusal.to_string())),
        Some(4),
    );
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let mut runner = LeaseObservedRunner {
        mock,
        repo: repo.to_path_buf(),
        wire: None,
        observed: Vec::new(),
        expect_fresh_install: false,
    };
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.to_string());
    req.boot_device = true;

    let receipt = run(&mut runner, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.outcomes["core_exit"], "4");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::LaneNotWarm);
    assert!(failure.code.is_refusal());
    let lane = receipt.lane.as_ref().expect("the warm-lane record");
    assert_eq!(lane.first_screen, Some(false));
    assert_eq!(receipt.ledger.as_ref().unwrap().steps, 0);
    assert_eq!(runner.mock.remaining(), 0);
}

#[test]
fn boot_device_admission_boot_readback_and_walk_share_a_durable_borrowed_lease() {
    for fresh in [false, true] {
        for initial in ["Shutdown", "Booted"] {
            let (repo, app) = app_repo();
            let mut mock = MockRunner::new();
            script_preflight_inventory(
                &mut mock,
                &repo,
                "simctl list devices -j",
                &available_inventory(initial),
            );
            script_admission(&mut mock);
            common::script_ios_deps(&mut mock);
            script_admission(&mut mock);
            if initial == "Shutdown" {
                // A slow but successful boot spends the whole boot budget; the proof still reads.
                mock.advance_on = Some((
                    format!("simctl bootstatus {UDID}"),
                    qaren::scenario::Deadlines::default().device_boot_seconds * 1000,
                ));
                mock.expect_run(
                    &format!("simctl bootstatus {UDID} -b"),
                    CmdOutput::success(""),
                );
            }
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput {
                    timed_out: true,
                    ..Default::default()
                },
            );
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Booted")),
            );
            script_non_dev_probe(&mut mock);
            if fresh {
                script_app_presence(&mut mock, true);
                mock.expect_run(
                    &format!("simctl uninstall {UDID} com.rndevagent.testapp"),
                    CmdOutput::success(""),
                );
                script_app_presence(&mut mock, false);
            }
            script_provision_after_probe(&mut mock);
            script_drift_status(&mut mock);
            script_host_probe(&mut mock, UDID, hosts_absent());
            mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
            script_core_identity(&mut mock);
            script_teardown(&mut mock);
            let mut runner = LeaseObservedRunner {
                mock,
                repo: repo.to_path_buf(),
                wire: None,
                observed: Vec::new(),
                expect_fresh_install: fresh,
            };
            let mut req = request(&repo, &app, 30);
            req.device = Some(UDID.to_lowercase());
            req.boot_device = true;
            req.fresh_install = fresh;
            let receipt = run(&mut runner, &req);
            assert_eq!(
                receipt.result,
                ReceiptResult::Pass,
                "{initial} fresh={fresh}: {:?}",
                receipt.failure
            );
            assert_eq!(receipt.outcomes["inventory_attempts"], "2");
            assert_eq!(runner.mock.remaining(), 0);
            let lane = receipt.lane.as_ref().expect("an owned lane is pinned");
            assert_eq!(lane.device_id, UDID);
            assert_eq!(lane.first_screen, Some(true));
            let request_line: serde_json::Value =
                serde_json::from_str(runner.mock.piped_stdin_text(1).trim()).unwrap();
            assert_eq!(request_line["payload"]["target"]["warmLane"], true);
            let lane_reads: Vec<_> = runner
                .mock
                .calls
                .iter()
                .filter(|c| c.label == "simctl-lane-read")
                .collect();
            assert_eq!(lane_reads.len(), 2);
            assert!(lane_reads.iter().all(|c| c.args[2] == UDID));
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert_eq!(receipt.cleanup["simulator"], "kept");
            let mut phases = vec![
                "fresh-install-admission",
                "pnpm-install",
                "expo-ios-build-help",
                "fresh-install-admission",
            ];
            if initial == "Shutdown" {
                phases.push("simctl-bootstatus");
            }
            phases.extend(["simctl-list", "simctl-list"]);
            if fresh {
                phases.extend(["simctl-listapps", "simctl-uninstall", "simctl-listapps"]);
            }
            // AI-468: also with a lifecycle flag and --fresh-install, one driver check right before the walk.
            phases.extend(["expo-run-ios", "metro-status", "driver-attach-check", "core-walk", "kill-group"]);
            assert_subsequence(&runner.observed, &phases);
            assert_eq!(
                runner.observed.iter().filter(|l| *l == "driver-attach-check").count(),
                1
            );
            for spec in &runner.mock.calls {
                assert!(!spec.rendered().contains(OTHER_UDID));
                assert!(!matches!(
                    spec.label.as_str(),
                    "simctl-create" | "simctl-shutdown" | "simctl-delete"
                ));
                if spec.label == "simctl-bootstatus" {
                    assert_eq!(spec.args, ["simctl", "bootstatus", UDID, "-b"]);
                    assert_eq!(
                        spec.timeout_seconds,
                        qaren::scenario::Deadlines::default().device_boot_seconds
                    );
                }
                if spec.label == "simctl-list" {
                    assert!([10, 30].contains(&spec.timeout_seconds));
                }
                if spec.label == "expo-run-ios" {
                    assert!(spec
                        .args
                        .windows(2)
                        .any(|args| args == ["--device", "generic"]));
                    assert!(spec.args.contains(&"--no-bundler".into()));
                }
                if matches!(spec.label.as_str(), "simctl-install" | "simctl-launch") {
                    assert_eq!(
                        spec.args[if spec.label == "simctl-launch" { 3 } else { 2 }],
                        UDID
                    );
                }
            }
            if !fresh {
                assert!(!runner
                    .observed
                    .iter()
                    .any(|l| matches!(l.as_str(), "simctl-listapps" | "simctl-uninstall")));
                assert!(receipt.fresh_install.is_none());
            }
            assert_eq!(
                runner
                    .observed
                    .iter()
                    .filter(|l| *l == "simctl-bootstatus")
                    .count(),
                usize::from(initial == "Shutdown")
            );
            let child: serde_json::Value =
                serde_json::from_str(runner.mock.piped_stdin_text(1).trim()).unwrap();
            assert_eq!(child["payload"]["target"]["deviceId"], UDID);
            assert_eq!(child["payload"]["lease"], runner.wire.unwrap());
            let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
            assert!(record.resources.device_borrowed);
            assert!(record.resources.lease.is_none());
            assert_eq!(record.resources.fresh_install.is_some(), fresh);
            assert!(!req
                .lock_root
                .join(qaren::lease::lock_name(Platform::Ios, UDID))
                .exists());
        }
    }
}

#[test]
fn external_cleanup_refuses_a_live_restart_only_run_during_dependency_install() {
    struct CleanupDuringDeps {
        mock: MockRunner,
        runs_root: PathBuf,
        checked: bool,
    }
    impl Runner for CleanupDuringDeps {
        fn env_var(&self, name: &str) -> Option<String> {
            self.mock.env_var(name)
        }
        fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
            if spec.label == "pnpm-install" {
                let record = RunRecord::load(&self.runs_root, &run_id()).unwrap();
                assert_eq!(record.phase, Phase::Created);
                assert_eq!(
                    record.resources.borrowed_ios_stop(),
                    qaren::runrecord::BorrowedIosStop::NotArmed
                );
                assert!(record.resources.core.is_none());
                assert!(record.resources.runner_drivers.is_empty());
                let owner = record.prepare.as_ref().unwrap();
                let before = std::fs::read(RunRecord::path(&self.runs_root, &run_id())).unwrap();
                let mut cleanup_runner = MockRunner::new();
                cleanup_runner.expect_run(
                    &format!("ps -p {} -o lstart=", owner.pid),
                    CmdOutput::success(&owner.started_at),
                );
                cleanup_runner.expect_run(
                    &format!("ps -p {} -o stat=", owner.pid),
                    CmdOutput::success("S"),
                );
                let receipt = qaren::commands::cleanup::cleanup(
                    &mut cleanup_runner,
                    &self.runs_root,
                    &run_id(),
                );
                assert_eq!(receipt.result, ReceiptResult::Refused);
                assert!(receipt.cleanup["simulator"].starts_with("refused:"));
                let lease = record.resources.lease.as_ref().unwrap();
                let holder = qaren::buildplan::read_holder(&lease.lock_dir).unwrap();
                assert_eq!(holder.run_id, record.run_id);
                assert_eq!(holder.holder, lease.holder);
                assert_eq!(
                    std::fs::read(RunRecord::path(&self.runs_root, &run_id())).unwrap(),
                    before
                );
                assert_eq!(cleanup_runner.calls.len(), 2);
                assert_eq!(cleanup_runner.remaining(), 0);
                assert!(!receipt.outcomes.contains_key("record_saved"));
                self.checked = true;
            }
            self.mock.execute(spec, interruptible)
        }
        fn execute_private(
            &mut self,
            spec: &CmdSpec,
            input: &[u8],
            interruptible: bool,
        ) -> qaren::exec::PrivateOutput {
            self.mock.execute_private(spec, input, interruptible)
        }
        fn spawn_group_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<Spawned> {
            self.mock.spawn_group_unchecked(spec, log)
        }
        fn spawn_piped_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<PipedChild> {
            self.mock.spawn_piped_unchecked(spec, log)
        }
        fn sleep(&mut self, duration: std::time::Duration) {
            self.mock.sleep(duration)
        }
        fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
            self.mock.log_lines(log)
        }
        fn now_epoch_ms(&self) -> u64 {
            self.mock.now_epoch_ms()
        }
        fn commands_executed(&self) -> u64 {
            self.mock.commands_executed()
        }
    }
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_inventory(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &available_inventory("Booted"),
    );
    script_admission(&mut mock);
    common::script_ios_deps(&mut mock);
    script_unknown_admission(&mut mock);
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.into());
    req.restart_device = true;
    let mut runner = CleanupDuringDeps {
        mock,
        runs_root: req.runs_root.clone(),
        checked: false,
    };
    let receipt = run(&mut runner, &req);
    assert!(runner.checked);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(runner.mock.remaining(), 0);
}

#[test]
fn restart_device_shuts_down_boots_reads_back_and_walks_under_a_durable_borrowed_lease() {
    for fresh in [false, true] {
        for initial in ["Shutdown", "Booted"] {
            let (repo, app) = app_repo();
            let mut mock = MockRunner::new();
            script_preflight_inventory(
                &mut mock,
                &repo,
                "simctl list devices -j",
                &available_inventory(initial),
            );
            script_admission(&mut mock);
            common::script_ios_deps(&mut mock);
            script_admission(&mut mock);
            if initial == "Booted" {
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory(initial)),
                );
                mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Shutdown")),
                );
            }
            mock.expect_run(
                &format!("simctl bootstatus {UDID} -b"),
                CmdOutput::success(""),
            );
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Booted")),
            );
            script_non_dev_probe(&mut mock);
            if fresh {
                script_app_presence(&mut mock, true);
                mock.expect_run(
                    &format!("simctl uninstall {UDID} com.rndevagent.testapp"),
                    CmdOutput::success(""),
                );
                script_app_presence(&mut mock, false);
            }
            script_provision_after_probe(&mut mock);
            script_drift_status(&mut mock);
            script_host_probe(&mut mock, UDID, hosts_absent());
            mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
            script_core_identity(&mut mock);
            script_teardown(&mut mock);
            let mut runner = LeaseObservedRunner {
                mock,
                repo: repo.to_path_buf(),
                wire: None,
                observed: Vec::new(),
                expect_fresh_install: fresh,
            };
            let mut req = request(&repo, &app, 30);
            req.device = Some(UDID.to_lowercase());
            req.restart_device = true;
            req.fresh_install = fresh;
            let receipt = run(&mut runner, &req);
            assert_eq!(
                receipt.result,
                ReceiptResult::Pass,
                "{initial} fresh={fresh}: {:?}",
                receipt.failure
            );
            assert_eq!(runner.mock.remaining(), 0);
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert_eq!(receipt.cleanup["simulator"], "kept");
            let mut phases = vec![
                "fresh-install-admission",
                "pnpm-install",
                "expo-ios-build-help",
                "fresh-install-admission",
            ];
            if initial == "Booted" {
                phases.extend(["simctl-list", "simctl-shutdown", "simctl-list"]);
            }
            phases.extend(["simctl-bootstatus", "simctl-list"]);
            if fresh {
                phases.extend(["simctl-listapps", "simctl-uninstall", "simctl-listapps"]);
            }
            // AI-468: also with a lifecycle flag and --fresh-install, one driver check right before the walk.
            phases.extend(["expo-run-ios", "metro-status", "driver-attach-check", "core-walk", "kill-group"]);
            assert_subsequence(&runner.observed, &phases);
            assert_eq!(
                runner.observed.iter().filter(|l| *l == "driver-attach-check").count(),
                1
            );
            assert_eq!(
                runner
                    .observed
                    .iter()
                    .filter(|l| *l == "simctl-shutdown")
                    .count(),
                usize::from(initial == "Booted")
            );
            assert_eq!(
                runner
                    .observed
                    .iter()
                    .filter(|l| *l == "simctl-bootstatus")
                    .count(),
                1
            );
            for spec in &runner.mock.calls {
                assert!(!spec.rendered().contains(OTHER_UDID));
                assert!(!matches!(
                    spec.label.as_str(),
                    "simctl-create" | "simctl-delete"
                ));
                if spec.label == "simctl-shutdown" {
                    assert_eq!(spec.args, ["simctl", "shutdown", UDID]);
                }
            }
            let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
            assert!(record.resources.device_borrowed);
            assert_eq!(
                record.resources.borrowed_ios_stop(),
                qaren::runrecord::BorrowedIosStop::NotArmed
            );
            assert!(record.resources.lease.is_none());
        }
    }
}

#[test]
fn restart_device_shutdown_or_readback_failure_stops_before_boot_install_or_walk() {
    for fault in [
        "pre_list_failed",
        "shutdown_failed",
        "shutdown_timeout",
        "readback_timeouts",
        "readback_still_booted",
        "readback_changed_runtime",
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight_inventory(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &available_inventory("Booted"),
        );
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        match fault {
            "pre_list_failed" => {
                for _ in 0..3 {
                    mock.expect_run(
                        "simctl list devices -j",
                        CmdOutput {
                            timed_out: true,
                            ..Default::default()
                        },
                    );
                }
            }
            "shutdown_failed" => {
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
                mock.expect_run(
                    &format!("simctl shutdown {UDID}"),
                    CmdOutput::failed(1, "shutdown denied"),
                );
            }
            "shutdown_timeout" => {
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
                mock.expect_run(
                    &format!("simctl shutdown {UDID}"),
                    CmdOutput {
                        timed_out: true,
                        ..CmdOutput::success("")
                    },
                );
            }
            "readback_timeouts" => {
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
                mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
                for _ in 0..3 {
                    mock.expect_run(
                        "simctl list devices -j",
                        CmdOutput {
                            timed_out: true,
                            ..Default::default()
                        },
                    );
                }
            }
            "readback_still_booted" => {
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
                mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
            }
            "readback_changed_runtime" => {
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
                mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(
                        &available_inventory("Shutdown").replace("iOS-26-5", "iOS-26-4"),
                    ),
                );
            }
            _ => unreachable!(),
        }
        let mut runner = LeaseObservedRunner {
            mock,
            repo: repo.to_path_buf(),
            wire: None,
            observed: Vec::new(),
            expect_fresh_install: false,
        };
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.restart_device = true;
        let receipt = run(&mut runner, &req);
        assert_eq!(
            receipt.result,
            if fault == "pre_list_failed" {
                ReceiptResult::Refused
            } else {
                ReceiptResult::Failed
            },
            "{fault}"
        );
        assert_eq!(
            receipt.failure.unwrap().code,
            if fault == "pre_list_failed" {
                FailureCode::SimulatorInventoryUnavailable
            } else {
                FailureCode::SimulatorBootFailed
            },
            "{fault}"
        );
        assert!(!runner.observed.iter().any(|l| matches!(
            l.as_str(),
            "simctl-bootstatus" | "simctl-install" | "simctl-launch" | "core-walk"
        )));
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(
            record.resources.borrowed_ios_stop(),
            qaren::runrecord::BorrowedIosStop::NotArmed,
            "{fault}"
        );
        if fault == "pre_list_failed" {
            assert_eq!(receipt.cleanup["device_lease"], "removed", "{fault}");
            assert!(record.resources.lease.is_none());
        } else {
            assert!(
                receipt.cleanup["device_lease"].starts_with("unresolved:"),
                "{fault}"
            );
            assert!(record.resources.lease.as_ref().unwrap().lock_dir.exists());
        }
        assert_eq!(
            runner
                .observed
                .iter()
                .filter(|l| *l == "simctl-shutdown")
                .count(),
            usize::from(fault != "pre_list_failed"),
            "{fault}"
        );
        assert_eq!(receipt.cleanup["simulator"], "kept", "{fault}");
        assert_eq!(runner.mock.remaining(), 0, "{fault}");
    }
}

#[test]
fn shutdown_only_selection_refuses_unavailable_or_ambiguous_targets_before_claiming() {
    for fault in ["missing", "false", "non_boolean", "duplicate", "shutdown"] {
        let (repo, app) = app_repo();
        let mut inventory: serde_json::Value =
            serde_json::from_str(&available_inventory("Booted")).unwrap();
        let sims = inventory["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-26-5"]
            .as_array_mut()
            .unwrap();
        match fault {
            "missing" => {
                sims[0].as_object_mut().unwrap().remove("isAvailable");
            }
            "false" => sims[0]["isAvailable"] = false.into(),
            "non_boolean" => sims[0]["isAvailable"] = "true".into(),
            "duplicate" => {
                let mut duplicate = sims[0].clone();
                duplicate["state"] = "Shutdown".into();
                sims.push(duplicate);
            }
            "shutdown" => sims[0]["state"] = "Shutdown".into(),
            _ => unreachable!(),
        }
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1"));
        script_plan(&mut mock, &repo);
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory.to_string()),
        );
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.shutdown_device_on_exit = true;
        let receipt = run(&mut mock, &req);
        assert_eq!(
            receipt.failure.unwrap().code,
            FailureCode::DeviceUnavailable,
            "{fault}"
        );
        assert_eq!(mock.remaining(), 0);
        assert!(!req.lock_root.exists(), "{fault}");
        assert!(!req.runs_root.exists(), "{fault}");
        assert!(!mock.calls.iter().any(|spec| matches!(
            spec.label.as_str(),
            "fresh-install-admission" | "pnpm-install" | "simctl-shutdown"
        )));
    }
}

// The selected simulator's data directory under the temp repo, holding a dummy log store.
fn sim_log_store_fixture(repo: &Path) -> PathBuf {
    let data = repo.join("CoreSimulator/Devices").join(UDID).join("data");
    let trace = data.join("var/db/diagnostics/Persist/0.tracev3");
    std::fs::create_dir_all(trace.parent().unwrap()).unwrap();
    std::fs::write(trace, "dummy").unwrap();
    data
}

fn available_inventory_with_data(state: &str, data: &Path) -> String {
    let mut inventory: serde_json::Value =
        serde_json::from_str(&available_inventory(state)).unwrap();
    inventory["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-26-5"][0]["dataPath"] =
        data.to_str().unwrap().into();
    inventory.to_string()
}

#[test]
fn shutdown_device_on_exit_arms_after_admission_and_stops_simulator_before_releasing_lease() {
    use qaren::runrecord::BorrowedIosStop;
    for (mode, end_state, unremovable) in [
        ("booted_only", "Booted", false),
        ("booted_only", "Shutdown", false),
        ("with_boot_device", "Booted", false),
        ("with_restart_device", "Booted", false),
        // The walk's verdict stands when the store cannot be removed; cleanup is the next action.
        ("booted_only", "Booted", true),
    ] {
        let (repo, app) = app_repo();
        let data = sim_log_store_fixture(&repo);
        let store = data.join("var/db/diagnostics");
        if unremovable {
            std::fs::remove_dir_all(&store).unwrap();
            std::fs::write(&store, "dummy").unwrap();
        }
        let mut mock = MockRunner::new();
        match mode {
            "booted_only" => {
                script_preflight_inventory(
                    &mut mock,
                    &repo,
                    "simctl list devices -j",
                    &available_inventory("Booted"),
                );
            }
            "with_boot_device" => {
                script_preflight_inventory(
                    &mut mock,
                    &repo,
                    "simctl list devices -j",
                    &available_inventory("Shutdown"),
                );
            }
            "with_restart_device" => {
                script_preflight_inventory(
                    &mut mock,
                    &repo,
                    "simctl list devices -j",
                    &available_inventory("Booted"),
                );
            }
            _ => unreachable!(),
        }
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        if mode == "with_boot_device" {
            mock.expect_run(
                &format!("simctl bootstatus {UDID} -b"),
                CmdOutput::success(""),
            );
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Booted")),
            );
        } else if mode == "with_restart_device" {
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Booted")),
            );
            mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Shutdown")),
            );
            mock.expect_run(
                &format!("simctl bootstatus {UDID} -b"),
                CmdOutput::success(""),
            );
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Booted")),
            );
        }
        script_provision_after_deps(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        // Teardown's borrowed-iOS stop leg runs under the same lease!
        script_admission(&mut mock);
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&available_inventory(end_state)),
        );
        if end_state == "Booted" {
            mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Shutdown")),
            );
        }
        // The read before the log store's removal: Shutdown, with the simulator's data path.
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&available_inventory_with_data("Shutdown", &data)),
        );
        let mut runner = LeaseObservedRunner {
            mock,
            repo: repo.to_path_buf(),
            wire: None,
            observed: Vec::new(),
            expect_fresh_install: false,
        };
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.to_lowercase());
        req.boot_device = mode == "with_boot_device";
        req.restart_device = mode == "with_restart_device";
        req.shutdown_device_on_exit = true;
        let receipt = run(&mut runner, &req);
        assert_eq!(
            receipt.result,
            ReceiptResult::Pass,
            "{mode} {end_state}: {:?}",
            receipt.failure
        );
        assert_eq!(runner.mock.remaining(), 0, "{mode} {end_state}");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.clear_log_on_stop, "{mode} {end_state}");
        if unremovable {
            assert_eq!(
                receipt.cleanup["simulator"],
                "unresolved: simulator shut down but its log store was not removed; stop stays pending"
            );
            assert!(
                receipt.cleanup["simulator_log"]
                    .starts_with("unresolved: simulator log store could not be removed: "),
                "{}",
                receipt.cleanup["simulator_log"]
            );
            assert_eq!(
                receipt.next_action,
                format!("qaren cleanup {} --json", run_id())
            );
            assert!(store.is_file());
            assert_eq!(record.resources.borrowed_ios_stop(), BorrowedIosStop::Pending);
            assert!(!record.resources.simulator_log_cleared);
            assert!(record.resources.lease.is_some());
            continue;
        }
        assert_eq!(
            receipt.cleanup["simulator"],
            if end_state == "Booted" {
                "removed"
            } else {
                "absent"
            },
            "{mode} {end_state}"
        );
        assert_eq!(
            receipt.cleanup["simulator_log"], "removed",
            "{mode} {end_state}"
        );
        assert!(!store.exists(), "{mode} {end_state}");
        assert!(record.resources.simulator_log_cleared, "{mode} {end_state}");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_subsequence(
            &runner.observed,
            if end_state == "Booted" {
                &[
                    "core-walk",
                    "kill-group",
                    "fresh-install-admission",
                    "simctl-list",
                    "simctl-shutdown",
                    "simctl-list",
                ]
            } else {
                &[
                    "core-walk",
                    "kill-group",
                    "fresh-install-admission",
                    "simctl-list",
                ]
            },
        );
        for spec in &runner.mock.calls {
            assert!(!spec.rendered().contains(OTHER_UDID));
            assert!(!matches!(
                spec.label.as_str(),
                "simctl-create" | "simctl-delete"
            ));
        }
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.phase, Phase::Cleaned);
        assert_eq!(
            record.resources.borrowed_ios_stop(),
            BorrowedIosStop::Completed
        );
        assert!(record.resources.lease.is_none());
    }
}

#[test]
fn shutdown_device_on_exit_keeps_simulator_when_cancelled_before_arm_and_stops_it_when_cancelled_after_arm(
) {
    use qaren::runrecord::BorrowedIosStop;
    for stage in ["before_arm", "after_arm"] {
        let (repo, app) = app_repo();
        let data = sim_log_store_fixture(&repo);
        let mut mock = MockRunner::new();
        script_preflight_inventory(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &available_inventory("Shutdown"),
        );
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        if stage == "before_arm" {
            mock.cancel_after = Some(("expo run:ios --help".into(), "received SIGINT".into()));
        } else {
            script_admission(&mut mock);
            mock.expect_run(
                &format!("simctl bootstatus {UDID} -b"),
                CmdOutput::success(""),
            );
            mock.cancel_after = Some(("simctl bootstatus".into(), "received SIGINT".into()));
            script_admission(&mut mock);
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Booted")),
            );
            mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory("Shutdown")),
            );
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&available_inventory_with_data("Shutdown", &data)),
            );
        }
        let mut runner = LeaseObservedRunner {
            mock,
            repo: repo.to_path_buf(),
            wire: None,
            observed: Vec::new(),
            expect_fresh_install: false,
        };
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.boot_device = true;
        req.shutdown_device_on_exit = true;
        let receipt = run(&mut runner, &req);
        assert_eq!(receipt.result, ReceiptResult::Refused, "{stage}");
        assert_eq!(
            receipt.failure.unwrap().code,
            FailureCode::RunCancelled,
            "{stage}"
        );
        assert_eq!(
            receipt.cleanup["simulator"],
            if stage == "before_arm" { "kept" } else { "removed" },
            "{stage}"
        );
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{stage}");
        assert_eq!(
            receipt.cleanup["simulator_log"],
            if stage == "before_arm" {
                "kept"
            } else {
                "removed"
            },
            "{stage}"
        );
        assert_eq!(
            data.join("var/db/diagnostics").exists(),
            stage == "before_arm",
            "{stage}"
        );
        assert_eq!(runner.mock.remaining(), 0, "{stage}");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(
            record.resources.borrowed_ios_stop(),
            if stage == "before_arm" {
                BorrowedIosStop::NotArmed
            } else {
                BorrowedIosStop::Completed
            },
            "{stage}"
        );
        assert!(record.resources.lease.is_none());
    }

    // Failed save when arming pending reverts borrowed_ios_stop before any simulator mutation.
    struct BlockArmSave(MockRunner, PathBuf, usize);
    impl Runner for BlockArmSave {
        fn env_var(&self, name: &str) -> Option<String> {
            self.0.env_var(name)
        }
        fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
            let out = self.0.execute(spec, interruptible);
            if spec.label == "fresh-install-admission" {
                self.2 += 1;
                if self.2 == 2 {
                    std::fs::create_dir(
                        RunRecord::run_dir(&self.1, &run_id())
                            .join(format!(".run.json.tmp.{}", std::process::id())),
                    )
                    .unwrap();
                }
            }
            out
        }
        fn execute_private(
            &mut self,
            spec: &CmdSpec,
            input: &[u8],
            interruptible: bool,
        ) -> qaren::exec::PrivateOutput {
            self.0.execute_private(spec, input, interruptible)
        }
        fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
            self.0.start_held(pid)
        }
        fn spawn_group_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<Spawned> {
            self.0.spawn_group_unchecked(spec, log)
        }
        fn spawn_piped_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<PipedChild> {
            self.0.spawn_piped_unchecked(spec, log)
        }
        fn sleep(&mut self, d: std::time::Duration) {
            self.0.sleep(d)
        }
        fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
            self.0.log_lines(log)
        }
        fn now_epoch_ms(&self) -> u64 {
            self.0.now_epoch_ms()
        }
        fn commands_executed(&self) -> u64 {
            self.0.commands_executed()
        }
    }
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight_inventory(
        &mut mock,
        &repo,
        "simctl list devices -j",
        &available_inventory("Booted"),
    );
    script_admission(&mut mock);
    common::script_ios_deps(&mut mock);
    script_admission(&mut mock);
    let mut req = request(&repo, &app, 30);
    req.device = Some(UDID.into());
    req.restart_device = true;
    req.shutdown_device_on_exit = true;
    let mut runner = BlockArmSave(mock, req.runs_root.clone(), 0);
    let receipt = run(&mut runner, &req);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::RunRecordUpdateFailed
    );
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!runner.0.calls.iter().any(|c| matches!(
        c.label.as_str(),
        "simctl-shutdown" | "simctl-bootstatus" | "core-walk"
    )));
    assert_eq!(runner.0.remaining(), 0);
    std::fs::remove_dir(
        RunRecord::run_dir(&req.runs_root, &run_id())
            .join(format!(".run.json.tmp.{}", std::process::id())),
    )
    .unwrap();
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(
        record.resources.borrowed_ios_stop(),
        BorrowedIosStop::NotArmed
    );
    assert!(!record.resources.clear_log_on_stop);
}

#[test]
fn shutdown_device_on_exit_teardown_faults_retain_pending_stop_and_device_lease() {
    use qaren::runrecord::BorrowedIosStop;
    for fault in [
        "admission_busy",
        "admission_unknown",
        "shutdown_failed",
        "readback_still_booted",
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight_inventory(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &available_inventory("Booted"),
        );
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        script_provision_after_deps(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        match fault {
            "admission_busy" | "admission_unknown" => {
                let status = if fault == "admission_busy" {
                    "busy"
                } else {
                    "unknown"
                };
                mock.expect_run(
                    &format!("fresh-install-preflight.js --platform ios --device {UDID}"),
                    CmdOutput {
                        exit_code: Some(4),
                        stdout: serde_json::json!({
                            "v": 1, "platform": "ios", "deviceId": UDID, "status": status
                        })
                        .to_string(),
                        ..Default::default()
                    },
                );
            }
            "shutdown_failed" => {
                script_admission(&mut mock);
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
                mock.expect_run(
                    &format!("simctl shutdown {UDID}"),
                    CmdOutput::failed(1, "shutdown denied"),
                );
            }
            "readback_still_booted" => {
                script_admission(&mut mock);
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
                mock.expect_run(&format!("simctl shutdown {UDID}"), CmdOutput::success(""));
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&available_inventory("Booted")),
                );
            }
            _ => unreachable!(),
        }
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.shutdown_device_on_exit = true;
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{fault}");
        assert!(
            receipt.cleanup["simulator"].starts_with("unresolved:"),
            "{fault}: {}",
            receipt.cleanup["simulator"]
        );
        assert!(
            receipt.cleanup["device_lease"].starts_with("unresolved: retained: simulator"),
            "{fault}: {}",
            receipt.cleanup["device_lease"]
        );
        assert_eq!(mock.remaining(), 0, "{fault}");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.phase, Phase::Walking, "{fault}");
        assert_eq!(
            record.resources.borrowed_ios_stop(),
            BorrowedIosStop::Pending,
            "{fault}"
        );
        assert!(
            record.resources.lease.as_ref().unwrap().lock_dir.exists(),
            "{fault}"
        );
    }
}

#[test]
fn closed_stdout_and_dead_leader_do_not_release_an_unproven_core_group() {
    for (inventory, probe_dead_leader) in [
        (CmdOutput::success("1 1 S\n9001 9000 S\n"), true),
        (CmdOutput::failed(1, "ps denied"), false),
        (CmdOutput::success(""), false),
        (CmdOutput::success("not a process table"), false),
        (CmdOutput::success("1 1 S"), false),
        (CmdOutput::success("1 1 Sgarbage\n"), false),
        (CmdOutput::success("1 1 S\n1 1 S\n"), false),
        (
            CmdOutput {
                timed_out: true,
                ..CmdOutput::success("1 1 S\n")
            },
            false,
        ),
    ] {
        let (repo, app) = app_repo();
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown_core_host(&mut mock, inventory, probe_dead_leader, UDID, None);
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass);
        assert!(receipt.cleanup["core"].starts_with("unresolved"));
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: core"));
        assert_eq!(mock.remaining(), 0);
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.resources.core.as_ref().unwrap().pgid, 9000);
        assert_eq!(
            record.resources.core_cleanup.unwrap().outcome,
            qaren::runrecord::GroupCleanupResult::Unresolved
        );
        let lease = record.resources.lease.unwrap();
        assert!(lease.lock_dir.exists());

        let mut cleanup = MockRunner::new();
        cleanup.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        cleanup.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        script_host_probe(&mut cleanup, UDID, hosts_absent());
        let receipt = qaren::commands::cleanup::cleanup(&mut cleanup, &req.runs_root, &run_id());
        assert_eq!(
            receipt.result,
            ReceiptResult::Cleaned,
            "{:?}",
            receipt.failure
        );
        assert_eq!(receipt.cleanup["core"], "absent");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_eq!(cleanup.remaining(), 0);
        assert!(!lease.lock_dir.exists());
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.core.is_none());
        assert_eq!(
            record.resources.core_cleanup.unwrap().outcome,
            qaren::runrecord::GroupCleanupResult::Absent
        );
    }
}

const PR_HEAD: &str = "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00";
const PR_MOVED: &str = "d00dfeedd00dfeedd00dfeedd00dfeedd00dfeed";

fn pr_view_json(head: &str) -> CmdOutput {
    pr_view_json_from(head, false)
}

fn pr_view_json_from(head: &str, fork: bool) -> CmdOutput {
    CmdOutput::success(
        &serde_json::json!({
            "number": 12, "url": "https://github.com/o/r/pull/12", "headRefOid": head,
            "headRefName": "feat/tasks", "isCrossRepository": fork,
            "labels": [{"name": "needs-qa"}]
        })
        .to_string(),
    )
}

const PR_TASKS_BLOCK: &str = "appId: com.rndevagent.testapp\n---\n# id: tasks\n# intent: Sign in\n# appId: com.rndevagent.testapp\n# platform: ios\n\n# 1. Fill password\n- tapOn: { id: login-password }\n- inputText: { input: PASSWORD }\n";
const PR_TASKS_BLOCK_PATH: &str = ".qaren/actions/tasks.yaml";

// A recorder spawn must find its resource already persisted.
struct PrRunner {
    inner: MockRunner,
    app: PathBuf,
    recorder_persisted_before_spawn: Option<bool>,
    fail_core_spawn: bool,
    planted_worktree_config: Option<String>,
    worktree_config_planted: bool,
    fail_host_checkpoint: bool,
}

impl PrRunner {
    fn materialize(&mut self, wt: &Path) {
        let app = wt.join("test-app");
        std::fs::create_dir_all(app.join("node_modules/.bin")).unwrap();
        for file in ["package.json", "pnpm-lock.yaml", "node_modules/.bin/expo"] {
            std::fs::copy(self.app.join(file), app.join(file)).unwrap();
        }
        // The head switched the app to npm while the invoking checkout still uses pnpm.
        if self.app.join(HEAD_NPM_FIXTURE).is_file() {
            std::fs::remove_file(app.join("pnpm-lock.yaml")).unwrap();
            std::fs::write(app.join("package-lock.json"), HEAD_NPM_LOCK).unwrap();
            std::fs::write(app.join("package.json"), HEAD_NPM_PACKAGE).unwrap();
            if self.app.join(HEAD_NPMRC_FIXTURE).is_file() {
                std::fs::copy(self.app.join(HEAD_NPMRC_FIXTURE), app.join(".npmrc")).unwrap();
            }
        }
        if self.app.parent().unwrap().join("package.json").is_file() {
            std::fs::create_dir_all(wt.join("node_modules/.bin")).unwrap();
            for file in ["package.json", "pnpm-lock.yaml", "node_modules/.bin/expo"] {
                std::fs::copy(self.app.parent().unwrap().join(file), wt.join(file)).unwrap();
            }
        }
        if self.app.join("cache-fixture").is_file() {
            std::fs::write(wt.join("package.json"), "{}").unwrap();
            std::fs::remove_dir_all(app.join("node_modules")).unwrap();
        }
        if self.app.join("App.tsx").is_file() {
            std::fs::copy(self.app.join("App.tsx"), app.join("App.tsx")).unwrap();
        }
        // A sparse or partial checkout: the head commits this file, but the worktree does not hold it.
        if let Ok(left_out) = std::fs::read_to_string(self.app.join(SPARSE_FIXTURE)) {
            std::fs::remove_file(app.join(left_out.trim())).unwrap();
        }
        let committed_block = self.app.join(PR_TASKS_BLOCK_PATH);
        if committed_block.is_file() {
            std::fs::create_dir_all(app.join(".qaren/actions")).unwrap();
            std::fs::copy(committed_block, app.join(PR_TASKS_BLOCK_PATH)).unwrap();
        }
        let staged = self.app.join("staged-fixture.json");
        if staged.is_file() {
            std::fs::create_dir_all(app.join(".qaren/fixtures")).unwrap();
            std::fs::copy(staged, app.join(".qaren/fixtures/held.json")).unwrap();
        }
        if let Some(yaml) = &self.planted_worktree_config {
            let config = app.join(".qaren");
            std::fs::create_dir_all(&config).unwrap();
            std::fs::write(config.join("config.yaml"), yaml).unwrap();
            self.worktree_config_planted = true;
        }
        // The worktree's lockfile has CRLF line ends that its text attribute normalizes to the committed LF bytes,
        // so a clean status and a filtered hash both see the head's file.
        if self.app.join(CRLF_LOCK_FIXTURE).is_file() {
            std::fs::write(app.join("package-lock.json"), HEAD_NPM_LOCK.replace('\n', "\r\n")).unwrap();
            std::fs::write(wt.join(".gitattributes"), "* text\n").unwrap();
            let init = std::process::Command::new("git").args(["init", "-q"]).current_dir(wt).status().unwrap();
            assert!(init.success());
        }
        // The head commits the app's path as a link to another app folder.
        if self.app.join(LINKED_APP_FIXTURE).is_file() {
            std::fs::rename(&app, wt.join("other-app")).unwrap();
            std::os::unix::fs::symlink("other-app", &app).unwrap();
        }
    }
}

impl Runner for PrRunner {
    fn restrict_children(&mut self, policy: &qaren::redact::ChildPolicy) {
        self.inner.restrict_children(policy);
    }
    fn start_stop(&mut self, pid: i32) -> Option<qaren::pnpm_start::StartStop> {
        self.inner.start_stop(pid)
    }
    fn private_terminal(&mut self) -> Result<(), String> {
        self.inner.private_terminal()
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.inner.adb_server_absent(port)
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.inner.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.inner.adb_server_devices(port)
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.inner.env_var(name)
    }
    fn env_var_os(&self, name: &str) -> Option<std::ffi::OsString> {
        self.inner.env_var_os(name)
    }
    fn env_names(&self) -> Vec<String> {
        self.inner.env_names()
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        // Git itself hashes the materialized worktree files, so the comparison sees their real content.
        if spec.label == "git-head-input-ids" {
            self.inner.calls.push(spec.clone());
            return qaren::exec::RealRunner::new().run(spec);
        }
        if self.app.join("cache-fixture").is_file() && spec.label == "deps-cache-clone" {
            self.inner.calls.push(spec.clone());
            let src = Path::new(&spec.args[spec.args.len() - 2]);
            let dest = Path::new(spec.args.last().unwrap());
            std::fs::create_dir_all(dest.join(".bin")).unwrap();
            std::fs::copy(src.join(".bin/expo"), dest.join(".bin/expo")).unwrap();
            return CmdOutput::success("");
        }
        let output = self.inner.execute(spec, interruptible);
        if self.app.join("cache-fixture").is_file() && spec.label == "pnpm-install" && output.ok() {
            let modules = spec.cwd.as_ref().unwrap().join("node_modules/.bin");
            std::fs::create_dir_all(&modules).unwrap();
            std::fs::copy(
                self.app.join("node_modules/.bin/expo"),
                modules.join("expo"),
            )
            .unwrap();
        }
        match spec.label.as_str() {
            "adb-pull" if output.ok() => {
                std::fs::write(spec.args.last().unwrap(), "complete recording").unwrap()
            }
            "git-worktree-add" => self.materialize(Path::new(&spec.args[3])),
            "git-worktree-remove" if output.ok() => {
                std::fs::remove_dir_all(&spec.args[3]).unwrap();
            }
            "simctl-launchctl" if self.fail_host_checkpoint => {
                let root = self.app.parent().unwrap().join("runs");
                if RunRecord::load(&root, &run_id()).is_ok_and(|record| {
                    record.resources.core.is_none() && record.resources.core_cleanup.is_some()
                }) {
                    std::fs::create_dir(
                        RunRecord::run_dir(&root, &run_id())
                            .join(format!(".run.json.tmp.{}", std::process::id())),
                    )
                    .unwrap();
                }
            }
            _ => {}
        }
        output
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.inner.execute_private(spec, input, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.inner.start_held(pid)?;
        // Only the recorder's own gate opens after the record names a recorder.
        if let Some(recorder) = common::resources_at_start(&self.inner, pid).recorder {
            self.recorder_persisted_before_spawn =
                Some(recorder.pid == Some(pid) && recorder.birth.is_some());
        }
        Ok(())
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.inner.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        if spec.label == "core-walk" {
            let app = spec.cwd.as_ref().unwrap();
            if app.join("App.tsx").is_file() {
                std::fs::write(app.join("App.tsx"), "export default changed;\n").unwrap();
            }
        }
        if self.fail_core_spawn && spec.label == "core-walk" {
            self.inner.calls.push(spec.clone());
            return Err(std::io::Error::other("node vanished"));
        }
        if spec.label == "core-walk" {
            // The walk saves in the app's folder, which lies below its start folder when the run starts at the root.
            let start = spec.cwd.as_ref().unwrap();
            let nested = start.join("test-app");
            let app = if nested.is_dir() { &nested } else { start };
            let block = app.join(PR_TASKS_BLOCK_PATH);
            if !block.is_file() {
                std::fs::create_dir_all(app.join(".qaren/actions")).unwrap();
                std::fs::write(block, PR_TASKS_BLOCK).unwrap();
            }
            let outside = self.app.join(LINKED_ACTIONS_FIXTURE);
            if outside.is_dir() {
                std::fs::remove_dir_all(app.join(".qaren/actions")).unwrap();
                std::os::unix::fs::symlink(outside, app.join(".qaren/actions")).unwrap();
            }
        }
        self.inner.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.inner.sleep(d)
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.inner.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        self.inner.cancellation()
    }
}

// Preflight through the lease for a PR run: the PR worktree comes before provenance and the lease.
fn script_pr_preflight(mock: &mut MockRunner, repo: &Path, wt: &Path) {
    script_pr_preflight_requiring(mock, repo, wt, &[], &[]);
}

fn script_pr_preflight_requiring(
    mock: &mut MockRunner,
    repo: &Path,
    wt: &Path,
    required: &[&str],
    non_secret: &[&str],
) {
    script_pr_fetch_head(mock, repo);
    script_plan_requiring(mock, repo, required, non_secret);
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("worktree add --detach", CmdOutput::success(""));
    script_pr_head_inputs(mock, &repo.join("test-app"));
    script_pr_admit(mock, wt);
}

// The pnpm head's package files as the head commits them, listed right after the worktree is made; the worktree
// the runner materializes holds the same bytes.
fn script_pr_head_inputs(mock: &mut MockRunner, app: &Path) {
    script_pr_head_inputs_under(mock, app, "test-app/");
}

// The run compares the package files of the folder it starts in, not those of the app its config names.
fn script_pr_head_inputs_from(mock: &mut MockRunner, repo: &Path, from_root: bool) {
    if from_root {
        script_pr_head_inputs_under(mock, repo, "");
    } else {
        script_pr_head_inputs(mock, &repo.join("test-app"));
    }
}

fn script_pr_head_inputs_under(mock: &mut MockRunner, folder: &Path, prefix: &str) {
    let mut tree = String::new();
    for name in ["package.json", "pnpm-lock.yaml"] {
        if let Ok(bytes) = std::fs::read_to_string(folder.join(name)) {
            tree.push_str(&format!("100644 blob {}\t{prefix}{name}\0", blob_id(&bytes)));
        }
    }
    mock.expect_run("ls-tree", CmdOutput::success(&tree));
}

fn script_pr_fetch_head(mock: &mut MockRunner, repo: &Path) {
    script_pr_fetch_head_from(mock, repo, false);
}

fn script_pr_fetch_head_from(mock: &mut MockRunner, repo: &Path, fork: bool) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display()))); // invoking checkout
    mock.expect_run("gh pr view", pr_view_json_from(PR_HEAD, fork));
    mock.expect_run("fetch origin pull/12/head", CmdOutput::success(""));
    mock.expect_run(
        "rev-parse refs/qaren/pr/",
        CmdOutput::success(&format!("{PR_HEAD}\n")),
    );
    mock.expect_run("update-ref -d", CmdOutput::success(""));
}

// Every pull request of a pnpm app asks which repository origin names: its install is given registry variables without a
// list too.
fn script_pr_origin(mock: &mut MockRunner) {
    mock.expect_run("remote get-url origin", CmdOutput::success("https://github.com/o/r.git\n"));
}

fn script_pr_admit(mock: &mut MockRunner, wt: &Path) {
    script_pr_checkout(mock, wt);
    script_pr_origin(mock);
    script_pr_admitted_tools(mock);
}

fn script_pr_checkout(mock: &mut MockRunner, wt: &Path) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", wt.display()))); // toplevel of the worktree
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", wt.display()))); // explicit worktree
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    mock.expect_run("git", CmdOutput::success(""));
}

fn script_pr_admitted_tools(mock: &mut MockRunner) {
    for tool in IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run(
        "QAREN_PNPM_LAUNCH_GROUP",
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren pr\n"));
    mock.expect_run("lsof", free_port());
}

fn script_pr_provision(mock: &mut MockRunner) {
    common::script_ios_deps(mock);
    script_provision_candidate(mock, "expo run:ios", "", PR_HEAD, "");
}

fn script_pr_provenance_recheck(mock: &mut MockRunner) {
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    mock.expect_run("git", CmdOutput::success(""));
}

fn script_recorder_start(mock: &mut MockRunner) {
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
        "Recording started\n",
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("xcrun simctl io\n"));
}

// A first recorder that never reports recording: interrupted at its start deadline, then proven gone.
fn script_silent_recorder_attempt(mock: &mut MockRunner) {
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7099,
            pgid: 7099,
        },
        "booting\n",
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("xcrun simctl io\n"));
    mock.expect_run("ps -p 7099", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps -p 7099", CmdOutput::success("S\n"));
    mock.expect_run("/bin/kill -INT 7099", CmdOutput::success(""));
    mock.expect_run("ps -p 7099", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

fn script_recorder_stop(mock: &mut MockRunner) {
    mock.expect_run("ps -p 7100", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps -p 7100", CmdOutput::success("S\n"));
    mock.expect_run("/bin/kill -INT 7100", CmdOutput::success(""));
    mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

// The check teardown after its drift report: core group, Metro group, hosts.
fn script_pr_teardown_after_drift(mock: &mut MockRunner) {
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_pr_teardown_resources(mock, true);
}

fn script_pr_teardown_resources(mock: &mut MockRunner, host: bool) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    if host {
        script_host_probe(mock, UDID, hosts_absent());
    }
}

fn pr_pass_stdout() -> String {
    pass_stdout().replace(
        r#""recoveries":0}"#,
        r#""recoveries":0,"blocksWritten":["tasks"]}"#,
    )
}

fn pr_request(repo: &Path, app: &Path) -> RunRequest {
    let mut req = request(repo, app, 30);
    // Only the cache test exercises reuse; the rest keep the cold install their scripts expect.
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    if !app.join("cache-fixture").is_file() && !config.contains("depsCache:") {
        std::fs::write(&req.config_path, config + "depsCache: false\n").unwrap();
    }
    req.pr = Some(qaren::run::PrTarget {
        target: "12".into(),
        commit: None,
    });
    req
}

#[test]
fn pr_login_hint_withholds_yaml_for_a_configured_block_saved_only_in_the_run() {
    let receipt = pr_configured_login_hint(LoginBlock::SavedByRun, false);
    let [hint] = receipt.hints.as_slice() else {
        panic!("expected one login hint: {:?}", receipt.hints);
    };
    eprintln!("{}\n{}", hint.code, hint.text);
    assert!(!hint.text.contains("loginBlock:"), "{}", hint.text);
    assert!(!hint.text.contains("loginMarker:"), "{}", hint.text);
    assert_eq!(hint.code, "LOGIN_BLOCK_RUN_ONLY");
    assert!(hint.text.contains("saved only to this PR run's evidence"));
    assert!(hint
        .text
        .contains("save it with `qaren check` in the main copy"));
}

#[test]
fn pr_login_hint_keeps_marker_yaml_for_a_configured_block_replayed_from_the_head() {
    let receipt = pr_configured_login_hint(LoginBlock::AtHead, false);
    let [hint] = receipt.hints.as_slice() else {
        panic!("expected one login hint: {:?}", receipt.hints);
    };
    eprintln!("{}\n{}", hint.code, hint.text);
    assert_eq!(hint.code, "LOGIN_MARKER_MISMATCH");
    assert!(hint
        .text
        .ends_with("loginMarker:\n      id: \"login-password\""));
}

// Intent: `qaren pr` started at a workspace root with --config naming a nested app uses that app's saved blocks, as
// `qaren check` does: the login block it replays, the blocks it saves and the folder they are published to.
#[test]
fn a_pull_request_run_from_the_workspace_root_uses_the_selected_apps_saved_blocks() {
    for login in [LoginBlock::AtHead, LoginBlock::SavedByRun] {
        pr_configured_login_hint(login, true);
    }
}

// Intent: the run-only hint is true, and a pull request run keeps no block from outside its worktree, also when the
// link appears while the run works.
#[test]
fn a_pull_request_run_keeps_and_hints_no_block_behind_a_link_made_during_the_walk() {
    let receipt = pr_configured_login_hint(LoginBlock::LinkedByRun, false);
    assert!(receipt.hints.is_empty(), "{:?}", receipt.hints);
    assert_eq!(
        receipt.outcomes["blocks_not_saved"],
        "could not preserve tasks"
    );
}

// Intent: a pull request run saves its blocks only in its own worktree. With a login block configured, the folders the
// commit lists decide, before there is a worktree.
#[test]
fn a_pull_request_run_refuses_a_committed_link_on_the_way_to_the_login_block() {
    let folders = ["test-app", "test-app/.qaren", "test-app/.qaren/actions"];
    for (at, linked) in folders.into_iter().enumerate() {
        let (repo, app) = app_repo();
        let req = pr_request(&repo, &app);
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(
            &req.config_path,
            config + "loginBlock: tasks\nloginMarker: { id: login-screen }\n",
        )
        .unwrap();
        let mut mock = MockRunner::new();
        script_pr_fetch_head(&mut mock, &repo);
        for folder in &folders[..=at] {
            let kind = if *folder == linked {
                "120000 blob"
            } else {
                "040000 tree"
            };
            mock.expect_run(
                &format!("ls-tree -z {PR_HEAD} -- {folder}"),
                CmdOutput::success(&format!("{kind} {PR_HEAD}\t{folder}\0")),
            );
        }
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Refused, "{linked}");
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused, "{linked}");
        assert_eq!(
            failure.detail,
            "the saved blocks folder test-app/.qaren/actions of the pull request is not a plain folder, or lies below a link",
            "{linked}"
        );
        assert_eq!(mock.remaining(), 0, "{linked}");
        assert!(!mock
            .calls
            .iter()
            .any(|call| call.args.contains(&"worktree".into())));
        assert!(!req.runs_root.exists(), "{linked}");
    }
}

#[derive(Clone, Copy, PartialEq)]
enum LoginBlock {
    AtHead,
    SavedByRun,
    LinkedByRun,
}

const LINKED_ACTIONS_FIXTURE: &str = "linked-during-walk";

fn pr_configured_login_hint(login: LoginBlock, from_root: bool) -> qaren::receipt::Receipt {
    let committed = login == LoginBlock::AtHead;
    let (repo, app) = app_repo();
    let mut req = pr_request(&repo, &app);
    if from_root {
        req.project_root = repo.to_path_buf();
        std::fs::create_dir_all(repo.join("node_modules/.bin")).unwrap();
        for file in ["package.json", "pnpm-lock.yaml", "node_modules/.bin/expo"] {
            std::fs::copy(app.join(file), repo.join(file)).unwrap();
        }
    }
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(
        &req.config_path,
        config + "loginBlock: tasks\nloginMarker: { id: login-screen }\nvideo: strict\n",
    )
    .unwrap();
    let plan = "### Sign in\n1. Fill \"password\" with input PASSWORD\n";
    std::fs::write(&req.plan_file, plan).unwrap();
    let block = app.join(PR_TASKS_BLOCK_PATH);
    if committed {
        std::fs::create_dir_all(block.parent().unwrap()).unwrap();
        std::fs::write(&block, PR_TASKS_BLOCK).unwrap();
    }
    let outside = app.join(LINKED_ACTIONS_FIXTURE);
    if login == LoginBlock::LinkedByRun {
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("tasks.yaml"), PR_TASKS_BLOCK).unwrap();
    }
    let wt = repo.join("runs").join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app,
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_fetch_head(mock, &repo);
    for path in ["test-app", "test-app/.qaren", "test-app/.qaren/actions"] {
        let tree = if !committed && path.ends_with("/actions") {
            String::new()
        } else {
            format!("040000 tree {PR_HEAD}\t{path}\0")
        };
        mock.expect_run(
            &format!("ls-tree -z {PR_HEAD} -- {path}"),
            CmdOutput::success(&tree),
        );
    }
    if committed {
        mock.expect_run(
            "tasks.yaml",
            CmdOutput::success(&format!(
                "100644 blob {PR_HEAD}\ttest-app/{PR_TASKS_BLOCK_PATH}\0"
            )),
        );
        mock.expect_run("tasks.yml", CmdOutput::success(""));
        mock.expect_run("git show", CmdOutput::success(PR_TASKS_BLOCK));
    }
    let inventory = serde_json::json!({"ok":true,"inputProtocol":1,"requiredInputs":["PASSWORD"],
        "loginSnapshot":{"slug":"tasks","content":committed.then_some(PR_TASKS_BLOCK)}})
    .to_string();
    let inventory_reply = || CmdOutput::success(&inventory);
    mock.expect_run("walk.js --preflight-stdin", inventory_reply());
    mock.expect_run("walk.js --preflight-stdin", inventory_reply());
    let preflight = serde_json::json!({"ok":true,"inputProtocol":1,"requiredInputs":["PASSWORD"],
        "prepared":{"hash":qaren::candidate::sha256_hex(plan.as_bytes()),"blocks":[]},
        "jev":{"calls":0,"medianMs":0},"jevRequired":false});
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(&preflight.to_string()),
    );
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("worktree add --detach", CmdOutput::success(""));
    script_pr_head_inputs_from(mock, &repo, from_root);
    mock.expect_run("walk.js --preflight-stdin", inventory_reply());
    script_pr_admit(mock, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_host_probe(mock, UDID, hosts_absent());
    let mut ledger = serde_json::json!({"verdict":"PASS","path":"walk","blocks":[],"steps":[],
        "jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0});
    if committed {
        ledger["blocks"] =
            serde_json::json!([{"key":"tasks","outcome":"pass","source":"replayed"}]);
    } else {
        ledger["blocksWritten"] = serde_json::json!(["tasks"]);
    }
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &ledger.to_string())),
        Some(0),
    );
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    let status = if committed {
        ""
    } else {
        "?? test-app/.qaren/actions/tasks.yaml\0"
    };
    mock.expect_run("git", CmdOutput::success(status));
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_HEAD),
    );

    let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
        "QAREN_INPUT_PASSWORD".into(),
        "test-password-fixture".into(),
    )]));
    let receipt = qaren::redact::with_input_scope(inputs, || run(&mut runner, &req));
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(runner.inner.remaining(), 0);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!wt.exists());
    let nested = wt.join("test-app");
    // The last login read is the one of the worktree, before anything is built.
    let read_from = runner.inner.private_inputs.iter().rev().find_map(|sent| {
        let request: serde_json::Value = serde_json::from_slice(sent).ok()?;
        request["login"].get("source").cloned()
    });
    assert_eq!(
        read_from,
        Some(serde_json::json!({"kind": "owned", "appRoot": nested}))
    );
    let mock = &runner.inner;
    let sent = mock.piped_stdin_text(mock.piped_stdin.len() - 1);
    let walk: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
    assert_eq!(walk["payload"]["appRoot"], serde_json::json!(nested));
    assert_eq!(walk["payload"]["ownBlocksOnly"], true);
    let pr: qaren::publish::PrRunRecord = serde_json::from_slice(
        &std::fs::read(req.runs_root.join(run_id()).join("pr.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(pr.app_rel, "test-app");
    let evidence_block = req.runs_root.join(run_id()).join("blocks/tasks.yaml");
    if login == LoginBlock::LinkedByRun {
        assert!(!evidence_block.exists());
    } else if committed {
        assert_eq!(std::fs::read_to_string(block).unwrap(), PR_TASKS_BLOCK);
        assert!(!evidence_block.exists());
    } else {
        assert!(!block.exists());
        assert_eq!(
            std::fs::read_to_string(evidence_block).unwrap(),
            PR_TASKS_BLOCK
        );
    }
    receipt
}

#[test]
fn pr_runs_the_walk_on_a_worktree_at_the_head_with_a_recording_in_order() {
    pr_walk_result(false, false);
}

#[test]
fn pr_without_github_auth_refuses_before_device_or_worktree_admission() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run(
        "gh pr view",
        CmdOutput::failed(1, "authentication required"),
    );
    mock.expect_run("gh auth status", CmdOutput::failed(1, "not logged in"));
    let receipt = run(&mut mock, &pr_request(&repo, &app));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::GithubAuthUnavailable
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(mock.calls.len(), 4);
    assert!(!repo.join("runs").exists());
}

// Intent: a caller that was asked to test one commit never runs the code of another one. The QA
// station passes the commit that the label was put on.
#[test]
fn pr_refuses_a_head_other_than_the_named_commit_before_it_fetches_it() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("gh pr view", pr_view_json(PR_HEAD));
    let mut req = pr_request(&repo, &app);
    let asked = "a".repeat(40);
    req.pr.as_mut().unwrap().commit = Some(asked.clone());
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.run_id, "none");
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::PrHeadMoved);
    assert!(failure.detail.to_string().contains(&asked));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(mock.calls.len(), 3);
    assert!(!repo.join("runs").exists());
}

#[test]
fn pr_runtime_input_recording_obeys_video_policy_and_secret_inventory() {
    for (policy, non_secret, unused) in [
        (None, false, false),
        (None, true, false),
        (None, true, true),
        (Some("strict"), false, false),
        (Some("strict"), true, false),
        (Some("non-strict"), false, false),
        (Some("non-strict"), true, false),
        (Some("non-strict"), false, true),
        (Some("non-strict"), true, true),
    ] {
        // No video key is dev mode, which records like a declared non-strict run.
        let records = policy != Some("strict") && non_secret && !unused;
        let secret = "synthetic\"canarymaterial\\value";
        let (repo, app) = app_repo();
        let annotation = if non_secret { " (test-pii)" } else { "" };
        std::fs::write(
            app.join("plan.md"),
            format!("1. Fill \"password\" with input PASSWORD{annotation}\n"),
        )
        .unwrap();
        let mut req = pr_request(&repo, &app);
        if let Some(policy) = policy {
            let yaml = std::fs::read_to_string(&req.config_path).unwrap();
            std::fs::write(&req.config_path, format!("{yaml}video: {policy}\n")).unwrap();
        }
        req.runs_root = repo.join(".qaren/runs");
        let wt = req.runs_root.join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight_requiring(
            mock,
            &repo,
            &wt,
            &["PASSWORD"],
            if non_secret { &["PASSWORD"] } else { &[] },
        );
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        if records {
            mock.expect_spawn_failure("recordVideo", "recorder spawn failure");
        }
        script_host_probe(mock, UDID, hosts_absent());
        // What the core writes for a runtime-input fill on a screen with no protected observation:
        // strict withheld-fill; non-strict eligible for a TEST-PII input, withheld-secret for a SECRET one.
        let non_strict = if non_secret { "eligible" } else { "withheld-secret" };
        let stdout = pr_pass_stdout().replace(
            r#""recoveries":0,"#,
            &format!(r#""recoveries":0,"videoPublication":"withheld-fill","nonStrictPublication":"{non_strict}","#),

        );
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        script_core_identity(mock);
        script_drift_status(mock);
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
        mock.expect_run("git", CmdOutput::success(""));
        script_pr_teardown_after_drift(mock);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        mock.expect_run("gh pr view https://github.com/o/r/pull/12", pr_view_json(PR_HEAD));
        let mut entries = vec![("QAREN_INPUT_PASSWORD".into(), secret.into())];
        if unused {
            entries.push(("QAREN_INPUT_UNUSED".into(), "unused-synthetic".into()));
        }
        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(entries));
        let (receipt, events) =
            qaren::redact::with_input_scope(inputs, || run_with_events(&mut runner, &req));
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(runner.inner.remaining(), 0);
        // The PR record keeps the recorded word, not the rules, so a later publish sees the declaration.
        let pr: serde_json::Value = serde_json::from_slice(
            &std::fs::read(req.runs_root.join(run_id()).join("pr.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(pr["videoPolicy"], policy.unwrap_or("default-non-strict"));
        // AI-725: public records name no config path.
        assert!(pr.get("videoPolicySource").is_none(), "{pr}");
        assert_eq!(pr["videoPublication"], "withheld-fill");
        assert_eq!(pr["nonStrictPublication"], non_strict);
        let reason = pr.get("videoWithholdingReason").and_then(|r| r.as_str());
        let expected = if policy == Some("strict") {
            Some("the plan has a fill or type step, or a login replay typed into a field")
        } else if non_secret {
            None
        } else {
            Some("screenshot privacy disallowed capture during the walk")
        };
        assert_eq!(reason, expected, "{policy:?} {non_secret} {pr}");
        assert_eq!(
            labels(&runner.inner).iter().any(|l| l.contains("record")),
            records
        );
        assert!(receipt.outcomes["video"].starts_with("unavailable("));
        assert_eq!(
            receipt.outcomes["platform_log"],
            "typed and displayed field text is recorded in the simulator system log; the simulator_log cleanup leg says whether QaReN removed it; a simulator QaReN did not create keeps its log unless the run was started with --shutdown-device-on-exit, which removes it after the shutdown; qaren doctor --device <udid> prints the command that clears it"
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| e["event"] == "stage" && e["payload"]["name"] == "recording")
                .map(|e| e["payload"]["state"].as_str().unwrap())
                .collect::<Vec<_>>(),
            if records {
                vec!["running", "failed"]
            } else {
                vec!["skipped"]
            }
        );
        let escaped = serde_json::to_string(secret).unwrap();
        let escaped = &escaped[1..escaped.len() - 1];
        let preflight = String::from_utf8(runner.inner.private_inputs[1].clone()).unwrap();
        assert!(preflight.contains(escaped));
        assert!(!preflight.contains("unused-synthetic"));
        let core = (0..runner.inner.piped_stdin.len())
            .map(|i| runner.inner.piped_stdin_text(i))
            .filter_map(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .find(|value| value["payload"].get("plan").is_some())
            .unwrap();
        assert_eq!(
            core["payload"]["inputs"],
            serde_json::json!({"PASSWORD": secret})
        );
        let durable = walk_files(&req.runs_root);
        assert!(!durable.is_empty());
        for (path, bytes) in durable {
            let text = String::from_utf8_lossy(&bytes);
            assert!(
                !text.contains("canarymaterial") && !text.contains(escaped),
                "{}",
                path.display()
            );
        }
        assert!(!receipt.to_json().contains("canarymaterial"));
    }
}

fn walk_files(root: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            files.extend(walk_files(&path));
        } else if let Ok(bytes) = std::fs::read(&path) {
            files.push((path, bytes));
        }
    }
    files
}

// AI-725: a no-input PR run on an ordinary accessibility value; the core writes strict withheld-privacy
// and non-strict eligible. The PR record keeps both and a withholding reason only under strict rules.
// The selected config's basename carries a token-shaped canary; the record names no config path.
#[test]
fn a_pr_record_keeps_divergent_ordinary_value_verdicts_and_no_config_path() {
    let canary = "ghp_syntheticCanary0000000000000000000000";
    for policy in [None, Some("strict"), Some("non-strict")] {
        let (repo, app) = app_repo();
        let mut req = pr_request(&repo, &app);
        let external = repo.join(format!("selected-{canary}.yaml"));
        std::fs::copy(&req.config_path, &external).unwrap();
        req.config_path = external;
        if let Some(policy) = policy {
            let yaml = std::fs::read_to_string(&req.config_path).unwrap();
            std::fs::write(&req.config_path, format!("{yaml}video: {policy}\nkeepBlocksLocal: true\n")).unwrap();
            let plan = std::fs::read_to_string(&req.plan_file).unwrap();
            std::fs::write(&req.plan_file, format!("# Default plan: tasks\n\n{plan}")).unwrap();
        }
        req.runs_root = repo.join(".qaren/runs");
        let wt = req.runs_root.join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        mock.expect_spawn_failure("recordVideo", "recorder spawn failure");
        script_host_probe(mock, UDID, hosts_absent());
        let stdout = pr_pass_stdout().replace(
            r#""recoveries":0,"#,
            r#""recoveries":0,"videoPublication":"withheld-privacy","nonStrictPublication":"eligible","#,
        );
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        script_core_identity(mock);
        script_drift_status(mock);
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
        mock.expect_run("git", CmdOutput::success(""));
        script_pr_teardown_after_drift(mock);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        mock.expect_run(
            "gh pr view https://github.com/o/r/pull/12",
            pr_view_json(PR_HEAD),
        );
        let receipt = run(&mut runner, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{policy:?} {:?}", receipt.failure);
        let raw = std::fs::read_to_string(req.runs_root.join(run_id()).join("pr.json")).unwrap();
        assert!(!raw.contains(canary) && !raw.contains("selected-"), "{policy:?} {raw}");
        let pr: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert!(pr.get("videoPolicySource").is_none(), "{pr}");
        assert_eq!(pr["videoPolicy"], policy.unwrap_or("default-non-strict"));
        assert_eq!(pr["keepBlocksLocal"], policy.is_some());
        assert_eq!(
            pr.get("planTitle").and_then(|title| title.as_str()),
            policy.map(|_| "Default plan: tasks"),
        );
        assert_eq!(pr["videoPublication"], "withheld-privacy");
        assert_eq!(pr["nonStrictPublication"], "eligible");
        assert_eq!(
            pr.get("videoWithholdingReason").and_then(|r| r.as_str()),
            (policy == Some("strict")).then_some("screenshot privacy disallowed capture during the walk"),
            "{policy:?} {pr}"
        );
        std::fs::remove_dir_all(repo).unwrap();
    }
}

// AI-469: `qaren pr` makes the same check, after its worktree exists and the lease is held.
#[test]
fn pr_refuses_a_foreign_driver_before_dependencies_and_removes_its_worktree() {
    let (repo, app) = app_repo();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight(mock, &repo, &wt);
    for _ in 0..3 {
        script_driver_check(mock, "ios", driver_found("ios"));
    }
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(driver_check_scans(&runner.inner), 3);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        (failure.phase.as_str(), failure.code, failure.subreason.as_deref()),
        ("preflight", FailureCode::DeviceBusy, Some("foreign-driver"))
    );
    assert!(!labels(&runner.inner).iter().any(|l| l == "pnpm-install"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
}

#[test]
fn recording_start_failures_remain_failed_through_cleanup_and_the_viewer() {
    for retained in [false, true] {
        let (repo, app) = app_repo();
        let mut req = pr_request(&repo, &app);
        req.runs_root = repo.join(".qaren/runs");
        let wt = req.runs_root.join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        if retained {
            mock.expect_spawn(
                "recordVideo",
                Spawned {
                    pid: 7100,
                    pgid: 7100,
                },
            );
            mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
            mock.expect_run("ps", CmdOutput::success("xcrun simctl io\n"));
            mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
            mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
            mock.expect_run("ps -A", CmdOutput::failed(1, "inventory unavailable"));
        } else {
            mock.expect_spawn_failure("recordVideo", "recorder spawn failure");
        }
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pr_pass_stdout(), Some(0));
        script_core_identity(mock);
        script_drift_status(mock);
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
        mock.expect_run("git", CmdOutput::success(""));
        if retained {
            mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
            mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        }
        script_pr_teardown_after_drift(mock);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        mock.expect_run(
            "gh pr view https://github.com/o/r/pull/12",
            pr_view_json(PR_HEAD),
        );
        let (receipt, events) = run_with_events(&mut runner, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert!(receipt.outcomes["video"].starts_with("unavailable("));
        assert_eq!(runner.inner.remaining(), 0);
        assert_eq!(runner.recorder_persisted_before_spawn, retained.then_some(true));
        if retained {
            assert_eq!(receipt.cleanup["recorder"], "removed");
        }
        assert_eq!(
            events
                .iter()
                .filter(|e| e["event"] == "stage" && e["payload"]["name"] == "recording")
                .map(|e| e["payload"]["state"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["running", "failed"]
        );
        for format in ["--plain", "--json"] {
            let output = std::process::Command::new(env!("CARGO_BIN_EXE_qaren"))
                .env("HOME", &repo)
                // An exported QAREN_HOME outranks HOME, so the viewer would look there and find no run.
                .env_remove("QAREN_HOME")
                .args(["watch", &receipt.run_id, format])
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            let text = String::from_utf8(output.stdout).unwrap();
            if format == "--json" {
                let state: serde_json::Value = serde_json::from_str(&text).unwrap();
                let recording = state["stages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|s| s["name"] == "recording")
                    .unwrap();
                assert_eq!(recording["state"], "failed");
                assert_eq!(state["end"]["result"], "pass");
            } else {
                let recording: Vec<_> = text.lines().filter(|l| l.contains("Recording")).collect();
                assert_eq!(recording.len(), 1);
                assert!(recording[0].starts_with('✗'));
                assert!(!recording[0].contains("not needed"));
            }
        }
    }
}

#[test]
fn candidate_drift_during_a_pr_walk_fails_and_withholds_publication() {
    pr_walk_result(true, false);
}

#[test]
fn cancelled_pr_walks_with_or_without_source_drift_cannot_publish() {
    for source_drift in [false, true] {
        let (repo, app) = app_repo();
        if source_drift {
            std::fs::write(app.join("App.tsx"), "export default original;\n").unwrap();
        }
        let wt = repo.join("runs").join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        script_recorder_start(mock);
        let one_row = format!("{}\n", envelope(2, "row", &row(1, "step")));
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &one_row, None);
        script_core_identity(mock);
        mock.cancel_after = Some(("-p 9000".into(), "received SIGTERM".into()));
        script_recorder_stop(mock);
        script_teardown_resources_unrecorded(
            mock,
            CmdOutput::success("1 1 S\n6000 6000 S\n"),
            false,
            UDID,
            Some(hosts_absent()),
        );
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));

        let receipt = run(&mut runner, &pr_request(&repo, &app));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
        assert_eq!(runner.inner.remaining(), 0);
        let runs = repo.join("runs");
        let record = RunRecord::load(&runs, &run_id()).unwrap();
        assert_eq!(record.failure.unwrap().code, FailureCode::RunCancelled);
        let dir = runs.join(run_id());
        assert!(!dir.join("pr.json").exists());
        let mut publisher = qaren::exec::MockRunner::new();
        let published = qaren::publish::publish(
            &mut publisher,
            &runs,
            &run_id(),
            &qaren::redact::MachineIdentity::default(),
        );
        assert_eq!(published.result, ReceiptResult::Refused);
        assert_eq!(published.failure.unwrap().code, FailureCode::RunCancelled);
        assert!(publisher.calls.is_empty());
        assert!(!dir.join("publication.json").exists());
    }
}

#[test]
fn pr_run_retries_an_occupied_timestamp_without_changing_the_existing_run() {
    pr_walk_result(false, true);
}

#[test]
fn pr_teardown_checkpoints_host_absence_before_releasing_ownership() {
    for storage_failure in [false, true] {
        let (repo, app) = app_repo();
        let runs = repo.join("runs");
        let wt = runs.join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: storage_failure,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        script_recorder_start(mock);
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pr_pass_stdout(), Some(0));
        script_core_identity(mock);
        script_drift_status(mock);
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
        mock.expect_run(
            "git",
            CmdOutput::success("?? test-app/.qaren/actions/tasks.yaml\0"),
        );
        script_recorder_stop(mock);
        script_pr_teardown_after_drift(mock);
        if !storage_failure {
            mock.expect_run("du -sk", CmdOutput::success("4\n"));
            mock.expect_run("worktree remove --force", CmdOutput::failed(1, "busy"));
        }
        mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
        mock.expect_run(
            "gh pr view https://github.com/o/r/pull/12",
            pr_view_json(PR_HEAD),
        );
        let receipt = run(&mut runner, &pr_request(&repo, &app));
        assert_eq!(runner.inner.remaining(), 0, "{}", receipt.to_json());
        assert!(wt.exists());
        let stored = RunRecord::load(&runs, &run_id()).unwrap();
        assert_eq!(stored.phase, Phase::Walking);
        assert_eq!(stored.resources.runner_host_absent, !storage_failure);
        if storage_failure {
            assert_eq!(
                receipt.failure.unwrap().code,
                FailureCode::RunRecordUpdateFailed
            );
            assert!(stored.resources.lease.unwrap().lock_dir.exists());
            assert!(runner
                .inner
                .calls
                .iter()
                .all(|call| call.label != "git-worktree-remove"));
            std::fs::remove_dir(
                RunRecord::run_dir(&runs, &run_id())
                    .join(format!(".run.json.tmp.{}", std::process::id())),
            )
            .unwrap();
        } else {
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert!(stored.resources.lease.is_none());
            let mut lease_runner = qaren::exec::MockRunner::new();
            let next = qaren::lease::acquire(
                &mut lease_runner,
                &repo.join(".locks"),
                Platform::Ios,
                UDID,
                "next-run",
                None,
            )
            .unwrap();
            let before = std::fs::read(next.lock_dir.join("holder.json")).unwrap();
            let mut retry = PrRunner {
                inner: MockRunner::new(),
                app: app.clone(),
                recorder_persisted_before_spawn: None,
                fail_core_spawn: false,
                planted_worktree_config: None,
                worktree_config_planted: false,
                fail_host_checkpoint: false,
            };
            retry.inner.expect_run("lstart=", CmdOutput::success(""));
            retry.inner.expect_run("du -sk", CmdOutput::success("4\n"));
            retry
                .inner
                .expect_run("worktree remove --force", CmdOutput::success(""));
            let result = qaren::commands::cleanup::cleanup(&mut retry, &runs, &run_id());
            assert_eq!(
                result.result,
                ReceiptResult::Cleaned,
                "{}",
                result.to_json()
            );
            assert_eq!(retry.inner.remaining(), 0);
            assert!(!wt.exists());
            assert_eq!(
                std::fs::read(next.lock_dir.join("holder.json")).unwrap(),
                before
            );
            assert!(retry.inner.calls.iter().all(|call| {
                !matches!(
                    call.label.as_str(),
                    "kill-group" | "simctl-launchctl" | "simctl-shutdown" | "simctl-delete"
                )
            }));
        }
    }
}

fn pr_walk_result(candidate_drift: bool, collision: bool) {
    let (repo, app) = app_repo();
    if candidate_drift {
        std::fs::write(app.join("App.tsx"), "export default original;\n").unwrap();
    }
    let id = if collision {
        let occupied = repo.join("runs").join(run_id());
        std::fs::create_dir_all(&occupied).unwrap();
        std::fs::write(occupied.join("canary"), "existing run").unwrap();
        format!("{}-000001", run_id())
    } else {
        run_id()
    };
    let wt = repo.join("runs").join(&id).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    let machine = (!collision).then_some("mac-1");
    if let Some(name) = machine {
        mock.environment
            .insert("QAREN_MACHINE_NAME".into(), name.into());
    }
    script_pr_preflight(mock, &repo, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &pr_pass_stdout().replace(&run_id(), &id),
        Some(0),
    );
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n"))); // drift report
    mock.expect_run(
        "git",
        CmdOutput::success(if candidate_drift {
            " M test-app/App.tsx\0?? test-app/.qaren/actions/tasks.yaml\0"
        } else {
            "?? test-app/.qaren/actions/tasks.yaml\0"
        }),
    );
    script_recorder_stop(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_MOVED),
    );

    let receipt = run(&mut runner, &pr_request(&repo, &app));

    assert_eq!(receipt.hints.len(), 1);
    assert_eq!(receipt.hints[0].code, "LOGIN_BLOCK_RUN_ONLY");
    assert!(receipt.hints[0]
        .text
        .contains("saved only to this PR run's evidence"));
    assert!(receipt.hints[0]
        .text
        .contains("save it with `qaren check` in the main copy"));
    assert!(!receipt.hints[0].text.contains("loginBlock:"));
    assert!(!receipt.hints[0].text.contains("loginMarker:"));
    if candidate_drift {
        assert_eq!(receipt.result, ReceiptResult::Fail);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::CandidateDrifted
        );
        assert_eq!(receipt.ledger.as_ref().unwrap().verdict, "FAIL");
        let terminal = RunRecord::load(&repo.join("runs"), &id)
            .unwrap()
            .terminal
            .unwrap();
        assert!(!terminal.final_verification.matched);
        assert!(!terminal.cancelled);
        let mut publisher = qaren::exec::MockRunner::new();
        let published = qaren::publish::publish(
            &mut publisher,
            &repo.join("runs"),
            &id,
            &qaren::redact::MachineIdentity::default(),
        );
        assert_eq!(published.result, ReceiptResult::Failed);
        assert_eq!(
            published.failure.unwrap().code,
            FailureCode::CandidateDrifted
        );
        assert!(publisher.calls.is_empty());
    } else {
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    }
    assert_eq!(receipt.verb, "pr");
    assert_eq!(runner.inner.remaining(), 0);
    assert_eq!(runner.recorder_persisted_before_spawn, Some(true));
    assert_subsequence(
        &labels(&runner.inner),
        &[
            "gh-pr-view",
            "git-fetch-pr",
            "git-fetch-head",
            "git-worktree-add",
            "git-head",
            "git-dirty",
            "ps-lstart",
            "lsof-port",
            "pnpm-install",
            "expo-run-ios",
            "git-head",
            "simctl-record-video",
            "core-walk",
            "recorder-interrupt",
            "kill-group",
            "git-worktree-remove",
            "gh-pr-view",
        ],
    );
    let core = runner
        .inner
        .calls
        .iter()
        .find(|c| c.label == "core-walk")
        .unwrap();
    assert_eq!(core.cwd.as_deref(), Some(wt.join("test-app").as_path()));
    assert_eq!(receipt.tested_older_commit.as_deref(), Some(PR_HEAD));
    assert_eq!(receipt.outcomes["video"], "unavailable(ffmpeg)");
    assert!(!receipt.outcomes.contains_key("platform_log"));
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert_eq!(
        receipt.cleanup["pr_worktree"],
        "removed (reclaimed 4096 bytes)"
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!wt.exists());
    let run_dir = repo.join("runs").join(&id);
    assert!(std::fs::read_to_string(run_dir.join("blocks/tasks.yaml"))
        .unwrap()
        .contains("- inputText: { input: PASSWORD }"));
    let pr: qaren::publish::PrRunRecord =
        serde_json::from_slice(&std::fs::read(run_dir.join("pr.json")).unwrap()).unwrap();
    assert_eq!(
        pr.video_publication,
        qaren::record::VideoPublication::Unknown
    );
    assert_eq!(
        pr.video_withholding_reason.as_deref(),
        Some("video publication eligibility is missing or unknown")
    );
    assert_eq!(pr.head_ref_oid, PR_HEAD);
    assert_eq!(pr.head_ref_name, "feat/tasks");
    assert!(pr.tested_older_commit);
    assert_eq!(pr.app_rel, "test-app");
    assert_eq!(pr.blocks, ["tasks"]);
    let record = RunRecord::load(&repo.join("runs"), &id).unwrap();
    assert_eq!(record.phase, Phase::Cleaned);
    assert!(record.resources.recorder.is_none());
    assert!(record.resources.pr_worktree.is_none());
    // Intent: the run keeps what the report says about its device and machine.
    assert_eq!(
        pr.tested_device,
        qaren::tested_on::TestedDevice {
            device_type: Some("com.apple.CoreSimulator.SimDeviceType.iPhone-17".into()),
            runtime: Some("com.apple.CoreSimulator.SimRuntime.iOS-26-5".into()),
            ..Default::default()
        }
    );
    for kept in [&pr.machine, &record.machine, &receipt.machine] {
        assert_eq!(kept.as_deref(), machine);
    }
    let report = std::fs::read_to_string(run_dir.join("report.md")).unwrap();
    assert_eq!(report.contains(", machine mac-1\n"), !collision, "{report}");
    if collision {
        assert_eq!(
            std::fs::read_to_string(repo.join("runs").join(run_id()).join("canary")).unwrap(),
            "existing run"
        );
    }
}

#[test]
fn a_core_failure_on_a_pr_run_still_stops_the_recorder_and_removes_the_worktree() {
    let (repo, app) = app_repo();
    let wt = repo.join("runs").join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: true,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight(mock, &repo, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    // teardown: Metro group, hosts, then the recorder before the lease, then the worktree.
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    script_recorder_stop(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &pr_request(&repo, &app));

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{:?}",
        receipt.failure
    );
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CoreSpawnFailed
    );
    assert_eq!(runner.inner.remaining(), 0);
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert_eq!(
        receipt.cleanup["pr_worktree"],
        "removed (reclaimed 4096 bytes)"
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!wt.exists());
}

#[test]
fn a_pr_run_retains_its_worktree_when_metro_cleanup_is_unproven() {
    let (repo, app) = app_repo();
    let wt = repo.join("runs").join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: true,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight(mock, &repo, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", CmdOutput::failed(2, "inventory unavailable"));
    script_recorder_stop(mock);

    let receipt = run(&mut runner, &pr_request(&repo, &app));

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{:?}",
        receipt.failure
    );
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CoreSpawnFailed
    );
    assert_eq!(runner.inner.remaining(), 0);
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert!(receipt.cleanup["pr_worktree"].contains("retained"));
    assert!(receipt.cleanup["device_lease"].contains("retained"));
    assert!(wt.exists());
    assert!(RunRecord::load(&repo.join("runs"), &run_id())
        .unwrap()
        .resources
        .pr_worktree
        .is_some());
}

#[test]
fn a_pr_run_keeps_the_unbound_metros_surviving_child_worktree() {
    let (repo, app) = app_repo();
    let wt = repo.join("runs").join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: true,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight(mock, &repo, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6001 6000 S\n"));
    script_recorder_stop(mock);

    let receipt = run(&mut runner, &pr_request(&repo, &app));

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{:?}",
        receipt.failure
    );
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CoreSpawnFailed
    );
    assert_eq!(runner.inner.remaining(), 0);
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert!(receipt.cleanup["pr_worktree"].contains("retained"));
    assert!(receipt.cleanup["device_lease"].contains("retained"));
    assert!(wt.exists());
    assert!(RunRecord::load(&repo.join("runs"), &run_id())
        .unwrap()
        .resources
        .pr_worktree
        .is_some());
}

#[test]
fn a_fetched_head_that_is_not_the_viewed_head_refuses_and_leaves_no_worktree() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("gh pr view", pr_view_json(PR_HEAD));
    mock.expect_run("fetch origin pull/12/head", CmdOutput::success(""));
    mock.expect_run(
        "rev-parse refs/qaren/pr/",
        CmdOutput::success(&format!("{PR_MOVED}\n")),
    );
    mock.expect_run("update-ref -d", CmdOutput::success(""));

    let receipt = run(&mut mock, &pr_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::PrWorktreeFailed
    );
    assert_eq!(receipt.verb, "pr");
    assert_eq!(receipt.run_id, "none");
    assert!(!receipt.cleanup.contains_key("pr_worktree"));
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).contains(&"git-worktree-add".to_string()));
    assert!(!labels(&mock).iter().any(|l| l == "simctl-list"));
}

#[test]
fn pr_receipt_reports_the_final_recorder_cleanup_retry() {
    for retry_succeeds in [true, false] {
        let (repo, app) = app_repo();
        let wt = repo.join("runs").join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        script_recorder_start(mock);
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pr_pass_stdout(), Some(0));
        script_core_identity(mock);
        script_drift_status(mock);
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
        mock.expect_run("git", CmdOutput::success(""));
        mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
        mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", CmdOutput::failed(1, "inventory unavailable"));
        script_pr_teardown_after_drift(mock);
        mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
        mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
        if retry_succeeds {
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        } else {
            mock.expect_run("ps -A", CmdOutput::success("7101 7100 S\n"));
            mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
            mock.expect_run("ps -A", CmdOutput::success("7101 7100 S\n"));
        }
        if retry_succeeds {
            mock.expect_run("du -sk", CmdOutput::success("4\n"));
            mock.expect_run("worktree remove --force", CmdOutput::success(""));
        }
        mock.expect_run(
            "gh pr view https://github.com/o/r/pull/12",
            pr_view_json(PR_HEAD),
        );

        let receipt = run(&mut runner, &pr_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(runner.inner.remaining(), 0);
        let saved = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        assert_eq!(
            saved.terminal.as_ref().unwrap().ownership_proven,
            retry_succeeds
        );
        if !retry_succeeds {
            assert!(saved
                .terminal
                .as_ref()
                .unwrap()
                .publication_refusal()
                .is_some());
            assert!(saved.resources.pr_worktree.is_some());
        }
        if retry_succeeds {
            assert_eq!(receipt.cleanup["recorder"], "removed");
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert_eq!(saved.phase, Phase::Cleaned);
            assert!(saved.resources.recorder.is_none());
            assert!(saved.resources.lease.is_none());
        } else {
            assert_eq!(
                receipt.cleanup["recorder"],
                "unresolved: process group remains but its leader ownership is unproven"
            );
            assert_eq!(saved.phase, Phase::Walking);
            assert!(saved.resources.recorder.is_some());
            assert!(saved.resources.lease.is_some());
            assert_eq!(
                receipt.next_action,
                format!("qaren cleanup {} --json", run_id())
            );
        }
    }
}

#[test]
fn cancellation_during_successful_dependency_install_skips_fresh_reset_and_cleans_up() {
    let (repo, app) = app_repo();
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_admission(&mut mock);
    mock.expect_run(
        "pnpm install --frozen-lockfile",
        CmdOutput::success("installed"),
    );
    mock.cancel_after = Some(("pnpm install".into(), "received SIGTERM".into()));
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(mock.calls.iter().any(|c| c.label == "pnpm-install"));
    assert!(!mock.calls.iter().any(|c| c.label == "simctl-uninstall"));
    assert!(mock.spawned_logs.is_empty());
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.resources.fresh_install.is_none());
    assert!(record.resources.lease.is_none());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn cancelled_pr_startup_never_dispatches_the_core_and_cleans_up() {
    for recorder_started in [false, true] {
        let (repo, app) = app_repo();
        let wt = repo.join("runs").join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        if recorder_started {
            script_drift_status(mock);
            script_recorder_start(mock);
            mock.cancel_after = Some(("-p 7100 -o command=".into(), "received SIGTERM".into()));
            script_recorder_stop(mock);
        } else {
            mock.expect_run(
                "(exclude).qaren/actions",
                CmdOutput::failed(1, "interrupted"),
            );
            mock.cancel_after = Some(("(exclude).qaren/actions".into(), "received SIGTERM".into()));
        }
        script_metro_teardown(mock, UDID, None);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        let receipt = run(&mut runner, &pr_request(&repo, &app));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::RunCancelled
        );
        assert_eq!(receipt.cleanup["metro"], "removed");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert!(!runner.inner.calls.iter().any(|c| c.label == "core-walk"));
        assert_eq!(
            runner.recorder_persisted_before_spawn,
            recorder_started.then_some(true)
        );
        assert!(!wt.exists());
        assert_eq!(runner.inner.remaining(), 0);
    }
}

// An Xcode project with an App Clip builds two apps into one products directory.
#[test]
fn workspace_check_installs_the_configured_app_when_xcode_also_builds_its_app_clip() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/Native App.xcworkspace");
    configure_workspace(&app, "ios/Native App.xcworkspace", "Native Debug");
    let mut mock = MockRunner::new();
    mock.app_clip = true;
    script_preflight(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let installed: Vec<_> = mock
        .calls
        .iter()
        .filter(|call| call.label == "simctl-install")
        .map(|call| std::fs::read_to_string(Path::new(&call.args[3]).join("Info.plist")).unwrap())
        .collect();
    assert_eq!(installed, [common::ios_app_info()]);
    let run_dir = repo.join("runs").join(run_id());
    assert!(!run_dir.join("ios-derived-data").exists());
}

#[test]
fn login_keys_reach_the_core() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/Native App.xcworkspace");
    configure_workspace(&app, "ios/Native App.xcworkspace", "Native Debug");
    let config = app.join(".qaren/config.yaml");
    let mut yaml = std::fs::read_to_string(&config).unwrap();
    yaml.push_str("loginBlock: log-in\nloginMarker:\n  id: login-screen\n");
    std::fs::write(&config, yaml).unwrap();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_provision_build(&mut mock, "xcodebuild", common::IOS_NATIVE_FILES);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    let request = (0..mock.piped_stdin.len())
        .map(|i| mock.piped_stdin_text(i))
        .filter_map(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .find(|value| value["payload"].get("plan").is_some())
        .unwrap();
    assert_eq!(request["payload"]["loginBlock"], "log-in");
    assert_eq!(
        request["payload"]["loginSnapshot"],
        serde_json::json!({"slug": "log-in", "content": null})
    );
    assert_eq!(request["payload"]["inputProtocol"], 1);
    assert_eq!(request["payload"]["inputs"], serde_json::json!({}));
    assert_eq!(
        request["payload"]["loginMarker"],
        serde_json::json!({"id": "login-screen"})
    );
}

// R2: a cancel caught after the walk (video finalization, teardown) still decides the one terminal result.
#[test]
fn a_late_cancellation_is_the_terminal_result_and_publication_refuses() {
    for (late_hint, ffmpeg_probed) in [("which ffmpeg", true), ("/bin/kill", false)] {
        let (repo, app) = app_repo();
        let wt = repo.join("runs").join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        script_recorder_start(mock);
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pr_pass_stdout(), Some(0));
        script_core_identity(mock);
        script_drift_status(mock);
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
        mock.expect_run(
            "git",
            CmdOutput::success("?? test-app/.qaren/actions/tasks.yaml\0"),
        );
        script_recorder_stop(mock);
        script_pr_teardown_after_drift(mock);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        if ffmpeg_probed {
            mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
        }
        mock.cancel_after = Some((late_hint.into(), "received SIGTERM".into()));

        let receipt = run(&mut runner, &pr_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{late_hint}");
        assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
        assert_eq!(runner.inner.remaining(), 0, "{late_hint}");
        assert_eq!(
            labels(&runner.inner)
                .iter()
                .filter(|label| label.as_str() == "gh-pr-view")
                .count(),
            1,
            "no forward forge call after the cancel"
        );
        let runs = repo.join("runs");
        let record = RunRecord::load(&runs, &run_id()).unwrap();
        let terminal = record.terminal.expect("the terminal result is persisted");
        assert!(terminal.cancelled, "{late_hint}");
        assert_eq!(terminal.verdict, "PASS");
        assert!(terminal.final_verification.matched);
        assert_eq!(terminal.final_verification.tested, PR_HEAD);
        assert_eq!(record.failure.unwrap().code, FailureCode::RunCancelled);
        let mut publisher = qaren::exec::MockRunner::new();
        let published = qaren::publish::publish(
            &mut publisher,
            &runs,
            &run_id(),
            &qaren::redact::MachineIdentity::default(),
        );
        assert_eq!(published.failure.unwrap().code, FailureCode::RunCancelled);
        assert!(publisher.calls.is_empty());
    }
}

// R1: a cancel caught at a pre-walk forward-effect boundary stops that effect and every later one.
#[test]
fn a_cancel_at_each_pre_walk_effect_boundary_runs_nothing_after_it_and_never_resets_the_app() {
    for hint in [
        "fresh-install-preflight.js",
        "pnpm install",
        "expo run:ios --help",
        "simctl bootstatus",
        "plutil -convert json",
        "simctl uninstall",
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight_inventory(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &available_inventory("Shutdown"),
        );
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        mock.expect_run(
            &format!("simctl bootstatus {UDID} -b"),
            CmdOutput::success(""),
        );
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&available_inventory("Booted")),
        );
        script_non_dev_probe(&mut mock);
        script_app_presence(&mut mock, true);
        mock.expect_run(
            &format!("simctl uninstall {UDID} com.rndevagent.testapp"),
            CmdOutput::success(""),
        );
        script_app_presence(&mut mock, false);
        mock.cancel_after = Some((hint.into(), "received SIGTERM".into()));
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.boot_device = true;
        req.fresh_install = true;

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{hint}");
        assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
        let last = mock.calls.last().unwrap().rendered();
        assert!(last.contains(hint), "{hint}: the last effect was {last:?}");
        let uninstalled = labels(&mock).iter().any(|l| l == "simctl-uninstall");
        assert_eq!(uninstalled, hint == "simctl uninstall", "{hint}");
        assert!(!labels(&mock)
            .iter()
            .any(|l| l == "expo-run-ios" || l == "core-walk"));
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{hint}");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.fresh_install.is_none(), "{hint}");
    }
}

// QA scenario: a cancel during the pre-record Git probes leaves no run, lease or forward effect.
#[test]
fn a_cancel_during_the_git_probes_claims_nothing_and_runs_nothing_after_it() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run(
        "rev-parse --show-toplevel",
        CmdOutput::failed(1, "interrupted"),
    );
    mock.cancel_after = Some((
        "rev-parse --show-toplevel".into(),
        "received SIGTERM".into(),
    ));
    let req = request(&repo, &app, 30);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert_eq!(receipt.run_id, "none");
    assert_eq!(mock.remaining(), 0);
    assert!(mock
        .calls
        .last()
        .unwrap()
        .rendered()
        .contains("rev-parse --show-toplevel"));
    assert!(!req.lock_root.exists());
    assert!(!req.runs_root.exists());
}

// Writes the recorder's raw capture and each encode's output, as the real tools would.
struct Encoding(PrRunner, Option<u64>, u64, bool);

impl Runner for Encoding {
    fn adb_server_absent(&self, port: u16) -> bool {
        self.0.adb_server_absent(port)
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.0.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.0.adb_server_devices(port)
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.0.env_var(name)
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.0.execute_private(spec, input, interruptible)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.label == "ffmpeg-encode" {
            let output = Path::new(spec.args.last().unwrap());
            std::fs::write(output, vec![0u8; 64]).unwrap();
            if self.3 {
                let shots = output
                    .parent()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .join("screenshots");
                std::fs::create_dir_all(&shots).unwrap();
                for name in ["a", "b"] {
                    std::fs::write(shots.join(format!("{name}.png")), "fixture").unwrap();
                }
            }
        }
        self.0.execute(spec, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.0.start_held(pid)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        if spec.label == "simctl-record-video" {
            self.1 = Some(self.now_epoch_ms());
            let raw = PathBuf::from(spec.args.last().unwrap());
            std::fs::write(&raw, vec![0u8; 4096]).unwrap();
            if self.3 {
                let shots = raw.parent().unwrap().parent().unwrap().join("screenshots");
                std::fs::create_dir_all(&shots).unwrap();
                for name in ["a", "b"] {
                    std::fs::write(shots.join(format!("{name}.png")), "fixture").unwrap();
                }
            }
            let other = raw
                .ancestors()
                .nth(3)
                .unwrap()
                .join("check-other/media/raw.mov");
            std::fs::create_dir_all(other.parent().unwrap()).unwrap();
            std::fs::write(other, b"foreign").unwrap();
            self.0.sleep(std::time::Duration::from_millis(self.2));
        }
        self.0.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.0.sleep(d)
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.0.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        self.0.cancellation()
    }
}

/// The public comment of a pull request run that ended with this run directory's pr.json and ledger.json.
fn pr_run_comment(run_dir: &Path) -> String {
    let read = |file: &str| std::fs::read(run_dir.join(file)).unwrap();
    let pr: qaren::publish::PrRunRecord = serde_json::from_slice(&read("pr.json")).unwrap();
    let ledger: qaren::core::Ledger = serde_json::from_slice(&read("ledger.json")).unwrap();
    qaren::report::render_pr_comment(
        &qaren::report::ReportInput {
            installed_app: None,
            video: Some(qaren::report::RunVideo::PullRequest(&pr.video)),
            run_id: &run_id(),
            platform: &pr.platform,
            app_id: &pr.app_id,
            device: &pr.device,
            ledger: &ledger,
        },
        None,
        &qaren::report::PrRun {
            tested_sha: &pr.head_ref_oid,
            tested_on: None,
            tested_older_commit: false,
            video: &pr.video,
            video_continuity: &[],
            screenshot: None,
            failing_picture_held: false,
            plan_sha256: &pr.plan_sha256,
            plan_title: None,
            video_publication: &pr.video_publication,
        },
        &qaren::redact::MachineIdentity::default(),
    )
}

// R8: only this run's own raw capture is reclaimed, and only once a playable encode replaces it.
#[test]
fn a_playable_encode_reclaims_the_runs_raw_capture_and_reports_the_bytes() {
    for (encodes, first_start, login_offset, expected_offset, recorder_delay, diagnostic) in [
        (true, None, None, 2_850, 559, "off"),
        (true, None, None, 2_850, 559, "trim-failed"),
        // The recorder wrote its last frame before the login ended and no line kept a picture.
        (true, None, Some(20_000), 7_850, 559, "no-frame-after-login"),
        // The last line ended 335 ms after the login, less than the recorder took to start.
        (true, None, Some(30_900), 7_850, 559, "quick-line-after-login"),
        // A device run wrote its first frame after the login 27 ms before the last line.
        (true, None, Some(20_000), 33_499, 559, "short-login"),
        (true, None, Some(20_000), 33_499, 559, "short-login-trim-failed"),
        (true, None, None, 2_850, 559, "stall"),
        (false, None, None, 2_850, 559, "off"),
        (true, Some(0), None, 2_850, 559, "off"),
        (true, Some(12_000), None, 12_000, 559, "off"),
        (true, Some(12_000), Some(20_000), 22_850, 559, "off"),
        (true, Some(12_000), Some(5_000), 12_000, 559, "off"),
        (true, None, Some(20_000), 22_850, 559, "off"),
        // The recorder wrote its first frame after the login 2,150 ms late.
        (true, None, Some(20_000), 25_000, 559, "off"),
        (true, Some(33_000), None, 33_000, 559, "off"),
        (true, Some(10_000), None, 10_000, 8_000, "off"),
        (true, None, None, 2_850, 559, "no-freeze"),
        (true, None, None, 2_850, 559, "identical"),
        (true, None, None, 2_850, 559, "withheld"),
        (true, None, None, 2_850, 559, "duration-failed"),
        (true, None, None, 2_850, 559, "dimensions-failed"),
        (true, None, None, 2_850, 559, "pixels-failed"),
        (true, None, None, 2_850, 559, "malformed"),
        (true, None, None, 2_850, 559, "missing"),
        (true, None, None, 2_850, 559, "late-failed"),
        // PR #1613 review: after a silent first recorder start, the copy still starts at admission.
        (true, None, None, 2_850, 559, "retried-recorder"),
    ] {
        let unavailable = match diagnostic {
            "trim-failed" | "short-login-trim-failed" => Some((
                qaren::record::VideoReason::TrimFailed,
                "Video not published: the admitted part of the recording could not be prepared; check ffmpeg and re-run qaren pr",
            )),
            "no-frame-after-login" | "quick-line-after-login" => Some((
                qaren::record::VideoReason::NoFrameAfterLogin,
                "Video not published: no frame was found between the login and the last line; the recorder writes a frame only when the screen changes, so add a step after the login that changes the screen, such as a tap or a scroll, then re-run qaren pr",
            )),
            _ => None,
        };
        let stall = unavailable.is_none()
            && !matches!(diagnostic, "off" | "short-login" | "retried-recorder");

        let (repo, app) = app_repo();
        // The cases without a stall pinned strict rules through the absent key, which is now dev mode.
        let policy = if stall && diagnostic != "withheld" { "non-strict" } else { "strict" };
        let config = app.join(".qaren/config.yaml");
        let contents = std::fs::read_to_string(&config).unwrap();
        std::fs::write(config, format!("{contents}video: {policy}\n")).unwrap();
        let wt = repo.join("runs").join(run_id()).join("wt");
        let mut runner = Encoding(
            PrRunner {
                inner: MockRunner::new(),
                app: app.clone(),
                recorder_persisted_before_spawn: None,
                fail_core_spawn: false,
                planted_worktree_config: None,
                worktree_config_planted: false,
                fail_host_checkpoint: false,
            },
            None,
            recorder_delay,
            stall,
        );
        let mock = &mut runner.0.inner;
        // A silent first recorder holds the start for its spawn delay plus the 10 s start wait, so the kept
        // recorder spawns that much later and admission keeps its distance from that spawn.
        let retried = diagnostic == "retried-recorder";
        let first_recorder_span = if retried { recorder_delay + 10_000 } else { 0 };
        let admitted = mock.now_epoch_ms() + 4_100 + first_recorder_span;
        let login = login_offset.map(|offset| admitted + offset);
        script_pr_preflight(mock, &repo, &wt);
        script_pr_provision(mock);
        script_pr_provenance_recheck(mock);
        script_drift_status(mock);
        if retried {
            script_silent_recorder_attempt(mock);
        }
        script_recorder_start(mock);
        script_host_probe(mock, UDID, hosts_absent());
        let stdout = pr_pass_stdout()
            .replace(
                "\"recoveries\":0",
                &format!("\"recoveries\":0,\"admittedAtMs\":{admitted}"),
            )
            .replace("\"t\":200", "\"t\":33526");
        let mut messages: Vec<serde_json::Value> = stdout
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        if unavailable.is_some() {
            messages.last_mut().unwrap()["payload"]["videoPublication"] = "eligible".into();
        }
        if stall {
            let mut extra = messages[1].clone();
            extra["payload"]["line"] = 7.into();
            extra["payload"]["t"] = 10_000.into();
            extra["payload"]["timing"] = serde_json::json!({
                "captureMs":0,"nativeMs":0,"reactMs":0,"resolveMs":0,"jevMs":0,
                "actMs":0,"postCaptureMs":0,"otherMs":1000,"total":1000
            });
            extra["payload"]["screenshot"] = "screenshots/a.png".into();
            let first = extra["payload"].clone();
            messages.insert(2, extra.clone());
            messages[2]["payload"]["line"] = 8.into();
            messages[2]["payload"]["t"] = 20_000.into();
            messages[2]["payload"]["screenshot"] = "screenshots/b.png".into();
            let second = messages[2]["payload"].clone();
            messages[1]["payload"] = first.clone();
            let result = messages.last_mut().unwrap();
            result["payload"]["videoPublication"] = "eligible".into();
            let rows = result["payload"]["steps"].as_array_mut().unwrap();
            rows[0] = first;
            rows.insert(1, second);
            let mut withheld = rows[0].clone();
            withheld["block"] = "login".into();
            withheld["line"] = 3.into();
            withheld["t"] = if diagnostic == "withheld" { 15_000 } else { 0 }.into();
            withheld["screenshotWithheld"] = "runtime-input".into();
            withheld.as_object_mut().unwrap().remove("screenshot");
            rows.push(withheld);
            if diagnostic == "missing" {
                rows[1]["screenshot"] = "missing.png".into();
            }
            if diagnostic == "late-failed" {
                rows[1]["t"] = 12_000.into();
                for (index, t) in [(0, 22_000), (1, 24_000)] {
                    let mut later = rows[index].clone();
                    later["line"] = (9 + index).into();
                    later["t"] = t.into();
                    rows.push(later);
                }
            }
            if diagnostic != "withheld" {
                result["payload"]["videoPolicy"] = "non-strict".into();
                result["payload"]["nonStrictPublication"] = "eligible".into();
            }
        }
        if let Some(login) = login {
            messages.last_mut().unwrap()["payload"]["publishFromMs"] = login.into();
        }
        if let Some(t) = first_start {
            messages.insert(
                0,
                serde_json::json!({
                    "v": 1, "runId": run_id(), "type": "start",
                    "payload": { "operationId": 1, "line": 1, "kind": "step", "t": t }
                }),
            );
        }
        let stdout = messages
            .iter_mut()
            .enumerate()
            .map(|(i, message)| {
                message["seq"] = (i + 2).into();
                format!("{message}\n")
            })
            .collect::<String>();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        script_core_identity(mock);
        script_drift_status(mock);
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
        mock.expect_run(
            "git",
            CmdOutput::success("?? test-app/.qaren/actions/tasks.yaml\0"),
        );
        script_recorder_stop(mock);
        script_pr_teardown_after_drift(mock);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
        if encodes {
            mock.expect_run("ffmpeg", CmdOutput::success(""));
            mock.expect_run("ffprobe", CmdOutput::success("3.5\n"));
            if login.is_some() && diagnostic != "quick-line-after-login" {
                mock.expect_run(
                    "packet=pts_time",
                    CmdOutput::success(&format!(
                        "packet,7.850000,K__\npacket,{}.{:03}000,___\nformat,0.000000\n",
                        expected_offset / 1000,
                        expected_offset % 1000
                    )),
                );
            }
            if diagnostic == "trim-failed" {
                mock.expect_run("ffmpeg", CmdOutput::failed(1, "trim failed"));
                mock.expect_run("ffprobe", CmdOutput::success("3.5\n"));
            } else if diagnostic == "short-login-trim-failed" {
                mock.expect_run("ffmpeg", CmdOutput::failed(1, "trim failed"));
            } else if !matches!(diagnostic, "no-frame-after-login" | "quick-line-after-login") {
                mock.expect_run("ffmpeg", CmdOutput::success(""));
                mock.expect_run("ffprobe", CmdOutput::success("0.1\n"));
            }
            if stall {
                mock.expect_run(
                    "ffprobe",
                    if diagnostic == "duration-failed" {
                        CmdOutput::failed(1, "duration failed")
                    } else {
                        CmdOutput::success("30.676")
                    },
                );
                if diagnostic != "duration-failed" {
                    let log = match diagnostic {
                        "no-freeze" => "",
                        "malformed" => "lavfi.freezedetect.freeze_start: NaN\n",
                        "late-failed" => "lavfi.freezedetect.freeze_start: 0\nlavfi.freezedetect.freeze_end: 15\nlavfi.freezedetect.freeze_start: 16\n",
                        _ => "lavfi.freezedetect.freeze_start: 0\n",
                    };
                    mock.expect_run(
                        "freezedetect",
                        CmdOutput {
                            stderr: log.into(),
                            ..CmdOutput::success("")
                        },
                    );
                    if !matches!(diagnostic, "no-freeze" | "malformed" | "withheld") {
                        mock.expect_run(
                            "ffprobe",
                            if diagnostic == "dimensions-failed" {
                                CmdOutput::failed(1, "dimensions failed")
                            } else {
                                CmdOutput::success("16x16")
                            },
                        );
                        if !matches!(diagnostic, "dimensions-failed" | "missing") {
                            mock.expect_run("filter_complex", if diagnostic == "pixels-failed" {
                                CmdOutput::failed(1, "pixels failed")
                            } else { CmdOutput {
                                stderr: if diagnostic == "identical" { "lavfi.freezedetect.freeze_start: 0\n" } else { "lavfi.freezedetect.freeze_start: 0\nlavfi.freezedetect.freeze_end: 1\n" }.into(),
                                ..CmdOutput::success("frame=2\nprogress=end\n")
                            }});
                            if diagnostic == "late-failed" {
                                mock.expect_run(
                                    "filter_complex",
                                    CmdOutput::failed(1, "later pixels failed"),
                                );
                                mock.expect_run(
                                    "signalstats",
                                    CmdOutput::success("lavfi.signalstats.YMAX=5\n"),
                                );
                            }
                        }
                    }
                }
            }
        } else {
            mock.expect_run("ffmpeg", CmdOutput::failed(1, "encode failed"));
        }
        mock.expect_run(
            "gh pr view https://github.com/o/r/pull/12",
            pr_view_json(PR_HEAD),
        );
        let other = repo.join("runs/check-other/media/raw.mov");

        let receipt = run(&mut runner, &pr_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(runner.0.inner.remaining(), 0);
        let recorder_spawns = runner
            .0
            .inner
            .calls
            .iter()
            .filter(|c| c.label == "simctl-record-video")
            .count();
        assert_eq!(recorder_spawns, if retried { 2 } else { 1 });
        let pr: qaren::publish::PrRunRecord = serde_json::from_slice(
            &std::fs::read(repo.join("runs").join(run_id()).join("pr.json")).unwrap(),
        )
        .unwrap();
        if stall {
            let ledger: qaren::core::Ledger = serde_json::from_slice(
                &std::fs::read(repo.join("runs").join(run_id()).join("ledger.json")).unwrap(),
            )
            .unwrap();
            let login = ledger
                .steps
                .iter()
                .find(|row| row.block == "login")
                .unwrap();
            assert_eq!(
                login.screenshot_withheld,
                Some(qaren::core::WithholdCause::RuntimeInput)
            );
            assert!(login.screenshot.is_none());
            assert!(ledger.media_withheld.is_none());
            if diagnostic != "withheld" {
                assert_eq!(ledger.video_policy, qaren::record::VideoPolicy::NonStrict);
            }
        }
        if diagnostic == "stall" {
            assert_eq!(
                receipt.outcomes["video_continuity"],
                "suspected-stall 30676 over lines 7–8"
            );
            assert_eq!(
                pr.video_continuity,
                vec![qaren::record::VideoStall {
                    duration_ms: 30_676,
                    first_line: 7,
                    last_line: 8,
                }]
            );
        } else if matches!(diagnostic, "no-freeze" | "identical" | "withheld") {
            assert_eq!(receipt.outcomes["video_continuity"], "examined");
            assert!(pr.video_continuity.is_empty());
        } else {
            assert!(!receipt.outcomes.contains_key("video_continuity"));
            assert!(pr.video_continuity.is_empty());
        }
        let media = repo.join("runs").join(run_id()).join("media");
        assert_eq!(
            !media.join("raw.mov").exists(),
            encodes,
            "encodes={encodes}"
        );
        assert!(other.exists(), "another run's capture is never touched");
        if let Some((reason, summary)) = unavailable {
            assert!(media.join("video.mp4").is_file());
            assert!(!media.join("video-published.mp4").exists());
            assert_eq!(pr.video_reason, Some(reason));
            assert_eq!(receipt.outcomes["videoReason"], reason.as_str());
            assert_eq!(receipt.outcomes["video"], pr.video.to_string());
            assert_eq!(receipt.outcomes["video_summary"], summary);
            if diagnostic == "quick-line-after-login" {
                assert_eq!(
                    receipt.outcomes["video_frame_not_held"],
                    "QaReN found no frame recorded between 33750 ms, when the login replay ended, and the last line, which ended 335 ms later: the recorder took 559 ms to start, so a later frame can come from after that line; it shows no earlier frame, because it can still show the login screen"
                );
            }
            // These lines describe a clip, and there is none.
            for clip in ["video_late_start", "video_held_frame", "video_window"] {
                assert!(!receipt.outcomes.contains_key(clip), "{diagnostic}: {clip}");
            }
            let run_dir = repo.join("runs").join(run_id());
            let local = std::fs::read_to_string(run_dir.join("report.md")).unwrap();
            for output in [local, pr_run_comment(&run_dir)] {
                assert!(
                    output.contains(&receipt.outcomes["video_summary"]),
                    "{output}"
                );
            }
            continue;
        }
        if encodes {
            assert!(media.join("video.mp4").is_file());
            assert!(media.join("video-published.mp4").is_file());
            let args = &runner
                .0
                .inner
                .calls
                .iter()
                .filter(|c| c.label == "ffmpeg-encode")
                .nth(1)
                .unwrap()
                .args;
            let ms = |flag: &str| {
                let at = args.iter().position(|a| a == flag).unwrap();
                (args[at + 1].parse::<f64>().unwrap() * 1000.0).round() as u64
            };
            let filter = &args[args.iter().position(|a| a == "-vf").unwrap() + 1];
            let short = diagnostic == "short-login";
            if short {
                assert_eq!(ms("-t"), 1_000);
                assert!(filter.contains("trim=start=33.500:end=33.533,"), "{filter}");
            } else {
                // Keep the ledger end conservative; the short walk must retain 526 ms.
                assert_eq!(ms("-ss") + ms("-t"), 33_526);
                assert_eq!(ms("-ss"), expected_offset);
                assert!(ms("-ss") >= admitted - runner.1.unwrap());
                assert!(login.is_none_or(|login| ms("-ss") >= login - runner.1.unwrap()));
            }
            assert_eq!(
                receipt.outcomes.get("video_held_frame").map(String::as_str),
                short.then_some("the last line came 27 ms after the clip's start at 33499 ms; the clip holds its last frame until it is 1 s long")
            );
            let request: serde_json::Value =
                serde_json::from_str(runner.0.inner.piped_stdin_text(1).trim()).unwrap();
            let t0 = request["payload"]["t0"].as_u64().unwrap();
            let recording_from = runner.1.unwrap();
            assert_eq!(t0 - recording_from, recorder_delay);
            assert_eq!(
                receipt.outcomes["video_window"],
                format!(
                    "start={}; end={}",
                    recording_from + expected_offset - admitted,
                    recording_from + 33_526 - admitted
                )
            );
            assert_eq!(
                receipt.outcomes.get("video_late_start").map(String::as_str),
                match expected_offset {
                    25_000 => Some("the recorder wrote no frame between 22850 ms, when the login replay ended, and 25000 ms; the clip starts there, because an earlier frame can still show the login screen"),
                    33_499 => Some("the recorder wrote no frame between 22850 ms, when the login replay ended, and 33499 ms; the clip starts there, because an earlier frame can still show the login screen"),
                    _ => None,
                }
            );
            assert_eq!(receipt.outcomes["reclaimed"], "media/raw.mov: 4096 bytes");
        } else {
            assert!(!receipt.outcomes.contains_key("reclaimed"));
            assert!(!receipt.outcomes.contains_key("video_window"));
        }
    }
}

struct CancelAfterRunSave<T, F>(T, PathBuf, F);

impl<T: Runner, F: Fn(&RunRecord) -> bool> Runner for CancelAfterRunSave<T, F> {
    fn env_var(&self, name: &str) -> Option<String> {
        self.0.env_var(name)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        self.0.execute(spec, interruptible)
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.0.execute_private(spec, input, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.0.start_held(pid)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.0.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.0.sleep(d)
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.0.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        if RunRecord::load(&self.1, &run_id())
            .ok()
            .is_some_and(|record| (self.2)(&record))
        {
            Some("received SIGTERM".into())
        } else {
            self.0.cancellation()
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TerminalEdge {
    Saved,
    AfterReport,
    Rename,
    RenameAndCancel,
    Rewrite,
    Record,
}

fn terminal_report_case(edge: TerminalEdge) {
    let (repo, app) = app_repo();
    let wt = repo.join("runs").join(run_id()).join("wt");
    let runs = repo.join("runs");
    let run_dir = runs.join(run_id());
    let blocked = std::cell::Cell::new(false);
    let samples = std::cell::Cell::new(0);
    let after_save = |record: &RunRecord| {
        if record.terminal.is_none() {
            return false;
        }
        let report = run_dir.join("report.md");
        let landed = report.is_file();
        let obstacle = match edge {
            TerminalEdge::Rename | TerminalEdge::RenameAndCancel => Some(report),
            TerminalEdge::Rewrite if landed => Some(run_dir.join(format!(".report.md.tmp.{}", std::process::id()))),
            TerminalEdge::Record if landed => Some(run_dir.join(format!(".run.json.tmp.{}", std::process::id()))),
            _ => None,
        };
        if let Some(path) = obstacle {
            if !blocked.replace(true) {
                std::fs::create_dir(path).unwrap();
            }
        }
        match edge {
            TerminalEdge::Saved => true,
            TerminalEdge::AfterReport | TerminalEdge::Rewrite | TerminalEdge::Record => landed,
            TerminalEdge::RenameAndCancel => samples.replace(samples.get() + 1) > 0,
            TerminalEdge::Rename => false,
        }
    };
    let mut runner = CancelAfterRunSave(
        PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        },
        runs.clone(),
        after_save,
    );
    let mock = &mut runner.0.inner;
    script_pr_preflight(mock, &repo, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pr_pass_stdout(), Some(0));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/actions/tasks.yaml\0"),
    );
    script_recorder_stop(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
    mock.expect_run("gh", pr_view_json(PR_HEAD));

    let receipt = run(&mut runner, &pr_request(&repo, &app));
    assert_eq!(runner.0.inner.remaining(), 0, "{edge:?}");
    let failure = receipt.failure.as_ref().unwrap();
    let record = RunRecord::load(&runs, &run_id()).unwrap();
    let terminal = record.terminal.unwrap();
    assert_eq!(terminal.verdict, "PASS");
    let cancelled = !matches!(edge, TerminalEdge::Rename | TerminalEdge::Record);
    assert_eq!(terminal.cancelled, cancelled, "{edge:?}");
    assert_eq!(receipt.result, if cancelled { ReceiptResult::Refused } else { ReceiptResult::Failed });
    assert_eq!(failure.code, if cancelled { FailureCode::RunCancelled } else { FailureCode::RunRecordUpdateFailed });
    if edge != TerminalEdge::Record {
        assert_eq!(serde_json::to_value(record.failure.unwrap()).unwrap(), serde_json::to_value(failure).unwrap());
    } else {
        assert!(failure.next_action.contains("stale ownership"));
    }
    if matches!(edge, TerminalEdge::Saved | TerminalEdge::AfterReport) {
        let progress = failure
            .progress
            .as_ref()
            .expect("late cancellation retains authored passes");
        assert_eq!(
            (progress.steps_passed, progress.last_passed_line),
            (2, Some(2))
        );
        assert!(!progress.refused_line_sent);
        assert!(progress.refused_line.is_none());
        let markdown = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(markdown.contains("RUN_CANCELLED"), "{markdown}");
        assert_eq!(
            markdown.matches(&progress.sentence()).count(),
            1,
            "{markdown}"
        );
    } else {
        assert!(!receipt.artifacts.contains_key("report"), "{edge:?}");
        assert!(receipt.outcomes.contains_key("report_unavailable"), "{edge:?}");
        assert!(!run_dir.join("report.md").is_file(), "{edge:?}");
    }
    assert!(!run_dir.join("pr.json").exists());
    assert!(!run_dir.join("plan.md").exists());
    let mut status_reader = MockRunner::new();
    let status = qaren::commands::status::status(&mut status_reader, &runs, &run_id());
    assert_eq!(status.result, ReceiptResult::Cleaned);
    assert!(status.failure.is_none());
    let mut publisher = MockRunner::new();
    let attempted = qaren::publish::publish(
        &mut publisher,
        &runs,
        &run_id(),
        &qaren::redact::MachineIdentity::default(),
    );
    if cancelled {
        assert_eq!(attempted.failure.unwrap().code, FailureCode::RunCancelled);
    }
    assert!(publisher.calls.is_empty(), "{edge:?}");
}

#[test]
fn cancellation_during_terminal_save_withholds_the_publish_handoff() {
    terminal_report_case(TerminalEdge::Saved);
}

#[test]
fn cancellation_after_report_render_updates_the_report_and_withholds_handoffs() {
    terminal_report_case(TerminalEdge::AfterReport);
}

#[test]
fn terminal_storage_errors_do_not_advertise_stale_reports_or_reclassify_cleaned_resources() {
    for edge in [TerminalEdge::Rename, TerminalEdge::RenameAndCancel, TerminalEdge::Rewrite, TerminalEdge::Record] {
        terminal_report_case(edge);
    }
}

#[test]
fn a_walk_without_a_result_never_renders_plan_text_into_durable_sinks() {
    let (repo, app) = app_repo();
    std::fs::write(
        app.join("plan.md"),
        "1. Fill \"pin\" with \"hunter-canary-77\"\n✓ \"Tasks\"\n",
    )
    .unwrap();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    let one_row = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "row", &row(1, "step"))
    );
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &one_row, None);
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let receipt = run(&mut mock, &request(&repo, &app, 5));

    assert_eq!(receipt.result, ReceiptResult::Fail);
    let run_dir = repo.join("runs").join(run_id());
    let report = std::fs::read_to_string(run_dir.join("report.md")).unwrap();
    let ledger = std::fs::read_to_string(run_dir.join("ledger.json")).unwrap();
    for sink in [&report, &ledger, &receipt.to_json()] {
        assert!(!sink.contains("hunter-canary-77"), "{sink}");
        assert!(!sink.contains("Fill \\\"pin\\\""), "{sink}");
    }
    assert!(
        report.contains("- ✗ line 1\n") || report.contains("- ✓ line 1\n"),
        "{report}"
    );
}

#[test]
fn fingerprint_parts_reach_the_receipt_and_end_event_on_expo_reuse() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/First.xcworkspace");
    configure_workspace(&app, "ios/First.xcworkspace", "Debug");
    std::fs::write(
        app.join("package.json"),
        r#"{"dependencies":{"expo":"56.0.23"}}"#,
    )
    .unwrap();
    let files = format!("{}test-app/package.json\0", common::IOS_NATIVE_FILES);
    let expo = |mock: &mut qaren::exec::MockRunner| {
        common::script_expo_fingerprint(
            mock,
            "abcdef0123456789",
            "Xcode 27.0\nBuild version 27A123\n",
        );
    };
    for reuse in [false, true] {
        let mut req = request(&repo, &app, 30);
        req.runs_root = repo.join(if reuse { "runs-reuse" } else { "runs-seed" });
        let mut mock = MockRunner::new();
        mock.advance_on = Some(("fingerprint".into(), 17));
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        script_non_dev_probe(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(&files));
        expo(&mut mock);
        for package in ["expo-modules-core", "expo-modules-jsi"] {
            mock.expect_run(package, CmdOutput::success("null"));
        }
        if reuse {
            script_check_install_and_launch(&mut mock);
        } else {
            mock.expect_run("df", df_ok());
            script_check_build_with(&mut mock, "xcodebuild", |m| {
                script_candidate_recheck(m);
                m.expect_run("ls-files", CmdOutput::success(&files));
                expo(m);
            });
        }
        script_ready_recheck_with(&mut mock, &files, expo);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let (receipt, events) = run_with_events(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            receipt.build.as_ref().unwrap().decision == qaren::buildplan::BuildDecision::Reuse,
            reuse
        );
        for (prefix, stage) in [("plan", "plan"), ("verify", "verify")] {
            let mut sum = 0;
            for part in ["total", "list", "expo", "toolchain", "hash"] {
                let key = format!("{prefix}_fp_{part}");
                let ms = *receipt
                    .timings_ms
                    .get(&key)
                    .unwrap_or_else(|| panic!("missing {key}"));
                assert_eq!(events.last().unwrap()["payload"]["timingsMs"][&key], ms);
                if part != "total" {
                    sum += ms;
                }
            }
            assert_eq!(receipt.timings_ms[&format!("{prefix}_fp_expo")], 34);
            assert!(sum <= receipt.timings_ms[&format!("{prefix}_fp_total")]);
            assert!(receipt.timings_ms[&format!("{prefix}_fp_total")] <= receipt.timings_ms[stage]);
        }
        assert!(!events.iter().any(|event| {
            event["event"] == "cmd"
                && matches!(
                    event["payload"]["label"].as_str(),
                    Some("expo-fingerprint" | "expo-fingerprint-resolve")
                )
        }));
    }
}

#[test]
fn every_build_decision_reports_fingerprint_completeness_and_reuse_reports_ready_timing() {
    use qaren::buildplan::{self, BuildDecision};
    const CANARY: &str = "qaren-canary-7f3a91";
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/First.xcworkspace");
    configure_workspace(&app, "ios/First.xcworkspace", "Debug");
    let incomplete_files = format!("{}test-app/app.json\0", common::IOS_NATIVE_FILES);
    for (index, case) in ["no-cache", "warm", "old-schema", "incomplete"]
        .into_iter()
        .enumerate()
    {
        let state_path = buildplan::state_path(&repo, "ios", "com.rndevagent.testapp");
        if case == "old-schema" {
            let mut old: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&state_path).unwrap()).unwrap();
            old["schema"] = "qaren-native-cache/1".into();
            std::fs::write(&state_path, old.to_string()).unwrap();
        }
        if case == "incomplete" {
            std::fs::write(
                app.join("app.json"),
                format!("{{\"expo\":{{\"icon\":\"./{CANARY}.png\"}}}}"),
            )
            .unwrap();
        }
        let files = match case {
            "incomplete" => incomplete_files.as_str(),
            _ => common::IOS_NATIVE_FILES,
        };
        // An unreadable worktree state no longer blocks the verified machine-store build.
        let reuse = matches!(case, "warm" | "old-schema");
        let mut req = request(&repo, &app, 30);
        req.runs_root = repo.join(format!("runs-{index}"));
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        if reuse {
            script_non_dev_probe(&mut mock);
            mock.expect_run("ls-files", CmdOutput::success(files));
            common::script_xcode(&mut mock);
            script_warm_launch_after_one_metro_retry(&mut mock);
            script_ready_recheck(&mut mock, files);
        } else {
            script_provision_build(&mut mock, "xcodebuild", files);
        }
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);

        let (receipt, events) = run_with_events(&mut mock, &req);

        assert_eq!(
            receipt.result,
            ReceiptResult::Pass,
            "{case}: {:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        let decision = serde_json::to_value(receipt.build.as_ref().unwrap().decision).unwrap();
        let decision = decision.as_str().unwrap();
        let build: &[&str] = match decision {
            "reuse" => &["prebuild skipped", "native_build skipped"],
            "clean" => &[
                "prebuild running",
                "prebuild passed",
                "native_build running",
                "native_build passed",
            ],
            _ => &[
                "prebuild skipped",
                "native_build running",
                "native_build passed",
            ],
        };
        let mut expected = vec![
            "preflight running".to_string(),
            "preflight passed".into(),
            "deps running".into(),
            "deps passed".into(),
            "build_decision running".into(),
            format!("build_decision passed {decision}"),
        ];
        expected.extend(build.iter().map(|s| s.to_string()));
        expected.extend(
            [
                "install_launch_ready running",
                "install_cached running",
                "install_cached passed",
                "metro_ready running",
                "metro_ready passed",
                "dev_client_manifest running",
                "dev_client_manifest passed",
                "dev_menu_defaults running",
                "dev_menu_defaults passed",
                "app_launch running",
                "app_launch passed",
                "ready_probes running",
                "ready_probes passed",
                "install_launch_ready passed",
                "verify running",
                "verify passed",
                "recording skipped",
                "attach running",
                "attach passed",
                "steps running",
                "steps passed",
                "cleanup running",
                "cleanup passed",
            ]
            .map(String::from),
        );
        assert_eq!(stage_trail(&events), expected, "{case}");
        let kinds: Vec<&str> = events
            .iter()
            .map(|e| e["event"].as_str().unwrap())
            .collect();
        assert!(
            kinds.contains(&"run") && kinds.contains(&"admitted") && kinds.contains(&"coreT0"),
            "{case}: {kinds:?}"
        );
        assert!(kinds.contains(&"row"), "{case}");
        assert_eq!(*kinds.last().unwrap(), "end");
        assert_eq!(events.last().unwrap()["payload"]["result"], "pass");
        assert_eq!(events.last().unwrap()["payload"]["droppedEvents"], 0);
        for (i, e) in events.iter().enumerate() {
            assert_eq!(e["seq"], i as u64 + 1, "{case}");
        }
        assert_eq!(
            receipt.build.as_ref().unwrap().decision == BuildDecision::Reuse,
            reuse,
            "{case}"
        );
        let complete = if case == "incomplete" {
            "false"
        } else {
            "true"
        };
        assert_eq!(
            receipt
                .outcomes
                .get("fingerprint_complete")
                .map(String::as_str),
            Some(complete),
            "{case}: {:?}",
            receipt.outcomes
        );
        assert!(receipt.outcomes.contains_key("fingerprint_parts"), "{case}");
        let timing = |key: &str| {
            *receipt
                .timings_ms
                .get(key)
                .unwrap_or_else(|| panic!("{case}: no {key} timing"))
        };
        if reuse {
            let span: u64 = [
                "install_cached",
                "metro_ready",
                "app_launch",
                "ready_probes",
            ]
            .into_iter()
            .map(timing)
            .sum();
            assert_eq!(
                timing("build_and_ready"),
                span,
                "{case}: {:?}",
                receipt.timings_ms
            );
            assert!(
                span > 0,
                "{case}: the mock clock must advance through readiness"
            );
        } else {
            timing("build_and_ready");
        }
        let outcomes = serde_json::to_string(&receipt.outcomes).unwrap();
        assert!(!outcomes.contains(CANARY), "{case}: {outcomes}");
    }
}

#[test]
fn a_cancel_during_a_cached_ios_install_names_the_substage() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/First.xcworkspace");
    configure_workspace(&app, "ios/First.xcworkspace", "Debug");
    let files = common::IOS_NATIVE_FILES;
    let mut seed = MockRunner::new();
    script_preflight(&mut seed, &repo);
    seed.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_provision_build(&mut seed, "xcodebuild", files);
    script_drift_status(&mut seed);
    script_host_probe(&mut seed, UDID, hosts_absent());
    seed.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut seed);
    script_teardown(&mut seed);
    let mut req = request(&repo, &app, 30);
    req.runs_root = repo.join("runs-seed");
    assert_eq!(run(&mut seed, &req).result, ReceiptResult::Pass);

    let cases = [
        ("simctl install", "install_cached"),
        ("expo-platform", "dev_client_manifest"),
        ("defaults write", "dev_menu_defaults"),
        ("simctl launch", "app_launch"),
    ];
    for (index, (hint, substage)) in cases.into_iter().enumerate() {
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        script_non_dev_probe(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(files));
        common::script_xcode(&mut mock);
        common::script_ios_app_verification(&mut mock);
        common::script_ios_metro_spawn(&mut mock);
        script_check_inventory(&mut mock);
        mock.expect_run("simctl install", CmdOutput::success(""));
        if index > 0 {
            mock.expect_run("ps", CmdOutput::success(LSTART));
            mock.expect_run("ps", CmdOutput::success("S"));
            mock.expect_run("lsof", CmdOutput::success("6001"));
            mock.expect_run("ps", CmdOutput::success("6000"));
            common::script_metro_bind_ready(&mut mock);
            mock.expect_run("qaren-request-probe", CmdOutput::success(""));
            mock.expect_run("expo-platform", CmdOutput::success(""));
        }
        if index > 1 {
            mock.expect_run("expo-platform", CmdOutput::success(""));
        }
        if index == 2 {
            script_check_inventory(&mut mock);
            mock.expect_run("defaults write", CmdOutput::success(""));
        }
        if index == 3 {
            script_check_inventory(&mut mock);
            common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
            common::script_ios_launch(&mut mock);
        }
        common::script_ios_metro_cleanup(&mut mock);
        mock.cancel_after = Some((hint.into(), "received SIGTERM".into()));
        req.runs_root = repo.join(format!("runs-{index}"));

        let (receipt, events) = run_with_events(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{substage}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::RunCancelled, "{substage}");
        assert_eq!(failure.phase, "build");
        assert_eq!(receipt.outcomes["substage"], substage);
        let trail = stage_trail(&events);
        assert!(
            trail.contains(&format!("{substage} failed RUN_CANCELLED")),
            "{trail:?}"
        );
        assert!(!trail.iter().any(|s| s == "install_launch_ready passed"));
        let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
        assert_eq!(record.substage.as_deref(), Some(substage));
        assert_eq!(mock.remaining(), 0, "{substage}");
    }
}

#[test]
fn check_fails_fast_when_the_launched_ios_app_exits_and_names_the_missing_framework() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/First.xcworkspace");
    configure_workspace(&app, "ios/First.xcworkspace", "Debug");
    let files = common::IOS_NATIVE_FILES;
    let mut seed = MockRunner::new();
    script_preflight(&mut seed, &repo);
    seed.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_provision_build(&mut seed, "xcodebuild", files);
    script_drift_status(&mut seed);
    script_host_probe(&mut seed, UDID, hosts_absent());
    seed.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut seed);
    script_teardown(&mut seed);
    let mut req = request(&repo, &app, 30);
    req.runs_root = repo.join("runs-seed");
    assert_eq!(run(&mut seed, &req).result, ReceiptResult::Pass);

    let home = repo.join("home");
    let reports = home.join("Library/Logs/DiagnosticReports");
    std::fs::create_dir_all(&reports).unwrap();
    let body = serde_json::json!({
        "procPath": format!("/Users/someone/Library/Developer/CoreSimulator/Devices/{UDID}/data/Containers/Bundle/Application/X/testapp.app/testapp"),
        "captureTime": "2026-02-02 02:40:01.0000 +0000",
        "exception": {"type": "EXC_CRASH"},
        "termination": {"namespace": "DYLD", "indicator": "Library missing", "reasons": ["Library not loaded: @rpath/ReactNativeDependencies.framework/ReactNativeDependencies"]},
    });
    std::fs::write(
        reports.join("testapp.ips"),
        format!("{{\"bundleID\":\"com.rndevagent.testapp\"}}\n{body}"),
    )
    .unwrap();
    let mut mock = MockRunner::new();
    mock.environment
        .insert("HOME".into(), home.to_string_lossy().into_owned());
    script_preflight(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(files));
    common::script_xcode(&mut mock);
    common::script_ios_app_verification(&mut mock);
    common::script_ios_metro_spawn(&mut mock);
    script_check_inventory(&mut mock);
    mock.expect_run("simctl install", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    common::script_metro_bind_ready(&mut mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_check_inventory(&mut mock);
    common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
    common::script_ios_launch(&mut mock);
    for _ in 0..2 {
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("S"));
        mock.expect_run("lsof", CmdOutput::success("6001"));
        mock.expect_run("ps", CmdOutput::success("6000"));
        mock.expect_run("curl", CmdOutput::success("packager-status:running"));
        mock.expect_run("simctl get_app_container", CmdOutput::success("/c/app"));
        mock.expect_run(
            "simctl spawn",
            CmdOutput::success("-\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
        );
    }
    common::script_ios_metro_cleanup(&mut mock);
    req.runs_root = repo.join("runs-exit");

    let (receipt, events) = run_with_events(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::AppExitedAtLaunch);
    assert_eq!(receipt.outcomes["substage"], "ready_probes");
    assert!(failure
        .detail
        .to_string()
        .contains("missing library ReactNativeDependencies.framework"));
    let detail = failure.detail.to_string();
    assert!(
        detail.contains("cannot load ReactNativeDependencies.framework")
            && detail.contains("prebuilt React Native pods mixed with source pods")
            && detail.ends_with("then re-run"),
        "{detail}"
    );
    assert_eq!(
        failure.next_action.to_string(),
        format!("qaren cleanup {} --json", receipt.run_id)
    );
    assert!(stage_trail(&events).contains(&"ready_probes failed APP_EXITED_AT_LAUNCH".to_string()));
    assert_eq!(mock.remaining(), 0);
}

const DNS_ORDER_STEP: &str = "check whether the project sets Node's DNS result order (its Metro configuration, NODE_OPTIONS, or a pnpm node-options setting), then run again";

fn assert_ipv6_only_refusal(receipt: &qaren::receipt::Receipt) {
    let json = receipt.to_json();
    assert!(json.contains("\"METRO_BIND_IPV6_ONLY\""), "{json}");
    assert_eq!(receipt.result, ReceiptResult::Refused, "{json}");
    let failure = receipt.failure.as_ref().unwrap();
    assert!(
        failure
            .detail
            .to_string()
            .contains("Metro answered on [::1]:8791 and never on 127.0.0.1:8791"),
        "{json}"
    );
    let next = format!(
        "qaren cleanup {} --json; then {DNS_ORDER_STEP}",
        receipt.run_id
    );
    assert_eq!(failure.next_action.to_string(), next);
    assert_eq!(receipt.next_action, next);
    assert_eq!(
        receipt.metro_bind,
        Some(qaren::runrecord::MetroBind::V6Only)
    );
}

// The Metro group survives both signals, so its stop cannot be proven.
fn script_metro_stop_unresolved(mock: &mut MockRunner) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
}

// R4 and R12 on check: an [::1]-only Metro that the restart cannot stop is refused in the wait turn that sees it,
// with no second start; the record keeps it for the cleanup, whose command still comes first.
#[test]
fn check_refuses_an_ipv6_only_metro_with_cleanup_first_then_the_dns_order_step() {
    for unresolved in [false, true] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        common::script_ios_deps(&mut mock);
        script_candidate_until_metro_owned(&mut mock, &"b".repeat(40), UNTRACKED_PLAN);
        common::script_metro_bind_ipv6_only(&mut mock, 8791);
        script_metro_stop_unresolved(&mut mock);
        if unresolved {
            script_metro_stop_unresolved(&mut mock);
        } else {
            script_pr_teardown_resources(&mut mock, false);
        }

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_ipv6_only_refusal(&receipt);
        assert_eq!(mock.remaining(), 0, "unresolved={unresolved}");
        assert!(receipt
            .failure
            .as_ref()
            .unwrap()
            .detail
            .to_string()
            .ends_with("the first Metro could not be stopped"));
        assert_eq!(
            labels(&mock).iter().filter(|l| *l == "expo-start").count(),
            1
        );
        assert_eq!(
            receipt.cleanup["metro"] == "removed",
            !unresolved,
            "{:?}",
            receipt.cleanup
        );
        let record = RunRecord::load(&repo.join("runs"), &receipt.run_id).unwrap();
        assert_eq!(
            record.resources.metro.as_ref().map(|m| m.spawned.pid),
            unresolved.then_some(6000)
        );
        assert!(!labels(&mock)
            .iter()
            .any(|l| l == "metro-manifest" || l == "core-walk"));
    }
}

// R4 on pr: the same refusal and next step.
#[test]
fn pr_refuses_an_ipv6_only_metro_with_cleanup_first_then_the_dns_order_step() {
    let (repo, app) = app_repo();
    let wt = repo.join("runs").join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight(mock, &repo, &wt);
    common::script_ios_deps(mock);
    script_candidate_until_metro_owned(mock, PR_HEAD, "");
    common::script_metro_bind_ipv6_only(mock, 8791);
    script_metro_stop_unresolved(mock);
    script_pr_teardown_resources(mock, false);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &pr_request(&repo, &app));

    assert_ipv6_only_refusal(&receipt);
    assert_eq!(runner.inner.remaining(), 0);
}

// Metro answers on the second poll, so the scripted clock advances inside reuse readiness.
fn script_warm_launch_after_one_metro_retry(mock: &mut MockRunner) {
    common::script_ios_app_verification(mock);
    mock.expect_run(
        "pnpm config get node-options",
        CmdOutput::success("undefined\n"),
    );
    mock.expect_spawn(
        "expo start",
        qaren::exec::Spawned {
            pid: 6000,
            pgid: 6000,
        },
    );
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("node expo start"));
    script_check_inventory(mock);
    mock.expect_run("simctl install", CmdOutput::success(""));
    for responding in [false, true] {
        mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
        mock.expect_run("ps", CmdOutput::success("S"));
        mock.expect_run("lsof", CmdOutput::success("6001"));
        mock.expect_run("ps", CmdOutput::success("6000"));
        if responding {
            common::script_metro_bind_ready(mock);
        } else {
            common::script_metro_bind_not_ready(mock);
        }
    }
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_check_inventory(mock);
    common::script_devmenu_defaults(mock, CmdOutput::success(""));
    mock.expect_run(
        "simctl launch --terminate-running-process",
        CmdOutput::success(""),
    );
}

#[test]
fn android_check_waits_out_a_slow_first_app_process() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    // Twelve ticks span 55s without a PID, inside the first-PID grace.
    script_android_reuse_launch(&mut mock, 12);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    // G4: Android starts expo's default once and never restarts it.
    let starts: Vec<_> = mock
        .calls
        .iter()
        .filter(|c| c.label == "expo-start")
        .collect();
    assert_eq!(starts.len(), 1);
    assert!(!starts[0].args.iter().any(|a| a == "--localhost"));
    assert!(!starts[0]
        .env
        .iter()
        .any(|(k, _)| k == "REACT_NATIVE_PACKAGER_HOSTNAME"));
    assert!(!receipt.outcomes.contains_key("metro_bind_recovery"));
}

// Issue 1484: an Android run's own Android flow, through a passing walk, with this Metro.
fn android_check_with_metro(
    metro: AndroidMetro,
    listen_pin_applied: bool,
) -> (common::TempRepo, RunRequest, MockRunner, Receipt) {
    android_check_with_metro_and(metro, listen_pin_applied, |_, _| {})
}

fn android_check_with_metro_and(
    metro: AndroidMetro,
    listen_pin_applied: bool,
    setup: impl FnOnce(&RunRequest, &mut MockRunner),
) -> (common::TempRepo, RunRequest, MockRunner, Receipt) {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.listen_pin_applied = listen_pin_applied;
    setup(&req, &mut mock);
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_launch_metro(&mut mock, metro);
    script_android_walk_release(&mut mock, false);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    (repo, req, mock, receipt)
}

fn expo_start_call(mock: &MockRunner) -> qaren::exec::CmdSpec {
    let starts: Vec<_> = mock
        .calls
        .iter()
        .filter(|c| c.label == "expo-start")
        .cloned()
        .collect();
    assert_eq!(starts.len(), 1);
    starts[0].clone()
}

fn env_of<'a>(spec: &'a qaren::exec::CmdSpec, key: &str) -> Option<&'a str> {
    spec.env
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

fn exposure_sentence(receipt: &Receipt) -> Option<String> {
    let notice = receipt.outcomes.get("metro_bind_exposure").cloned();
    if let Some(notice) = &notice {
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(report.lines().any(|line| line == notice), "{report}");
    }
    notice
}

// Issue 1484, R8: the Android expo start carries the listen pin and IPv4-first options, and a
// listener read after Metro answered proves the loopback bind the receipt names.
#[test]
fn android_check_starts_metro_with_the_listen_pin_and_records_a_proven_loopback_listener() {
    let (_repo, req, mock, receipt) = android_check_with_metro(AndroidMetro::default(), false);

    let start = expo_start_call(&mock);
    let pin = RunRecord::run_dir(&req.runs_root, &receipt.run_id).join("metro-listen-pin.cjs");
    let options = format!("--dns-result-order=ipv4first --require \"{}\"", pin.display());
    assert_eq!(env_of(&start, "NODE_OPTIONS"), Some(options.as_str()));
    assert_eq!(start.args[0], format!("--config.node-options={options}"));
    assert!(pin.is_file());
    assert!(!start.args.iter().any(|a| a == "--localhost"));
    assert_eq!(env_of(&start, "REACT_NATIVE_PACKAGER_HOSTNAME"), None);
    assert!(receipt
        .to_json()
        .contains("\"metro_bind\": \"127.0.0.1\""));
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(record.metro_bind, Some(MetroBind::V4));
    assert_eq!(exposure_sentence(&receipt), None);
    assert!(!receipt.outcomes.contains_key("metro_bind_recovery"));
}

// Issue 1484, R9: a listener wider than loopback is named, with the cause the pin's marker shows.
#[test]
fn android_metro_listening_on_all_interfaces_is_named_with_whether_the_bind_took_effect() {
    for (applied, cause) in [
        (false, "QaReN's 127.0.0.1 bind did not take effect in the dev server."),
        (true, "the dev server opened a listener that QaReN's 127.0.0.1 bind did not cover."),
    ] {
        let metro = AndroidMetro {
            listeners: vec![common::listening(&[(6001, "*:8791")])],
            ..AndroidMetro::default()
        };
        let (_repo, req, _mock, receipt) = android_check_with_metro(metro, applied);

        assert!(receipt
            .to_json()
            .contains("\"metro_bind\": \"127.0.0.1 on all interfaces\""));
        let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
        assert_eq!(record.metro_bind, Some(MetroBind::V4Wide));
        assert_eq!(
            exposure_sentence(&receipt).as_deref(),
            Some(format!("Metro listened on all network interfaces during this run and has been stopped; {cause}").as_str())
        );
    }
}

// Issue 1484, R11: a listener read that fails twice is never reported as loopback, and the run goes on.
#[test]
fn android_metro_whose_listeners_cannot_be_read_is_recorded_as_unread() {
    let metro = AndroidMetro {
        listeners: vec![CmdOutput::failed(1, ""), CmdOutput::failed(1, "")],
        ..AndroidMetro::default()
    };
    let (_repo, req, mock, receipt) = android_check_with_metro(metro, false);

    assert!(receipt
        .to_json()
        .contains("\"metro_bind\": \"127.0.0.1, listeners unread\""));
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(record.metro_bind, Some(MetroBind::V4Unread));
    assert_eq!(exposure_sentence(&receipt), None);
    // Between Metro's answer and the request probe that follows readiness.
    let answer = mock
        .calls
        .iter()
        .position(|c| c.rendered().contains("/status"))
        .unwrap();
    let probe = mock
        .calls
        .iter()
        .position(|c| c.rendered().contains("qaren-request-probe"))
        .unwrap();
    let reads: Vec<_> = mock.calls[answer + 1..probe]
        .iter()
        .map(|c| c.rendered())
        .collect();
    assert_eq!(
        reads,
        ["lsof -nP -iTCP:8791 -sTCP:LISTEN", "lsof -nP -iTCP:8791 -sTCP:LISTEN"]
    );
}

// Review of issue 1484: listener reads that each run to their 15 second limit come after Metro
// answered, so the launch that follows keeps its whole budget. With 30 seconds, 31 spent here would
// leave none for the manifest warm-up.
#[test]
fn android_metro_listener_reads_that_time_out_do_not_spend_the_launch_budget() {
    let timed_out = CmdOutput {
        timed_out: true,
        exit_code: None,
        duration_ms: 15_000,
        ..CmdOutput::default()
    };
    // A 30 second budget leaves this run no time for the dev-button write.
    let metro = AndroidMetro {
        listeners: vec![timed_out.clone(), timed_out],
        dev_button: |_| {},
        ..AndroidMetro::default()
    };
    let (_repo, req, mock, receipt) = android_check_with_metro_and(metro, false, |req, mock| {
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(
            &req.config_path,
            format!("{config}\ndeadlines:\n  build_seconds: 30\n"),
        )
        .unwrap();
        mock.advance_on = Some((common::LISTEN_READ.into(), 15_000));
    });

    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(record.metro_bind, Some(MetroBind::V4Unread));
    assert!(mock
        .calls
        .iter()
        .any(|c| c.rendered().contains("qaren-request-probe")));
}

// Review of issue 1484: another process's listener on a LAN address beside the run's own
// 127.0.0.1 listener still lets the run prove its Metro, keeps the receipt value, and names the
// port's exposure without blaming Metro's bind.
#[test]
fn android_metro_beside_another_process_listening_on_a_lan_address_is_named_wider() {
    let rows = common::listening(&[(6001, "127.0.0.1:8791"), (7001, "192.168.0.2:8791")]);
    let metro = AndroidMetro {
        owner: vec![
            ("lsof", CmdOutput::success("6001\n7001\n")),
            (common::LISTEN_READ, rows.clone()),
            ("pgid= -p 6001", CmdOutput::success("6000")),
        ],
        listeners: vec![rows],
        wider_owner: vec![("pgid= -p 7001", CmdOutput::success("7000"))],
        ..AndroidMetro::default()
    };
    let (_repo, req, _mock, receipt) = android_check_with_metro(metro, true);

    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(record.metro_bind, Some(MetroBind::V4Wide));
    assert_eq!(
        exposure_sentence(&receipt).as_deref(),
        Some("QaReN's Metro port was open beyond loopback during this run through another process's listener.")
    );
}

// Issue 1484, R14: Android keeps the project's effective pnpm options, and falls back to the
// inherited NODE_OPTIONS as iOS does when the read fails.
#[test]
fn android_metro_start_appends_to_the_effective_or_inherited_node_options() {
    let metro = AndroidMetro {
        options: CmdOutput::success("\"--max-old-space-size=4096\"\n"),
        ..AndroidMetro::default()
    };
    let (_repo, _req, mock, receipt) = android_check_with_metro(metro, false);
    let start = expo_start_call(&mock);
    assert!(env_of(&start, "NODE_OPTIONS")
        .unwrap()
        .starts_with("--max-old-space-size=4096 --dns-result-order=ipv4first --require "));
    assert!(!receipt.outcomes.contains_key("pnpm_node_options"));

    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    mock.inner
        .environment
        .insert("NODE_OPTIONS".into(), "--inspect=0".into());
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_launch_metro(
        &mut mock,
        AndroidMetro {
            options: CmdOutput::failed(1, ""),
            ..AndroidMetro::default()
        },
    );
    script_android_walk_release(&mut mock, false);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let start = expo_start_call(&mock);
    assert!(env_of(&start, "NODE_OPTIONS")
        .unwrap()
        .starts_with("--inspect=0 --dns-result-order=ipv4first --require "));
    assert!(receipt.outcomes.contains_key("pnpm_node_options"));
}

#[test]
fn android_phone_failed_readiness_repeat_cleanup_is_clean_and_silent() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE_ARM64);
    script_android_launch(&mut mock, 13);
    script_metro_teardown(&mut mock, PHONE, None);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::AppExitedAtLaunch
    );
    assert_eq!(receipt.cleanup["adb_reverse"], "removed");
    assert_eq!(receipt.cleanup["usb_device_claim"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let saved = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(saved.phase, Phase::Failed);
    assert_eq!(
        saved.failure.as_ref().unwrap().code,
        FailureCode::AppExitedAtLaunch
    );
    assert!(saved.resources.lease.is_none());
    assert!(matches!(
        saved.state(),
        qaren::runrecord::RunState::Ended {
            cleanup: qaren::runrecord::Cleanup::Owed,
            ..
        }
    ));
    let mut again = MockRunner::new();
    again.expect_run(
        &format!("ps -p {} -o lstart=", saved.prepare.as_ref().unwrap().pid),
        CmdOutput::success(""),
    );

    let repeated = qaren::commands::cleanup::cleanup(&mut again, &req.runs_root, &receipt.run_id);

    assert_eq!(
        repeated.result,
        ReceiptResult::Cleaned,
        "{:?}",
        repeated.cleanup
    );
    assert!(repeated.failure.is_none(), "{:?}", repeated.failure);
    assert!(adb_calls(&again).is_empty(), "{:?}", adb_calls(&again));
    assert_eq!(again.remaining(), 0);
}

#[test]
fn android_phone_pr_cleanup_keeps_device_proof_when_worktree_removal_fails() {
    for external_release in [false, true] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.pr = pr_request(&repo, &app).pr;
        let wt = req.runs_root.join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: android_mock(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_android_pr_preflight(mock, &repo, &wt, 30, true);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
        script_android_finite_build(mock, PREBUILD, 5000, 0);
        script_android_gradle_build(mock, GRADLE_ARM64);
        script_android_launch(mock, 13);
        script_metro_teardown(mock, PHONE, None);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        common::script_reverse_removal(mock, CmdOutput::success(""));
        mock.expect_run(
            "reverse --list",
            CmdOutput::success(if external_release {
                "host-19 tcp:8791 tcp:8791\n"
            } else {
                ""
            }),
        );
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::failed(1, "busy"));

        let receipt = run(&mut runner, &req);

        assert_eq!(
            receipt.result,
            ReceiptResult::Failed,
            "{:?}",
            receipt.failure
        );
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::AppExitedAtLaunch
        );
        assert_eq!(runner.inner.remaining(), 0);
        let saved = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
        assert_eq!(saved.resources.android_cleanup_complete, !external_release);
        assert_eq!(saved.resources.lease.is_some(), external_release);
        assert!(saved.resources.pr_worktree.is_some());
        assert!(matches!(
            saved.state(),
            qaren::runrecord::RunState::Ended {
                cleanup: qaren::runrecord::Cleanup::Owed,
                ..
            }
        ));

        if external_release {
            runner.inner.expect_run("lstart=", CmdOutput::success(""));
            runner.inner.expect_run("lstart=", CmdOutput::success(""));
            runner
                .inner
                .expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
            common::script_reverse_removed(&mut runner.inner);
            runner.inner.expect_run("du -sk", CmdOutput::success("4\n"));
            runner
                .inner
                .expect_run("worktree remove --force", CmdOutput::failed(1, "busy"));
            let partial =
                qaren::commands::cleanup::cleanup(&mut runner, &req.runs_root, &receipt.run_id);
            assert_eq!(
                partial.result,
                ReceiptResult::Failed,
                "{:?}",
                partial.cleanup
            );
            assert_eq!(partial.cleanup["device_lease"], "removed");
            let saved = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
            assert!(saved.resources.android_cleanup_complete);
            assert!(saved.resources.lease.is_none());
            assert!(matches!(
                saved.state(),
                qaren::runrecord::RunState::Ended {
                    cleanup: qaren::runrecord::Cleanup::Owed,
                    ..
                }
            ));
            assert_eq!(runner.inner.remaining(), 0);
        }
        let before = adb_calls(&runner.inner).len();
        runner.inner.expect_run("lstart=", CmdOutput::success(""));
        runner.inner.expect_run("lstart=", CmdOutput::success(""));
        runner.inner.expect_run("du -sk", CmdOutput::success("4\n"));
        runner
            .inner
            .expect_run("worktree remove --force", CmdOutput::success(""));

        let repeated =
            qaren::commands::cleanup::cleanup(&mut runner, &req.runs_root, &receipt.run_id);

        assert_eq!(
            repeated.result,
            ReceiptResult::Cleaned,
            "{:?}",
            repeated.cleanup
        );
        assert!(repeated.failure.is_none());
        assert_eq!(adb_calls(&runner.inner).len(), before);
        assert!(!wt.exists());
        assert_eq!(runner.inner.remaining(), 0);
    }
}

#[test]
fn android_check_fails_when_the_launched_app_never_shows_a_process() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_launch(&mut mock, 13);
    script_metro_teardown(&mut mock, EMULATOR, None);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::AppExitedAtLaunch);
    let detail = failure.detail.to_string();
    assert!(
        detail.contains("was not running 60s after") && detail.contains("adb logcat"),
        "{detail}"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_teardown_releases_before_the_lease() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    // The walk's runner is still up at teardown.
    script_android_reuse_walk_release(&mut mock, true);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    // Both legs ran under the run's own lease, and only then was the lease released.
    assert_eq!(receipt.cleanup["adb_reverse"], "removed");
    assert_eq!(receipt.cleanup["android_runner"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    for leg in ["adb_server", "adb_connection", "app_install"] {
        assert!(!receipt.cleanup.contains_key(leg), "{leg}");
    }
    assert_eq!(mock.remaining(), 0);
    let adb = adb_calls(&mock);
    assert!(adb.last().unwrap().contains("activity processes"));
    assert!(!adb
        .iter()
        .any(|c| c.contains("uninstall") || c.contains("kill-server")));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.resources.lease.is_none());
}

// A starved emulator: the absence read times out, the device still answers, and the check's
// own teardown proves the runner gone on the retry and releases the lease in the same run.
#[test]
fn android_teardown_retries_a_slow_runner_read_and_releases_the_lease() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk(&mut mock);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run(
        "activity processes",
        CmdOutput {
            timed_out: true,
            duration_ms: 20_051,
            ..Default::default()
        },
    );
    mock.expect_run(
        "shell true",
        CmdOutput {
            duration_ms: 11_482,
            ..CmdOutput::success("")
        },
    );
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.cleanup["android_runner"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let retry = mock.calls.last().unwrap();
    assert_eq!(
        (retry.label.as_str(), retry.timeout_seconds),
        ("adb-dumpsys-runner-processes", 40)
    );
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(record.resources.lease.is_none());
    assert_ne!(record.phase, Phase::Walking);
}

fn android_reuse_install_fixture() -> (RunRequest, MockRunner, common::TempRepo) {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    (req, mock, repo)
}

fn android_install_recovery_fixture() -> (RunRequest, MockRunner, common::TempRepo) {
    let (req, mut mock, repo) = android_reuse_install_fixture();
    script_android_app_not_installed(&mut mock);
    (req, mock, repo)
}

const INSTALLED_APP_PATH: &str = "/data/app/~~Ab3dEf==/com.rndevagent.testapp-Zy9xWv==/base.apk";
const CACHED_APK_HASH: &str = "e31b11fd2672218829d7c43c28bb255773e8c8f91f37e95ecb90e9bbd7748c55";
const REUSE_PATH_COMMAND: &str = "shell pm path com.rndevagent.testapp";
const REUSE_USER_COMMAND: &str = "shell am get-current-user";
const REUSE_STOP_COMMAND: &str = "shell am force-stop com.rndevagent.testapp";
const REUSE_PID_COMMAND: &str = "shell pidof com.rndevagent.testapp";

fn installed_app_path() -> CmdOutput {
    CmdOutput::success(&format!("package:{INSTALLED_APP_PATH}\n"))
}

fn installed_app_hash(hash: &str) -> CmdOutput {
    CmdOutput::success(&format!("{hash}  {INSTALLED_APP_PATH}\n"))
}

fn script_installed_app_hash(mock: &mut MockRunner, hash: &str) {
    mock.expect_run(REUSE_PATH_COMMAND, installed_app_path());
    mock.expect_run(
        &format!("shell sha256sum {INSTALLED_APP_PATH}"),
        installed_app_hash(hash),
    );
}

fn script_android_install_fallback(mock: &mut MockRunner) {
    script_android_install_launch(mock, 0);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
    script_android_walk_release(mock, false);
}

// CLI README, Android cache hits: byte identity only skips installation if the next launch starts from a stopped app.
#[test]
fn android_install_reuse_skips_identical_apk_and_launches() {
    let (req, mut mock, _repo) = android_reuse_install_fixture();
    script_installed_app_hash(&mut mock, CACHED_APK_HASH);
    mock.expect_run(REUSE_USER_COMMAND, CmdOutput::success("0\n"));
    mock.expect_run(REUSE_STOP_COMMAND, CmdOutput::success(""));
    mock.expect_run(REUSE_PID_COMMAND, CmdOutput::failed(1, ""));
    script_android_after_install(
        &mut mock,
        0,
        Some(CmdOutput::success("")),
        script_android_dev_button_hidden,
    );
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["install_reuse"], "sha256-match");
    assert_eq!(receipt.outcomes["install_reuse_check_ms"], "0");
    assert!(!mock.calls.iter().any(|c| c.label == "adb-install"));
    assert_subsequence(
        &labels(&mock),
        &[
            "adb-install-reuse-path",
            "adb-sha256sum",
            "adb-devmenu-user",
            "adb-force-stop",
            "adb-devmenu-pidof",
            "adb-reverse",
            "adb-am-start",
        ],
    );
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    let install = record.resources.app_install.unwrap();
    assert_eq!(install.via, "installed-identical");
    assert_eq!(install.serial, EMULATOR);
    assert_eq!(install.artifact.sha256, CACHED_APK_HASH);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

// CLI README, Android cache hits: a different digest installs without stopping the app in the reuse check.
#[test]
fn android_install_reuse_installs_a_different_apk() {
    let (req, mut mock, _repo) = android_reuse_install_fixture();
    script_installed_app_hash(
        &mut mock,
        "d1f9bc368876b2b3128ea8502bdb04b114dfbdd54661999dce17ef6582e50b50",
    );
    script_android_install_fallback(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["install_reuse"], "no (sha256-differs)");
    assert_eq!(receipt.outcomes["install_reuse_check_ms"], "0");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "adb-install")
            .count(),
        1
    );
    assert!(!mock.calls.iter().any(|c| c.label == "adb-force-stop"));
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(record.resources.app_install.unwrap().via, "adb-install");
    assert_eq!(mock.remaining(), 0);
}

// CLI README, Android cache hits: every inconclusive read falls back without exposing the device output.
#[test]
fn android_install_reuse_falls_back_when_unproven() {
    let path = || (REUSE_PATH_COMMAND, installed_app_path());
    let hash = || ("shell sha256sum", installed_app_hash(CACHED_APK_HASH));
    let user = || (REUSE_USER_COMMAND, CmdOutput::success("0\n"));
    let stop = || (REUSE_STOP_COMMAND, CmdOutput::success(""));
    let rows = [
        ("no (not-installed)", vec![(REUSE_PATH_COMMAND, CmdOutput::failed(1, ""))]),
        ("no (multiple-apks)", vec![(REUSE_PATH_COMMAND, CmdOutput::success(&format!("package:{INSTALLED_APP_PATH}\npackage:/data/app/~~Ab3dEf==/com.rndevagent.testapp-Zy9xWv==/split_config.en.apk\n")))]),
        ("no (unreadable: sha256sum)", vec![path(), (hash().0, CmdOutput::failed(1, "sha256sum: Permission denied\n"))]),
        ("no (unreadable: sha256sum)", vec![path(), (hash().0, CmdOutput::success(&hash().1.stdout.repeat(2)))]),
        ("no (user)", vec![path(), hash(), (REUSE_USER_COMMAND, CmdOutput::success("10\n"))]),
        ("no (unreadable: am get-current-user)", vec![path(), hash(), (REUSE_USER_COMMAND, CmdOutput::success("Current user: 0\n"))]),
        ("no (unreadable: am force-stop)", vec![path(), hash(), user(), (REUSE_STOP_COMMAND, CmdOutput::failed(1, "error: device offline\n"))]),
        ("no (app-running)", vec![path(), hash(), user(), stop(), (REUSE_PID_COMMAND, CmdOutput::success("4242\n"))]),
        ("no (unreadable: pidof)", vec![path(), hash(), user(), stop(), (REUSE_PID_COMMAND, CmdOutput::failed(1, "error: device offline\n"))]),
    ];
    for (reason, answers) in rows {
        let (req, mut mock, _repo) = android_reuse_install_fixture();
        let path_admitted = answers.len() > 1;
        for (command, output) in answers {
            mock.expect_run(command, output);
        }
        script_android_install_fallback(&mut mock);

        let receipt = run(&mut mock, &req);

        assert_eq!(
            receipt.result,
            ReceiptResult::Pass,
            "{reason}: {:?}",
            receipt.failure
        );
        assert_eq!(receipt.outcomes["install_reuse"], reason);
        assert_eq!(receipt.outcomes["install_reuse_check_ms"], "0");
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "adb-install")
                .count(),
            1,
            "{reason}"
        );
        if !path_admitted {
            assert!(
                !mock.calls.iter().any(|c| c.label == "adb-sha256sum"),
                "{reason}"
            );
        }
        assert_eq!(mock.remaining(), 0, "{reason}");
    }
}

// CLI README, Android cache hits: a shared budget bounds the optional probe without changing the install timeout.
#[test]
fn android_install_reuse_leaves_a_subsecond_budget_to_the_install() {
    let (req, mut mock, _repo) = android_reuse_install_fixture();
    script_installed_app_hash(&mut mock, CACHED_APK_HASH);
    mock.advance_on = Some(("shell sha256sum".into(), 19_500));
    script_android_install_fallback(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["install_reuse"], "no (budget)");
    assert_eq!(receipt.outcomes["install_reuse_check_ms"], "19500");
    let install = mock
        .calls
        .iter()
        .position(|c| c.label == "adb-install")
        .unwrap();
    assert_eq!(mock.calls[install].timeout_seconds, 300);
    let hash_read = mock.calls[..install]
        .iter()
        .find(|c| c.label == "adb-sha256sum")
        .unwrap();
    assert_eq!(hash_read.timeout_seconds, 20);
    assert!(!mock.calls[..install]
        .iter()
        .any(|c| c.label == "adb-devmenu-user"));
    assert_eq!(mock.remaining(), 0);
}

// CLI README, Android cache hits: a timed-out pm path probe is not an install failure.
#[test]
fn android_install_reuse_installs_after_path_probe_times_out() {
    let (req, mut mock, _repo) = android_reuse_install_fixture();
    mock.timeouts
        .push_back(("adb-install-reuse-path".into(), 10_000));
    script_android_install_fallback(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(
        receipt.outcomes.get("install_reuse").map(String::as_str),
        Some("no (unreadable: pm path)")
    );
    assert_eq!(receipt.outcomes["install_reuse_check_ms"], "10000");
    let probe = mock
        .calls
        .iter()
        .find(|c| c.label == "adb-install-reuse-path")
        .unwrap();
    assert_eq!(probe.timeout_seconds, 10);
    assert!(mock.calls.iter().any(|c| c.label == "adb-install"));
    assert_eq!(mock.remaining(), 0);
}

// CLI README, Android cache hits: cancellation is the only reuse-check outcome that stops installation.
#[test]
fn android_install_reuse_cancellation_releases_the_lease_without_installing() {
    let (req, mut mock, _repo) = android_reuse_install_fixture();
    mock.expect_run(REUSE_PATH_COMMAND, installed_app_path());
    mock.cancel_after = Some((REUSE_PATH_COMMAND.into(), "received SIGTERM".into()));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.label == "adb-install" || c.label == "adb-sha256sum"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert!(record.resources.lease.is_none());
    assert!(record.resources.app_install.is_none());
    assert!(record.resources.adb_reverse_port.is_none());
    assert_eq!(mock.remaining(), 0);
}

fn script_package_manager_recovery(mock: &mut MockRunner) {
    for _ in 0..3 {
        mock.expect_run(
            "shell pm path android",
            CmdOutput::success("package:/system/framework/framework-res.apk\n"),
        );
    }
}

fn assert_android_install_recovery_success(first: CmdOutput) {
    let (req, mut mock, _repo) = android_install_recovery_fixture();
    mock.expect_run("install -r -d", first);
    script_package_manager_recovery(&mut mock);
    // The lock is read again before the retry; the launch does not read it a third time.
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_install_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["install_attempts"], "2");
    assert_eq!(receipt.outcomes["install_recovery_wait_ms"], "10000");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "adb-install")
            .count(),
        2
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_install_recovery_i1_continues_after_transport_failure() {
    assert_android_install_recovery_success(CmdOutput::failed(1, "transport sentinel"));
}

#[test]
fn android_install_recovery_i7_replaces_an_install_whose_acknowledgement_was_lost() {
    assert_android_install_recovery_success(CmdOutput::success("Performing Streamed Install\n"));
}

// The device stopped answering between the attempts and may have restarted: its lock is read again.
#[test]
fn android_install_recovery_reads_the_lock_again_before_the_retry() {
    let asleep = POWER.replace("mWakefulness=Awake", "mWakefulness=Asleep");
    let showing = WINDOW_POLICY.replace("      showing=false", "      showing=true");
    // false: woken, the retry goes on. true: the keyguard stays, refused before the second install.
    for still_locked in [false, true] {
        let (req, mut mock, _repo) = android_install_recovery_fixture();
        mock.expect_run("install -r -d", CmdOutput::failed(1, "transport failure"));
        script_package_manager_recovery(&mut mock);
        if still_locked {
            script_lock_read(&mut mock, &asleep, &showing);
            mock.expect_run("input keyevent KEYCODE_WAKEUP", CmdOutput::success(""));
            mock.expect_run("wm dismiss-keyguard", CmdOutput::success(""));
            script_refusing_lock_reads(&mut mock, POWER, &showing);
        } else {
            script_lock_read(&mut mock, &asleep, WINDOW_POLICY);
            mock.expect_run("input keyevent KEYCODE_WAKEUP", CmdOutput::success(""));
            script_lock_read(&mut mock, POWER, WINDOW_POLICY);
            script_android_install_launch(&mut mock, 0);
            script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
            script_android_walk_release(&mut mock, false);
        }

        let receipt = run(&mut mock, &req);

        assert_eq!(mock.remaining(), 0, "{still_locked}");
        let calls: Vec<String> = mock.calls.iter().map(|c| c.rendered()).collect();
        let last_probe = calls
            .iter()
            .rposition(|c| c.contains("shell pm path android"))
            .unwrap();
        let wake = calls
            .iter()
            .position(|c| c.contains("KEYCODE_WAKEUP"))
            .unwrap();
        let installs: Vec<usize> = (0..calls.len())
            .filter(|i| calls[*i].contains("install -r -d"))
            .collect();
        assert!(last_probe < wake, "{still_locked}: {calls:?}");
        if still_locked {
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.code, FailureCode::DeviceUnavailable);
            assert_eq!(failure.subreason.as_deref(), Some("device-locked"));
            assert_eq!(installs.len(), 1, "{calls:?}");
        } else {
            assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
            assert_eq!(receipt.outcomes["install_attempts"], "2");
            assert_eq!(installs.len(), 2, "{calls:?}");
            assert!(wake < installs[1], "{calls:?}");
        }
    }
}

#[test]
fn android_install_recovery_i2_and_i3_package_manager_verdicts_are_terminal() {
    for output in [
        CmdOutput {
            exit_code: Some(1),
            stdout: "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE] private sentinel".into(),
            ..Default::default()
        },
        CmdOutput::failed(
            1,
            "Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES] private sentinel",
        ),
    ] {
        let (req, mut mock, _repo) = android_install_recovery_fixture();
        mock.expect_run("install -r -d", output);
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
        assert!(failure.detail.contains("(install-failed):"));
        assert!(!failure.detail.contains("sentinel"));
        assert!(!mock.calls.iter().any(|c| c.label == "adb-pm-path"));
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "adb-install")
                .count(),
            1
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn android_install_recovery_i4_cuts_a_blocked_probe_at_the_wait_deadline() {
    let (req, mut mock, _repo) = android_install_recovery_fixture();
    mock.expect_run("install -r -d", CmdOutput::failed(1, "transport sentinel"));
    // The scripted runner holds each probe until its timeout. The last probe must
    // be cut after 5s, rather than running its normal 30s past the 180s deadline.
    mock.timeouts = [30_000, 30_000, 30_000, 30_000, 30_000, 5_000]
        .map(|ms| ("adb-pm-path".into(), ms))
        .into();
    // A rebooting device can be listed offline for minutes: only one that is not listed is gone.
    for _ in 0..5 {
        mock.expect_run("adb devices", CmdOutput::success(EMULATOR_OFFLINE));
    }
    let before = mock.now_epoch_ms();
    let receipt = run(&mut mock, &req);
    assert_eq!(mock.now_epoch_ms() - before, 180_000);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(failure.detail.contains("(install-failed): the first install failed; the device's package manager did not answer for 180 s; no second install was tried"), "{failure:?}");
    assert!(!failure.detail.contains("sentinel"));
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "adb-install")
            .count(),
        1
    );
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "adb-pm-path")
            .map(|c| c.timeout_seconds)
            .collect::<Vec<_>>(),
        [30, 30, 30, 30, 30, 5]
    );
    assert!(mock.timeouts.is_empty());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_install_recovery_i5_second_failure_names_both_attempts() {
    for timed_out in [false, true] {
        let (req, mut mock, _repo) = android_install_recovery_fixture();
        mock.expect_run("install -r -d", CmdOutput::failed(1, "first sentinel"));
        script_package_manager_recovery(&mut mock);
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        mock.expect_run(
            "install -r -d",
            CmdOutput {
                timed_out,
                ..CmdOutput::failed(1, "second sentinel")
            },
        );
        mock.expect_run("adb devices", CmdOutput::success(ONE_EMULATOR));
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
        let cause = if timed_out {
            "install-timeout"
        } else {
            "install-failed"
        };
        assert!(failure.detail.contains(&format!("({cause}): the install failed twice; the package manager answered between the attempts")), "{failure:?}");
        assert!(!failure.detail.contains("sentinel"));
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "adb-install")
                .count(),
            2
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn android_install_recovery_i6_cancellation_during_a_probe_ends_the_run() {
    let (req, mut mock, _repo) = android_install_recovery_fixture();
    mock.expect_run("install -r -d", CmdOutput::failed(1, "transport sentinel"));
    mock.timeouts = [("adb-pm-path".into(), 30_000)].into();
    mock.cancel_after = Some(("shell pm path android".into(), "received SIGTERM".into()));
    let before = mock.now_epoch_ms();
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert_eq!(mock.now_epoch_ms() - before, 30_000);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "adb-install")
            .count(),
        1
    );
    assert!(mock.timeouts.is_empty());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_install_recovery_requires_three_consecutive_successful_package_lines() {
    let (req, mut mock, _repo) = android_install_recovery_fixture();
    mock.expect_run("install -r -d", CmdOutput::failed(1, "transport failure"));
    for output in [
        CmdOutput::success("package:/system/framework/framework-res.apk\n"),
        CmdOutput::success("package:/system/framework/framework-res.apk\n"),
        CmdOutput::failed(1, "package:/system/framework/framework-res.apk\n"),
        CmdOutput::success("package:/system/framework/framework-res.apk\n"),
        CmdOutput::success("no package line\n"),
    ] {
        let answered = output.ok() && output.stdout.starts_with("package:");
        mock.expect_run("shell pm path android", output);
        if !answered {
            mock.expect_run("adb devices", CmdOutput::success(ONE_EMULATOR));
        }
    }
    script_package_manager_recovery(&mut mock);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_install_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["install_recovery_wait_ms"], "35000");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_install_recovery_caps_or_skips_the_retry_at_the_entry_window() {
    for first_ms in [16_000, 21_000] {
        let (req, mut mock, _repo) = android_install_recovery_fixture();
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(
            &req.config_path,
            format!("{config}\ndeadlines:\n  build_seconds: 30\n"),
        )
        .unwrap();
        mock.advance_on = Some(("install -r -d".into(), first_ms));
        mock.expect_run("install -r -d", CmdOutput::failed(1, "first failure"));
        script_package_manager_recovery(&mut mock);
        // The lock read comes before the budget check, so the branch without a retry takes it too.
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        if first_ms == 16_000 {
            mock.expect_run("install -r -d", CmdOutput::failed(1, "second failure"));
            mock.expect_run("adb devices", CmdOutput::success(ONE_EMULATOR));
        }
        let receipt = run(&mut mock, &req);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::ArtifactInstallFailed
        );
        let installs: Vec<_> = mock
            .calls
            .iter()
            .filter(|c| c.label == "adb-install")
            .collect();
        assert_eq!(installs[0].timeout_seconds, 300);
        if first_ms == 16_000 {
            assert_eq!(installs.len(), 2);
            assert_eq!(installs[1].timeout_seconds, 4);
        } else {
            assert_eq!(installs.len(), 1);
            assert!(receipt
                .failure
                .unwrap()
                .detail
                .contains("no second install was tried"));
        }
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn android_install_recovery_does_not_probe_after_cancellation_at_the_first_install() {
    let (req, mut mock, _repo) = android_install_recovery_fixture();
    mock.expect_run("install -r -d", CmdOutput::failed(1, "transport failure"));
    mock.cancel_after = Some(("install -r -d".into(), "received SIGTERM".into()));
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert!(!mock.calls.iter().any(|c| c.label == "adb-pm-path"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_install_recovery_records_success_before_cancellation() {
    let (req, mut mock, _repo) = android_install_recovery_fixture();
    mock.expect_run("install -r -d", CmdOutput::failed(1, "transport failure"));
    script_package_manager_recovery(&mut mock);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    mock.expect_run("install -r -d", CmdOutput::success("Success\n"));
    mock.advance_on = Some(("install -r -d".into(), 1));
    mock.cancel_at_ms = Some((mock.now_epoch_ms() + 10_002, "received SIGTERM".into()));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert_eq!(receipt.outcomes["install_attempts"], "2");
    assert_eq!(receipt.outcomes["install_recovery_wait_ms"], "10000");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "adb-install")
            .count(),
        2
    );
    assert!(!adb_calls(&mock).iter().any(|c| c.contains("reverse")));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    let install = record.resources.app_install.as_ref().unwrap();
    assert_eq!(install.app_id, record.candidate.app_id);
    assert_eq!(install.serial, EMULATOR);
    assert_eq!(install.via, "adb-install");
    let artifact = record.build.as_ref().unwrap().artifact.as_ref().unwrap();
    assert_eq!(install.artifact.sha256, artifact.sha256);
    assert_eq!(record.resources.adb_reverse_port, None);
    assert!(record.resources.lease.is_none());
}

#[test]
fn android_check_install_failure_and_timeout_keep_verified_apk_and_release_only_the_lease() {
    for (label, installed) in [
        (
            "install-failed",
            CmdOutput::failed(
                1,
                "adb: failed to install app-debug.apk: Write failed: Broken pipe",
            ),
        ),
        (
            "install-timeout",
            CmdOutput {
                timed_out: true,
                duration_ms: 300_000,
                ..Default::default()
            },
        ),
    ] {
        let (repo, app) = app_repo();
        let apk = seed_cached_apk(&repo, &app);
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_app_not_installed(&mut mock);
        mock.expect_run("install -r -d", installed.clone());
        script_package_manager_recovery(&mut mock);
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        mock.expect_run("install -r -d", installed);
        mock.expect_run("adb devices", CmdOutput::success(ONE_EMULATOR));

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Failed, "{label}");
        let failure = receipt.failure.as_ref().expect("install must fail");
        assert_eq!(failure.code, FailureCode::ArtifactInstallFailed, "{label}");
        assert!(
            failure.detail.contains(&format!("({label}):")),
            "{label}: {}",
            failure.detail
        );
        assert!(
            failure
                .next_action
                .contains("the build is stored and the next run reuses it"),
            "{label}: {}",
            failure.next_action
        );
        assert!(
            failure
                .next_action
                .contains("inspect the target device, package service, and transport state"),
            "{label}: {}",
            failure.next_action
        );
        for forbidden in ["delete", "rebuild", "re-run"] {
            assert!(
                !failure.next_action.contains(forbidden),
                "{label}: {forbidden} in {}",
                failure.next_action
            );
        }
        assert!(apk.is_file(), "{label}");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{label}");
        for leg in [
            "adb_reverse",
            "android_runner",
            "app_install",
            "adb_server",
            "adb_connection",
        ] {
            assert!(!receipt.cleanup.contains_key(leg), "{label}: {leg}");
        }
        assert!(
            !adb_calls(&mock).iter().any(|c| c.contains("reverse")
                || c.contains("uninstall")
                || c.contains("kill-server")
                || c.contains("force-stop")),
            "{label}"
        );
        assert_eq!(mock.remaining(), 0, "{label}");
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert!(record.resources.app_install.is_none(), "{label}");
        assert_eq!(record.resources.adb_reverse_port, None, "{label}");
        assert!(record.resources.lease.is_none(), "{label}");
    }
}

#[test]
fn android_check_install_over_another_signer_names_fresh_install_and_its_cost() {
    let incompatible = CmdOutput::failed(
        1,
        "adb: failed to install app-debug.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.rndevagent.testapp signatures do not match newer version; ignoring!]",
    );
    // The other signer answers the first install, or the retry after a lost transport.
    for retried in [false, true] {
        let (req, mut mock, _repo) = android_install_recovery_fixture();
        if retried {
            mock.expect_run("install -r -d", CmdOutput::failed(1, "transport failure"));
            script_package_manager_recovery(&mut mock);
            script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        }
        mock.expect_run("install -r -d", incompatible.clone());

        let receipt = run(&mut mock, &req);

        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::ArtifactInstallFailed, "{retried}");
        assert_eq!(
            failure.next_action.to_string(),
            "the device already has com.rndevagent.testapp from another signer; re-run with --fresh-install to replace it (this deletes that app's data on the device)",
            "{retried}"
        );
        assert!(adb_calls(&mock).iter().all(|c| !c.contains("uninstall")));
        assert_eq!(mock.remaining(), 0, "{retried}");
    }
}

#[test]
fn android_check_refuses_a_metro_port_already_reversed_on_the_emulator() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(&mut mock);
    mock.expect_run(
        "install -r -d",
        CmdOutput::success("Performing Streamed Install\nSuccess\n"),
    );
    mock.expect_run(
        "reverse --no-rebind tcp:8791 tcp:8791",
        CmdOutput::failed(1, "adb: error: cannot rebind existing socket"),
    );

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceBusy, "{failure:?}");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(failure.detail.contains("tcp:8791"));
    // The mapping belongs to someone else: it is neither taken over nor removed.
    assert!(!adb_calls(&mock)
        .iter()
        .any(|c| c.contains("reverse --remove")));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!receipt.cleanup.contains_key("adb_reverse"));
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.resources.adb_reverse_port, None);
}

#[test]
fn android_check_cancelled_before_reverse_leaves_an_existing_mapping() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(&mut mock);
    mock.expect_run(
        "install -r -d",
        CmdOutput::success("Performing Streamed Install\nSuccess\n"),
    );
    // SIGTERM lands after the install, before this run's reverse command runs.
    mock.cancel_after = Some(("install -r -d".into(), "received SIGTERM".into()));

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::RunCancelled, "{failure:?}");
    // tcp:8791 may already be reversed by something else: this run made no
    // mapping, so teardown leaves the port alone.
    assert!(!adb_calls(&mock).iter().any(|c| c.contains("reverse")));
    assert!(!receipt.cleanup.contains_key("adb_reverse"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert_eq!(record.resources.adb_reverse_port, None);
    assert!(record.resources.lease.is_none());
}

fn script_android_pr_preflight(
    mock: &mut MockRunner,
    repo: &Path,
    wt: &Path,
    api: u16,
    phone: bool,
) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display()))); // invoking checkout
    mock.expect_run("gh pr view", pr_view_json(PR_HEAD));
    mock.expect_run("fetch origin pull/12/head", CmdOutput::success(""));
    mock.expect_run(
        "rev-parse refs/qaren/pr/",
        CmdOutput::success(&format!("{PR_HEAD}\n")),
    );
    mock.expect_run("update-ref -d", CmdOutput::success(""));
    script_plan(mock, repo);
    if phone {
        script_phone_borrow(mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    } else {
        script_borrow_api(mock, ONE_EMULATOR, EMULATOR, api);
    }
    mock.expect_run("worktree add --detach", CmdOutput::success(""));
    script_pr_head_inputs(mock, &repo.join("test-app"));
    script_pr_checkout(mock, wt);
    script_pr_origin(mock);
    for tool in ANDROID_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run(
        "QAREN_PNPM_LAUNCH_GROUP",
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren pr\n"));
    mock.expect_run("lsof", free_port());
}

fn script_android_pr_ready(mock: &mut MockRunner) {
    script_lock_read(mock, POWER, WINDOW_POLICY);
    mock.expect_run(
        "install -r -d",
        CmdOutput::success("Performing Streamed Install\nSuccess\n"),
    );
    mock.expect_run(
        "reverse --no-rebind tcp:8791 tcp:8791",
        CmdOutput::success("8791\n"),
    );
    mock.expect_run(
        "pnpm config get node-options",
        CmdOutput::success("undefined\n"),
    );
    mock.expect_spawn(
        "expo start",
        Spawned {
            pid: 6000,
            pgid: 6000,
        },
    );
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("node expo start"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "127.0.0.1:8791")]),
    );
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_android_dev_button_hidden(mock);
    mock.expect_run("am start", CmdOutput::success("Starting: Intent"));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "pm path com.rndevagent.testapp",
        CmdOutput::success("package:/data/app/~~x/com.rndevagent.testapp/base.apk\n"),
    );
    mock.expect_run("pidof com.rndevagent.testapp", CmdOutput::success("4242\n"));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
}

#[test]
fn android_pr_on_api_37_starts_the_recorder() {
    android_pr_video_flow(37, false);
}

#[test]
fn android_pr_on_api_33_keeps_the_walk_with_an_explicit_video_unavailable_reason() {
    android_pr_video_flow(33, false);
}

#[test]
fn an_eligible_android_publication_does_not_run_the_ios_continuity_detector() {
    android_pr_video_flow(37, true);
}

fn android_pr_video_flow(api: u16, encodes: bool) {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.pr = pr_request(&repo, &app).pr;
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = Encoding(
        PrRunner {
            inner: android_mock(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        },
        None,
        0,
        encodes,
    );
    let mock = &mut runner.0.inner;
    script_android_pr_preflight(mock, &repo, &wt, api, false);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(mock, PREBUILD, 5000, 0);
    script_android_gradle_build(mock, GRADLE);
    script_android_pr_ready(mock);
    if api >= 34 {
        mock.expect_run("shell rm -f", CmdOutput::success(""));
        mock.expect_spawn(
            "shell screenrecord --time-limit 0 --bit-rate 4000000",
            Spawned {
                pid: 7100,
                pgid: 7100,
            },
        );
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("adb shell screenrecord"));
        mock.expect_run("shell pgrep -f", CmdOutput::success("42\n"));
    }
    let stdout = if encodes {
        pr_pass_stdout()
            .lines()
            .map(|line| {
                let mut message: serde_json::Value = serde_json::from_str(line).unwrap();
                if message["type"] == "result" {
                    let ledger = &mut message["payload"];
                    ledger["admittedAtMs"] = 1.into();
                    ledger["videoPublication"] = "eligible".into();
                    let rows = ledger["steps"].as_array_mut().unwrap();
                    rows[0]["screenshot"] = "screenshots/a.png".into();
                    let mut second = rows[0].clone();
                    second["line"] = 8.into();
                    second["screenshot"] = "screenshots/b.png".into();
                    rows.push(second);
                }
                format!("{message}\n")
            })
            .collect::<String>()
    } else {
        pr_pass_stdout()
    };
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    script_core_identity(mock);
    script_drift_status(mock);
    script_pr_provenance_recheck(mock);
    if api >= 34 {
        mock.expect_run(
            "adb version",
            CmdOutput::success("Android Debug Bridge version 1.0.41"),
        );
        mock.expect_run("shell pkill -INT -f", CmdOutput::success(""));
        mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        mock.expect_run("pull", CmdOutput::success(""));
        mock.expect_run("shell rm -f", CmdOutput::success(""));
    }
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
    script_borrowed_release(mock, false);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    if api >= 34 {
        if encodes {
            mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
            mock.expect_run("ffmpeg", CmdOutput::success(""));
            mock.expect_run("ffprobe", CmdOutput::success("1.0\n"));
            mock.expect_run("ffmpeg", CmdOutput::success(""));
            mock.expect_run("ffprobe", CmdOutput::success("0.1\n"));
        } else {
            mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
        }
    }
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_MOVED),
    );

    let receipt = run(&mut runner, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    if api >= 34 {
        assert_eq!(runner.0.recorder_persisted_before_spawn, Some(true));
        assert_subsequence(
            &labels(&runner.0.inner),
            &[
                "adb-screenrecord",
                "core-walk",
                "adb-device-pkill",
                "adb-pull",
                "adb-rm",
                "adb-reverse-remove",
            ],
        );
        assert_eq!(receipt.cleanup["recorder"], "removed");
    } else {
        assert_eq!(runner.0.recorder_persisted_before_spawn, None);
        assert!(labels(&runner.0.inner)
            .iter()
            .any(|label| label == "core-walk"));
        assert!(!labels(&runner.0.inner)
            .iter()
            .any(|label| label == "adb-screenrecord"));
        assert_eq!(
            receipt.outcomes["video"],
            "unavailable(Android API <34 stops screen recording at 180 s)"
        );
    }
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(runner.0.inner.remaining(), 0);
    no_ios_or_expo_android_build(&runner.0.inner);
    if encodes {
        let pr: qaren::publish::PrRunRecord = serde_json::from_slice(
            &std::fs::read(req.runs_root.join(run_id()).join("pr.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(pr.video, qaren::record::VideoStatus::Available);
        assert_eq!(pr.tested_device.api_level, Some(u32::from(api)));
        assert!(pr.tested_device.emulator);
        assert!(req
            .runs_root
            .join(run_id())
            .join("media/video-published.mp4")
            .is_file());
        assert!(!receipt.outcomes.contains_key("video_continuity"));
        assert!(pr.video_continuity.is_empty());
        assert!(!runner
            .0
            .inner
            .calls
            .iter()
            .any(|c| c.label == "ffmpeg-video-continuity"));
    }
}

struct DeadlineCase {
    block: &'static str,
    deps: u64,
    build: u64,
    boot: u64,
}

fn deadline_cases() -> [DeadlineCase; 3] {
    [
        DeadlineCase {
            block: "",
            deps: 900,
            build: 2400,
            boot: 420,
        },
        DeadlineCase {
            block: "deadlines:\n  build_seconds: 5400\n",
            deps: 900,
            build: 5400,
            boot: 420,
        },
        DeadlineCase {
            block: "deadlines:\n  install_deps_seconds: 120\n  build_seconds: 5400\n  device_boot_seconds: 90\n",
            deps: 120,
            build: 5400,
            boot: 90,
        },
    ]
}

fn write_operator_config(app: &Path, block: &str) -> String {
    let yaml = format!(
        "appId: com.rndevagent.testapp\nmetroPort: 8791\ndevClientScheme: rndatest\n{block}"
    );
    std::fs::write(app.join(".qaren/config.yaml"), &yaml).unwrap();
    yaml
}

fn command_timeout(mock: &MockRunner, label: &str) -> u64 {
    mock.calls
        .iter()
        .find(|call| call.label == label)
        .unwrap_or_else(|| panic!("missing {label}"))
        .timeout_seconds
}

fn record_from_receipt(receipt: &qaren::receipt::Receipt) -> RunRecord {
    let path = &receipt.artifacts["run_record"];
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn assert_effective_deadlines(record: &RunRecord, case: &DeadlineCase, raw: &str) {
    assert_eq!(record.scenario.deadlines.install_deps_seconds, case.deps);
    assert_eq!(record.scenario.deadlines.build_seconds, case.build);
    assert_eq!(record.scenario.deadlines.device_boot_seconds, case.boot);
    assert_eq!(
        record.scenario_sha256,
        qaren::candidate::sha256_hex(raw.as_bytes())
    );
}

fn script_check_with_boot(mock: &mut MockRunner, repo: &Path) {
    script_preflight_inventory(
        mock,
        repo,
        "simctl list devices -j",
        &available_inventory("Shutdown"),
    );
    script_admission(mock);
    common::script_ios_deps(mock);
    script_admission(mock);
    mock.expect_run(
        &format!("simctl bootstatus {UDID} -b"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&available_inventory("Booted")),
    );
    script_provision_after_deps(mock);
    script_drift_status(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(mock);
    script_teardown(mock);
}

fn script_pr_pass(mock: &mut MockRunner, repo: &Path, wt: &Path) {
    script_pr_preflight(mock, repo, wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pr_pass_stdout(), Some(0));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/actions/tasks.yaml\0"),
    );
    script_recorder_stop(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_MOVED),
    );
}

// AI-471 B6: a build cut for time reaches the pr receipt with its limit and log pointer.
#[test]
fn b6_a_pr_run_whose_build_stands_still_reports_what_ran_out() {
    let (repo, app) = app_repo();
    let req = pr_request(&repo, &app);
    let wt = repo.join("runs").join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    script_pr_preflight(&mut runner.inner, &repo, &wt);
    common::script_ios_deps(&mut runner.inner);
    script_non_dev_probe(&mut runner.inner);
    runner.inner.expect_run("ls-files", CmdOutput::success(""));
    script_clean_build_plan(&mut runner.inner);
    runner
        .inner
        .expect_spawn_piped("expo run:ios", 5000, "", None);
    runner
        .inner
        .expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    runner
        .inner
        .expect_run("ps", CmdOutput::success("qaren-build"));
    runner
        .inner
        .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    runner.inner.expect_run("du -sk", CmdOutput::success("4\n"));
    runner
        .inner
        .expect_run("worktree remove --force", CmdOutput::success(""));
    runner
        .inner
        .expect_run("which ffmpeg", CmdOutput::failed(1, ""));
    runner.inner.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_HEAD),
    );

    let receipt = run(&mut runner, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{:?}",
        receipt.failure
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    let limit = failure
        .limit
        .as_deref()
        .expect("limit facts reach the receipt");
    assert_eq!(limit.ended_by, qaren::failure::LimitEnd::NoProgress);
    assert!(failure
        .detail
        .to_string()
        .starts_with("the native build was stopped after 2400 s"));
    common::canary::assert_pointer_not_evidence(serde_json::to_value(failure).unwrap());
}

#[test]
fn pr_interruption_receipt_uses_effective_policy_and_records_the_first_signal() {
    let (repo, app) = app_repo();
    let config = app.join(".qaren/config.yaml");
    let contents = std::fs::read_to_string(&config).unwrap();
    std::fs::write(config, format!("{contents}video: non-strict\n")).unwrap();
    let wt = repo.join("runs").join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight(mock, &repo, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    let admitted = mock.now_epoch_ms();
    let stdout = pr_pass_stdout()
        .lines()
        .map(|line| {
            let mut message: serde_json::Value = serde_json::from_str(line).unwrap();
            if message["type"] == "result" {
                let ledger = &mut message["payload"];
                ledger["videoPolicy"] = "non-strict".into();
                ledger["nonStrictPublication"] = "eligible".into();
                ledger["videoPublication"] = "withheld-privacy".into();
                ledger["mediaWithheld"] = serde_json::Value::Null;
                ledger["publicationInterrupted"] = true.into();
                ledger["admittedAtMs"] = admitted.into();
                ledger["continuityEvents"] = serde_json::json!([{
                    "signal":"runner-recovery", "atMs":admitted + 12_000,
                    "line":7, "counted":true, "detail":{"unresolved":true}
                }]);
            }
            format!("{message}\n")
        })
        .collect::<String>();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/actions/tasks.yaml\0"),
    );
    script_recorder_stop(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_HEAD),
    );
    let receipt = run(&mut runner, &pr_request(&repo, &app));
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    let pr: serde_json::Value = serde_json::from_slice(
        &std::fs::read(repo.join("runs").join(run_id()).join("pr.json")).unwrap(),
    )
    .unwrap();
    assert!(
        pr.get("videoWithholdingReason")
            .is_none_or(serde_json::Value::is_null),
        "{pr}"
    );
    assert_eq!(pr["videoReason"], "interrupted");
    assert_eq!(pr["videoInterruption"]["signal"], "runner-recovery");
    assert_eq!(pr["videoInterruption"]["owner"], "qaren");
    assert_eq!(pr["videoInterruption"]["afterAdmissionMs"], 12_000);
    assert_eq!(pr["videoInterruption"]["line"], 7);
    assert_eq!(runner.inner.remaining(), 0);
}

#[test]
fn check_persists_configured_deadlines_and_uses_them_as_command_budgets() {
    for case in deadline_cases() {
        let (repo, app) = app_repo();
        let raw = write_operator_config(&app, case.block);
        let mut mock = MockRunner::new();
        script_check_with_boot(&mut mock, &repo);
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.to_lowercase());
        req.boot_device = true;
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        assert_eq!(std::fs::read_to_string(&req.config_path).unwrap(), raw);
        let record = record_from_receipt(&receipt);
        assert_effective_deadlines(&record, &case, &raw);
        assert_eq!(record.scenario_path, req.config_path);
        assert_eq!(command_timeout(&mock, "pnpm-install"), case.deps);
        // The compile's timeout is the build window: three times the limit, at most 7200 s.
        assert_eq!(
            command_timeout(&mock, "expo-run-ios"),
            (case.build * 3).min(7200)
        );
        assert_eq!(command_timeout(&mock, "simctl-bootstatus"), case.boot);
    }
}

#[test]
fn pr_uses_the_operator_config_deadlines_not_the_worktree_config() {
    let conflicting = "appId: com.other.app\ndevClientScheme: other\ndeadlines:\n  install_deps_seconds: 30\n  build_seconds: 31\n  device_boot_seconds: 32\n";
    for case in deadline_cases() {
        let (repo, app) = app_repo();
        write_operator_config(&app, case.block);
        let req = pr_request(&repo, &app);
        let raw = std::fs::read_to_string(&req.config_path).unwrap();
        let wt = repo.join("runs").join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: Some(conflicting.into()),
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        script_pr_pass(&mut runner.inner, &repo, &wt);
        let receipt = run(&mut runner, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(runner.inner.remaining(), 0);
        assert!(runner.worktree_config_planted);
        assert_eq!(
            std::fs::read_to_string(&app.join(".qaren/config.yaml")).unwrap(),
            raw
        );
        let record = record_from_receipt(&receipt);
        assert_effective_deadlines(&record, &case, &raw);
        assert_eq!(record.scenario_path, app.join(".qaren/config.yaml"));
        assert_eq!(command_timeout(&runner.inner, "pnpm-install"), case.deps);
        assert_eq!(
            command_timeout(&runner.inner, "expo-run-ios"),
            (case.build * 3).min(7200)
        );
    }
}

#[test]
fn android_check_uses_configured_deadlines_for_dependency_install_and_build() {
    let (repo, app) = app_repo();
    let case = DeadlineCase {
        block: "deadlines:\n  install_deps_seconds: 120\n  build_seconds: 5400\n  device_boot_seconds: 90\n",
        deps: 120,
        build: 5400,
        boot: 90,
    };
    let raw = write_operator_config(&app, case.block);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let record = record_from_receipt(&receipt);
    assert_effective_deadlines(&record, &case, &raw);
    assert_eq!(command_timeout(&mock, "pnpm-install"), case.deps);
    assert_eq!(command_timeout(&mock, "expo-prebuild"), case.build);
    // Compilation runs to its ceiling while it progresses; prebuild keeps the limit.
    assert_eq!(
        command_timeout(&mock, "gradle-assemble"),
        (case.build * 3).min(7200)
    );
}

const CACHE_ROOT_MODE: &str = "native cache root: it has mode 0755 and needs mode 0700";

fn cache_root_with_mode(root: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(root).unwrap();
    std::fs::set_permissions(root, std::fs::Permissions::from_mode(mode)).unwrap();
}

#[test]
fn an_ios_check_refuses_an_open_native_root_before_it_takes_a_device_or_installs_packages() {
    use std::os::unix::fs::PermissionsExt;
    for boot in [false, true] {
        let (repo, app) = app_repo();
        let mut req = request(&repo, &app, 30);
        if boot {
            req.device = Some(UDID.to_string());
            req.boot_device = true;
        }
        cache_root_with_mode(&req.native_cache_root, 0o755);
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_plan(&mut mock, &repo);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert_eq!(mock.remaining(), 0);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::PrereqMissing);
        assert_eq!(failure.phase, "prereqs");
        assert_eq!(failure.detail.to_string(), CACHE_ROOT_MODE);
        assert_eq!(
            receipt.next_action,
            "set QAREN_NATIVE_CACHE_ROOT to a supported private absolute directory with mode 0700; `qaren doctor` names the folder and its fix"
        );
        assert!(!receipt.to_json().contains(".native-store"));
        assert!(!req.runs_root.exists());
        assert!(!req.lock_root.exists());
        let mode = std::fs::metadata(&req.native_cache_root)
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o7777, 0o755);
    }
}

#[test]
fn a_native_root_that_turns_unsafe_during_a_check_fails_it_and_releases_the_lease() {
    let (repo, app) = app_repo();
    common::write_ios_workspace(&app, "ios/Native.xcworkspace");
    configure_workspace(&app, "ios/Native.xcworkspace", "Native");
    let req = request(&repo, &app, 30);
    let root = req.native_cache_root.clone();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(common::IOS_NATIVE_FILES));
    common::script_xcode(&mut mock);
    let mut runner = CancelAfterRunSave(mock, req.runs_root.clone(), |_: &RunRecord| {
        cache_root_with_mode(&root, 0o755);
        false
    });
    let receipt = run(&mut runner, &req);
    let mock = runner.0;
    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{:?}",
        receipt.failure
    );
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::PrereqMissing);
    assert_eq!(failure.detail.to_string(), CACHE_ROOT_MODE);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(receipt.build.is_none());
    assert_eq!(mock.remaining(), 0);
    assert!(!mock.calls.iter().any(|c| c.label == "simctl-install"));
}

#[test]
fn saved_login_hints_use_names_and_the_first_screen_without_publishing_them() {
    for (written, configured, label, signs_out, foreign, linked, nested) in [
        (true, false, false, false, false, false, false),
        (true, false, false, false, false, true, false),
        (false, false, true, false, false, false, false),
        (true, true, false, false, false, false, false),
        (true, true, false, true, false, false, false),
        (true, false, false, false, true, false, false),
        (true, false, false, false, false, true, true),
    ] {
        let (repo, project) = app_repo();
        let app = if nested {
            let app = project.join("mobile");
            std::fs::create_dir_all(app.join(".qaren")).unwrap();
            std::fs::copy(
                project.join(".qaren/config.yaml"),
                app.join(".qaren/config.yaml"),
            )
            .unwrap();
            app
        } else {
            project.clone()
        };
        if configured {
            use std::io::Write;
            std::fs::OpenOptions::new()
                .append(true)
                .open(app.join(".qaren/config.yaml"))
                .unwrap()
                .write_all(b"loginBlock: sign-in\nloginMarker:\n  id: login-email\n")
                .unwrap();
        }
        let marker = if label {
            "text: \"Email\""
        } else {
            "id: \"login-email\""
        };
        let sign_out = if signs_out {
            "# 1. Tap Log out\n- tapOn: { text: \"Log out\" }\n"
        } else {
            ""
        };
        let app_id = if foreign {
            "com.other.app"
        } else {
            "com.rndevagent.testapp"
        };
        std::fs::create_dir_all(app.join(".qaren/actions")).unwrap();
        std::fs::write(app.join(".qaren/actions/sign-in.yaml"), format!(
            "appId: {app_id}\n---\n# id: sign-in\n# intent: Sign in\n# appId: {app_id}\n# platform: ios\n\n{sign_out}# 1. Fill email\n- tapOn: {{ {marker} }}\n- inputText: {{ input: USERNAME }}\n# 2. Fill password\n- tapOn: {{ id: password }}\n- inputText: {{ input: PASSWORD }}\n"
        )).unwrap();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        let source = if written { "discovered" } else { "replayed" };
        let mut ledger = serde_json::json!({"verdict":"PASS","path":"walk","blocks":[{"key":"sign-in","outcome":"pass","source":source}],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0});
        if written {
            ledger["blocksWritten"] = serde_json::json!(["sign-in"]);
        }
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &ledger.to_string())),
            Some(0),
        );
        script_core_identity(&mut mock);
        script_drift_status(&mut mock);
        script_final_verification(&mut mock);
        if written {
            mock.expect_run(
                "--git-common-dir",
                CmdOutput::success(if linked {
                    "/repo/.git/worktrees/task\n/repo/.git\n"
                } else {
                    "/repo/.git\n/repo/.git\n"
                }),
            );
        }
        script_teardown_resources(
            &mut mock,
            CmdOutput::success("1 1 S\n6000 6000 S\n"),
            false,
            UDID,
            Some(hosts_absent()),
        );
        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
            "QAREN_INPUT_PASSWORD".into(),
            "sentinel-value-123".into(),
        )]));
        let mut req = request(&repo, &project, 30);
        req.config_path = app.join(".qaren/config.yaml");
        let receipt = qaren::redact::with_input_scope(inputs, || run(&mut mock, &req));
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        if written {
            let corpus = mock
                .calls
                .iter()
                .find(|call| call.args.iter().any(|arg| arg == "--git-common-dir"))
                .unwrap();
            assert_eq!(
                corpus.cwd.as_ref().unwrap().canonicalize().unwrap(),
                app.canonicalize().unwrap()
            );
        }
        let json = receipt.to_json();
        assert!(!json.contains("sentinel-value-123"));
        if foreign || (configured && !signs_out) {
            assert!(receipt.hints.is_empty());
        } else if signs_out {
            assert_eq!(receipt.hints[0].code, "LOGIN_BLOCK_SIGNS_OUT");
            assert!(!receipt.hints[0].text.contains("loginMarker:"));
        } else {
            assert_eq!(receipt.hints[0].code, "LOGIN_BLOCK_CANDIDATE");
            assert_eq!(receipt.hints[0].text, format!(
                "▸ login: block \"sign-in\" is a likely login block with runtime inputs USERNAME, PASSWORD.\n  Confirm it signs in; then, to replay it whenever its first screen appears, add to .qaren/config.yaml:\n    loginBlock: sign-in\n    loginMarker:\n      {marker}\n  Every run then needs QAREN_INPUT_USERNAME and QAREN_INPUT_PASSWORD set."
            ));
        }
        if linked {
            assert_eq!(receipt.hints.len(), 2);
            assert_eq!(receipt.hints[1].code, "CORPUS_NOT_SHARED");
            assert!(receipt.hints[1]
                .text
                .starts_with("▸ saved blocks: 1 written"));
            assert!(receipt.hints[1]
                .text
                .contains("then: ln -s <main>/<app>/.qaren/actions .qaren/actions"));
        }
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(!report.contains("loginMarker:"));
        assert!(!report.contains("login-email"));
    }
}

// Intent: the hint is never false. Git is asked about the link again after the walk, and that answer can fail although
// the run did use its saved blocks.
#[test]
fn a_run_says_its_saved_blocks_were_not_used_only_when_it_used_none() {
    for case in [
        "not used",
        "replayed",
        "patched",
        "signed in",
        "saved",
        "no result",
        "tracked, no result",
        "cancelled",
    ] {
        let (repo, app) = app_repo();
        let config = app.join(".qaren/config.yaml");
        let login = "loginBlock: sign-in\nloginMarker:\n  id: login-email\n";
        std::fs::write(&config, std::fs::read_to_string(&config).unwrap() + login).unwrap();
        let main_actions = repo.join("main-copy/.qaren/actions");
        std::fs::create_dir_all(&main_actions).unwrap();
        std::os::unix::fs::symlink(&main_actions, app.join(".qaren/actions")).unwrap();

        let source = match case {
            "replayed" | "patched" => case,
            _ => "discovered",
        };
        let blocks = serde_json::json!([{"key":"plan","outcome":"fail","source":source}]);
        let mut ledger = serde_json::json!({
            "verdict":"FAIL","path":"walk","blocks":blocks,
            "steps":[
                {"origin":"plan","block":"plan","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":100,"outcome":"pass","text":"Tap Tasks"},
                {"origin":"plan","block":"plan","line":2,"attempt":1,"kind":"check","resolvedBy":"exact","t":200,"outcome":"fail","text":"Tasks"}
            ],
            "jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,
            "failure":{"step":2,"seen":"no Tasks","kind":"step"}
        });
        match case {
            // The login block has no entry of its own in `blocks`.
            "signed in" => ledger["steps"].as_array_mut().unwrap().insert(
                0,
                serde_json::json!({"origin":"support","block":"sign-in","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":50,"outcome":"pass","text":"Fill email"}),
            ),
            "saved" => ledger["blocksWritten"] = serde_json::json!(["plan"]),
            "no result" | "tracked, no result" => {
                ledger = serde_json::json!({"verdict":"REFUSED","code":"CDP_NOT_CONNECTED","message":"no app answered"});
            }
            _ => {}
        }

        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let exit = if case.ends_with("no result") { 4 } else { 1 };
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &ledger.to_string())),
            Some(exit),
        );
        script_core_identity(&mut mock);
        script_drift_status(&mut mock);
        script_final_verification(&mut mock);
        if case == "tracked, no result" {
            let main = repo.join("main-copy");
            let path = |path: &Path| CmdOutput::success(&format!("{}\n", path.display()));
            mock.expect_run("--show-toplevel", path(&app));
            mock.expect_run("--git-common-dir", path(&repo));
            mock.expect_run(
                "worktree list",
                CmdOutput::success(&format!("worktree {}\0\0", main.display())),
            );
            mock.expect_run("--show-toplevel", path(&main));
            mock.expect_run("--git-common-dir", path(&repo));
            mock.expect_run(
                "ls-files",
                CmdOutput::success("120000 abc 0\t.qaren/actions\0"),
            );
        } else {
            mock.expect_run("--show-toplevel", CmdOutput::failed(128, "timed out"));
        }
        if case == "saved" {
            mock.expect_run(
                "--git-common-dir",
                CmdOutput::success("/repo/.git\n/repo/.git\n"),
            );
        }
        let inventory = CmdOutput::success("1 1 S\n6000 6000 S\n");
        let hosts = Some(hosts_absent());
        if case == "cancelled" {
            // Only the link's query after the walk has these arguments, so the walk itself ends normally.
            let query = "--path-format=absolute --show-toplevel";
            mock.cancel_after = Some((query.into(), "received SIGTERM".into()));
            script_teardown_resources_unrecorded(&mut mock, inventory, false, UDID, hosts);
        } else {
            script_teardown_resources(&mut mock, inventory, false, UDID, hosts);
        }

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(mock.remaining(), 0, "{case}");
        let hints: Vec<_> = receipt
            .hints
            .iter()
            .map(|hint| hint.code.as_str())
            .collect();
        if case == "not used" {
            assert_eq!(receipt.result, ReceiptResult::Fail);
            assert_eq!(hints, ["SAVED_BLOCKS_NOT_USED"]);
            let text = &receipt.hints[0].text;
            assert!(
                text.starts_with("▸ saved blocks: this run replayed none and saved none; refusing"),
                "{text}"
            );
        } else if case == "tracked, no result" {
            assert_eq!(receipt.result, ReceiptResult::Refused);
            assert_eq!(hints, ["SAVED_BLOCKS_NOT_USED"]);
            let text = &receipt.hints[0].text;
            assert!(text.contains("Git tracks this link"), "{text}");
        } else {
            assert!(hints.is_empty(), "{case}: {hints:?}");
            let cancelled = receipt
                .failure
                .is_some_and(|failure| failure.code == FailureCode::RunCancelled);
            assert_eq!(cancelled, case == "cancelled", "{case}");
        }
    }
}

#[test]
fn video_declaration_reaches_the_child_and_durable_run_outputs() {
    for policy in [None, Some("strict"), Some("non-strict")] {
        for selected in [
            ".qaren/config.yaml",
            ".qaren/target.yaml",
            "external",
            "external-parent",
        ] {
            let (repo, app) = app_repo();
            let mut req = request(&repo, &app, 30);
            if selected != ".qaren/config.yaml" {
                let path = if selected == "external" {
                    repo.join("selected.yaml")
                } else if selected == "external-parent" {
                    app.join("../selected.yaml")
                } else {
                    app.join(selected)
                };
                std::fs::copy(&req.config_path, &path).unwrap();
                req.config_path = path;
            }
            assert!(req.config_path.is_absolute());
            let source = if selected.starts_with("external") {
                "external config (selected.yaml)"
            } else {
                selected
            };
            if let Some(policy) = policy {
                let yaml = std::fs::read_to_string(&req.config_path).unwrap();
                std::fs::write(&req.config_path, format!("{yaml}video: {policy}\n")).unwrap();
            }
            let mut mock = MockRunner::new();
            script_preflight(&mut mock, &repo);
            script_provision(&mut mock);
            script_drift_status(&mut mock);
            script_host_probe(&mut mock, UDID, hosts_absent());
            mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
            script_core_identity(&mut mock);
            script_teardown(&mut mock);
            let receipt = run(&mut mock, &req);
            assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
            let expected = policy.unwrap_or("default-non-strict");
            assert_eq!(receipt.outcomes["video_policy"], expected);
            assert_eq!(receipt.outcomes["video_policy_source"], source);
            let request: serde_json::Value =
                serde_json::from_str(mock.piped_stdin_text(1).trim()).unwrap();
            // The core follows the rules: no video key means dev mode, sent as non-strict.
            assert_eq!(request["payload"]["videoPolicy"], policy.unwrap_or("non-strict"));
            let ledger: serde_json::Value = serde_json::from_slice(
                &std::fs::read(repo.join("runs").join(run_id()).join("ledger.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(ledger["videoPolicy"], expected);
            assert_eq!(ledger["videoPolicySource"], source);
            let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
            assert!(report.contains("Video policy:"));
            assert!(report.contains(source));
            assert_eq!(
                report.contains(&format!(
                    "Video policy: not declared in {source}, so dev-mode (non-strict) rules apply."
                )),
                policy.is_none(),
                "{report}"
            );
            let ledger: qaren::core::Ledger = serde_json::from_value(ledger).unwrap();
            let body = qaren::report::render_pr_comment(
                &qaren::report::ReportInput {
                    installed_app: None,
                    video: None,
                    run_id: "check-policy",
                    platform: "ios",
                    app_id: "com.test",
                    device: "test",
                    ledger: &ledger,
                },
                None,
                &qaren::report::PrRun {
                    tested_sha: PR_HEAD,
                    tested_on: None,
                    tested_older_commit: false,
                    video: &qaren::record::VideoStatus::Available,
                    video_continuity: &[],
                    screenshot: None,
                    failing_picture_held: false,
                    plan_sha256: "0",
                    plan_title: None,
                    video_publication: &qaren::record::VideoPublication::WithheldPrivacy,
                },
                &qaren::redact::MachineIdentity::default(),
            );
            // AI-725: the PR comment names no config path; the local report does.
            assert!(body.contains("(declared in the selected app config).") || body.contains("not declared in the selected app config"), "{body}");
            assert!(!body.contains(source), "{body}");
            assert!(!body.contains(&repo.display().to_string()), "{body}");
            // Dev mode is already non-strict, so the comment never asks to declare it.
            assert!(!body.contains("declare video: non-strict"), "{body}");
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn part_a_dependency_failure_only_tears_down_infrastructure() {
    for cancelled in [false, true] {
        let (repo, app) = app_repo();
        std::fs::write(
            app.join("plan.md"),
            "## QA\n1. Go back\n\n## Cleanup\n1. Go back\n",
        )
        .unwrap();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        mock.expect_run(
            "pnpm install --frozen-lockfile",
            CmdOutput::failed(1, "fixture stop"),
        );
        if cancelled {
            mock.cancel_after = Some((
                "pnpm install --frozen-lockfile".to_string(),
                "fixture cancellation".to_string(),
            ));
        }

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            if cancelled {
                FailureCode::RunCancelled
            } else {
                FailureCode::DepsInstallFailed
            }
        );
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert!(!receipt.cleanup.contains_key("plan"));
        assert!(mock.piped_stdin.is_empty());
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn unverified_selection_receipts_keep_evidence_guidance_and_ordered_recovery() {
    for code in [
        "PRESS_NOT_REGISTERED",
        "NATIVE_CAPTURE_UNAVAILABLE",
        "ITEM_DEADLINE_EXCEEDED",
        "EVIDENCE_EXPIRED",
        "RUN_CANCELLED",
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        let evidence = serde_json::json!({"subreason":"selection_unverified","heldPress":"not_tried_unsafe","outsideTargetChange":true,"captures":2});
        let ledger = serde_json::json!({
            "verdict":"REFUSED", "code":code,
            "message":"Selection could not be verified; no second press was sent.",
            "path":"replay", "blocks":[{"key":"plan","outcome":"fail","source":"replayed"}],
            "steps":[], "jev":{"calls":0,"medianMs":0}, "llmTurns":0,"escapes":0,"recoveries":0,
            "pressEvidence":evidence,
            "failure":{"step":1,"seen":"Selection could not be verified; no second press was sent."}
        });
        script_recipe_walk(&mut mock, &repo, &ledger.to_string(), 4);
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{code}: {:?}",
            receipt.failure
        );
        let failure = receipt.failure.as_ref().unwrap();
        if code == "PRESS_NOT_REGISTERED" {
            assert_eq!(failure.code, FailureCode::PressNotRegistered);
            assert!(failure.code.is_refusal());
        }
        let expected = if code == "PRESS_NOT_REGISTERED" {
            "rerun_then_ask_app_team_expose_selection_in_row_list"
        } else if code == "NATIVE_CAPTURE_UNAVAILABLE" {
            "reprepare_after_capture_recovery"
        } else {
            "rerun_when_ready"
        };
        assert_eq!(failure.next_action.as_str(), expected);
        let recovery = serde_json::to_value(failure).unwrap()["recovery"].clone();
        assert_eq!(recovery["action"], expected);
        assert_eq!(
            recovery["destroys_state"],
            code == "NATIVE_CAPTURE_UNAVAILABLE"
        );
        assert_eq!(
            recovery["requires_user_ok"],
            code == "NATIVE_CAPTURE_UNAVAILABLE"
        );
        assert_eq!(
            recovery["next_rung"],
            if code == "NATIVE_CAPTURE_UNAVAILABLE" {
                serde_json::json!(2)
            } else {
                serde_json::Value::Null
            }
        );
        assert_eq!(recovery["ladder"].as_array().unwrap().len(), 5);
        for (index, rung) in recovery["ladder"].as_array().unwrap().iter().enumerate() {
            assert_eq!(rung["rung"], index + 1);
            assert_eq!(
                rung["status"],
                if code == "NATIVE_CAPTURE_UNAVAILABLE" && index > 0 {
                    "available"
                } else {
                    "skipped"
                }
            );
        }
        let durable: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&receipt.artifacts["ledger"]).unwrap())
                .unwrap();
        assert_eq!(durable["pressEvidence"], evidence);
        assert!(durable.get("recipe").is_none());
        assert!(durable["failure"].get("kind").is_none());
        assert!(!receipt.to_json().contains("CANARY"));
        assert_eq!(mock.remaining(), 0);
    }
}

fn set_walk_privacy(app: &Path, strict: bool) {
    if strict {
        let config = app.join(".qaren/config.yaml");
        let text = std::fs::read_to_string(&config).unwrap();
        std::fs::write(config, format!("{text}video: strict\n")).unwrap();
    }
}

#[test]
fn changed_process_after_hide_keeps_the_outcome_uncertain() {
    let ledger: serde_json::Value = serde_json::from_str(include_str!(
        "../../qaren-core/test/fixtures/hide-process-changed.json"
    ))
    .unwrap();
    for strict in [false, true] {
        let (repo, app) = app_repo();
        // Preflight must attest the same plan bytes that the walk will read.
        std::fs::write(app.join("plan.md"), "1. Hide the keyboard\n").unwrap();
        seed_cached_apk(&repo, &app);
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        set_walk_privacy(&app, strict);
        script_android_reuse_launch(&mut mock, 0);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        let stdout = format!("{}\n{}\n", envelope(2, "admitted", "{}"), envelope(3, "result", &ledger.to_string()));
        script_android_walk_result(&mut mock, &stdout, 1);
        script_borrowed_release(&mut mock, false);
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        let printed: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
        assert_eq!(printed["result"], "fail");
        assert_eq!(printed["ledger"]["steps"], 1);
        assert_eq!(printed["ledger"]["failed_step"], 1);
        let failure = &printed["failure"];
        assert_eq!(failure["code"], "PLAN_STEP_FAILED");
        assert_eq!(failure["step"], 1);
        assert_eq!(failure["step_cause"], "keyboard_hide");
        assert_eq!(failure["subreason"], "app-process-changed");
        assert_eq!(failure["detail"], format!("line 1: {}", ledger["failure"]["seen"].as_str().unwrap()));
        assert!(failure.get("repeat").is_none());
        assert_eq!(printed["next_action"], failure["next_action"]);
        let advice = printed["next_action"].as_str().unwrap();
        assert!(advice.starts_with("Hide the keyboard may have acted, and the original app process changed or stopped; "), "{advice}");
        assert!(advice.contains("review any available evidence without repeating the action"));
        assert!(advice.ends_with("leave the outcome unresolved and stop."));
        assert!(!advice.contains("re-run"));
        assert_eq!(printed["recovery"], failure["recovery"]);
        assert_eq!(printed["recovery"]["reason"], "action_outcome_uncertain");
        assert_eq!(printed["recovery"]["action"], "check_action_effect");
        assert_eq!(printed["recovery"]["automatic"], false);

        let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        let saved = serde_json::to_value(record.failure.unwrap()).unwrap();
        for field in ["code", "step", "step_cause", "subreason", "detail"] {
            assert_eq!(saved[field], failure[field], "{field}");
        }
        let durable: serde_json::Value = serde_json::from_slice(
            &std::fs::read(&receipt.artifacts["ledger"]).unwrap(),
        ).unwrap();
        assert_eq!(durable["verdict"], ledger["verdict"]);
        assert_eq!(durable["failure"], ledger["failure"]);
        for (key, fields) in [
            ("steps", &["origin", "line", "text", "attempt", "kind", "outcome", "reason"][..]),
            ("continuityEvents", &["signal", "line", "counted"][..]),
        ] {
            assert_eq!(ledger[key].as_array().unwrap().len(), 1);
            assert_eq!(durable[key].as_array().unwrap().len(), 1);
            for &field in fields {
                assert_eq!(durable[key][0][field], ledger[key][0][field], "{key}.{field}");
            }
        }
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(report.contains(r"ACTION\_OUTCOME\_UNCERTAIN: Hide the keyboard may have acted"), "{report}");
        assert!(report.contains(r"APP\_PROCESS\_CHANGED"), "{report}");
    }
}

#[test]
fn legacy_hide_uncertainty_is_not_reclassified_from_its_text_or_event() {
    let seen = "ACTION_OUTCOME_UNCERTAIN: Hide the keyboard may have acted, and the keyboard was not proven hidden afterwards; APP_PROCESS_CHANGED";
    for strict in [false, true] {
        let (req, mut mock, repo) = android_reuse_check();
        set_walk_privacy(&repo.join("test-app"), strict);
        script_android_reuse_launch(&mut mock, 0);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        let ledger = serde_json::json!({
            "verdict":"FAIL", "path":"walk", "blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],
            "steps":[{"block":"plan","origin":"plan","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":40,"outcome":"fail","text":"Hide the keyboard","reason":seen}],
            "jev":{"calls":0,"medianMs":0}, "llmTurns":0,"escapes":0,"recoveries":0,
            "continuityEvents":[{"signal":"app-process-changed","line":1,"atMs":40,"counted":true}],
            "failure":{"step":1,"seen":seen,"cause":"keyboard_hide","subreason":"context-unverified"}
        });
        let stdout = format!("{}\n{}\n", envelope(2, "admitted", "{}"), envelope(3, "result", &ledger.to_string()));
        script_android_walk_result(&mut mock, &stdout, 1);
        script_borrowed_release(&mut mock, false);
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.subreason.as_deref(), Some("context-unverified"));
        assert!(failure.detail.as_str().contains(seen));
        assert_eq!(receipt.next_action, failure.next_action.as_str());
        assert!(receipt.next_action.starts_with("Hide the keyboard may have acted, and QaReN could no longer prove the same app in front afterwards; "));
        assert!(receipt.next_action.contains("without repeating the action"));
        assert!(!receipt.next_action.contains("re-run"));
        let saved = RunRecord::load(&repo.join("runs"), &run_id()).unwrap().failure.unwrap();
        assert_eq!(saved.detail, failure.detail);
        assert_eq!(saved.subreason, failure.subreason);
        let durable: serde_json::Value = serde_json::from_slice(&std::fs::read(&receipt.artifacts["ledger"]).unwrap()).unwrap();
        assert_eq!(durable["failure"]["cause"], "keyboard_hide");
        assert_eq!(durable["failure"]["seen"], seen);
        assert_eq!(durable["continuityEvents"], ledger["continuityEvents"]);
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(report.contains(r"APP\_PROCESS\_CHANGED"), "{report}");
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn a_refusal_after_steps_ran_says_how_far_the_walk_got() {
    let sentence = "Before this refusal the walk passed 2 steps, the last at line 2, and line 3 had already sent its action to the app; the app may no longer be in the state the plan started from.";
    for (strict, sent, passed) in [false, true].into_iter().flat_map(|strict| {
        [(true, true), (false, true), (true, false), (false, false)]
            .map(move |(sent, passed)| (strict, sent, passed))
    }) {
        let (repo, app) = app_repo();
        set_walk_privacy(&app, strict);
        let mut mock = MockRunner::new();
        let steps = if passed {
            serde_json::json!([
                {"block":"plan","origin":"plan","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":10,"outcome":"pass","text":"Open settings"},
                {"block":"plan","origin":"plan","line":2,"attempt":1,"kind":"step","resolvedBy":"exact","t":20,"outcome":"retry","text":"Choose language"},
                {"block":"plan","origin":"plan","line":2,"attempt":2,"kind":"step","resolvedBy":"exact","t":30,"outcome":"pass","text":"Choose language"},
                {"block":"plan","origin":"support","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":34,"outcome":"pass","text":"Close"},
                {"block":"plan","origin":"plan","line":3,"attempt":1,"kind":"step","resolvedBy":"exact","t":40,"outcome":"fail","text":"Native capture is unavailable.","reason":"NATIVE_CAPTURE_UNAVAILABLE"}
            ])
        } else {
            serde_json::json!([
                {"block":"plan","origin":"plan","line":3,"attempt":1,"kind":"step","resolvedBy":"exact","t":40,"outcome":"fail","text":"Native capture is unavailable.","reason":"NATIVE_CAPTURE_UNAVAILABLE"}
            ])
        };
        let mut ledger = serde_json::json!({
            "verdict":"REFUSED", "code":"NATIVE_CAPTURE_UNAVAILABLE",
            "message":"Native capture is unavailable.",
            "path":"walk", "blocks":[{"key":"native-capture","outcome":"fail","source":"discovered"}],
            "steps":steps, "jev":{"calls":0,"medianMs":0}, "llmTurns":0,"escapes":0,"recoveries":0,
            "refusedPlanLine":3, "failure":{"step":3,"seen":"Native capture is unavailable."}
        });
        if sent {
            ledger["refusedLineSent"] = serde_json::json!(true);
            if passed {
                ledger["pressEvidence"] = serde_json::json!({"subreason":"selection_unverified", "heldPress":"not_tried_unsafe", "outsideTargetChange":true, "captures":2});
            }
        }
        script_recipe_walk(&mut mock, &repo, &ledger.to_string(), 4);
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused);
        assert_eq!(receipt.next_action, failure.next_action.as_str());
        let saved = RunRecord::load(&repo.join("runs"), &run_id()).unwrap().failure.unwrap();
        assert_eq!(saved.detail, failure.detail);
        assert_eq!(saved.progress, failure.progress);
        assert_eq!(saved.next_action, failure.next_action);
        if sent {
            assert!(receipt.next_action.contains("without repeating the action"), "{}", receipt.next_action);
            assert!(receipt.next_action.contains("unresolved and stop"));
            assert!(!receipt.next_action.contains("re-run"));
        } else {
            assert!(receipt.next_action.contains("re-run"));
        }
        let progress = serde_json::to_value(failure).unwrap()["progress"].clone();
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        let durable: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&receipt.artifacts["ledger"]).unwrap())
                .unwrap();
        assert_eq!(
            durable.get("refusedLineSent").is_some(),
            sent,
            "{sent} {passed}"
        );
        if !sent && !passed {
            // Nothing ran on the app: no progress, and the detail keeps its words.
            assert!(progress.is_null(), "{progress}");
            assert_eq!(
                failure.detail.as_str(),
                "NATIVE_CAPTURE_UNAVAILABLE: Native capture is unavailable."
            );
            assert!(!report.contains("Before this refusal"), "{report}");
            assert_eq!(mock.remaining(), 0);
            continue;
        }
        assert_eq!(progress["refused_line"], 3);
        assert_eq!(progress["refused_line_sent"], sent);
        assert_eq!(progress["steps_passed"], if passed { 2 } else { 0 });
        let expected = match (sent, passed) {
            (true, true) => sentence.to_string(),
            (false, true) => "Before this refusal the walk passed 2 steps, the last at line 2; the app may no longer be in the state the plan started from.".to_string(),
            _ => "Before this refusal line 3 had already sent its action to the app; the app may no longer be in the state the plan started from.".to_string(),
        };
        assert_eq!(
            failure.detail.as_str(),
            format!("NATIVE_CAPTURE_UNAVAILABLE: Native capture is unavailable. {expected}")
        );
        assert!(report.contains(&format!("\n{expected}\n")), "{report}");
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn a_cancelled_run_without_block_results_still_says_how_far_the_walk_got() {
    // A nested pass is not authored progress, even after the wire masks both block names.
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    let mut wire = vec![envelope(2, "admitted", "{}")];
    for (index, (origin, line)) in [("plan", 2), ("plan", 1), ("plan", 1), ("support", 3)].into_iter().enumerate() {
        let row = serde_json::json!({
            "origin":origin,"block":"","line":line,"attempt":1,"kind":"step",
            "resolvedBy":"exact","t":10+index,"outcome":"pass","text":""
        });
        wire.push(envelope(3 + index as u64, "row", &row.to_string()));
    }
    wire.push(envelope(7, "result", r#"{"verdict":"REFUSED","code":"RUN_CANCELLED","message":"cancelled"}"#));
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &wire.join("\n"), Some(4));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    let progress = serde_json::to_value(failure).unwrap()["progress"].clone();
    assert_eq!(progress["steps_passed"], 2, "{progress}");
    assert_eq!(progress["last_passed_line"], 1, "{progress}");
    assert!(progress.get("refused_line").is_none(), "{progress}");
    assert_eq!(progress["refused_line_sent"], false, "{progress}");
    assert!(
        failure
            .detail
            .as_str()
            .contains("Before this refusal the walk passed 2 steps, the last at line 1"),
        "{}",
        failure.detail.as_str()
    );
    assert_eq!(mock.remaining(), 0);

    let mut ledger: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&receipt.artifacts["ledger"]).unwrap()).unwrap();
    for unknown in [serde_json::Value::Null, serde_json::json!("other")] {
        ledger["steps"][0]["origin"] = unknown;
        let old: qaren::core::Ledger = serde_json::from_value(ledger.clone()).unwrap();
        assert_eq!(old.steps.len(), 4);
        assert!(old.walk_progress(None).is_none());
    }
}

#[test]
fn first_capture_fault_requires_reprepare_after_the_walk_has_exited() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    let ledger = serde_json::json!({"verdict":"REFUSED","code":"NATIVE_CAPTURE_UNAVAILABLE","message":"Native capture unavailable.","pressEvidence":{"subreason":"target_identity_unavailable","heldPress":"not_tried_unsafe","outsideTargetChange":false,"captures":1}});
    script_recipe_walk(&mut mock, &repo, &ledger.to_string(), 4);
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        failure.next_action.as_str(),
        "reprepare_after_capture_recovery"
    );
    let recovery = serde_json::to_value(failure).unwrap()["recovery"].clone();
    assert_eq!(recovery["next_rung"], 2);
    assert_eq!(recovery["destroys_state"], true);
    assert_eq!(recovery["requires_user_ok"], true);
    assert_eq!(recovery["ladder"][0]["action"], "held_press");
    assert_eq!(recovery["ladder"][0]["status"], "skipped");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn fresh_install_reprobe_keeps_the_final_busy_verdict_at_both_admission_points() {
    for after_deps in [false, true] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        if after_deps {
            script_admission(&mut mock);
            common::script_ios_deps(&mut mock);
        }
        for (status, reason) in [
            ("unknown", "executable_identity_unproven"),
            ("busy", "driver_on_selected_device"),
        ] {
            mock.expect_run(
                "fresh-install-preflight.js",
                CmdOutput {
                    exit_code: Some(4),
                    stdout:
                        serde_json::json!({"v":1,"platform":"ios","deviceId":UDID,"status":status,
                    "evidence":{"reason":reason,"pid":812}})
                        .to_string(),
                    ..Default::default()
                },
            );
        }
        let mut req = request(&repo, &app, 30);
        req.fresh_install = true;
        let receipt = run(&mut mock, &req);
        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{}",
            receipt.to_json()
        );
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::DeviceBusy);
        assert!(failure
            .next_action
            .contains("wait for the foreign process owner"));
        assert_eq!(
            failure.build_recovery().unwrap().action,
            qaren::failure::RecoveryAction::WaitForOwner
        );
        assert!(failure
            .detail
            .as_str()
            .contains("driver_on_selected_device"));
        assert_eq!(mock.remaining(), 0);
        assert!(!mock.calls.iter().any(|c| matches!(
            c.label.as_str(),
            "simctl-uninstall" | "simctl-install" | "expo-run-ios"
        )));
    }
}

#[test]
fn fresh_install_cancelled_admission_retains_its_attempt_summary() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_admission(&mut mock);
    mock.cancel_after = Some(("fresh-install-preflight.js".into(), "cancelled".into()));
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;
    let receipt = run(&mut mock, &req);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::RunCancelled);
    let summary: serde_json::Value = serde_json::from_str(failure.evidence[0].as_str()).unwrap();
    assert_eq!(summary["attempts"], 1);
    assert_eq!(summary["terminalReason"], "cancelled");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn admission_refusal_codes_recovery_and_private_facts_reach_the_receipt_and_end_event() {
    for private in [false, true] {
        for (inner, code, expected_code, action) in [
            (
                "non_dev_bundle",
                "DEV_TARGET_MISSING",
                FailureCode::DevTargetMissing,
                "use_development_bundle",
            ),
            (
                "no_dev_target_unknown",
                "CDP_NOT_CONNECTED",
                FailureCode::CoreRefused,
                "inspect_development_target",
            ),
            (
                "dev_runtime_unproven",
                "CDP_NOT_CONNECTED",
                FailureCode::CoreRefused,
                "inspect_development_target",
            ),
            (
                "react_readiness_timeout",
                "CDP_NOT_CONNECTED",
                FailureCode::CoreRefused,
                "inspect_bundle_readiness",
            ),
        ] {
            let (repo, app) = app_repo();
            let mut mock = MockRunner::new();
            script_preflight(&mut mock, &repo);
            script_provision(&mut mock);
            script_drift_status(&mut mock);
            script_host_probe(&mut mock, UDID, hosts_absent());
            let mut facts = serde_json::json!({
                "attempt":2,"lastStarted":"attach","lastCompleted":"retry_wait","inner":inner,
                "relaunches":0,"relaunchFailed":false,"liveness":"not_probed",
                "elapsedMs":120000,"remainingMs":1080000,"budgetMs":1200000,
                "attachBudgetMs":120000,"walkBudgetMs":1200000,
                "targetsTotal":1,"devTrue":0,"devFalse": if inner == "non_dev_bundle" {1} else {0},
                "devUndefined":0,"devUnknown": if inner == "non_dev_bundle" {0} else {1}
            });
            if inner == "dev_runtime_unproven" {
                facts["relaunches"] = 1.into();
                facts["bundleRequest"] = "received".into();
                facts["bundleBuilt"] = "none".into();
                facts["foreignPages"] = 1.into();
                facts["sameNameDevices"] = 1.into();
                facts["devUndefined"] = 1.into();
                facts["devUnknown"] = 0.into();
            }
            let refusal = serde_json::json!({"verdict":"REFUSED","code":code,"message":"admission refused","admission":facts});
            mock.expect_spawn_piped(
                "walk.js",
                9000,
                &(envelope(2, "result", &refusal.to_string()) + "\n"),
                Some(4),
            );
            script_core_identity(&mut mock);
            script_teardown(&mut mock);
            let req = request(&repo, &app, 30);
            let (receipt, events) = if private {
                let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
                    std::ffi::OsString::from("QAREN_INPUT_UNUSED"),
                    std::ffi::OsString::from("synthetic-private-canary"),
                )]));
                qaren::redact::with_input_scope(inputs, || run_with_events(&mut mock, &req))
            } else {
                run_with_events(&mut mock, &req)
            };
            assert_eq!(receipt.result, ReceiptResult::Refused);
            let budgets = &events
                .iter()
                .find(|event| event["event"] == "coreT0")
                .unwrap()["payload"];
            assert_eq!(budgets["attachBudgetMs"], 120000);
            assert!(budgets["walkBudgetMs"].as_u64().unwrap() > 0);
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.code, expected_code);
            assert_eq!(failure.phase, "attach");
            assert_eq!(failure.next_action.as_str(), action);
            assert!(failure.code.is_refusal());
            let serialized = serde_json::to_value(&receipt).unwrap();
            let recovery = &serialized["failure"]["recovery"];
            assert_eq!(recovery["cause"], inner);
            assert_eq!(recovery["action"], action);
            assert_eq!(recovery["admission"], facts);
            let ladder = recovery["ladder"].as_array().unwrap();
            assert_eq!(ladder.len(), 5);
            for (index, rung) in ladder.iter().enumerate() {
                assert_eq!(rung["rung"], index + 1);
                assert_eq!(rung["requires_user_ok"], rung["destroys_state"]);
            }
            if inner == "non_dev_bundle" {
                assert!(recovery["next_rung"].is_null());
                assert_eq!(ladder[0]["applicable"], false);
                assert_eq!(ladder[1]["applicable"], true);
                assert!(ladder[2..].iter().all(|rung| rung["applicable"] == false));
            }
            let end = events.iter().find(|event| event["event"] == "end").unwrap();
            assert_eq!(
                end["payload"]["failureCode"],
                serde_json::to_value(expected_code).unwrap()
            );
            assert!(!serialized.to_string().contains("synthetic-private-canary"));
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn pr_dependency_cache_publishes_only_after_pre_walk_candidate_verification() {
    for (drift, unreadable) in [(false, false), (true, false), (true, true)] {
        let (repo, app) = app_repo();
        std::fs::write(app.join("cache-fixture"), "").unwrap();
        let wt = repo.join("runs").join(run_id()).join("wt");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_preflight(mock, &repo, &wt);
        mock.expect_run("pnpm --version", CmdOutput::success("10.0.0"));
        mock.expect_run(
            "JSON.stringify",
            CmdOutput::success(r#"{"version":"v24.0.0","arch":"arm64","platform":"darwin"}"#),
        );
        mock.expect_run(
            "config list --json",
            CmdOutput::success(r#"{"node-linker":"hoisted"}"#),
        );
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("df", df_ok());
        mock.expect_run(
            "expo run:ios --help",
            CmdOutput::success(common::IOS_BUILD_HELP),
        );
        script_provision_candidate(mock, "expo run:ios", "", PR_HEAD, "");
        mock.expect_run(
            "rev-parse HEAD",
            if unreadable {
                CmdOutput::failed(128, "fatal: not a git repository")
            } else {
                CmdOutput::success(if drift { PR_MOVED } else { PR_HEAD })
            },
        );
        if !drift {
            mock.expect_run("--porcelain", CmdOutput::success(""));
            script_drift_status(mock);
            script_recorder_start(mock);
            script_host_probe(mock, UDID, hosts_absent());
            mock.expect_spawn_piped("walk.js", 9000, &pr_pass_stdout(), Some(0));
            script_core_identity(mock);
            script_drift_status(mock);
            script_pr_provenance_recheck(mock);
            script_recorder_stop(mock);
        }
        if drift {
            script_pr_teardown_resources(mock, false);
        } else {
            script_pr_teardown_after_drift(mock);
        }
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        if !drift {
            mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
            mock.expect_run(
                "gh pr view https://github.com/o/r/pull/12",
                pr_view_json(PR_HEAD),
            );
        }
        let receipt = run(&mut runner, &pr_request(&repo, &app));
        assert_eq!(
            receipt.result,
            match (drift, unreadable) {
                (_, true) => ReceiptResult::Refused,
                (true, false) => ReceiptResult::Failed,
                (false, false) => ReceiptResult::Pass,
            },
            "{:?}",
            receipt.failure
        );
        if unreadable {
            let failure = receipt.failure.unwrap();
            assert_eq!(failure.code, FailureCode::CandidateUnavailable);
            assert_eq!(failure.phase, "pr");
        } else if drift {
            assert_eq!(receipt.failure.unwrap().code, FailureCode::CandidateDrifted);
        }
        let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        let cache = record.resources.deps_cache.unwrap();
        assert!(!cache.reader && !cache.staging);
        let entry = repo
            .join("runs/deps-cache")
            .join(cache.repo_id)
            .join(cache.key);
        assert_eq!(entry.is_dir(), !drift);
        assert_eq!(runner.inner.remaining(), 0);
        let calls = labels(&runner.inner);
        assert!(
            calls.iter().position(|l| l == "pnpm-install").unwrap()
                < calls.iter().position(|l| l == "deps-cache-clone").unwrap()
        );
        assert!(
            calls.iter().position(|l| l == "deps-cache-clone").unwrap()
                < calls
                    .iter()
                    .position(|l| l == "expo-ios-build-help")
                    .unwrap()
        );
    }
}

// Built from adb's mDNS service types, not captured.
const WIRELESS: [&str; 3] = [
    "adb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp",
    "adb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp.",
    "adb-0A1B2C3D._adb._tcp",
];

// Plan step 8.1-13: a named wireless connection is refused before ANDROID_HOME, any adb command,
// server probe or start, and the lease.
#[test]
fn android_check_refuses_a_named_wireless_connection_before_touching_adb() {
    for serial in WIRELESS {
        for android_home in [true, false] {
            let (repo, app) = app_repo();
            let mut req = android_request(&repo, &app);
            req.device = Some(serial.to_string());
            if !android_home {
                req.android_home = None;
            }
            // No adb server: a probe would start one, and the start is a recorded adb command.
            let mut mock = MockRunner::new();
            android_until_borrow(&repo, &mut mock);

            let receipt = run(&mut mock, &req);

            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.code, FailureCode::DeviceUnavailable, "{serial}");
            assert_eq!(failure.subreason.as_deref(), Some("wireless-not-supported"));
            assert!(failure.detail.contains(serial), "{}", failure.detail);
            assert!(
                failure.next_action.contains("USB cable"),
                "{}",
                failure.next_action
            );
            assert!(adb_calls(&mock).is_empty(), "{:?}", adb_calls(&mock));
            assert_eq!(mock.remaining(), 0, "{serial}");
            assert!(!receipt.outcomes.contains_key("adb_server"));
            assert!(!req.lock_root.exists());
        }
    }
}

// Plan step 8.1-13: a listed wireless connection is counted in the refusal's tail and never
// selected or addressed.
#[test]
fn android_check_never_selects_or_addresses_a_listed_wireless_connection() {
    let wireless = WIRELESS[0];
    let borrows = |devices: &str, script: fn(&mut MockRunner, &str)| {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        android_until_borrow(&repo, &mut mock);
        script(&mut mock, devices);
        stop_after_borrow(&mut mock);
        let receipt = run(&mut mock, &req);
        assert_ne!(
            receipt.failure.as_ref().map(|f| f.code),
            Some(FailureCode::DeviceUnavailable),
            "{:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0);
        assert!(adb_calls(&mock).iter().all(|c| !c.contains(wireless)));
    };
    // Beside a cable phone, the cable phone is selected; beside a ready emulator, the emulator.
    borrows(
        &format!("List of devices attached\n{wireless}\tdevice\n{PHONE}\tdevice\n"),
        script_phone_borrow,
    );
    borrows(
        &format!("List of devices attached\nemulator-5554\tdevice\n{wireless}\tdevice\n"),
        |mock, devices| script_borrow(mock, devices, EMULATOR),
    );

    let refused = |devices: String, boot_reads: usize| {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        android_until_borrow(&repo, &mut mock);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("adb devices", CmdOutput::success(&devices));
        for _ in 0..boot_reads {
            mock.expect_run("getprop sys.boot_completed", CmdOutput::success("1\n"));
        }
        let failure = run(&mut mock, &req).failure.unwrap();
        assert_eq!(failure.code, FailureCode::DeviceUnavailable);
        assert_eq!(failure.subreason, None);
        assert_eq!(mock.remaining(), 0);
        assert!(adb_calls(&mock).iter().all(|c| !c.contains(wireless)));
        assert!(!req.lock_root.exists());
        failure
    };
    const TAIL: &str = "; 1 wireless adb connection(s) listed and not used (USB cable only)";
    // Alone, in either state: not a phone, so the emulator refusal names it and advises the cable.
    for state in ["device", "offline"] {
        let failure = refused(
            format!("List of devices attached\n{wireless}\t{state}\n"),
            0,
        );
        assert_eq!(
            failure.detail,
            format!("no booted emulator{TAIL}"),
            "{state}"
        );
        assert_eq!(
            failure.next_action,
            "attach the phone with a USB cable, or boot an emulator, then re-run"
        );
        for word in ["pass --device", "cannot read", "replug", wireless] {
            assert!(!failure.detail.contains(word), "{state}: {word}");
            assert!(!failure.next_action.contains(word), "{state}: {word}");
        }
    }
    // Two booted emulators: today's refusal, with the wireless clause in its tail.
    let failure = refused(
        format!("List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n{wireless}\tdevice\n"),
        2,
    );
    assert_eq!(
        failure.detail,
        format!("2 booted emulators; qaren check borrows exactly one{TAIL}")
    );
    assert_eq!(
        failure.next_action,
        "pass --device emulator-NNNN, or shut down the emulators you are not testing on"
    );
}

// A recorded check's tools: the recorder writes its raw capture and each successful encode writes its output.
// With the first flag set, the run is cancelled at the first host probe after the recorder spawned; with the
// second, the walk kept the pictures of lines 1 and 2. With a recording, the recorder leaves a copy of that file
// and the real ffmpeg and ffprobe read it.
struct RecordedCheck(MockRunner, bool, bool, Option<PathBuf>);

impl RecordedCheck {
    // The walk's own pictures lie beside the given recording when a test made them.
    fn keep_pictures(&self, encode: &CmdSpec) {
        let written = Path::new(encode.args.last().unwrap());
        let Some(from) = self.3.as_deref().filter(|_| written.ends_with("media/video.mp4")) else {
            return;
        };
        let pictures = written.parent().unwrap().with_file_name("screenshots");
        std::fs::create_dir_all(&pictures).unwrap();
        for picture in ["01.png", "02.png"] {
            let made = from.with_file_name(picture);
            if made.is_file() {
                std::fs::copy(made, pictures.join(picture)).unwrap();
            }
        }
    }
}

impl Runner for RecordedCheck {
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.0.adb_server_version(port)
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.0.env_var(name)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if self.3.is_some() && matches!(spec.program.as_str(), "which" | "ffmpeg" | "ffprobe") {
            self.keep_pictures(spec);
            return qaren::exec::RealRunner::new().execute(spec, interruptible);
        }
        let output = self.0.execute(spec, interruptible);
        if output.ok() && matches!(spec.label.as_str(), "ffmpeg-encode" | "adb-pull") {
            let written = Path::new(spec.args.last().unwrap());
            if let Some(recording) = &self.3 {
                std::fs::copy(recording, written).unwrap();
                return output;
            }
            std::fs::write(written, vec![0u8; 64]).unwrap();
            if self.2 {
                let pictures = written.parent().unwrap().with_file_name("screenshots");
                std::fs::create_dir_all(&pictures).unwrap();
                for line in ["01", "02"] {
                    std::fs::write(pictures.join(format!("{line}.png")), "picture").unwrap();
                }
            }
        }
        output
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.0.execute_private(spec, input, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.0.start_held(pid)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        if spec.label == "simctl-record-video" {
            let raw = spec.args.last().unwrap();
            match &self.3 {
                Some(recording) => drop(std::fs::copy(recording, raw).unwrap()),
                None => std::fs::write(raw, vec![0u8; 4096]).unwrap(),
            }
        }
        self.0.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.0.sleep(d)
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.0.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        let calls = &self.0.calls;
        let started = calls
            .iter()
            .position(|c| c.label == "simctl-record-video")
            .filter(|_| self.1);
        match started {
            Some(at)
                if calls[at..]
                    .iter()
                    .any(|c| c.rendered().contains("launchctl list")) =>
            {
                Some("received SIGTERM".into())
            }
            _ => self.0.cancellation(),
        }
    }
}

const NOT_RECORDED: &str = "not recorded; pass --record to qaren check to record this walk";

fn record_request(repo: &Path, app: &Path) -> RunRequest {
    let mut req = request(repo, app, 30);
    req.record = true;
    req
}

// An admitted walk whose last row ends 33.5 s in, eligible under the strict rules.
fn recorded_check_stdout(admitted: u64) -> String {
    pass_stdout()
        .replace(
            r#""recoveries":0}"#,
            // The core writes both verdicts for this ordinary completed walk; they differ here, so the receipt's
            // verdict shows that a run without a video key (dev mode) selects the non-strict one.
            &format!(r#""recoveries":0,"admittedAtMs":{admitted},"videoPublication":"withheld-privacy","nonStrictPublication":"eligible"}}"#),
        )
        .replace("\"t\":200", "\"t\":33526")
}

fn recording_stages(events: &[serde_json::Value]) -> Vec<String> {
    events
        .iter()
        .filter(|e| e["event"] == "stage" && e["payload"]["name"] == "recording")
        .map(|e| e["payload"]["state"].as_str().unwrap().to_string())
        .collect()
}

fn core_request_payload(mock: &MockRunner) -> serde_json::Value {
    (0..mock.piped_stdin.len())
        .map(|i| mock.piped_stdin_text(i))
        .filter_map(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .find(|value| value["payload"].get("plan").is_some())
        .unwrap()["payload"]
        .clone()
}

// After the walk of a recorded iOS check: drift report, the recorder stop, then the core, Metro and host teardown.
fn script_recorded_check_teardown(mock: &mut MockRunner) {
    script_recorded_check_stop(mock);
    script_app_process_record(mock, UDID);
    script_teardown_resources_unrecorded(
        mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(hosts_absent()),
    );
}

fn script_recorded_check_stop(mock: &mut MockRunner) {
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    script_recorder_stop(mock);
}

fn script_encode(mock: &mut MockRunner, trim: CmdOutput) {
    mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
    mock.expect_run("ffmpeg", CmdOutput::success(""));
    mock.expect_run("ffprobe", CmdOutput::success("3.5\n"));
    let trimmed = trim.ok();
    mock.expect_run("ffmpeg", trim);
    if trimmed {
        mock.expect_run("ffprobe", CmdOutput::success("0.1\n"));
    } else {
        // The recording reaches the cut, so this failure has another cause.
        mock.expect_run("ffprobe", CmdOutput::success("3.5\n"));
    }
}

// R1
#[test]
fn a_check_without_record_records_nothing_and_says_so() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let (receipt, events) = run_with_events(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).iter().any(|l| l.contains("record")));
    assert_eq!(recording_stages(&events), ["skipped"]);
    assert_eq!(receipt.outcomes["video"], NOT_RECORDED);
    for key in ["video_file", "video_policy_verdict", "video_next_step"] {
        assert!(!receipt.outcomes.contains_key(key), "{key}");
    }
    let run_dir = repo.join("runs").join(run_id());
    assert_eq!(check_video::video_lines(&run_dir), [format!("- Video {NOT_RECORDED}")]);
    assert!(!run_dir.join("media").exists());
}

fn recorded_ios_check(
    trim: CmdOutput,
) -> (
    qaren::receipt::Receipt,
    Vec<serde_json::Value>,
    RecordedCheck,
    common::TempRepo,
) {
    let (repo, app) = app_repo();
    let mut runner = RecordedCheck(MockRunner::new(), false, false, None);
    let mock = &mut runner.0;
    let admitted = mock.now_epoch_ms() + 4_100;
    script_preflight(mock, &repo);
    script_provision(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &recorded_check_stdout(admitted), Some(0));
    script_core_identity(mock);
    script_recorded_check_teardown(mock);
    let trimmed = trim.ok();
    script_encode(mock, trim);
    if trimmed {
        mock.expect_run("ffprobe", CmdOutput::failed(1, "no duration"));
    }
    let (receipt, events) = run_with_events(&mut runner, &record_request(&repo, &app));
    (receipt, events, runner, repo)
}

// Source: the published iOS video of a passing walk ends on the final screen, or on the final step's own picture.
// 109 and 5 are the readings of a kept run that lost its last change and of a complete one.
#[test]
fn a_recorded_ios_check_closes_the_clip_with_the_last_picture_only_when_the_recording_lost_it() {
    for (reading, note) in [
        (109, Some("the last recorded frame was not proven to show line 2's screen; the clip closes with 1 s of that line's picture")),
        (5, None),
    ] {
        let (repo, app) = app_repo();
        let mut runner = RecordedCheck(MockRunner::new(), false, true, None);
        let mock = &mut runner.0;
        let admitted = mock.now_epoch_ms() + 4_100;
        script_preflight(mock, &repo);
        script_provision(mock);
        script_drift_status(mock);
        script_recorder_start(mock);
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &recorded_check_stdout(admitted), Some(0));
        script_core_identity(mock);
        script_recorded_check_teardown(mock);
        script_encode(mock, CmdOutput::success(""));
        mock.expect_run("ffprobe", CmdOutput::failed(1, "no duration"));
        mock.expect_run(
            "screenshots/02.png",
            CmdOutput::success(&format!("frame:0 pts:0 pts_time:0\nlavfi.signalstats.YMAX={reading}\n")),
        );
        if note.is_some() {
            mock.expect_run("ffprobe", CmdOutput::success("1206x2622\n"));
            mock.expect_run("screenshots/02.png", CmdOutput::success(""));
            mock.expect_run("ffprobe", CmdOutput::success("1.1\n"));
        }

        let receipt = run(&mut runner, &record_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(runner.0.remaining(), 0, "{reading}");
        assert_eq!(receipt.outcomes["video"], "available");
        assert_eq!(receipt.outcomes.get("video_end_picture").map(String::as_str), note, "{reading}");
        let media = repo.join("runs").join(run_id()).join("media");
        assert!(media.join("video-published.mp4").is_file());
        assert!(!media.join("video-closed.mp4").exists());
    }
}

// R2
#[test]
fn a_recorded_ios_check_keeps_the_trimmed_copy_local_and_names_it() {
    let (receipt, events, runner, repo) = recorded_ios_check(CmdOutput::success(""));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(runner.0.remaining(), 0);
    assert_subsequence(
        &labels(&runner.0),
        &[
            "simctl-record-video",
            "core-walk",
            "recorder-interrupt",
            "kill-group",
            "ffmpeg-encode",
            "ffmpeg-encode",
        ],
    );
    assert!(!labels(&runner.0).iter().any(|l| l.starts_with("gh")));
    assert_eq!(recording_stages(&events), ["running", "passed"]);
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert_eq!(receipt.outcomes["video"], "available");
    assert_eq!(receipt.outcomes["video_file"], "media/video-published.mp4");
    assert_eq!(receipt.outcomes["video_policy_verdict"], "eligible");
    assert!(!receipt.outcomes.contains_key("video_next_step"));
    let run_dir = repo.join("runs").join(run_id());
    assert!(run_dir.join("media/video-published.mp4").is_file());
    assert!(run_dir.join("media/video.mp4").is_file());
    assert!(!run_dir.join("pr.json").exists());
}

// Source: AI-799. A private list never stops a step's picture, so the receipt and report.md of a kept back clip name
// the list or the unfinished read. Any other cause keeps the general sentence.
#[test]
fn a_recorded_check_with_a_private_list_names_what_kept_the_clip_back() {
    let general = "screenshot privacy disallowed capture during the walk (secure-field)";
    for (cause, why) in [
        (
            r#"{"line":1,"reason":"listed-private","source":"listed-text"}"#,
            "a text from this project's private list was on screen at line 1 (listed-private). Publish without a clip, or show test data on this screen",
        ),
        (
            r#"{"line":1,"reason":"listed-unread"}"#,
            "a screen read did not finish at line 1, so QaReN cannot rule out a listed text (listed-unread). Run the check again; a Wait or a block's start that runs out its time mostly ends the same way, so look at what the run folder holds instead",
        ),
        (r#"{"line":1,"reason":"secure-field"}"#, general),
    ] {
        let (repo, app) = app_repo();
        let req = record_request(&repo, &app);
        let yaml = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(
            &req.config_path,
            format!("{yaml}video: strict\nprivateOnScreen:\n  texts: [Robin]\n"),
        )
        .unwrap();
        let mut runner = RecordedCheck(MockRunner::new(), false, false, None);
        let mock = &mut runner.0;
        let stdout = recorded_check_stdout(mock.now_epoch_ms() + 4_100).replace(
            r#""recoveries":0,"#,
            &format!(r#""recoveries":0,"listed":{{"texts":1}},"mediaWithheld":{{"video":{cause}}},"#),
        );
        script_preflight(mock, &repo);
        script_provision(mock);
        script_drift_status(mock);
        script_recorder_start(mock);
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        script_core_identity(mock);
        script_recorded_check_teardown(mock);
        script_encode(mock, CmdOutput::success(""));
        mock.expect_run("ffprobe", CmdOutput::failed(1, "no duration"));
        let receipt = run(&mut runner, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(
            receipt.outcomes["video_policy_verdict"],
            format!("withheld-privacy: {why}; keep this file local")
        );
        let report =
            std::fs::read_to_string(repo.join("runs").join(run_id()).join("report.md")).unwrap();
        assert!(
            report.contains(&format!(
                "- Video available: media/video-published.mp4; keep this file local: {why}.\n"
            )),
            "{report}"
        );
    }
}

// R9: the trim fails after a successful encode.
#[test]
fn a_recorded_check_whose_trim_fails_names_no_file_and_no_verdict() {
    let (receipt, _, runner, repo) = recorded_ios_check(CmdOutput::failed(1, "trim failed"));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(runner.0.remaining(), 0);
    assert_eq!(
        receipt.outcomes["video"],
        "unavailable(the admitted part of the recording could not be prepared)"
    );
    assert!(!receipt.outcomes.contains_key("video_file"));
    assert!(!receipt.outcomes.contains_key("video_policy_verdict"));
    assert_eq!(
        receipt.outcomes["video_next_step"],
        "run the check again; the run's verdict is not affected"
    );
    assert!(repo
        .join("runs")
        .join(run_id())
        .join("media/video.mp4")
        .is_file());
}

// Source: device QA of pull request 1708. The first screen stayed still after it loaded, so the recorder
// wrote its last frame at 8.233 s, before line 1 started at 16.459 s, and the clip was lost.
#[test]
fn a_recorded_check_on_a_still_first_screen_holds_the_last_recorded_frame() {
    let failed = serde_json::json!({
        "verdict":"FAIL","path":"walk",
        "blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],
        "steps":[
            {"origin":"plan","block":"plan","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":100,"outcome":"pass","text":"Wait"},
            {"origin":"plan","block":"plan","line":2,"attempt":1,"kind":"check","resolvedBy":"exact","t":200,"outcome":"fail","text":"Tasks"}
        ],
        "jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,
        "failure":{"step":2,"seen":"no Tasks","kind":"step"}
    });
    let failing = envelope(2, "admitted", "{}") + "\n" + &envelope(3, "result", &failed.to_string()) + "\n";
    let change_the_screen = "the recorder writes a frame only when the screen changes, so add a step after the login that changes the screen, such as a tap or a scroll, then run the check again";
    for (name, stdout, exit, result, last_row, login, private) in [
        ("failing check", failing, 1, ReceiptResult::Fail, 32_230, false, None),
        ("passing check", pass_stdout(), 0, ReceiptResult::Pass, 17_100, false, None),
        // No frame was recorded after the login replay, so the last one can be the filled login screen: no cut is tried,
        // and no line proves that it took its picture after the replay.
        ("login replay", pass_stdout(), 0, ReceiptResult::Pass, 17_100, true, None),
        // Source: device QA of pull request 1759. In both runs the receipt advised a step whose video stays local.
        (
            "login replay, then a protected field",
            pass_stdout(),
            0,
            ReceiptResult::Pass,
            17_100,
            true,
            Some(("non-strict", "withheld-secret", "secure-field", "a protected field or value was on screen in the published window (secure-field).")),
        ),
        (
            "login replay, then the typed code still on screen under strict rules",
            pass_stdout(),
            0,
            ReceiptResult::Pass,
            17_100,
            true,
            Some(("strict", "eligible", "input-value", "screenshot privacy disallowed capture during the walk (input-value).")),
        ),
    ] {
        let (repo, app) = app_repo();
        if let Some((policy, ..)) = private {
            let config = app.join(".qaren/config.yaml");
            let contents = std::fs::read_to_string(&config).unwrap();
            std::fs::write(config, format!("{contents}video: {policy}\n")).unwrap();
        }
        let mut runner = RecordedCheck(MockRunner::new(), false, false, None);
        let mock = &mut runner.0;
        let admitted = mock.now_epoch_ms() + 4_100;
        let mut messages: Vec<serde_json::Value> = stdout
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let ledger = &mut messages.last_mut().unwrap()["payload"];
        ledger["admittedAtMs"] = admitted.into();
        ledger["videoPublication"] = "eligible".into();
        ledger["nonStrictPublication"] = "eligible".into();
        ledger["steps"][1]["t"] = last_row.into();
        if login {
            ledger["publishFromMs"] = (admitted + 1_000).into();
        }
        if let Some((_, non_strict, cause, _)) = private {
            ledger["videoPublication"] = "withheld-privacy".into();
            ledger["nonStrictPublication"] = non_strict.into();
            ledger["mediaWithheld"] = serde_json::json!({ "video": { "reason": cause, "line": 1 } });
        }
        for message in &mut messages {
            if message["type"] == "row" && message["payload"]["line"] == 2 {
                message["payload"]["t"] = last_row.into();
            }
        }
        messages.insert(
            0,
            serde_json::json!({
                "v": 1, "runId": run_id(), "type": "start",
                "payload": { "operationId": 1, "line": 1, "kind": "step", "t": 16_459 }
            }),
        );
        let stdout: String = messages
            .iter_mut()
            .enumerate()
            .map(|(i, message)| {
                message["seq"] = (i + 2).into();
                format!("{message}\n")
            })
            .collect();
        script_preflight(mock, &repo);
        script_provision(mock);
        script_drift_status(mock);
        script_recorder_start(mock);
        script_host_probe(mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(exit));
        script_core_identity(mock);
        if result == ReceiptResult::Fail {
            // A failed check keeps the device and Metro for inspection.
            script_recorded_check_stop(mock);
            script_app_process_record(mock, UDID);
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
            script_host_probe(mock, UDID, hosts_absent());
        } else {
            script_recorded_check_teardown(mock);
        }
        mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
        mock.expect_run("ffmpeg", CmdOutput::success(""));
        mock.expect_run("ffprobe", CmdOutput::success("8.233333\n"));
        if login {
            mock.expect_run(
                "packet=pts_time",
                CmdOutput::success("packet,0.000000,K__\npacket,3.800000,___\nformat,0.000000\n"),
            );
        } else {
            // ffmpeg exits 0 for a cut past the end and writes a file without a duration.
            mock.expect_run("ffmpeg", CmdOutput::success(""));
            mock.expect_run("ffprobe", CmdOutput::success("N/A\n"));
            mock.expect_run("ffprobe", CmdOutput::success("8.233333\n"));
            mock.expect_run("tpad=stop_mode=clone", CmdOutput::success(""));
            mock.expect_run("ffprobe", CmdOutput::success("0.641\n"));
            if exit == 0 {
                // The stall check reads the copy when two rows kept a screenshot.
                mock.expect_run("ffprobe", CmdOutput::failed(1, "no duration"));
            }
        }

        let receipt = run(&mut runner, &record_request(&repo, &app));

        assert_eq!(receipt.result, result, "{name}: {:?}", receipt.failure);
        assert_eq!(runner.0.remaining(), 0, "{name}");
        let clip = repo.join("runs").join(run_id()).join("media/video-published.mp4");
        if login {
            assert_eq!(receipt.outcomes["videoReason"], "no-frame-after-login", "{name}");
            let next_step = match private {
                Some((.., why)) => format!("first resolve what keeps a video of this run local: {why} Then: {change_the_screen}"),
                None => change_the_screen.to_string(),
            };
            assert_eq!(receipt.outcomes["video_next_step"], next_step, "{name}");
            assert_eq!(
                check_video::video_lines(&repo.join("runs").join(run_id())),
                [format!("- Video unavailable: no frame was found between the login and the last line. Next step: {next_step}")],
                "{name}"
            );
            assert!(!receipt.outcomes.contains_key("video_held_frame"), "{name}");
            assert_eq!(
                receipt.outcomes["video_frame_not_held"],
                "QaReN found no frame recorded between 3850 ms, when the login replay ended, and 17100 ms, the last line; it shows no earlier frame, because it can still show the login screen"
            );
            assert!(!clip.exists(), "{name}");
            continue;
        }
        assert_eq!(receipt.outcomes["video"], "available", "{name}");
        assert!(clip.is_file(), "{name}");
        assert_eq!(
            receipt.outcomes["video_held_frame"],
            "the recorder wrote no frame after 8233 ms and the clip starts at 16459 ms; the whole clip shows the last recorded frame",
            "{name}"
        );
        let held = &runner.0.calls.iter().filter(|c| c.label == "ffmpeg-encode").nth(2).unwrap().args;
        let after = |flag: &str| held[held.iter().position(|a| a == flag).unwrap() + 1].clone();
        assert_eq!(after("-ss"), "16.459", "{name}");
        assert_eq!(after("-t"), if exit == 1 { "15.771" } else { "0.641" }, "{name}");
    }
}

// R9: a run cancelled after the recorder started keeps the provisional note and stops the recorder.
#[test]
fn a_recorded_check_cancelled_after_the_recorder_started_says_the_video_was_not_finalized() {
    let (repo, app) = app_repo();
    let mut runner = RecordedCheck(MockRunner::new(), true, false, None);
    let mock = &mut runner.0;
    script_preflight(mock, &repo);
    script_provision(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    script_metro_teardown(mock, UDID, None);
    script_recorder_stop(mock);

    let receipt = run(&mut runner, &record_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert!(!labels(&runner.0).iter().any(|l| l == "core-walk"));
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert_eq!(
        receipt.outcomes["video"],
        "unavailable(recording started; the run ended before it was finalized; the raw capture is kept in media/)"
    );
    assert!(repo
        .join("runs")
        .join(run_id())
        .join("media/raw.mov")
        .is_file());
}

// R9: a cancel that lands after the walk skips finalization instead of blaming a missing ffmpeg.
#[test]
fn a_recorded_check_cancelled_after_the_walk_keeps_the_provisional_video_note() {
    let (repo, app) = app_repo();
    let mut runner = RecordedCheck(MockRunner::new(), false, false, None);
    let mock = &mut runner.0;
    let admitted = mock.now_epoch_ms() + 4_100;
    script_preflight(mock, &repo);
    script_provision(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &recorded_check_stdout(admitted), Some(0));
    script_core_identity(mock);
    script_recorded_check_stop(mock);
    script_teardown_resources_unrecorded(
        mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(hosts_absent()),
    );
    mock.cancel_after = Some(("/bin/kill".into(), "received SIGTERM".into()));

    let receipt = run(&mut runner, &record_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert!(!labels(&runner.0).iter().any(|l| l.contains("ffmpeg")));
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert_eq!(
        receipt.outcomes["video"],
        "unavailable(recording started; the run ended before it was finalized; the raw capture is kept in media/)"
    );
    assert!(!receipt.outcomes.contains_key("video_next_step"));
    let run_dir = repo.join("runs").join(run_id());
    assert_eq!(
        check_video::video_lines(&run_dir),
        ["- Video unavailable: recording started; the run ended before it was finalized; the raw capture is kept in media/"]
    );
    assert!(run_dir.join("media/raw.mov").is_file());
}

// R5
#[test]
fn a_recorded_check_whose_recorder_cannot_start_keeps_its_verdict() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    mock.expect_spawn_failure("recordVideo", "recorder spawn failure");
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);

    let (receipt, events) = run_with_events(&mut mock, &record_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(recording_stages(&events), ["running", "failed"]);
    assert_eq!(
        receipt.outcomes["video"],
        "unavailable(recorder did not spawn)"
    );
    assert_eq!(
        receipt.outcomes["video_next_step"],
        "run the check again; the run's verdict is not affected"
    );
    assert!(!receipt.outcomes.contains_key("video_file"));
}

// R6
#[test]
fn a_failed_recorded_ios_check_stops_the_recorder_before_holding() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_recorder_start(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", HELD_FAIL)
    );
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(1));
    script_core_identity(&mut mock);
    script_drift_status(&mut mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    script_recorder_stop(&mut mock);
    script_app_process_record(&mut mock, UDID);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));

    let receipt = run(&mut mock, &record_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_subsequence(&labels(&mock), &["core-walk", "recorder-interrupt"]);
    let release = format!(
        "qaren cleanup {} can retry the release once the resources that gate the lease are accounted for",
        run_id()
    );
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert_eq!(
        receipt.cleanup["metro"],
        format!("held: retained for inspection; {release}")
    );
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert_eq!(
        receipt.cleanup["device_lease"],
        format!("held: retained for inspection; {release}")
    );
    assert_eq!(
        receipt.held.as_ref().unwrap().retained,
        ["metro", "simulator", "device_lease"]
    );
    assert_eq!(receipt.outcomes["video"], "unavailable(ffmpeg)");
    assert_eq!(
        receipt.outcomes["video_next_step"],
        "install ffmpeg and ffprobe, then run the check again; the raw capture is kept in media/"
    );
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert!(record.resources.recorder.is_none());
    assert!(record.resources.lease.is_some());
}

fn script_preflight_requiring(
    mock: &mut MockRunner,
    repo: &Path,
    required: &[&str],
    non_secret: &[&str],
) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan_requiring(mock, repo, required, non_secret);
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    for tool in IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run(
        "QAREN_PNPM_LAUNCH_GROUP",
        CmdOutput::success(qaren::adapters::pnpm::GROUP_OK),
    );
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren check\n"));
    mock.expect_run("lsof", free_port());
}

// AI-725: a declared strict run. The first recorded screenshot cause, or the video cause when no screenshot cause was recorded, is generic-value, and the recorded non-strict verdict is eligible. The receipt and report name the next step.
// `media` is the core result's mediaWithheld object; `non_strict` is its nonStrictPublication, omitted when None.
fn generic_value_stdout(media: &str, non_strict: Option<&str>) -> String {
    let non_strict = non_strict
        .map(|verdict| format!(r#","nonStrictPublication":"{verdict}""#))
        .unwrap_or_default();
    pass_stdout().replacen(
        r#""recoveries":0}"#,
        &format!(r#""recoveries":0,"videoPublication":"withheld-privacy"{non_strict},"mediaWithheld":{media}}}"#),
        1,
    )
}

#[test]
fn a_strict_generic_value_withholding_names_its_cause_and_the_next_step() {
    let next = "Strict media rules first withheld capture at line 2 because an element exposed an accessibility value (generic-value), such as a progress percentage. This run's non-strict video privacy verdict was eligible. If the app shows only test data, remove video: strict from the selected app config or set video: non-strict. Keep video: strict if the app can show real private data.";
    let canary = "synthetic-canary-7731";
    let both = r#"{"screenshots":{"reason":"generic-value","kind":"other","line":2,"count":1},"video":{"reason":"generic-value","kind":"other","line":2}}"#;
    let shots_only = r#"{"screenshots":{"reason":"generic-value","kind":"other","line":2,"count":1}}"#;
    let secure_first = r#"{"screenshots":{"reason":"secure-field","line":2,"count":1},"video":{"reason":"secure-field","line":2}}"#;
    // What a non-strict walk can write: a runtime-input screenshot cause at line 0, then a protected video cause.
    let input_then_secure = r#"{"screenshots":{"reason":"runtime-input","line":0,"count":1},"video":{"reason":"secure-field","line":2}}"#;
    // (declared policy, mediaWithheld, non-strict verdict, external config named with the canary, hint expected, receipt note)
    for (policy, media, non_strict, external, hinted, note) in [
        (Some("strict"), both, Some("eligible"), true, true, "generic-value/other@line 2"),
        (Some("strict"), shots_only, Some("eligible"), false, true, "generic-value/other@line 2"),
        (Some("strict"), both, Some("withheld-secret"), false, false, "generic-value/other@line 2"),
        (Some("strict"), both, None, false, false, "generic-value/other@line 2"),
        (Some("strict"), secure_first, Some("eligible"), false, false, "secure-field@line 2"),
        // Dev mode, like non-strict, names the video's protected cause first.
        (None, input_then_secure, Some("withheld-secret"), false, false, "secure-field@line 2"),
        // Defensive: a non-strict walk does not write a generic screenshot cause; no hint either way.
        (None, both, Some("eligible"), false, false, "generic-value/other@line 2"),
        (Some("non-strict"), both, Some("eligible"), false, false, "generic-value/other@line 2"),
    ] {
        let (repo, app) = app_repo();
        let mut req = request(&repo, &app, 30);
        if external {
            let path = repo.join(format!("selected-{canary}.yaml"));
            std::fs::copy(&req.config_path, &path).unwrap();
            req.config_path = path;
        }
        if let Some(policy) = policy {
            let yaml = std::fs::read_to_string(&req.config_path).unwrap();
            std::fs::write(&req.config_path, format!("{yaml}video: {policy}\n")).unwrap();
        }
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &generic_value_stdout(media, non_strict), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        let receipt = run(&mut mock, &req);
        let case = format!("{policy:?} {media} {non_strict:?}");
        assert_eq!(receipt.result, ReceiptResult::Pass, "{case} {:?}", receipt.failure);
        let hints: Vec<_> = receipt
            .hints
            .iter()
            .filter(|hint| hint.code == "MEDIA_WITHHELD_GENERIC_VALUE")
            .collect();
        assert_eq!(hints.len(), usize::from(hinted), "{case}");
        assert_eq!(receipt.outcomes["media_withheld"], note, "{case}");
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        let next_lines: Vec<_> = report.lines().filter(|l| l.starts_with("- Next step:")).collect();
        if hinted {
            // main.rs prints hint.text to stderr as it is, so the in-memory text is the stderr line.
            assert_eq!(hints[0].text, format!("▸ media: {next}"));
            let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
            assert_eq!(json["hints"][0]["text"], format!("▸ media: {next}"));
            assert_eq!(next_lines, [format!("- Next step: {next}")], "{case} {report}");
            for text in [hints[0].text.as_str(), json["hints"].to_string().as_str(), next_lines[0]] {
                assert!(!text.contains(canary) && !text.contains("selected-"), "{case} {text}");
            }
        } else {
            assert!(next_lines.is_empty(), "{case} {report}");
        }
        assert_eq!(mock.remaining(), 0, "{case}");
        std::fs::remove_dir_all(repo).unwrap();
    }
}

// A check keeps its pass when the iOS text reader did not work, so the run itself must say that a cut text could pass.
#[test]
fn a_run_whose_text_reader_did_not_work_says_how_many_texts_were_not_checked() {
    let says = |which: &str, why: &str| {
        Some(format!("{which} checked for being drawn cut off, because QaReN's text reader {why}. A text drawn cut off could have passed. Look at the step screenshots, or run the check again. If this happens on every run, reinstall QaReN."))
    };
    let (late, broke) = ("did not start in time", "failed or ran out of time");
    for (drawn, notice) in [
        (r#"{"whole":0,"cut":0,"unread":0,"notRun":1,"causes":{"reader-not-ready":1}}"#, says("No text was", late)),
        (r#"{"whole":0,"cut":0,"unread":0,"notRun":2,"causes":{"reader-missing":2}}"#, says("No text was", late)),
        (r#"{"whole":2,"cut":0,"unread":0,"notRun":1,"causes":{"reader-not-ready":1}}"#, says("1 of 3 texts were not", late)),
        (r#"{"whole":0,"cut":0,"unread":2,"notRun":3,"causes":{"reader-timeout":2,"reader-unavailable":3}}"#, says("No text was", broke)),
        (r#"{"whole":1,"cut":0,"unread":3,"notRun":1,"causes":{"reader-timeout":1,"reader-failed":1,"not-read":1,"reader-not-ready":1}}"#, says("3 of 5 texts were not", broke)),
        (r#"{"whole":0,"cut":0,"unread":1,"notRun":0,"causes":{"budget":1}}"#, says("No text was", broke)),
        (r#"{"whole":1,"cut":0,"unread":1,"notRun":0,"causes":{"not-read":1}}"#, None),
        (r#"{"whole":0,"cut":0,"unread":0,"notRun":2,"causes":{"screenshot-withheld":1,"private-literal":1}}"#, None),
        (r#"{"whole":0,"cut":0,"unread":0,"notRun":1,"causes":{"platform":1}}"#, None),
    ] {
        let (repo, app) = app_repo();
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let stdout = pass_stdout().replacen(
            r#""recoveries":0}"#,
            &format!(r#""recoveries":0,"drawnText":{drawn}}}"#),
            1,
        );
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{drawn} {:?}", receipt.failure);
        // main.rs prints each hint's text to stderr as it is.
        let hints: Vec<_> = receipt
            .hints
            .iter()
            .filter(|hint| hint.code == "DRAWN_TEXT_NOT_CHECKED")
            .map(|hint| hint.text.clone())
            .collect();
        let expected: Vec<_> = notice.iter().map(|text| format!("▸ drawn text: {text}")).collect();
        assert_eq!(hints, expected, "{drawn}");
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        let (top, _) = report.split_once("## What was walked").unwrap();
        assert_eq!(notice.as_ref().is_some_and(|text| top.contains(text)), notice.is_some(), "{report}");
        assert_eq!(report.contains("checked for being drawn"), notice.is_some(), "{report}");
        assert_eq!(mock.remaining(), 0, "{drawn}");
        std::fs::remove_dir_all(repo).unwrap();
    }
}

// Intent: a Wait that passed under a possible cover is named to whoever reads the run, in the receipt
// and at the top of the report (approved plan for iOS Waits on covered elements, row R1.14).
#[test]
fn a_run_with_a_wait_that_may_be_covered_names_its_line() {
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let stdout = pass_stdout().replace(
        r#""line":1,"#,
        r#""line":1,"coverUnproven":"suspect","#,
    );
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    let notice = "Line 1 passed. Just after it, another view lay over the middle of its element and QaReN could not tell whether it hides it. Compare the step screenshot, taken at the pass.";
    // main.rs prints each hint's text to stderr as it is.
    let hints: Vec<_> = receipt
        .hints
        .iter()
        .filter(|hint| hint.code == "COVER_NOT_PROVEN")
        .map(|hint| hint.text.as_str())
        .collect();
    assert_eq!(hints, [format!("▸ covers: {notice}")]);
    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    let (top, _) = report.split_once("## What was walked").unwrap();
    assert!(top.contains(notice), "{report}");
    assert_eq!(mock.remaining(), 0);
    std::fs::remove_dir_all(repo).unwrap();
}

// R4
#[test]
fn a_recorded_check_with_a_test_pii_input_follows_the_declared_video_policy() {
    for policy in ["strict", "non-strict", "absent"] {
        let records = policy != "strict";
        let (repo, app) = app_repo();
        std::fs::write(
            app.join("plan.md"),
            "1. Fill \"name\" with input NAME (test-pii)\n",
        )
        .unwrap();
        let req = record_request(&repo, &app);
        if policy != "absent" {
            let yaml = std::fs::read_to_string(&req.config_path).unwrap();
            std::fs::write(&req.config_path, format!("{yaml}video: {policy}\n")).unwrap();
        }
        let mut mock = MockRunner::new();
        script_preflight_requiring(&mut mock, &repo, &["NAME"], &["NAME"]);
        script_provision(&mut mock);
        script_drift_status(&mut mock);
        if records {
            mock.expect_spawn_failure("recordVideo", "recorder spawn failure");
        }
        script_host_probe(&mut mock, UDID, hosts_absent());
        mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
        script_core_identity(&mut mock);
        script_teardown(&mut mock);
        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(vec![(
            "QAREN_INPUT_NAME".into(),
            "synthetic-name".into(),
        )]));

        let (receipt, events) =
            qaren::redact::with_input_scope(inputs, || run_with_events(&mut mock, &req));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert_eq!(labels(&mock).iter().any(|l| l.contains("record")), records);
        if records {
            assert_eq!(recording_stages(&events), ["running", "failed"]);
            assert_eq!(
                receipt.outcomes["video"],
                "unavailable(recorder did not spawn)"
            );
        } else {
            assert_eq!(recording_stages(&events), ["skipped"]);
            assert_eq!(
                receipt.outcomes["video"],
                "unavailable(runtime inputs withhold recording)"
            );
            assert_eq!(
                receipt.outcomes["video_next_step"],
                "Recording a run with runtime inputs requires non-strict rules, a TEST-PII-only inventory, and private output mode off. A standard run uses non-strict rules with no video key or with video: non-strict. Keep real secrets classified as SECRET."
            );
        }
    }
}

// R7
#[test]
fn record_leaves_the_core_request_unchanged() {
    let normalized = |mock: &MockRunner, repo: &Path| {
        let mut payload = core_request_payload(mock);
        for key in ["runId", "runDir", "lease", "t0"] {
            payload.as_object_mut().unwrap().remove(key);
        }
        serde_json::from_str::<serde_json::Value>(
            &payload
                .to_string()
                .replace(&repo.display().to_string(), "<repo>"),
        )
        .unwrap()
    };
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let plain = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(plain.result, ReceiptResult::Pass, "{:?}", plain.failure);
    let without = normalized(&mock, &repo);

    let (_, _, runner, repo) = recorded_ios_check(CmdOutput::success(""));
    let with = normalized(&runner.0, &repo);
    assert_eq!(with["videoPolicy"], without["videoPolicy"]);
    assert_eq!(with, without);
}

// Everything a recorded Android check runs until its recorder runs, or, below API 34, until its walk starts.
fn script_android_recorder_running(mock: &mut MockRunner, repo: &Path, api: u16) {
    script_android_preflight_api(mock, repo, ONE_EMULATOR, EMULATOR, &[], &[], api);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(mock, PREBUILD, 5000, 0);
    script_android_gradle_build(mock, GRADLE);
    script_android_launch(mock, 0);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_drift_status(mock);
    if api >= 34 {
        mock.expect_run("shell rm -f", CmdOutput::success(""));
        mock.expect_spawn(
            "shell screenrecord --time-limit 0 --bit-rate 4000000",
            Spawned {
                pid: 7100,
                pgid: 7100,
            },
        );
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("adb shell screenrecord"));
        mock.expect_run("shell pgrep -f", CmdOutput::success("42\n"));
    }
}

// Everything a recorded Android check runs until its walk is over; `walk` gets the admission time and gives the core's lines.
fn script_recorded_android_walk(
    mock: &mut MockRunner,
    repo: &Path,
    api: u16,
    exit: i32,
    walk: impl FnOnce(u64) -> String,
) {
    script_android_recorder_running(mock, repo, api);
    let stdout = walk(mock.now_epoch_ms() + 4_100);
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(exit));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
}

// The same until its encode, with a clean stop and pull of the recording.
fn script_recorded_android_check(
    mock: &mut MockRunner,
    repo: &Path,
    api: u16,
    exit: i32,
    walk: impl FnOnce(u64) -> String,
) {
    script_recorded_android_walk(mock, repo, api, exit, walk);
    if api >= 34 {
        mock.expect_run(
            "adb version",
            CmdOutput::success("Android Debug Bridge version 1.0.41"),
        );
        mock.expect_run("shell pkill -INT -f", CmdOutput::success(""));
        mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        mock.expect_run("pull", CmdOutput::success(""));
        mock.expect_run("shell rm -f", CmdOutput::success(""));
    }
    script_android_app_identity(mock, 4242, &hex_sha256(b"built apk"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
    script_borrowed_release(mock, false);
}

// R3
#[test]
fn a_recorded_android_check_records_on_api_34_and_says_why_not_below() {
    for api in [34, 33] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.record = true;
        let mut runner = RecordedCheck(android_mock(), false, false, None);
        let mock = &mut runner.0;
        script_recorded_android_check(mock, &repo, api, 0, recorded_check_stdout);
        if api >= 34 {
            script_encode(mock, CmdOutput::success(""));
        }

        let receipt = run(&mut runner, &req);

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
        no_ios_or_expo_android_build(&runner.0);
        if api >= 34 {
            assert_subsequence(
                &labels(&runner.0),
                &[
                    "adb-screenrecord",
                    "core-walk",
                    "adb-device-pkill",
                    "adb-pull",
                ],
            );
            assert_eq!(receipt.cleanup["recorder"], "removed");
            assert_eq!(receipt.outcomes["video"], "available");
            assert_eq!(receipt.outcomes["video_file"], "media/video-published.mp4");
            assert!(!receipt.outcomes.contains_key("video_next_step"));
        } else {
            assert!(!labels(&runner.0).iter().any(|l| l == "adb-screenrecord"));
            assert_eq!(
                receipt.outcomes["video"],
                "unavailable(Android API <34 stops screen recording at 180 s)"
            );
            assert_eq!(
                receipt.outcomes["video_next_step"],
                "use an emulator with API 34 or later to record"
            );
            assert!(!receipt.outcomes.contains_key("video_file"));
        }
    }
}

const RUNNER_SEEN: &str = "qa704.seen@example.test";
const RUNNER_REFUSAL: &str = "**Refusal:** RN\\_ANDROID\\_RUNNER\\_DOWN: QaReN reported a build failure for its Android runner. Check that the Android SDK and a JDK are installed on the machine that ran QaReN, then run it again.";

fn publish_runner_refusal(
    inputs: Option<std::sync::Arc<qaren::redact::InputValues>>,
    summary: &str,
) -> (qaren::receipt::Receipt, PathBuf, common::TempRepo) {
    let build = format!("Failed to start device runner: qaren-android-runner source build failed (gradlew assembleDebug assembleDebugAndroidTest in /opt/r). Ensure the Android SDK + a JDK are installed and on PATH. Command failed: {RUNNER_SEEN}");
    let result = serde_json::json!({
        "verdict": "REFUSED", "code": "RN_ANDROID_RUNNER_DOWN", "message": build
    });
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let stdout = format!("{}\n", envelope(2, "result", &result.to_string()));
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let req = request(&repo, &app, 30);
    let receipt = match inputs {
        Some(inputs) => qaren::redact::with_input_scope(inputs, || run(&mut mock, &req)),
        None => run(&mut mock, &req),
    };
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    let terminal = record.terminal.as_ref().unwrap();
    assert!(!terminal.cancelled);
    assert!(terminal.final_verification.matched);
    assert!(terminal.ownership_proven);

    let dir = req.runs_root.join(run_id());
    let pr = qaren::publish::PrRunRecord {
        video_policy: Default::default(),
        video_policy_source: None,
        non_strict_publication: None,
        number: 12,
        url: "https://github.com/o/r/pull/12".into(),
        head_ref_oid: "b".repeat(40),
        head_ref_name: "feat/tasks".into(),
        is_cross_repository: false,
        repo_root: repo.to_path_buf(),
        app_rel: "test-app".into(),
        platform: "ios".into(),
        app_id: "com.rndevagent.testapp".into(),
        device: "qaren-check".into(),
        tested_device: Default::default(),
        machine: None,
        plan_sha256: "e".repeat(64),
        plan_title: None,
        failing_picture_held: false,
        video: qaren::record::VideoStatus::Available,
        video_reason: None,
        video_interruption: None,
        video_continuity: Vec::new(),
        video_publication: qaren::record::VideoPublication::Eligible,
        video_withholding_reason: None,
        tested_older_commit: false,
        blocks: Vec::new(),
        identity_values: Vec::new(),
        proof_in_description: false,
        keep_blocks_local: false,
    };
    std::fs::write(dir.join("pr.json"), serde_json::to_vec(&pr).unwrap()).unwrap();
    let mut publisher = qaren::exec::MockRunner::new();
    publisher.expect_run(
        "gh pr comment 12 -R github.com/o/r",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-1\n"),
    );
    publisher.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(&"b".repeat(40)),
    );
    publisher.expect_run(
        "gh pr edit 12 -R github.com/o/r --remove-label needs-qa",
        CmdOutput::success(""),
    );
    let published = qaren::publish::publish(
        &mut publisher,
        &req.runs_root,
        &run_id(),
        &qaren::redact::MachineIdentity::default(),
    );
    assert_eq!(
        published.result,
        ReceiptResult::Published,
        "{:?}",
        published.failure
    );
    assert_eq!(publisher.remaining(), 0);
    let calls = &publisher.calls;
    let comment_calls = calls
        .iter()
        .filter(|call| {
            call.args
                .windows(2)
                .any(|pair| pair[0] == "--body-file" && pair[1] == "comment.md")
        })
        .count();
    assert_eq!(comment_calls, 1);
    for call in calls {
        assert!(!call.args.join(" ").contains(RUNNER_SEEN), "{call:?}");
    }
    let comment = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(comment.lines().any(|line| line == summary), "{comment}");
    assert!(!comment.contains("Failing step"), "{comment}");
    assert!(!comment.contains(RUNNER_SEEN), "{comment}");
    (receipt, dir, repo)
}

#[test]
fn a_runner_build_refusal_reaches_the_comment_only_as_its_fixed_summary() {
    let (receipt, dir, _repo) = publish_runner_refusal(None, RUNNER_REFUSAL);
    assert!(receipt.failure.unwrap().detail.contains(RUNNER_SEEN));
    for file in ["run.json", "report.md"] {
        let local = std::fs::read_to_string(dir.join(file)).unwrap();
        assert!(local.contains(RUNNER_SEEN), "{file}: {local}");
    }
}

#[test]
fn a_masked_runner_code_publishes_the_omission_notice() {
    let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
        std::ffi::OsString::from("QAREN_INPUT_UNUSED"),
        std::ffi::OsString::from("RUNNER"),
    )]));
    let (_, dir, _repo) = publish_runner_refusal(
        Some(inputs),
        "**Refusal:** Details omitted from this comment. Ask the run owner to review the failure locally.",
    );
    let stored = std::fs::read_to_string(dir.join("run.json")).unwrap();
    assert!(stored.contains("RN_ANDROID_[REDACTED_INPUT]_DOWN"), "{stored}");
    assert!(stored.contains(RUNNER_SEEN), "{stored}");
}

// A cached APK, an Android check request, and the preflight through the dependency install.
fn android_reuse_check() -> (RunRequest, MockRunner, common::TempRepo) {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    (req, mock, repo)
}

// Metro's count files as the drain writes them: the values before the launch, then raised by it.
fn seed_android_counts(mock: &mut MockRunner, runs_root: &Path) {
    let logs = runs_root.join(run_id()).join("logs");
    mock.observe = Some(Box::new(move |spec| {
        let (requests, outcomes) = match spec.label.as_str() {
            "metro-manifest" => ("3\n", "5 7\n"),
            "adb-am-start" => ("4\n", "6 8\n"),
            _ => return,
        };
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("metro.bundle-requests"), requests).unwrap();
        std::fs::write(logs.join("metro.bundle-outcomes"), outcomes).unwrap();
    }));
}

#[test]
fn android_check_passes_the_bundle_counts_read_before_the_launch() {
    let (req, mut mock, _repo) = android_reuse_check();
    seed_android_counts(&mut mock, &req.runs_root);
    script_android_reuse_walk_teardown(&mut mock);

    let (receipt, _) = run_with_events(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let request: serde_json::Value = serde_json::from_str(mock.piped_stdin_text(0).trim()).unwrap();
    let counts = &request["payload"]["target"]["metroBundleRequests"];
    assert_eq!(counts["atLaunch"], 3, "{counts}");
    assert_eq!(counts["completedAtLaunch"], 5, "{counts}");
    assert_eq!(counts["failedAtLaunch"], 7, "{counts}");
    assert!(counts["path"]
        .as_str()
        .unwrap()
        .ends_with("/logs/metro.bundle-requests"));
    assert!(counts["outcomesPath"]
        .as_str()
        .unwrap()
        .ends_with("/logs/metro.bundle-outcomes"));
    assert!(!receipt.outcomes.contains_key("bundle_request_count"));
}

#[test]
fn android_check_passes_its_own_launch_url_to_the_core() {
    let (req, mut mock, _repo) = android_reuse_check();
    seed_android_counts(&mut mock, &req.runs_root);
    script_android_reuse_walk_teardown(&mut mock);

    let (receipt, _) = run_with_events(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    let request: serde_json::Value = serde_json::from_str(mock.piped_stdin_text(0).trim()).unwrap();
    assert_eq!(
        request["payload"]["target"]["androidLaunchUrl"],
        "rndatest://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8791%2F%3FdisableOnboarding%3D1&disableFab=1&__expo_disable_fab=1&__expo_disable_auto_launch=1"
    );
}

#[test]
fn android_request_probe_runs_only_with_fifteen_seconds_of_warm_up_left() {
    for advance in [15_000, 16_000] {
        let (req, mut mock, _repo) = android_reuse_check();
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(
            &req.config_path,
            format!("{config}\ndeadlines:\n  build_seconds: 30\n"),
        )
        .unwrap();
        mock.advance_on = Some(("install -r -d".into(), advance));
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_app_not_installed(&mut mock);
        script_android_install_launch_probe(
            &mut mock,
            0,
            (advance == 15_000).then(|| CmdOutput {
                timed_out: true,
                duration_ms: 5_000,
                ..Default::default()
            }),
            |_| {},
        );
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        script_android_walk_release(&mut mock, false);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            receipt.outcomes.get("dev_menu_defaults").map(String::as_str),
            Some("unconfirmed (budget)")
        );
        let labels = labels(&mock);
        let probes: Vec<_> = mock
            .calls
            .iter()
            .filter(|c| c.label == "metro-request-probe")
            .collect();
        let warmup = &receipt.outcomes["manifest_warmup"];
        if advance == 15_000 {
            assert_eq!(probes.len(), 1);
            assert_eq!(probes[0].timeout_seconds, 5);
            assert!(
                warmup.contains("request_probe_timed_out=true; request_probe_limit_ms=5000"),
                "{warmup}"
            );
            assert!(
                receipt.outcomes["metro-request-probe_attempt_1"].contains("timeout_seconds=5"),
                "{:?}",
                receipt.outcomes
            );
            assert_subsequence(
                &labels,
                &["metro-request-probe", "metro-manifest", "adb-am-start"],
            );
        } else {
            assert!(probes.is_empty());
            assert!(warmup.contains("request_probe_limit_ms=0"), "{warmup}");
            assert_subsequence(&labels, &["metro-manifest", "adb-am-start"]);
        }
        assert!(!labels
            .iter()
            .any(|label| label.contains("watchman") || label.contains("volume")));
    }
}

fn android_private_inputs_without_devmenu() -> usize {
    let (req, mut mock, _repo) = android_reuse_check();
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(&mut mock);
    script_android_install_launch_probe(&mut mock, 0, Some(CmdOutput::success("")), |mock| {
        mock.expect_run("get-current-user", CmdOutput::success("10\n"));
    });
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    mock.private_inputs.len()
}

#[test]
fn android_check_writes_and_reads_back_dev_menu_preferences_before_start() {
    let written = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n";
    assert_eq!(written.len(), 115);
    let baseline = android_private_inputs_without_devmenu();

    let (req, mut mock, _repo) = android_reuse_check();
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(&mut mock);
    script_android_install_launch_probe(&mut mock, 0, Some(CmdOutput::success("")), |mock| {
        mock.expect_run("get-current-user", CmdOutput::success("0\n"));
        mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
        mock.expect_run("run-as", CmdOutput::failed(3, ""));
        mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
        mock.expect_run("run-as", CmdOutput::success(""));
        mock.expect_run("run-as", CmdOutput::success(written));
        mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
    });
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let labels = labels(&mock);
    assert_subsequence(
        &labels,
        &[
            "adb-install",
            "adb-devmenu-user",
            "adb-devmenu-pidof",
            "adb-devmenu-prefs-read",
            "adb-devmenu-pidof",
            "adb-devmenu-prefs-write",
            "adb-devmenu-prefs-read",
            "adb-devmenu-pidof",
            "adb-am-start",
        ],
    );
    let am_start = labels.iter().position(|l| l == "adb-am-start").unwrap();
    assert_eq!(
        &labels[am_start - 7..=am_start],
        &[
            "adb-devmenu-user",
            "adb-devmenu-pidof",
            "adb-devmenu-prefs-read",
            "adb-devmenu-pidof",
            "adb-devmenu-prefs-write",
            "adb-devmenu-prefs-read",
            "adb-devmenu-pidof",
            "adb-am-start",
        ]
    );
    assert_eq!(mock.private_inputs.len(), baseline + 3);
    assert_eq!(
        &mock.private_inputs[baseline..],
        &[
            Vec::<u8>::new(),
            written.as_bytes().to_vec(),
            Vec::<u8>::new(),
        ]
    );
    let write = mock
        .calls
        .iter()
        .find(|c| c.label == "adb-devmenu-prefs-write")
        .unwrap();
    assert!(write.rendered().contains("-eq 115"), "{}", write.rendered());
    assert!(
        !receipt.outcomes.contains_key("dev_menu_defaults"),
        "{:?}",
        receipt.outcomes
    );
}

#[test]
fn android_check_records_unconfirmed_read_and_continues_launch() {
    for (case, read_output) in [
        (
            "not-debuggable",
            CmdOutput::failed(1, "run-as: package not debuggable\n"),
        ),
        ("not-regular-file", CmdOutput::failed(4, "")),
    ] {
        let (req, mut mock, _repo) = android_reuse_check();
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_app_not_installed(&mut mock);
        script_android_install_launch_probe(&mut mock, 0, Some(CmdOutput::success("")), |mock| {
            mock.expect_run("get-current-user", CmdOutput::success("0\n"));
            mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
            mock.expect_run("run-as", read_output);
        });
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        script_android_walk_release(&mut mock, false);

        let receipt = run(&mut mock, &req);

        assert_eq!(
            receipt.result,
            ReceiptResult::Pass,
            "{case}: {:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        let devmenu: Vec<&str> = mock
            .calls
            .iter()
            .filter(|c| c.label.starts_with("adb-devmenu-"))
            .map(|c| c.label.as_str())
            .collect();
        assert_eq!(
            devmenu,
            [
                "adb-devmenu-user",
                "adb-devmenu-pidof",
                "adb-devmenu-prefs-read"
            ],
            "{case}"
        );
        assert!(
            mock.calls.iter().any(|c| c.label == "adb-am-start"),
            "{case}"
        );
        assert_eq!(
            receipt.outcomes.get("dev_menu_defaults").map(String::as_str),
            Some("unconfirmed (read)"),
            "{case}"
        );
        assert!(
            !mock.private_inputs.iter().any(|b| b.starts_with(b"<?xml")),
            "{case}"
        );
    }
}

#[test]
fn android_check_dev_menu_preference_guards_record_unconfirmed_notes_without_failing() {
    let prefs_false = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n";
    let prefs_true = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"true\" />\n</map>\n";
    let prefs_with_string = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name=\"other\">value</string>\n    <boolean name=\"showFab\" value=\"true\" />\n</map>\n";
    let timed_out = || CmdOutput {
        timed_out: true,
        duration_ms: 10_000,
        ..Default::default()
    };

    type Case<'a> = (&'a str, Option<&'a str>, bool, Box<dyn FnOnce(&mut MockRunner) + 'a>);
    let cases: Vec<Case<'_>> = vec![
        (
            "first-pidof-running",
            Some("unconfirmed (app running)"),
            false,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::success("4242\n"));
            }),
        ),
        (
            "first-pidof-unreadable",
            Some("unconfirmed (process unreadable)"),
            false,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, "error: device offline\n"));
            }),
        ),
        (
            "second-pidof-running",
            Some("unconfirmed (app running)"),
            false,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(prefs_true));
                mock.expect_run("shell pidof", CmdOutput::success("4242\n"));
            }),
        ),
        (
            "string-entry-in-file",
            Some("unconfirmed (file)"),
            false,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(prefs_with_string));
            }),
        ),
        (
            "sentinel-text-is-not-absent",
            Some("unconfirmed (file)"),
            false,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success("QAREN_NO_DEVMENU_PREFS\n"));
            }),
        ),
        (
            "write-timeout-confirmed-by-readback",
            None,
            true,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(prefs_true));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", timed_out());
                mock.expect_run("run-as", CmdOutput::success(prefs_false));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
            }),
        ),
        (
            "write-ok-readback-still-true",
            Some("unconfirmed (readback)"),
            true,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(prefs_true));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(""));
                mock.expect_run("run-as", CmdOutput::success(prefs_true));
            }),
        ),
        (
            "write-timeout-readback-still-true",
            Some("unconfirmed (write)"),
            true,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(prefs_true));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", timed_out());
                mock.expect_run("run-as", CmdOutput::success(prefs_true));
            }),
        ),
        (
            "secondary-user-10",
            Some("unconfirmed (user)"),
            false,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("10\n"));
            }),
        ),
        (
            "backup-file-present",
            Some("unconfirmed (backup)"),
            false,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::failed(5, ""));
            }),
        ),
        (
            "third-pidof-running-after-readback",
            Some("unconfirmed (app running)"),
            true,
            Box::new(|mock| {
                mock.expect_run("get-current-user", CmdOutput::success("0\n"));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(prefs_true));
                mock.expect_run("shell pidof", CmdOutput::failed(1, ""));
                mock.expect_run("run-as", CmdOutput::success(""));
                mock.expect_run("run-as", CmdOutput::success(prefs_false));
                mock.expect_run("shell pidof", CmdOutput::success("4242\n"));
            }),
        ),
    ];

    let baseline = android_private_inputs_without_devmenu();
    for (case, expected_note, expects_write, script) in cases {
        let (req, mut mock, _repo) = android_reuse_check();
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_app_not_installed(&mut mock);
        script_android_install_launch_probe(&mut mock, 0, Some(CmdOutput::success("")), script);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        script_android_walk_release(&mut mock, false);

        let receipt = run(&mut mock, &req);

        assert_eq!(
            receipt.result,
            ReceiptResult::Pass,
            "{case}: {:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(
            mock.calls.iter().any(|c| c.label == "adb-am-start"),
            "{case}"
        );
        assert_eq!(
            receipt.outcomes.get("dev_menu_defaults").map(String::as_str),
            expected_note,
            "{case}: {:?}",
            receipt.outcomes
        );
        let has_xml_write = mock.private_inputs.iter().any(|b| b.starts_with(b"<?xml"));
        assert_eq!(has_xml_write, expects_write, "{case}");
        if case == "secondary-user-10" {
            let devmenu: Vec<&str> = mock
                .calls
                .iter()
                .filter(|c| c.label.starts_with("adb-devmenu-"))
                .map(|c| c.label.as_str())
                .collect();
            assert_eq!(devmenu, ["adb-devmenu-user"]);
            assert_eq!(mock.private_inputs.len(), baseline);
        }
    }
}

// An Android check whose core refuses at the admission, then the ordinary teardown.
fn script_android_launch_refused(mock: &mut MockRunner, refusal: &serde_json::Value) {
    script_android_reuse_launch(mock, 0);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
    script_android_walk_result(
        mock,
        &(envelope(2, "result", &refusal.to_string()) + "\n"),
        4,
    );
    script_borrowed_release(mock, false);
}

#[test]
fn midwalk_front_name_keeps_refusal_and_uncertain_guidance_separate() {
    let codes = [
        ("ANDROID_WALK_PLAY_PROTECT_IN_FRONT", "play-protect-prompt",
         "front: system-dialog (com.android.vending); reason: play-protect-prompt",
         "Run qaren check again once the app can stay in front and repeating earlier steps is safe. If it recurs, report the code and run id."),
        ("ANDROID_WALK_NOT_RESPONDING_IN_FRONT", "not-responding-dialog",
         "front: system-dialog; reason: not-responding; process: system-ui",
         "Android's own \"isn't responding\" dialog is in front of the app, and QaReN never answers it. Press Wait on the device, in every such dialog, and check that none comes back; then run again. If one comes back on an emulator, stop other heavy work on the computer or restart the emulator first."),
        ("ANDROID_WALK_NOT_RESPONDING_IN_FRONT", "not-responding-dialog",
         "front: system-dialog; reason: not-responding; process: app-under-test",
         "Android's own \"isn't responding\" dialog is in front, and it is about the app under test: the app stopped answering Android. QaReN never answers the dialog. Press Close app in the dialog on the device, then run again. If it comes back, look for what blocks the app's main thread at that point."),
        ("ANDROID_WALK_OTHER_APP_IN_FRONT", "other-app", "front: other-app",
         "Bring the app under test to the front, then run again."),
        ("ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT", "system-dialog", "front: system-dialog",
         "Resolve the system dialog on the device. Run again when the app is in front."),
        ("ANDROID_WALK_LAUNCHER_IN_FRONT", "launcher", "front: launcher; app: running; waited 60 s",
         "Open the app under test from the Android launcher, then run again."),
        ("ANDROID_APP_NOT_READY", "app-not-ready",
         "the app was opened, but QaReN could not read its screen; front: app; waited 60 s",
         "QaReN opened the app and kept trying to read it, but its screen never became readable. QaReN's runner is not the cause. Look at the device: if the app is still starting, wait until its first screen is up, then run again; on an emulator that has just started, stop other heavy work on the computer first. If the app stays stuck there, look for what blocks its main thread while it starts."),
    ];
    for (code, cause, message, next_action) in codes {
        let (req, mut mock, _repo) = android_reuse_check();
        let wire = serde_json::json!({"verdict": "REFUSED", "code": code, "message": message});
        if code == "ANDROID_WALK_PLAY_PROTECT_IN_FRONT" {
            script_android_reuse_launch(&mut mock, 0);
            script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
            let mut wire = wire;
            wire["failure"] = serde_json::json!({"step": 2, "seen": message});
            let stdout = format!(
                "{}\n{}\n",
                envelope(2, "admitted", "{}"),
                envelope(3, "result", &wire.to_string())
            );
            script_android_walk_result(&mut mock, &stdout, 4);
            script_borrowed_release(&mut mock, false);
        } else {
            script_android_launch_refused(&mut mock, &wire);
        }
        let (receipt, _) = run_with_events(&mut mock, &req);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(failure.code, FailureCode::DeviceUnavailable);
        assert_eq!(failure.subreason.as_deref(), Some(cause));
        assert_eq!(failure.detail, format!("{code}: {message}"));
        assert_eq!(failure.next_action, next_action);
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_eq!(mock.remaining(), 0);
    }

    let (req, mut mock, _repo) = android_reuse_check();
    script_android_reuse_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    let ledger = HELD_FAIL.replace(
        r#""seen":"no Tasks","kind":"step"}"#,
        r#""seen":"ACTION_OUTCOME_UNCERTAIN; front: system-dialog (com.android.vending)","kind":"step","subreason":"dispatch-unconfirmed"}"#,
    );
    let stdout = format!("{}\n{}\n", envelope(2, "admitted", "{}"), envelope(3, "result", &ledger));
    script_android_walk_result(&mut mock, &stdout, 1);
    script_borrowed_release(&mut mock, false);
    let (receipt, _) = run_with_events(&mut mock, &req);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(receipt.result, ReceiptResult::Fail);
    assert_eq!(failure.code, FailureCode::PlanStepFailed);
    assert_eq!(failure.subreason.as_deref(), Some("dispatch-unconfirmed"));
    assert!(failure.detail.contains("front: system-dialog (com.android.vending)"));
    assert!(failure.next_action.as_str().contains("review any available evidence without repeating the action"));
    assert!(!failure.next_action.as_str().contains("then run again"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let request: serde_json::Value =
        serde_json::from_str(mock.piped_stdin_text(0).trim()).unwrap();
    assert_eq!(
        request["payload"]["stepBudgetMs"],
        req.budgets.step_seconds.saturating_mul(1000)
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_play_protect_decline_resume_held_by_a_stale_runner_names_the_runner_update() {
    let message =
        "front: system-dialog (com.android.vending); reason: play-protect-prompt; hold: runner-stale";
    let (req, mut mock, _repo) = android_reuse_check();
    script_android_reuse_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    let wire = serde_json::json!({
        "verdict": "REFUSED",
        "code": "ANDROID_WALK_PLAY_PROTECT_IN_FRONT",
        "message": message,
        "failure": {"step": 2, "seen": message},
    });
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", &wire.to_string())
    );
    script_android_walk_result(&mut mock, &stdout, 4);
    script_borrowed_release(&mut mock, false);
    let (receipt, _) = run_with_events(&mut mock, &req);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(failure.subreason.as_deref(), Some("play-protect-prompt"));
    assert_eq!(failure.detail, format!("ANDROID_WALK_PLAY_PROTECT_IN_FRONT: {message}"));
    assert!(failure.next_action.as_str().contains("update QaReN"), "{}", failure.next_action);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

fn android_refusal_run(
    facts: &serde_json::Value,
    private: Option<&str>,
) -> (qaren::receipt::Receipt, String) {
    android_refusal_run_as("CDP_NOT_CONNECTED", "admission refused", facts, private)
}

fn android_refusal_run_as(
    code: &str,
    message: &str,
    facts: &serde_json::Value,
    private: Option<&str>,
) -> (qaren::receipt::Receipt, String) {
    let (req, mut mock, _repo) = android_reuse_check();
    let refusal = serde_json::json!({
        "verdict": "REFUSED", "code": code, "message": message,
        "admission": facts
    });
    script_android_launch_refused(&mut mock, &refusal);
    let mut check = || {
        let (receipt, _) = run_with_events(&mut mock, &req);
        let json = receipt.to_json();
        (receipt, json)
    };
    let outcome = match private {
        Some(value) => {
            let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
                std::ffi::OsString::from("QAREN_INPUT_STATE"),
                std::ffi::OsString::from(value),
            )]));
            qaren::redact::with_input_scope(inputs, check)
        }
        None => check(),
    };
    assert_eq!(mock.remaining(), 0);
    outcome
}

// F2 (AI-72) on Android: the facts alone name `attach_unexplained`; a Metro proven gone keeps its own cause.
// The facts are the ones the core row "without a count signal the request is unknown" prints for Android
// (this scripted run has no launch counts). On the base behaviour this run ends as CORE_REFUSED with cause
// `attach_unexplained`.
#[test]
fn android_refused_target_list_with_metro_gone_keeps_the_metro_exit_cause() {
    let facts = serde_json::json!({
        "attempt": 1, "lastStarted": "attach", "lastCompleted": "none",
        "inner": "target_list_unreachable", "relaunches": 0, "relaunchFailed": false,
        "liveness": "alive", "bundleRequest": "unknown",
        "elapsedMs": 42, "remainingMs": 598458, "budgetMs": 598500
    });
    assert_eq!(
        qaren::failure::AdmissionCause::from_facts(
            &serde_json::from_value(facts.clone()).unwrap(),
            true
        ),
        Some(qaren::failure::AdmissionCause::AttachUnexplained)
    );
    let (req, mut mock, _repo) = android_reuse_check();
    let refusal = serde_json::json!({
        "verdict": "REFUSED", "code": "CDP_NOT_CONNECTED", "message": "admission refused",
        "admission": facts
    });
    script_android_reuse_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_drift_status(&mut mock);
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &(envelope(2, "result", &refusal.to_string()) + "\n"),
        Some(4),
    );
    script_core_identity(&mut mock);
    mock.exited_children.push((6000, 0));
    mock.refusing_ports.push(8791);
    script_drift_status(&mut mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    script_android_app_identity(&mut mock, 4242, &hex_sha256(b"built apk"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    // The launcher exited but is not collected yet: its row is a zombie with the recorded birth.
    mock.expect_run("ps -p 6000 -o lstart=", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 6000 -o stat=", CmdOutput::success("Z"));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    script_borrowed_release(&mut mock, false);

    let (receipt, _) = run_with_events(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let printed: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
    assert_eq!(printed["failure"]["code"], "BUNDLE_LOAD_FAILED");
    assert_eq!(printed["failure"]["phase"], "attach");
    assert_eq!(printed["failure"]["recovery"]["cause"], "metro_exited");
    assert_eq!(printed["failure"]["recovery"]["admission"], facts);
    assert_eq!(printed["next_action"], "inspect_metro_exit");
}

#[test]
fn android_admission_refusal_gets_a_typed_recovery_and_ios_keeps_the_generic_step() {
    let facts = serde_json::json!({
        "attempt": 5, "lastStarted": "attach", "lastCompleted": "retry_wait",
        "inner": "target_list_empty", "relaunches": 0, "relaunchFailed": false,
        "liveness": "dead", "elapsedMs": 137500, "remainingMs": 1061500, "budgetMs": 1199000
    });

    let (receipt, _) = android_refusal_run(&facts, None);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.phase, "attach");
    assert_eq!(failure.next_action.as_str(), "inspect_app_crash");
    let serialized = serde_json::to_value(&receipt).unwrap();
    let recovery = &serialized["failure"]["recovery"];
    assert_eq!(recovery["cause"], "app_process_dead");
    assert_eq!(recovery["action"], "inspect_app_crash");
    assert_eq!(recovery["admission"], facts);
    assert_eq!(recovery["ladder"].as_array().unwrap().len(), 5);
    assert_eq!(serialized["failure"]["next_action"], "inspect_app_crash");
    assert_eq!(serialized["next_action"], "inspect_app_crash");

    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let refusal = serde_json::json!({
        "verdict": "REFUSED", "code": "CDP_NOT_CONNECTED", "message": "admission refused",
        "admission": facts
    });
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &(envelope(2, "result", &refusal.to_string()) + "\n"),
        Some(4),
    );
    script_core_identity(&mut mock);
    script_teardown(&mut mock);
    let req = request(&repo, &app, 30);
    let (receipt, _) = run_with_events(&mut mock, &req);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.phase, "prove");
    assert_eq!(
        failure.next_action.as_str(),
        "resolve the refusal, then re-run"
    );
    let serialized = serde_json::to_value(&receipt).unwrap();
    assert!(serialized["failure"]
        .get("recovery")
        .is_none_or(serde_json::Value::is_null));
    let ledger: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(req.runs_root.join(run_id()).join("ledger.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(ledger["admission"], facts);
}

#[test]
fn android_admission_recovery_stays_private_inside_an_input_scope() {
    let facts = serde_json::json!({
        "attempt": 5, "lastStarted": "attach", "lastCompleted": "retry_wait",
        "inner": "target_readiness_timeout", "relaunches": 0, "relaunchFailed": false,
        "liveness": "alive", "bundleRequest": "not_received",
        "elapsedMs": 123500, "remainingMs": 1075500, "budgetMs": 1199000
    });
    let (receipt, json) = android_refusal_run(&facts, Some("alive"));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(!json.contains("alive"), "{json}");
    assert!(json.contains("bundle_not_requested"), "{json}");
    assert!(json.contains("retry_launch_once"), "{json}");
}

// AI-703: an uncertain step's final next action and recovery, end to end through `run`, per final state.
mod uncertain_ladder {
    use super::*;

    const KEYBOARD: &str = "The device runner refused the tap because of the on-screen keyboard";
    const DISPATCH: &str = "QaReN could not confirm the outcome of the action";
    const STOP: &str = " If you cannot establish whether the action took effect, leave the outcome unresolved and stop.";
    const REVIEW: &str = "review any available evidence without repeating the action, starting with this run's report.";
    const GENERIC: &str = "read the report, fix the app or the plan, then re-run";
    // Any text the core may put in the suggestion field; the owner never copies it.
    const LABEL: &str = "tap PRIVATE-label again";

    fn result(word: &str, suggestion: Option<&str>) -> String {
        let extra = suggestion
            .map(|s| format!(r#","suggestion":"{s}""#))
            .unwrap_or_default();
        HELD_FAIL.replace(
            r#""seen":"no Tasks","kind":"step"}"#,
            &format!(
                r#""seen":"ACTION_OUTCOME_UNCERTAIN; last observed on screen: PRIVATE-label","kind":"step","subreason":"{word}"{extra}}}"#
            ),
        )
    }

    fn held_review() -> String {
        format!(" This run recorded metro, simulator, device_lease for inspection; check qaren status {} for their current status.", run_id())
    }

    // The owed cleanup after the review; `held` adds the user's OK, `effects` the sentences for what this run recorded.
    fn cleanup(held: bool, effects: &str) -> String {
        let ok = if held { ", and only with the user's OK to end the hold and the inspection it keeps open" } else { "" };
        format!(" After reviewing the evidence{ok}, run qaren cleanup {} --json. It attempts to release this run's recorded resources.{effects} Check the cleanup receipt for the result.", run_id())
    }

    // The literal recovery: `owed` names the run when it still owes its own cleanup.
    fn recovery(owed: Option<&str>) -> serde_json::Value {
        let last = if owed.is_some() {
            "this failure reason alone does not select cleanup and a fresh qaren prepare; the cleanup this run owes is a separate obligation, named in next_action"
        } else {
            "this failure reason alone does not select cleanup and a fresh qaren prepare; this run's teardown was clean"
        };
        let rungs = [
            "a retry is not selected: a new qaren check or qaren pr starts the plan from its first step and can repeat an action that already took effect",
            "this failure reason alone does not select a restart of the app, Metro or the runner",
            "this failure reason alone does not select a device restart",
            "this failure reason alone does not select a native rebuild",
            last,
        ];
        let ladder: Vec<serde_json::Value> = rungs
            .iter()
            .enumerate()
            .map(|(i, text)| {
                serde_json::json!({"rung": i + 1, "applicable": false, "destroys_state": false,
                    "requires_user_ok": false, "instruction": text})
            })
            .collect();
        let mut value = serde_json::json!({
            "reason": "action_outcome_uncertain",
            "next_rung": null,
            "action": "check_action_effect",
            "automatic": false,
            "destroys_state": false,
            "requires_user_ok": false,
            "own_cleanup_required": owed.is_some(),
            "ladder": ladder,
        });
        if let Some(id) = owed {
            value["own_run_id"] = id.into();
        }
        value
    }

    fn assert_recovery(receipt: &qaren::receipt::Receipt, expected: &serde_json::Value) {
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(&serde_json::to_value(&receipt.recovery).unwrap(), expected);
        assert_eq!(&serde_json::to_value(&failure.recovery).unwrap(), expected);
        assert_eq!(receipt.next_action, failure.next_action.as_str());
        // What stdout prints: the serialized receipt carries the same values.
        let printed: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
        assert_eq!(&printed["recovery"], expected);
        assert_eq!(&printed["failure"]["recovery"], expected);
        assert_eq!(printed["next_action"], receipt.next_action.as_str());
        assert_eq!(printed["failure"]["next_action"], receipt.next_action.as_str());
    }

    // The run record keeps the walk failure: no new recovery value is stored, so older CLIs read it.
    fn assert_record_untouched(repo: &Path, words: &str, tail: &str) {
        let kept = RunRecord::load(&repo.join("runs"), &run_id())
            .unwrap()
            .failure
            .unwrap();
        assert_eq!(kept.next_action.as_str(), format!("{words}; {tail}"));
        assert!(kept.recovery.is_none());
    }

    #[test]
    fn c_a_clean_teardown_reviews_and_owes_nothing() {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_admitted_result(&mut mock, &repo, &result("dispatch-unconfirmed", None), 1);
        script_teardown(&mut mock);
        let mut req = request(&repo, &app, 30);
        req.hold = Some(false);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert!(receipt.held.is_none());
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.subreason.as_deref(), Some("dispatch-unconfirmed"));
        assert_eq!(failure.next_action.as_str(), format!("{DISPATCH}; {REVIEW}{STOP}"));
        assert_recovery(&receipt, &recovery(None));
        assert_record_untouched(&repo, DISPATCH, GENERIC);
    }

    #[test]
    fn c_a_ledger_suggestion_stays_evidence_and_is_not_copied() {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_admitted_result(
            &mut mock,
            &repo,
            &result("dispatch-unconfirmed", Some(LABEL)),
            1,
        );
        script_teardown(&mut mock);
        let mut req = request(&repo, &app, 30);
        req.hold = Some(false);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.suggestion.as_deref(), Some(LABEL));
        assert_eq!(failure.next_action.as_str(), format!("{DISPATCH}; {REVIEW}{STOP}"));
        assert_recovery(&receipt, &recovery(None));
    }

    #[test]
    fn h_a_held_run_reviews_then_owes_its_cleanup() {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_held_result(&mut mock, &repo, &result("keyboard-visible", None), 1);

        let receipt = run(&mut mock, &request(&repo, &app, 30));

        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert!(receipt.held.is_some());
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(
            failure.next_action.as_str(),
            format!("{KEYBOARD}; {REVIEW}{}{}{STOP}", held_review(), cleanup(true, " It may end the hold."))
        );
        assert_recovery(&receipt, &recovery(Some(&run_id())));
        assert_record_untouched(&repo, KEYBOARD, GENERIC);
    }

    #[test]
    fn h_a_held_run_with_a_pending_exit_stop_reviews_then_owes_its_cleanup() {
        let (repo, app) = app_repo();
        let _data = sim_log_store_fixture(&repo);
        let mut mock = MockRunner::new();
        script_preflight_inventory(
            &mut mock,
            &repo,
            "simctl list devices -j",
            &available_inventory("Booted"),
        );
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        script_provision_after_deps(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "admitted", "{}"),
            envelope(3, "result", &result("dispatch-unconfirmed", None))
        );
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(1));
        script_core_identity(&mut mock);
        script_drift_status(&mut mock);
        mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
        mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
        script_app_process_record(&mut mock, UDID);
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
        script_host_probe(&mut mock, UDID, hosts_absent());
        let mut req = request(&repo, &app, 30);
        req.device = Some(UDID.into());
        req.shutdown_device_on_exit = true;
        req.hold = Some(true);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert!(receipt.cleanup["simulator"].starts_with("held:"));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(
            failure.next_action.as_str(),
            format!(
                "{DISPATCH}; {REVIEW}{}{}{STOP}",
                held_review(),
                cleanup(true, " It may end the hold. It may shut the simulator down and remove its log store, as --shutdown-device-on-exit asked.")
            )
        );
        assert_recovery(&receipt, &recovery(Some(&run_id())));
    }

    fn with_unresolved_metro(repo: &Path, app: &Path, wire: &str, exit: i32) -> qaren::receipt::Receipt {
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, repo);
        script_admission(&mut mock);
        common::script_ios_deps(&mut mock);
        script_admission(&mut mock);
        script_non_dev_probe(&mut mock);
        script_app_presence(&mut mock, false);
        script_provision_after_probe(&mut mock);
        script_drift_status(&mut mock);
        script_host_probe(&mut mock, UDID, hosts_absent());
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "admitted", "{}"),
            envelope(3, "result", wire)
        );
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(exit));
        script_core_identity(&mut mock);
        script_drift_status(&mut mock);
        mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
        mock.expect_run(
            "git",
            CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
        );
        // The Metro group survives TERM and KILL, so the lease stays with the run.
        script_app_process_record(&mut mock, UDID);
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
        mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
        mock.expect_run("ps", CmdOutput::success("S\n"));
        mock.expect_run("lsof", CmdOutput::success("6001\n"));
        mock.expect_run("ps", CmdOutput::success("6000\n"));
        mock.expect_run("lstart=", CmdOutput::success(LSTART));
        mock.expect_run("stat=", CmdOutput::success("S"));
        mock.expect_run("/bin/kill", CmdOutput::success(""));
        mock.expect_run("lstart=", CmdOutput::success(LSTART));
        mock.expect_run("stat=", CmdOutput::success("S"));
        mock.expect_run("/bin/kill", CmdOutput::success(""));
        mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
        mock.expect_run("ps", CmdOutput::success("S\n"));
        script_host_probe(&mut mock, UDID, hosts_absent());
        let mut req = request(repo, app, 30);
        req.fresh_install = true;
        req.hold = Some(false);

        let receipt = run(&mut mock, &req);

        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert!(receipt.held.is_none());
        assert!(receipt.cleanup["metro"].starts_with("unresolved"));
        receipt
    }

    #[test]
    fn sent_capture_refusal_keeps_review_before_owed_cleanup() {
        let (repo, app) = app_repo();
        let wire = serde_json::json!({
            "verdict":"REFUSED", "code":"NATIVE_CAPTURE_UNAVAILABLE", "message":"Native capture is unavailable.",
            "path":"walk", "blocks":[{"key":"native-capture","outcome":"fail","source":"discovered"}],
            "steps":[{"block":"plan","origin":"plan","line":1,"attempt":1,"kind":"step","resolvedBy":"exact","t":40,"outcome":"fail","text":"Native capture is unavailable.","reason":"NATIVE_CAPTURE_UNAVAILABLE"}],
            "jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,
            "refusedPlanLine":1,"refusedLineSent":true,"failure":{"step":1,"seen":"Native capture is unavailable."}
        });
        let receipt = with_unresolved_metro(&repo, &app, &wire.to_string(), 4);
        assert_eq!(receipt.result, ReceiptResult::Refused);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused);
        assert_eq!(receipt.next_action, failure.next_action.as_str());
        assert_eq!(receipt.next_action, format!("{REVIEW}{}{STOP}", cleanup(false, "")));
    }

    #[test]
    fn u_an_unclean_unheld_run_reviews_then_owes_its_cleanup() {
        let (repo, app) = app_repo();
        let receipt = with_unresolved_metro(&repo, &app, &result("dispatch-unconfirmed", None), 1);
        assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(
            failure.next_action.as_str(),
            format!("{DISPATCH}; {REVIEW}{}{STOP}", cleanup(false, ""))
        );
        assert_recovery(&receipt, &recovery(Some(&run_id())));
        assert_record_untouched(&repo, DISPATCH, GENERIC);
    }
}

#[test]
fn android_restart_refusals_get_their_own_receipts() {
    for (code, started, relaunches, failed, blocked, liveness, request, cause, action) in [
        (
            "CDP_NOT_CONNECTED",
            "attach",
            1,
            false,
            None,
            "dead",
            None,
            "app_process_dead_after_restart",
            "inspect_app_crash",
        ),
        (
            "CDP_NOT_CONNECTED",
            "relaunch",
            1,
            true,
            None,
            "dead",
            Some("not_received"),
            "app_restart_failed",
            "check_device_connection",
        ),
        (
            "BUSY_FOREIGN_FLOW",
            "relaunch",
            0,
            false,
            Some("driver_busy"),
            "alive",
            Some("not_received"),
            "app_restart_blocked_by_driver",
            "wait_for_other_driver",
        ),
        (
            "CDP_NOT_CONNECTED",
            "relaunch",
            0,
            false,
            Some("device_unreadable"),
            "probe_failed",
            None,
            "app_restart_blocked_unreadable",
            "check_device_connection",
        ),
    ] {
        let mut facts = serde_json::json!({
            "attempt": 6, "lastStarted": started, "lastCompleted": "retry_wait",
            "inner": "target_readiness_timeout", "relaunches": relaunches, "relaunchFailed": failed,
            "liveness": liveness, "elapsedMs": 120000, "remainingMs": 1079000, "budgetMs": 1199000
        });
        if let Some(word) = blocked {
            facts["relaunchBlocked"] = word.into();
        }
        if let Some(word) = request {
            facts["bundleRequest"] = word.into();
        }
        let (receipt, _) = android_refusal_run_as(code, "admission refused", &facts, None);
        assert_eq!(receipt.result, ReceiptResult::Refused);
        let serialized = serde_json::to_value(&receipt).unwrap();
        let recovery = &serialized["failure"]["recovery"];
        let expected = qaren::failure::AdmissionCause::from_facts(
            &serde_json::from_value(facts.clone()).unwrap(),
            true,
        )
        .unwrap();
        assert_eq!(recovery["cause"], cause, "{facts}");
        assert_eq!(recovery["action"], action, "{facts}");
        assert_eq!(recovery["instruction"], expected.action().2, "{facts}");
        assert_eq!(recovery["admission"], facts);
        let rungs: Vec<u64> = recovery["ladder"]
            .as_array()
            .unwrap()
            .iter()
            .map(|rung| rung["rung"].as_u64().unwrap())
            .collect();
        assert_eq!(rungs, [1, 2, 3, 4, 5], "{recovery}");
        assert_eq!(serialized["failure"]["phase"], "attach");
        assert_eq!(serialized["next_action"], action);
    }
    // A strict input: the core withholds its text; the receipt keeps the restart's cause and no input value.
    let facts = serde_json::json!({
        "attempt": 6, "lastStarted": "relaunch", "lastCompleted": "retry_wait",
        "inner": "target_readiness_timeout", "relaunches": 1, "relaunchFailed": true,
        "liveness": "dead", "bundleRequest": "not_received",
        "elapsedMs": 32000, "remainingMs": 207000, "budgetMs": 239000
    });
    let (receipt, json) = android_refusal_run_as(
        "CDP_NOT_CONNECTED",
        "[private output withheld]",
        &facts,
        Some("t3canary"),
    );
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(!json.contains("t3canary"), "{json}");
    assert!(json.contains("app_restart_failed"), "{json}");
    let facts = serde_json::json!({
        "attempt": 6, "lastStarted": "attach", "lastCompleted": "retry_wait",
        "inner": "target_readiness_timeout", "relaunches": 1, "relaunchFailed": false,
        "liveness": "alive", "bundleRequest": "not_received",
        "elapsedMs": 181500, "remainingMs": 1017500, "budgetMs": 1199000
    });
    let (receipt, json) = android_refusal_run(&facts, Some("alive"));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(!json.contains("alive"), "{json}");
    assert!(
        json.contains("bundle_not_requested_after_restart"),
        "{json}"
    );
    assert!(json.contains("check_metro_reachable"), "{json}");
}

// AI-468: QaReN reclaims the leased simulator from a foreign runner app, before dependencies and before the walk.
const STANDIN: &str = "dev.qaren.ai468.standin.xctrunner";

fn runner_app_found(pid: u32) -> CmdOutput {
    driver_check_answer(
        "ios",
        "busy",
        Some(serde_json::json!({
            "reason": "driver_on_selected_device", "pid": pid, "driver": "maestro_ios_runner",
            "birth": {"seconds": 1_700_000_000u64 + u64::from(pid), "micros": 123}
        })),
    )
}

// Three answers that find the runner app `pid`, its proof and the stop; `remove` adds the removal.
fn script_runner_app_reclaim(mock: &mut MockRunner, pid: u32, remove: bool) {
    for _ in 0..3 {
        mock.expect_run("--check driver", runner_app_found(pid));
    }
    mock.expect_run(
        &format!("simctl spawn {UDID} launchctl list"),
        CmdOutput::success(&format!(
            "PID\tStatus\tLabel\n1\t0\tcom.apple.SpringBoard\n{pid}\t0\tUIKitApplication:{STANDIN}[8a1c][rb-legacy]\n"
        )),
    );
    mock.expect_run(
        &format!("--internal-process-observation {pid}"),
        CmdOutput::success(
            &serde_json::json!({
                "v": 1, "pid": pid, "birth": {"seconds": 1_700_000_000u64 + u64::from(pid), "micros": 123},
                "executable": format!("/Users/t/Library/Developer/CoreSimulator/Devices/{UDID}/data/Containers/Bundle/Application/9D2C/maestro-driver-iosUITests-Runner.app/maestro-driver-iosUITests-Runner")
            })
            .to_string(),
        ),
    );
    mock.expect_run(&format!("simctl terminate {UDID} {STANDIN}"), CmdOutput::success(""));
    if remove {
        mock.expect_run(&format!("simctl uninstall {UDID} {STANDIN}"), CmdOutput::success(""));
    }
}

fn assert_private_free(receipt: &qaren::receipt::Receipt) {
    let text = serde_json::to_string(receipt).unwrap();
    for private in [STANDIN, "standin", "9D2C", "maestro-driver-iosUITests-Runner.app"] {
        assert!(!text.contains(private), "{private} in the receipt");
    }
}

#[test]
fn check_stops_a_foreign_runner_app_before_dependencies_and_goes_on() {
    let (req, mut mock, repo) = driver_preflight_check("ios");
    script_runner_app_reclaim(&mut mock, 4242, false);
    script_driver_check(&mut mock, "ios", driver_check_answer("ios", "clear", None));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::failed(1, "fixture stop"));
    // Every command from the first scan on, the stop included, is dispatched under this run's durable lease.
    let mut runner = LeaseObservedRunner {
        mock,
        repo: repo.to_path_buf(),
        wire: None,
        observed: Vec::new(),
        expect_fresh_install: false,
    };

    let receipt = run(&mut runner, &req);

    let mock = &runner.mock;
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::DepsInstallFailed);
    assert_eq!(
        runner.observed[..8],
        [
            "driver-preflight",
            "driver-preflight",
            "driver-preflight",
            "simctl-launchctl",
            "driver-identity",
            "simctl-terminate",
            "driver-preflight",
            "pnpm-install"
        ]
    );
    assert_eq!(receipt.outcomes["driver_preflight"], "clear_after_recheck");
    assert!(receipt.outcomes["driver_preflight_detail"].starts_with("scans=4; "));
    assert_eq!(receipt.outcomes["driver_preflight_reclaim"], "reclaimed");
    assert_eq!(
        receipt.outcomes["driver_preflight_reclaim_detail"],
        "reclaim=terminate; reclaim_results=ok; reclaim_targets=maestro_ios_runner:4242; host_session=none"
    );
    assert!(!labels(mock).iter().any(|l| l == "simctl-uninstall"));
    assert_private_free(&receipt);
}

// A whole passing iOS check whose driver check before dependencies is clear; `attach` scripts the one before the walk.
fn script_walk_with_attach_check(mock: &mut MockRunner, repo: &Path, attach: impl FnOnce(&mut MockRunner)) {
    script_preflight(mock, repo);
    script_driver_check(mock, "ios", driver_check_answer("ios", "clear", None));
    script_provision(mock);
    attach(mock);
    script_drift_status(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(mock);
    script_teardown_core(mock, CmdOutput::success("1 1 S\n6000 6000 S\n"), false);
}

#[test]
fn a_runner_app_that_arrives_during_the_build_is_stopped_before_the_walk() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_walk_with_attach_check(&mut mock, &repo, |mock| {
        script_runner_app_reclaim(mock, 4300, false);
        mock.expect_run("--check driver", driver_check_answer("ios", "clear", None));
    });

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["driver_preflight"], "clear");
    assert!(!receipt.outcomes.contains_key("driver_preflight_reclaim"));
    assert_eq!(receipt.outcomes["driver_attach"], "clear_after_recheck");
    assert_eq!(receipt.outcomes["driver_attach_reclaim"], "reclaimed");
    assert_eq!(
        receipt.outcomes["driver_attach_reclaim_detail"],
        "reclaim=terminate; reclaim_results=ok; reclaim_targets=maestro_ios_runner:4300; host_session=none"
    );
    assert_subsequence(
        &labels(&mock),
        &["simctl-launch", "driver-attach-check", "simctl-terminate", "driver-attach-check", "core-walk"],
    );
    assert_private_free(&receipt);
}

#[test]
fn a_check_with_no_driver_makes_one_scan_before_the_walk() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_walk_with_attach_check(&mut mock, &repo, |mock| {
        mock.expect_run("--check driver", driver_check_answer("ios", "clear", None));
    });

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["driver_attach"], "clear");
    assert!(receipt.outcomes["driver_attach_detail"].starts_with("scans=1; "));
    assert_eq!(mock.calls.iter().filter(|c| c.label == "driver-attach-check").count(), 1);
    let attach = mock.calls.iter().find(|c| c.label == "driver-attach-check").unwrap();
    assert_eq!(attach.args[1..7], ["--platform", "ios", "--device", UDID, "--check", "driver"]);
    assert_subsequence(&labels(&mock), &["simctl-launch", "driver-attach-check", "core-walk"]);
}

#[test]
fn a_runner_app_that_keeps_coming_back_is_refused_before_the_walk_and_the_run_tears_down() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    // Stopped before dependencies; started again during the build; removed; started again.
    script_runner_app_reclaim(&mut mock, 4242, false);
    script_driver_check(&mut mock, "ios", driver_check_answer("ios", "clear", None));
    script_provision(&mut mock);
    script_runner_app_reclaim(&mut mock, 4300, true);
    for _ in 0..3 {
        mock.expect_run("--check driver", runner_app_found(4301));
    }
    // No core child ran: Metro is stopped and the lease released; no runner host was this run's.
    script_metro_teardown(&mut mock, UDID, None);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(!labels(&mock).iter().any(|l| l == "core-walk"));
    assert_eq!(receipt.outcomes["driver_preflight_reclaim"], "reclaimed");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        (failure.phase.as_str(), failure.code, failure.subreason.as_deref()),
        ("attach", FailureCode::DeviceBusy, Some("foreign-driver"))
    );
    assert!(failure.detail.starts_with("a Maestro iOS UI-test runner (host process 4301) was found on the selected device before the walk and no later scan proved it gone; driver=maestro_ios_runner; driver_pid=4301; scans=6; driver_scans=6; last_answer=driver; observed_ms="), "{}", failure.detail);
    assert!(failure.detail.ends_with("; host_session=none; reclaim=terminate,uninstall; reclaim_results=ok,ok; reclaim_targets=maestro_ios_runner:4242,maestro_ios_runner:4300; reclaim_reason=came_back"), "{}", failure.detail);
    assert_eq!(receipt.outcomes["driver_attach_reclaim"], "refused");
    // Refused before the walk began: the record never says it was walking.
    let record = RunRecord::load(&request(&repo, &app, 30).runs_root, &run_id()).unwrap();
    assert!(!record.history.iter().any(|h| h.phase == "walking"));
    assert_eq!(
        receipt.next_action.as_str(),
        "wait for the other automation session on this device to finish, then run the same command again; QaReN asked the simulator to stop the runner app it found there and then to remove it, and a UI driver was found again; QaReN did not stop any host process and did not restart or erase the device"
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let record = RunRecord::load(&request(&repo, &app, 30).runs_root, &run_id()).unwrap();
    assert!(record.resources.lease.is_none());
    assert_private_free(&receipt);
}

// AI-468: records the label of every command dispatched (an unscripted diagnostic too, which the mock answers
// without recording it) and, when `lose_lease_at` names a label, releases this run's device lease right before
// that command, as if another process had taken the lock.
struct Dispatches {
    mock: MockRunner,
    runs: PathBuf,
    labels: Vec<String>,
    lose_lease_at: Option<&'static str>,
}

impl Dispatches {
    fn see(&mut self, spec: &CmdSpec) {
        if self.lose_lease_at == Some(spec.label.as_str()) {
            self.lose_lease_at = None;
            let record = RunRecord::load(&self.runs, &run_id()).unwrap();
            let lease = record.resources.lease.expect("lease held at the reclaim");
            assert!(matches!(qaren::lease::release(&lease), qaren::buildplan::ReleaseOutcome::Removed));
            assert!(qaren::buildplan::read_holder(&lease.lock_dir).is_none());
        }
        self.labels.push(spec.label.clone());
    }
}

impl Runner for Dispatches {
    fn env_var(&self, name: &str) -> Option<String> {
        self.mock.env_var(name)
    }
    fn env_names(&self) -> Vec<String> {
        self.mock.env_names()
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.mock.adb_server_absent(port)
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.mock.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.mock.adb_server_devices(port)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        self.see(spec);
        self.mock.execute(spec, interruptible)
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.see(spec);
        self.mock.execute_private(spec, input, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.mock.start_held(pid)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.see(spec);
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.see(spec);
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: std::time::Duration) {
        self.mock.sleep(duration);
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.mock.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.mock.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        self.mock.cancellation()
    }
}

#[test]
fn a_check_that_no_longer_holds_its_lease_stops_nothing() {
    let (req, mut mock, repo) = driver_preflight_check("ios");
    for _ in 0..3 {
        mock.expect_run("--check driver", runner_app_found(4242));
    }
    mock.expect_run(
        &format!("simctl spawn {UDID} launchctl list"),
        CmdOutput::success(&format!(
            "PID\tStatus\tLabel\n1\t0\tcom.apple.SpringBoard\n4242\t0\tUIKitApplication:{STANDIN}[8a1c][rb-legacy]\n"
        )),
    );
    mock.expect_run(
        "--internal-process-observation 4242",
        CmdOutput::success(
            &serde_json::json!({
                "v": 1, "pid": 4242, "birth": {"seconds": 1_700_004_242u64, "micros": 123},
                "executable": format!("/Users/t/Library/Developer/CoreSimulator/Devices/{UDID}/data/Containers/Bundle/Application/9D2C/maestro-driver-iosUITests-Runner.app/maestro-driver-iosUITests-Runner")
            })
            .to_string(),
        ),
    );
    // The lease is lost between the proof reads and the stop, the latest moment the run proves it.
    let mut runner = Dispatches {
        mock,
        runs: req.runs_root.clone(),
        labels: Vec::new(),
        lose_lease_at: Some("driver-identity"),
    };

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.mock.remaining(), 0, "{:?}", runner.labels);
    assert!(!runner.labels.iter().any(|l| l == "simctl-terminate" || l == "simctl-uninstall"));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        (failure.phase.as_str(), failure.code, failure.subreason.as_deref()),
        ("preflight", FailureCode::DeviceBusy, Some("foreign-driver"))
    );
    assert!(failure.detail.ends_with("; host_session=none; reclaim=none; reclaim_reason=lease_unproven"), "{}", failure.detail);
    // The next step is the run's own, not the foreign owner's.
    assert_eq!(
        failure.next_action.as_str(),
        "run the same command again; this run could no longer prove that it holds the device lease, so QaReN did not act on the device and did not restart or erase it"
    );
    let _ = repo;
}

#[test]
fn an_android_check_makes_no_driver_check_before_the_walk() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);
    let mut runner = Dispatches {
        mock,
        runs: req.runs_root.clone(),
        labels: Vec::new(),
        lose_lease_at: None,
    };

    let receipt = run(&mut runner, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(runner.labels.iter().filter(|l| *l == "driver-preflight").count(), 1);
    assert!(!runner.labels.iter().any(|l| l == "driver-attach-check"));
    assert!(!receipt.outcomes.contains_key("driver_attach"));
}

fn remove_runner_request() -> (RunRequest, common::TempRepo) {
    let (repo, app) = app_repo();
    (android_request(&repo, &app), repo)
}

fn script_own_identity(mock: &mut MockRunner) {
    mock.expect_run(
        &format!("ps -p {} -o lstart=", std::process::id()),
        CmdOutput::success(&format!("{LSTART}\n")),
    );
    mock.expect_run(
        &format!("ps -p {} -o command=", std::process::id()),
        CmdOutput::success("qaren cleanup --remove-runner\n"),
    );
}

fn remove_runner(mock: &mut MockRunner, req: &RunRequest, serial: &str) -> qaren::receipt::Receipt {
    qaren::commands::cleanup::remove_runner(
        mock,
        &req.runs_root,
        &req.lock_root,
        req.android_home.as_deref(),
        serial,
    )
}

fn script_phone_runner_read(mock: &mut MockRunner, running: bool) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    if running {
        mock.expect_run(
            "forward --list",
            CmdOutput::success(&format!("{PHONE} tcp:41234 tcp:22089\n\n")),
        );
        mock.expect_run("activity processes", CmdOutput::success(RUNNER_PROCESSES));
        mock.expect_run("forward --remove tcp:41234", CmdOutput::success(""));
        mock.expect_run("am force-stop", CmdOutput::success(""));
        mock.expect_run("am force-stop", CmdOutput::success(""));
    }
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));
}

// Only the two runner packages are ever stopped or uninstalled; the app, settings and server stay.
fn assert_only_the_runner_pair_was_addressed(mock: &MockRunner) {
    let adb = adb_calls(mock);
    for call in &adb {
        if call.contains(" uninstall ") || call.contains("force-stop") {
            assert!(
                qaren::adapters::android::RUNNER_PACKAGES
                    .iter()
                    .any(|package| call.ends_with(&format!(" {package}"))),
                "{call}"
            );
        }
        for never in ["com.rndevagent.testapp", "settings", "pm clear", "reboot", "kill-server", "start-server", " emu "] {
            assert!(!call.contains(never), "{never}: {call}");
        }
    }
}

#[test]
fn remove_runner_stops_and_uninstalls_only_the_exact_runner_pair_under_the_lease_and_claim() {
    for running in [false, true] {
        let (req, _repo) = remove_runner_request();
        let mut mock = android_mock();
        script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
        script_own_identity(&mut mock);
        script_phone_runner_read(&mut mock, running);
        the_two_runner_packages_are_removed(&mut mock);

        let receipt = remove_runner(&mut mock, &req, PHONE);

        assert_eq!(receipt.result, ReceiptResult::Cleaned, "{running}: {:?} {:?}", receipt.failure, receipt.cleanup);
        assert_eq!(mock.remaining(), 0, "{running}");
        let runner_leg = if running { "removed" } else { "absent" };
        for (leg, outcome) in [
            ("android_runner", runner_leg),
            ("android_runner_packages", "removed"),
            ("usb_device_claim", "removed"),
            ("device_lease", "removed"),
        ] {
            assert_eq!(receipt.cleanup[leg], outcome, "{running} {leg}");
        }
        assert!(receipt.run_id.starts_with("remove-runner-"), "{}", receipt.run_id);
        let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
        assert_eq!(record.phase, Phase::Cleaned);
        assert!(record.resources.lease.is_none());
        assert!(!record.resources.usb_device.as_ref().unwrap().lock_dir.exists());
        assert_only_the_runner_pair_was_addressed(&mock);
    }
}

#[test]
fn remove_runner_refuses_an_emulator_a_held_lease_or_a_contended_claim_before_touching_the_phone() {
    let (req, _repo) = remove_runner_request();
    let mut mock = android_mock();
    let receipt = remove_runner(&mut mock, &req, EMULATOR);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::DeviceUnavailable);
    assert!(mock.calls.is_empty(), "{:?}", mock.calls);

    let (req, _repo) = remove_runner_request();
    let held = qaren::lease::acquire(
        &mut MockRunner::new(),
        &req.lock_root,
        Platform::Android,
        PHONE,
        "check-elsewhere",
        None,
    )
    .unwrap();
    let mut mock = android_mock();
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_own_identity(&mut mock);
    let receipt = remove_runner(&mut mock, &req, PHONE);
    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.cleanup);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::DeviceBusy);
    assert!(held.lock_dir.exists());
    assert_only_the_runner_pair_was_addressed(&mock);
    assert!(adb_calls(&mock).iter().all(|c| !c.contains("force-stop") && !c.contains("uninstall") && !c.contains("pm list")));
    assert!(std::fs::read_dir(&req.runs_root).map_or(true, |mut dir| dir.next().is_none()));
    assert_eq!(mock.remaining(), 0);

    let (req, _repo) = remove_runner_request();
    let claim = req.lock_root.join(format!("usb-{PHONE}"));
    std::fs::create_dir_all(&claim).unwrap();
    std::fs::write(
        claim.join("holder.json"),
        r#"{"holder":"qaren-check-elsewhere","run_id":"check-elsewhere","at":"2026-08-12T16:00:00Z"}"#,
    )
    .unwrap();
    let mut mock = android_mock();
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_own_identity(&mut mock);
    let receipt = remove_runner(&mut mock, &req, PHONE);
    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.cleanup);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::DeviceClaimContended);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(claim.join("holder.json").exists());
    assert!(adb_calls(&mock).iter().all(|c| !c.contains("force-stop") && !c.contains("uninstall") && !c.contains("pm list")));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn remove_runner_keeps_its_claim_and_lease_while_a_runner_app_remains_and_cleanup_finishes_it() {
    let (req, _repo) = remove_runner_request();
    let mut mock = android_mock();
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_own_identity(&mut mock);
    script_phone_runner_read(&mut mock, false);
    let [test, _] = qaren::adapters::android::RUNNER_PACKAGES;
    mock.expect_run(
        &format!("uninstall {test}"),
        CmdOutput::failed(1, "Failure [DELETE_FAILED_INTERNAL_ERROR]"),
    );
    mock.expect_run(
        &format!("pm list packages {test}"),
        CmdOutput::success(&format!("package:{test}\n")),
    );

    let receipt = remove_runner(&mut mock, &req, PHONE);

    assert_eq!(receipt.result, ReceiptResult::Failed, "{:?}", receipt.cleanup);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::CleanupIncomplete);
    assert_eq!(receipt.next_action, format!("re-run qaren cleanup {} --json", receipt.run_id));
    assert!(receipt.cleanup["android_runner_packages"].contains("still installed"));
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    let claim = record.resources.usb_device.as_ref().unwrap().lock_dir.clone();
    let lease = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    assert!(claim.exists() && lease.exists());
    assert_eq!(mock.remaining(), 0);

    let mut again = android_mock();
    let owner_pid = record.prepare.as_ref().unwrap().pid;
    again.expect_run(&format!("ps -p {owner_pid} -o lstart="), CmdOutput::success(""));
    script_phone_runner_read(&mut again, false);
    the_two_runner_packages_are_removed(&mut again);
    let retried = qaren::commands::cleanup::cleanup(&mut again, &req.runs_root, &receipt.run_id);
    assert_eq!(retried.result, ReceiptResult::Cleaned, "{:?}", retried.cleanup);
    assert!(!claim.exists() && !lease.exists());
    assert_only_the_runner_pair_was_addressed(&again);
    assert_eq!(again.remaining(), 0);
}

#[test]
fn play_protect_receipt_and_status_distinguish_no_prompt_decline_timeout_and_crash() {
    use serde_json::{json, Value};
    for (status, reason, exit) in [
        ("none", Value::Null, Some(0)),
        ("declined", Value::Null, Some(0)),
        ("unresolved", json!("core_interrupted"), None),
        ("unresolved", json!("core_result_missing"), Some(1)),
    ] {
        let (mut req, mut mock, _repo) = android_reuse_check();
        if exit.is_none() {
            req.budgets.walk_seconds = 1;
        }
        script_android_reuse_launch(&mut mock, 0);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        let declined = status == "declined";
        let outcomes = if declined {
            json!([{"phase": "mid_walk", "outcome": "declined", "pressed": true, "declined": true}])
        } else {
            json!([])
        };
        if exit == Some(0) {
            let count = u32::from(declined);
            let wire = json!({
                "autoDecline": true, "status": status, "promptShown": declined, "shown": count,
                "pressed": count, "declined": count, "leftToOperator": 0, "unresolved": 0, "outcomes": outcomes
            });
            let stdout = pass_stdout().replace(
                r#""recoveries":0}"#,
                &format!(r#""recoveries":0,"playProtect":{wire}}}"#),
            );
            script_android_walk_result(&mut mock, &stdout, 0);
        } else {
            let stdout = format!("{}\n", envelope(2, "admitted", "{}"));
            script_android_walk_exit(&mut mock, &stdout, exit);
        }
        script_borrowed_release(&mut mock, false);
        let receipt = run(&mut mock, &req);
        assert_eq!(mock.remaining(), 0, "{status}: {:?}", receipt.failure);
        assert_eq!(core_request_payload(&mock)["playProtectAutoDecline"], true);
        let stdout: Value = serde_json::from_str(&receipt.to_json()).unwrap();
        let record: Value = serde_json::from_slice(
            &std::fs::read(RunRecord::path(&req.runs_root, &receipt.run_id)).unwrap(),
        )
        .unwrap();
        let receipt_status = qaren::commands::status::status(
            &mut MockRunner::new(),
            &req.runs_root,
            &receipt.run_id,
        );
        let projected: Value = serde_json::from_str(&receipt_status.to_json()).unwrap();
        let summary = &stdout["play_protect"];
        assert_eq!(summary["status"], status, "{:?}", receipt.failure);
        assert_eq!(summary["reason"], reason);
        assert_eq!(summary["outcomes"], outcomes);
        assert_eq!(record["play_protect"], *summary);
        assert_eq!(projected["play_protect"], *summary);
        assert_eq!(receipt.cleanup["device_lease"], "removed");
    }
}

#[test]
fn play_protect_not_reached_requires_a_parsed_android_config() {
    use serde_json::{json, Value};
    for (platform, value, expected) in [
        (Platform::Android, "null", Value::Null),
        (Platform::Ios, "false", Value::Null),
        (
            Platform::Android,
            "false",
            json!({
                "auto_decline": false, "status": "not_reached", "prompt_shown": false,
                "shown": 0, "pressed": 0, "declined": 0, "left_to_operator": 0, "unresolved": 0,
                "outcomes": []
            }),
        ),
    ] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.platform = platform;
        req.plan_file = app.join("missing-plan.md");
        let yaml = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(
            &req.config_path,
            format!("{yaml}android:\n  playProtectAutoDecline: {value}\n"),
        )
        .unwrap();
        let mut mock = MockRunner::new();
        if value != "null" {
            mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        }
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.run_id, "none");
        assert_eq!(mock.remaining(), 0);
        let json: Value = serde_json::from_str(&receipt.to_json()).unwrap();
        assert_eq!(json["play_protect"], expected, "{:?}", receipt.failure);
    }
}

#[test]
fn play_protect_opt_out_keeps_guidance_and_closed_evidence_on_a_secret_run() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    std::fs::write(&req.plan_file, "1. Fill \"password\" with input PASSWORD\n").unwrap();
    let yaml = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(
        &req.config_path,
        format!("{yaml}android:\n  playProtectAutoDecline: false\n"),
    )
    .unwrap();
    let mut mock = android_mock();
    script_android_preflight_requiring(
        &mut mock,
        &repo,
        ONE_EMULATOR,
        EMULATOR,
        &["PASSWORD"],
        &[],
    );
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    let wire = serde_json::json!({
        "verdict": "REFUSED", "code": "ANDROID_PLAY_PROTECT_PROMPT", "message": "auto-decline: disabled",
        "playProtect": {
            "autoDecline": false, "status": "left_to_operator", "promptShown": true, "shown": 1,
            "pressed": 0, "declined": 0, "leftToOperator": 1, "unresolved": 0,
            "outcomes": [{"phase": "install", "outcome": "left_to_operator", "pressed": false,
                "declined": false, "reason": "auto_decline_disabled"}]
        }
    });
    script_android_launch_refused(&mut mock, &wire);
    let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([
        ("QAREN_INPUT_PASSWORD".into(), "fixture password 83".into()),
        ("QAREN_INPUT_REASON".into(), "auto-decline: disabled".into()),
        ("QAREN_INPUT_UNUSED".into(), "left_to_operator".into()),
    ]));
    let (receipt, stdout) = qaren::redact::with_input_scope(inputs, || {
        let receipt = run(&mut mock, &req);
        let stdout = receipt.to_json();
        (receipt, stdout)
    });
    assert_eq!(mock.remaining(), 0, "{:?}", receipt.failure);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(receipt
        .next_action
        .starts_with("Auto-decline is disabled. Resolve the Google Play Protect prompt"));
    assert!(!stdout.contains("auto-decline: disabled"));
    assert!(!stdout.contains("fixture password 83"));
    assert_eq!(core_request_payload(&mock)["playProtectAutoDecline"], false);
    let persisted: serde_json::Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(persisted["play_protect"]["auto_decline"], false);
    assert_eq!(persisted["play_protect"]["status"], "left_to_operator");
    assert_eq!(
        persisted["play_protect"]["outcomes"],
        wire["playProtect"]["outcomes"]
    );
    let ledger: serde_json::Value = serde_json::from_slice(
        &std::fs::read(req.runs_root.join(&receipt.run_id).join("ledger.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(ledger["playProtect"], wire["playProtect"]);
    assert_eq!(receipt.cleanup["device_lease"], "removed");
}

#[test]
fn request_fault_steps_refuse_at_preflight_with_fixed_copy_before_any_device_preparation() {
    for (platform, installed, code, copy, next) in [
        (
            Platform::Android,
            false,
            "REQUEST_FAULT_PLATFORM_UNSUPPORTED",
            "request fault steps run on the iOS simulator only; nothing was started.",
            "run the plan on an iOS simulator, or remove its request fault steps",
        ),
        (
            Platform::Ios,
            true,
            "REQUEST_FAULT_UNAVAILABLE",
            "request fault steps need the debugger connection of a development build; nothing was started.",
            "run the plan against a development build with Metro (not --installed-app), or remove its request fault steps; if a development build refused, re-run once and report the code with the run id if it repeats",
        ),
    ] {
        let (repo, app) = app_repo();
        let (mut req, mut mock) = if platform == Platform::Android {
            (android_request(&repo, &app), android_mock())
        } else {
            (request(&repo, &app, 30), MockRunner::new())
        };
        req.installed_app = installed;
        script_keyboard_preflight(
            &mut mock,
            &[],
            keyboard_preflight_refusal(code, "core prose private-synthetic"),
        );
        let receipt = run(&mut mock, &req);
        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.phase, "preflight");
        assert_eq!(failure.code, FailureCode::CoreRefused);
        assert_eq!(failure.detail, format!("{code}: {copy}"));
        assert_eq!(failure.next_action, next);
        assert!(!receipt.to_json().contains("private-synthetic"));
        assert_eq!(receipt.run_id, "none");
        assert_eq!(mock.remaining(), 0);
        assert!(!repo.join(".locks").exists());
        assert!(!repo.join("runs").exists());
    }
    let (repo, app) = app_repo();
    let req = request(&repo, &app, 30);
    let mut mock = MockRunner::new();
    script_keyboard_preflight(
        &mut mock,
        &[],
        keyboard_preflight_refusal("REQUEST_FAULT_SOMETHING_ELSE", "x"),
    );
    let failure = run(&mut mock, &req).failure.unwrap();
    assert_eq!(failure.code, FailureCode::JevUnreachable, "{failure:?}");
}

#[test]
fn lapsed_request_fault_rules_refuse_the_run_with_their_code_and_no_unmatched_hint() {
    // The rule's exact total is 0 although a matching request may have gone out unshaped in the gap. A
    // cancellation or an independent refusal keeps its own code, and still gets no unmatched advice.
    for (code, expected) in [
        ("REQUEST_FAULT_LAPSED", FailureCode::RequestFaultLapsed),
        ("CORE_REFUSED", FailureCode::CoreRefused),
        ("RUN_CANCELLED", FailureCode::RunCancelled),
    ] {
        let result = serde_json::json!({
            "verdict": "REFUSED",
            "code": code,
            "message": "the walk stopped",
            "requestFaults": {
                "rules": [{"line": 2, "action": "status", "status": 503, "method": "POST", "scope": "every", "matched": 0}],
                "cleanup": "cleared",
                "leaseExpired": true
            }
        });
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_admitted_result(&mut mock, &repo, &result.to_string(), 4);
        script_teardown(&mut mock);
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(mock.remaining(), 0, "{code}: {:?}", labels(&mock));
        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, expected);
        assert!(failure.code.is_refusal());
        let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
        assert_eq!(json["failure"]["code"], code);
        if code == "REQUEST_FAULT_LAPSED" {
            assert!(
                failure.detail.starts_with("REQUEST_FAULT_LAPSED: "),
                "{failure:?}"
            );
            assert!(
                failure.next_action.contains("check the app's data"),
                "{failure:?}"
            );
        }
        assert!(
            receipt
                .hints
                .iter()
                .all(|hint| hint.code != "REQUEST_FAULT_UNMATCHED"),
            "{code}: {:?}",
            receipt.hints
        );
        let ledger: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(repo.join("runs").join(run_id()).join("ledger.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(ledger["requestFaults"]["rules"][0]["matched"], 0, "{code}");
        assert_eq!(ledger["requestFaults"]["leaseExpired"], true, "{code}");
        let faults: qaren::core::RequestFaultSummary =
            serde_json::from_value(ledger["requestFaults"].clone()).unwrap();
        assert!(
            faults
                .summary_line()
                .ends_with("; the app stopped applying the rules after 8 s without renewal"),
            "{}",
            faults.summary_line()
        );
    }
}

#[test]
fn an_unknown_request_fault_count_refuses_the_run_with_its_advice_and_no_unmatched_hint() {
    // reloaded: a restart seen during the walk; lapsed: the app was unreachable at the final readback.
    for cleanup in ["reloaded", "lapsed"] {
        let result = serde_json::json!({
            "verdict": "REFUSED",
            "code": "REQUEST_FAULT_COUNT_UNKNOWN",
            "message": "how many requests the rule at line 2 shaped is unknown",
            "requestFaults": {
                "rules": [{"line": 2, "action": "status", "status": 503, "method": "POST", "scope": "next", "count": 1}],
                "cleanup": cleanup
            }
        });
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_admitted_result(&mut mock, &repo, &result.to_string(), 4);
        script_teardown(&mut mock);
        let receipt = run(&mut mock, &request(&repo, &app, 30));
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert_eq!(receipt.result, ReceiptResult::Refused, "{cleanup}");
        assert!(receipt.held.is_none());
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::RequestFaultCountUnknown);
        assert!(failure.code.is_refusal());
        let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
        assert_eq!(json["failure"]["code"], "REQUEST_FAULT_COUNT_UNKNOWN");
        assert!(
            failure.detail.starts_with("REQUEST_FAULT_COUNT_UNKNOWN: "),
            "{failure:?}"
        );
        assert!(
            failure
                .next_action
                .starts_with("re-run the plan and keep the app from reloading during the walk"),
            "{failure:?}"
        );
        assert!(
            receipt
                .hints
                .iter()
                .all(|hint| hint.code != "REQUEST_FAULT_UNMATCHED"),
            "{:?}",
            receipt.hints
        );
        let ledger: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(repo.join("runs").join(run_id()).join("ledger.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(ledger["verdict"], "REFUSED");
        assert!(ledger["requestFaults"]["rules"][0].get("matched").is_none());
        assert_eq!(ledger["requestFaults"]["cleanup"], cleanup);
        let faults: qaren::core::RequestFaultSummary =
            serde_json::from_value(ledger["requestFaults"].clone()).unwrap();
        assert!(faults
            .summary_line()
            .starts_with("line 2: an unknown number of POST requests failed with 503; "));
    }
}

// ---- npm apps ----

const HEAD_NPM_FIXTURE: &str = "head-npm-fixture";
// Holds the .npmrc that the npm head commits.
const HEAD_NPMRC_FIXTURE: &str = "head-npmrc-fixture";
const HEAD_NPM_LOCK: &str =
    "{\n  \"name\": \"rn-dev-agent-test\",\n  \"lockfileVersion\": 3,\n  \"requires\": true,\n  \"packages\": {\n    \"\": { \"name\": \"rn-dev-agent-test\" }\n  }\n}\n";
const HEAD_NPM_PACKAGE: &str = "{\n  \"name\": \"rn-dev-agent-test\",\n  \"packageManager\": \"npm@11.6.0\"\n}\n";
// Git's object id of the given bytes, as `git ls-tree` names a committed file.
fn blob_id(bytes: &str) -> String {
    use std::io::Write;
    let mut git = std::process::Command::new("git")
        .args(["hash-object", "--stdin"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    git.stdin.take().unwrap().write_all(bytes.as_bytes()).unwrap();
    String::from_utf8(git.wait_with_output().unwrap().stdout).unwrap().trim().to_string()
}

// The head's tree entries for the npm app's package files, with the given lockfile content committed.
fn head_npm_tree(lock: &str) -> String {
    format!(
        "100644 blob {}\ttest-app/package.json\0100644 blob {}\ttest-app/package-lock.json\0",
        blob_id(HEAD_NPM_PACKAGE),
        blob_id(lock)
    )
}
const NPM_IOS_TOOLS: &[&str] = &["git", "npm", "node", "lsof", "curl", "ps", "xcrun"];
const CRLF_LOCK_FIXTURE: &str = "crlf-lock-fixture";
const LINKED_APP_FIXTURE: &str = "linked-app-fixture";

// A pull request run whose head is an npm app, scripted through the worktree's head check, before its status. The
// head's package files are listed right after the worktree is made; only a worktree that holds exactly those files
// is admitted.
fn head_npm_runner(repo: &Path, app: &Path, wt: &Path, head_config: Option<&str>, tree: &str, admitted: bool) -> PrRunner {
    head_npm_runner_from(repo, app, wt, head_config, tree, admitted, false)
}

fn head_npm_runner_from(
    repo: &Path,
    app: &Path,
    wt: &Path,
    head_config: Option<&str>,
    tree: &str,
    admitted: bool,
    fork: bool,
) -> PrRunner {
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.to_path_buf(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: head_config.map(str::to_string),
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_fetch_head_from(mock, repo, fork);
    script_plan_requiring(mock, repo, &[], &[]);
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("worktree add --detach", CmdOutput::success(""));
    mock.expect_run("ls-tree", CmdOutput::success(tree));
    if admitted {
        mock.expect_run("git", CmdOutput::success(&format!("{}\n", wt.display())));
        mock.expect_run("git", CmdOutput::success(&format!("{}\n", wt.display())));
        mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    }
    runner
}

fn script_failing_head_npm_install(mock: &mut MockRunner) {
    script_failing_head_npm_install_asking(mock, None, 1);
}

fn script_clean_head(mock: &mut MockRunner, origin: Option<&str>) {
    mock.expect_run("git", CmdOutput::success(""));
    if let Some(origin) = origin {
        mock.expect_run("remote get-url origin", CmdOutput::success(&format!("{origin}\n")));
    }
}

// From a clean worktree to an `npm ci` that fails, and the worktree's removal. `origin` is the address git answers with
// when the run asks for it.
fn script_failing_head_npm_install_asking(mock: &mut MockRunner, origin: Option<&str>, exit: i32) {
    script_clean_head(mock, origin);
    mock.expect_run("npm config get dry-run package-lock-only", CmdOutput::success("dry-run=false\npackage-lock-only=false\n"));
    for tool in NPM_IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren pr\n"));
    mock.expect_run("lsof", free_port());
    mock.expect_run(
        "npm config get ignore-scripts os cpu libc",
        CmdOutput::success("ignore-scripts=false\nos=null\ncpu=null\nlibc=null\ndry-run=false\npackage-lock-only=false\n"),
    );
    mock.expect_run("process.platform", CmdOutput::success("darwin arm64\n"));
    mock.expect_spawn_piped_logging("npm ci", 5000, "npm error Missing: left-pad@1.3.0 from lock file\n", exit);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
}

// The invoking checkout is a pnpm app; the pull request's head is an npm app. With no `packageManager` in the
// caller's config, the head's lockfile decides: npm installs frozen in the head's worktree, the pnpm dependency
// cache is never touched, and the worktree is removed when the run ends.
#[test]
fn a_pr_whose_head_uses_npm_installs_with_npm_ci_in_its_worktree_and_skips_the_pnpm_cache() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(&req.config_path, config.replace("depsCache: false\n", "")).unwrap();
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = head_npm_runner(&repo, &app, &wt, None, &head_npm_tree(HEAD_NPM_LOCK), true);
    script_failing_head_npm_install(&mut runner.inner);

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed));
    let install = runner
        .inner
        .calls
        .iter()
        .find(|c| c.label == "npm-install")
        .unwrap();
    assert_eq!(install.args[4..], ["qaren", "npm", "ci"]);
    assert_eq!(install.cwd.as_deref(), Some(wt.join("test-app").as_path()));
    assert!(!labels(&runner.inner).iter().any(|l| l.starts_with("deps-cache") || l.starts_with("pnpm")));
    assert_eq!(
        receipt.outcomes.get("deps_cache").map(String::as_str),
        Some("package-manager"),
        "{:?}",
        receipt.outcomes
    );
    assert_eq!(receipt.outcomes.get("deps_cache_manager").map(String::as_str), Some("npm"));
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
}

// Intent: the README's promise that a failed `npm ci` names its cause in the next step. A run that borrows a simulator
// showed only its cleanup command there. Exit -1 is how a command that a signal ended reads.
#[test]
fn a_pull_request_run_whose_npm_install_fails_names_the_cause_and_its_cleanup_command_once() {
    for (exit, next) in [
        (1, "qaren cleanup check-20260202T024000Z --json; then read npm's own error in npm-install.log"),
        (-1, "the installer did not finish cleanly; run qaren cleanup check-20260202T024000Z --json, then run the same command again"),
    ] {
        let (repo, app) = app_repo();
        std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
        let mut req = pr_request(&repo, &app);
        req.runs_root = repo.join(".qaren/runs");
        let wt = req.runs_root.join(run_id()).join("wt");
        let mut runner = head_npm_runner(&repo, &app, &wt, None, &head_npm_tree(HEAD_NPM_LOCK), true);
        script_failing_head_npm_install_asking(&mut runner.inner, None, exit);

        let failure = run(&mut runner, &req).failure.unwrap();

        assert_eq!(runner.inner.remaining(), 0, "{exit}: {:?}", labels(&runner.inner));
        assert!(failure.next_action.starts_with(next), "{exit}: {}", failure.next_action);
        assert_eq!(failure.next_action.matches("qaren cleanup").count(), 1, "{exit}: {}", failure.next_action);
    }
}

// An npm head whose caller lists REGISTRY_AUTH and asks for `target`. gh always answers with pull request 12 of
// github.com/o/r.
fn npm_pr_listing_registry_auth(repo: &Path, app: &Path, target: &str, fork: bool) -> (PrRunner, RunRequest) {
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    let mut req = pr_request(repo, app);
    req.pr.as_mut().unwrap().target = target.into();
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(&req.config_path, config + "registryAuthEnv: [REGISTRY_AUTH]\n").unwrap();
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let runner = head_npm_runner_from(repo, app, &wt, None, &head_npm_tree(HEAD_NPM_LOCK), true, fork);
    (runner, req)
}

const PR_ADDRESS: &str = "https://github.com/o/r/pull/12";
const PR_ADDRESS_ELSEWHERE: &str = "https://github.example.net/o/r/pull/12";

// Intent: the automated security review's finding that `npm ci` for a pull request gave the listed registry variables
// to files the pull request wrote, whose .npmrc picks the server they go to. Only the repository's own pull request
// installs with them, also where origin uses an SSH host alias. A fork's install gets none, nor does that of another
// repository's pull request, or of an address on another server, whose answer can claim to be the repository. None
// reaches such an install by inheritance either, and when it fails, its next step names what was withheld and why.
#[test]
fn a_listed_registry_variable_reaches_npm_for_the_repositorys_own_pull_request_and_never_for_a_fork() {
    const ORIGIN: Option<&str> = Some("https://github.com/o/r.git");
    for (target, fork, origin, withheld) in [
        ("12", false, Some("git@work-alias:O/r.git"), None),
        (PR_ADDRESS, false, ORIGIN, None),
        ("12", false, Some("https://github.com/someone/r.git"), Some("belongs to github.com/o/r")),
        (PR_ADDRESS_ELSEWHERE, false, ORIGIN, Some("the address you gave is on github.example.net")),
        ("12", true, None, Some("comes from a fork")),
    ] {
        let (repo, app) = app_repo();
        let (mut runner, req) = npm_pr_listing_registry_auth(&repo, &app, target, fork);
        script_failing_head_npm_install_asking(&mut runner.inner, origin, 1);

        let receipt = run(&mut runner, &req);

        let case = format!("target: {target}, fork: {fork}, origin: {origin:?}");
        assert_eq!(runner.inner.remaining(), 0, "{case}: {:?}", labels(&runner.inner));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::DepsInstallFailed, "{case}");
        let grants: Vec<_> = runner
            .inner
            .calls
            .iter()
            .filter(|c| c.args.iter().any(|arg| arg == "ci") || c.args.iter().any(|arg| arg == "ignore-scripts"))
            .map(|c| c.registry_auth_env.clone())
            .collect();
        let granted = if withheld.is_some() { vec![] } else { vec!["REGISTRY_AUTH".to_string()] };
        assert_eq!(grants, [granted.clone(), granted], "{case}");
        assert_eq!(runner.inner.policy.kept, ["REGISTRY_AUTH"], "{case}");
        let told = failure.next_action.split_once("none of the variables registryAuthEnv lists");
        assert_eq!(told.is_some(), withheld.is_some(), "{case}: {}", failure.next_action);
        let noted = receipt.outcomes.get("registry_auth");
        assert_eq!(noted.is_some(), withheld.is_some(), "{case}: {noted:?}");
        if let (Some((_, told)), Some(noted), Some(why)) = (told, noted, withheld) {
            assert!(told.contains(why), "{case}: {told}");
            assert!(noted.contains(why), "{case}: {noted}");
        }
    }
}

// Intent: a pull request from outside the repository never receives the project's
// registry variables: its pnpm install gets neither the listed ones nor the six that need no list, and when it fails, the
// run says so and why. What each child is given for either answer is the policy's own test in src/redact.rs.
#[test]
fn a_pnpm_apps_registry_variables_reach_only_the_repositorys_own_pull_request() {
    const ORIGIN: Option<&str> = Some("https://github.com/o/r.git");
    for listed in [true, false] {
        for (target, fork, origin, withheld) in [
            ("12", false, Some("git@work-alias:O/r.git"), None),
            (PR_ADDRESS, false, ORIGIN, None),
            ("12", true, None, Some("comes from a fork")),
            ("12", false, Some("https://github.com/someone/r.git"), Some("belongs to github.com/o/r")),
            (PR_ADDRESS_ELSEWHERE, false, ORIGIN, Some("the address you gave is on github.example.net")),
            ("12", false, Some("work-alias:o/r.git"), Some("cannot read an owner and a repository in origin's address")),
        ] {
            let case = format!("target: {target}, fork: {fork}, origin: {origin:?}, listed: {listed}");
            let (repo, app) = app_repo();
            let mut req = pr_request(&repo, &app);
            req.pr.as_mut().unwrap().target = target.into();
            if listed {
                let config = std::fs::read_to_string(&req.config_path).unwrap();
                std::fs::write(&req.config_path, config + "registryAuthEnv: [REGISTRY_AUTH]\n").unwrap();
            }
            let wt = req.runs_root.join(run_id()).join("wt");
            let mut runner = pnpm_pr_runner(&app);
            let mock = &mut runner.inner;
            script_pr_fetch_head_from(mock, &repo, fork);
            script_plan_requiring(mock, &repo, &[], &[]);
            mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
            mock.expect_run("worktree add --detach", CmdOutput::success(""));
            script_pr_head_inputs(mock, &app);
            script_pr_checkout(mock, &wt);
            if let Some(origin) = origin {
                mock.expect_run("remote get-url origin", CmdOutput::success(&format!("{origin}\n")));
            }
            script_pr_admitted_tools(mock);
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::failed(1, "ERR_PNPM_FETCH_401"));
            mock.expect_run("du -sk", CmdOutput::success("4\n"));
            mock.expect_run("worktree remove --force", CmdOutput::success(""));

            let receipt = run(&mut runner, &req);

            assert_eq!(runner.inner.remaining(), 0, "{case}: {:?}", labels(&runner.inner));
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.code, FailureCode::DepsInstallFailed, "{case}");
            let policy = &runner.inner.policy;
            assert_eq!(policy.kept, if listed { &["REGISTRY_AUTH"][..] } else { &[] }, "{case}");
            assert_eq!(policy.pnpm.as_ref().unwrap().outside, withheld.is_some(), "{case}");
            let noted = receipt.outcomes.get("registry_auth");
            assert_eq!(noted.is_some(), withheld.is_some(), "{case}: {noted:?}");
            let told = failure.next_action.split_once("QaReN gave pnpm no registry variable");
            assert_eq!(told.is_some(), withheld.is_some(), "{case}: {}", failure.next_action);
            if let (Some(noted), Some((_, told)), Some(why)) = (noted, told, withheld) {
                assert!(noted.contains(why), "{case}: {noted}");
                assert!(told.contains(why), "{case}: {told}");
                assert!(told.contains("open a pull request from that branch"), "{case}: {told}");
            }
        }
    }
}

// Intent: a login in a variable whose name ends in `:_auth` is hidden like one ending
// in `:_authToken`: the install of someone who signed in that way fails, so the run names the ending and the way that
// works. The name itself holds the registry's address and is in nothing that the run writes.
#[test]
fn a_pnpm_install_that_fails_without_a_hidden_login_names_the_way_to_give_it_and_no_registry() {
    for (name, value, advised) in [
        ("npm_config_//private.example.test/:_auth", "synthetic-login", true),
        ("PNPM_CONFIG_//PRIVATE.EXAMPLE.TEST/:_AUTH", "synthetic-login", true),
        ("npm_config_//private.example.test/:_auth", "", false),
        // The advice names a `:_auth` line, the wrong one for a token.
        ("npm_config_//private.example.test/:_authToken", "synthetic-login", false),
    ] {
        let (repo, app) = app_repo();
        let req = request(&repo, &app, 30);
        let mut mock = MockRunner::new();
        mock.environment.insert(name.into(), value.into());
        script_preflight(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::failed(1, "ERR_PNPM_FETCH_401"));

        let receipt = run(&mut mock, &req);

        assert_eq!(mock.remaining(), 0, "{name}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::DepsInstallFailed, "{name}");
        for words in ["ends in :_auth", "~/.npmrc", "`registryAuthEnv`"] {
            assert_eq!(failure.next_action.contains(words), advised, "{name}={value}: {}", failure.next_action);
        }
        let mut written = receipt.to_json();
        let mut folders = vec![req.runs_root.join(&receipt.run_id)];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    written.push_str(&String::from_utf8_lossy(&std::fs::read(&path).unwrap()));
                }
            }
        }
        assert!(written.contains("DEPS_INSTALL_FAILED"), "{name}: the run wrote its record");
        assert!(!written.to_lowercase().contains("private.example.test"), "{name}: {written}");
    }
}

fn pnpm_pr_runner(app: &Path) -> PrRunner {
    PrRunner {
        inner: MockRunner::new(),
        app: app.to_path_buf(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    }
}

// Intent: the same finding, and the project's rule to refuse with the real cause and a next step: a pull request that
// gets no registry variable but needs one is refused before npm runs. A fork is told to become a branch; a pull request
// that may be the repository's own is told first what makes the same command work.
#[test]
fn a_pull_request_from_outside_that_needs_a_registry_variable_is_refused_with_its_cause_and_a_way_out() {
    const BRANCH: &str = "review the pull request's changes, push its commit to a branch of origin's repository";
    for (target, fork, origin, why, first) in [
        ("12", true, None, "this pull request comes from a fork", BRANCH),
        (
            "12",
            false,
            Some("https://github.com/o/old-name.git"),
            "this pull request belongs to github.com/o/r, and origin names github.com/o/old-name",
            "if github.com/o/r is your own repository, for example after a rename, set origin to its address",
        ),
        (
            "12",
            false,
            Some("work-alias:o/r.git"),
            "QaReN cannot read an owner and a repository in origin's address",
            "if this pull request is your own repository's, set origin to that repository's address, such as git@github.com:owner/app.git",
        ),
        (
            PR_ADDRESS,
            false,
            Some("git@work-alias:o/r.git"),
            "the address you gave is on github.com, and origin is on work-alias",
            "if this pull request is your own repository's, run qaren pr 12 instead",
        ),
    ] {
        let (repo, app) = app_repo();
        std::fs::write(app.join(HEAD_NPMRC_FIXTURE), "//registry.example.test/:_authToken=${REGISTRY_AUTH}\n").unwrap();
        let (mut runner, req) = npm_pr_listing_registry_auth(&repo, &app, target, fork);
        let mock = &mut runner.inner;
        script_clean_head(mock, origin);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));

        let receipt = run(&mut runner, &req);

        assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
        assert_eq!(receipt.result, ReceiptResult::Refused, "a refusal exits 4");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!((failure.phase.as_str(), failure.code), ("validate", FailureCode::RegistryAuthWithheld));
        assert!(failure.detail.contains("${REGISTRY_AUTH}"), "{}", failure.detail);
        assert!(failure.detail.contains(why), "{}", failure.detail);
        assert!(failure.next_action.starts_with(first), "{}", failure.next_action);
        assert!(failure.next_action.contains(BRANCH), "{}", failure.next_action);
        assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
        assert!(!labels(&runner.inner).iter().any(|l| l == "which" || l.starts_with("npm")));
    }
}

// Intent: a computer that cannot give npm a private terminal refuses a pull request run for that before npm starts
// or a device is claimed, without a word about pnpm, and the worktree is removed.
#[test]
fn a_pr_of_an_npm_app_on_a_computer_without_a_private_terminal_refuses_before_its_install() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = head_npm_runner(&repo, &app, &wt, None, &head_npm_tree(HEAD_NPM_LOCK), true);
    let mock = &mut runner.inner;
    mock.no_terminal = Some("cannot give the command a private terminal (No space left on device (os error 28)); pnpm is not the cause: end unused terminal sessions or other runs on this computer, then re-run".into());
    mock.expect_run("git", CmdOutput::success(""));
    mock.expect_run("npm config get dry-run package-lock-only", CmdOutput::success("dry-run=false\npackage-lock-only=false\n"));
    for tool in NPM_IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    assert_eq!(receipt.result, ReceiptResult::Refused, "a refusal exits 4");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("prereqs", FailureCode::PrivateTerminalUnavailable));
    assert!(failure.detail.contains("No space left on device"), "{}", failure.detail);
    assert!(!format!("{failure:?}").contains("pnpm"), "{failure:?}");
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
}

// The pull request's checkout is compared with its pinned head before QaReN reads its package files or asks its
// package manager anything; a changed file refuses and the worktree is removed.
#[test]
fn a_pr_worktree_that_differs_from_its_head_refuses_before_any_package_manager_probe() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = head_npm_runner(&repo, &app, &wt, None, &head_npm_tree(HEAD_NPM_LOCK), true);
    let mock = &mut runner.inner;
    mock.expect_run("git", CmdOutput::success(" M test-app/package-lock.json\0"));
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("pr", FailureCode::PrWorktreeFailed));
    assert!(failure.detail.contains("dirty=true"), "{}", failure.detail);
    assert!(!labels(&runner.inner)
        .iter()
        .any(|l| l == "which" || l.starts_with("npm")));
}

// A clean status does not show ignored files, so a lockfile in the worktree that the head never committed refuses
// before the package manager is chosen from it, and the worktree is removed.
#[test]
fn a_pr_worktree_lockfile_the_head_never_committed_refuses_as_unavailable_and_the_worktree_is_removed() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let tree = format!("100644 blob {}\ttest-app/package.json\0", blob_id(HEAD_NPM_PACKAGE));
    let mut runner = head_npm_runner(&repo, &app, &wt, None, &tree, false);
    let mock = &mut runner.inner;
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    assert_eq!(receipt.result, ReceiptResult::Refused, "a refusal exits 4");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("pr", FailureCode::CandidateUnavailable));
    assert!(failure.detail.contains("package-lock.json is in the pull request worktree but the head does not commit it"), "{}", failure.detail);
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
    assert!(!labels(&runner.inner).iter().any(|l| l == "which" || l.starts_with("npm")));
}

// A worktree lockfile the head does commit, but with other bytes (an ignored local edit, say), also refuses.
#[test]
fn a_pr_worktree_lockfile_whose_bytes_differ_from_the_head_refuses_as_unavailable() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let committed = HEAD_NPM_LOCK.replace("\"lockfileVersion\": 3", "\"lockfileVersion\": 2");
    assert_ne!(committed, HEAD_NPM_LOCK);
    let mut runner = head_npm_runner(&repo, &app, &wt, None, &head_npm_tree(&committed), false);
    let mock = &mut runner.inner;
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("pr", FailureCode::CandidateUnavailable));
    assert!(failure.detail.contains("package-lock.json in the pull request worktree differs"), "{}", failure.detail);
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
    assert!(!labels(&runner.inner).iter().any(|l| l == "which" || l.starts_with("npm")));
}

// Git's line-ending conversion would hash these CRLF bytes as the committed LF file, so only the raw bytes count.
#[test]
fn a_pr_worktree_lockfile_that_matches_the_head_only_after_line_ending_conversion_refuses() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    std::fs::write(app.join(CRLF_LOCK_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = head_npm_runner(&repo, &app, &wt, None, &head_npm_tree(HEAD_NPM_LOCK), false);
    let mock = &mut runner.inner;
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("pr", FailureCode::CandidateUnavailable), "{failure:?}");
    assert!(failure.detail.contains("package-lock.json in the pull request worktree differs"), "{}", failure.detail);
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
    assert!(!labels(&runner.inner).iter().any(|l| l == "which" || l.starts_with("npm")));
}

// A head that commits the app's path as a link to another app would have that app's files compared with
// themselves; the run refuses right after the worktree is made, before reading any package file, even when the
// linked app uses pnpm and would need no comparison at all.
#[test]
fn a_pr_whose_head_links_the_app_path_to_another_folder_refuses_before_reading_its_files() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(LINKED_APP_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.to_path_buf(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_fetch_head(mock, &repo);
    script_plan_requiring(mock, &repo, &[], &[]);
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("worktree add --detach", CmdOutput::success(""));
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    assert_eq!(receipt.result, ReceiptResult::Refused, "a refusal exits 4");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("pr", FailureCode::CandidateUnavailable), "{failure:?}");
    assert!(failure.detail.contains("test-app in the pull request worktree is not a folder"), "{}", failure.detail);
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{:?}", receipt.cleanup);
    assert!(!labels(&runner.inner).iter().any(|l| l.starts_with("git-head") || l == "which"));
}

// The head's own .qaren/config.yaml is never read: the caller's config keeps its manager choice and its registry
// grants, so a head config that declares pnpm and a registry variable still installs with npm and grants nothing.
#[test]
fn a_pr_head_config_cannot_change_the_callers_package_manager_or_registry_grants() {
    let (repo, app) = app_repo();
    std::fs::write(app.join(HEAD_NPM_FIXTURE), "").unwrap();
    let mut req = pr_request(&repo, &app);
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let head_config = "appId: com.rndevagent.testapp\ndevClientScheme: rndatest\npackageManager: pnpm\nregistryAuthEnv: [QAREN_HEAD_REGISTRY_TOKEN]\n";
    let mut runner = head_npm_runner(&repo, &app, &wt, Some(head_config), &head_npm_tree(HEAD_NPM_LOCK), true);
    let mock = &mut runner.inner;
    mock.expect_run("git", CmdOutput::success(""));
    mock.expect_run("npm config get dry-run package-lock-only", CmdOutput::success("dry-run=false\npackage-lock-only=false\n"));
    for tool in NPM_IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren pr\n"));
    mock.expect_run("lsof", free_port());
    mock.expect_run(
        "npm config get ignore-scripts os cpu libc",
        CmdOutput::success("ignore-scripts=false\nos=null\ncpu=null\nlibc=null\ndry-run=false\npackage-lock-only=false\n"),
    );
    mock.expect_run("process.platform", CmdOutput::success("darwin arm64\n"));
    mock.expect_spawn_piped_logging("npm ci", 5000, "npm error Missing: left-pad@1.3.0 from lock file\n", 1);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert!(runner.worktree_config_planted);
    assert_eq!(runner.inner.remaining(), 0, "{:?}", labels(&runner.inner));
    let install = runner.inner.calls.iter().find(|c| c.label == "npm-install").unwrap();
    assert_eq!(install.args[4..], ["qaren", "npm", "ci"]);
    assert!(install.registry_auth_env.is_empty(), "{:?}", install.registry_auth_env);
    let modes = runner.inner.calls.iter().find(|c| c.rendered().contains("npm config get dry-run package-lock-only")).unwrap();
    assert!(modes.registry_auth_env.is_empty(), "{:?}", modes.registry_auth_env);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::DepsInstallFailed);
}

const SPARSE_FIXTURE: &str = "sparse-fixture";

// Every pull request, a pnpm one included, is compared with the package files its
// head commits right after the worktree is made. A worktree that lacks the head's lockfile or package.json, as a
// sparse checkout can, refuses as unavailable with exit 4 before any workspace check or package manager runs, and
// the worktree is removed.
#[test]
fn a_pnpm_pr_worktree_missing_a_package_file_its_head_commits_refuses_as_unavailable() {
    for left_out in ["pnpm-lock.yaml", "package.json"] {
        let (repo, app) = app_repo();
        std::fs::write(app.join(SPARSE_FIXTURE), left_out).unwrap();
        let mut req = pr_request(&repo, &app);
        req.runs_root = repo.join(".qaren/runs");
        let mut runner = PrRunner {
            inner: MockRunner::new(),
            app: app.to_path_buf(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        };
        let mock = &mut runner.inner;
        script_pr_fetch_head(mock, &repo);
        script_plan_requiring(mock, &repo, &[], &[]);
        mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
        mock.expect_run("worktree add --detach", CmdOutput::success(""));
        script_pr_head_inputs(mock, &app);
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));

        let receipt = run(&mut runner, &req);

        assert_eq!(runner.inner.remaining(), 0, "{left_out}: {:?}", labels(&runner.inner));
        assert_eq!(receipt.result, ReceiptResult::Refused, "{left_out}: a refusal exits 4");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!((failure.phase.as_str(), failure.code), ("pr", FailureCode::CandidateUnavailable), "{left_out}");
        assert!(
            failure.detail.contains(&format!("the pull request head commits {left_out} but the worktree does not hold it")),
            "{left_out}: {}",
            failure.detail
        );
        assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{left_out}: {:?}", receipt.cleanup);
        assert!(!labels(&runner.inner).iter().any(|l| l == "which" || l.starts_with("pnpm")), "{left_out}");
    }
}

// Source: AI-799. Without strict video rules a listed text would keep nothing back, so such a config stops the run
// before the first command, and the refusal names the keys, never a text.
#[test]
fn a_private_list_without_strict_video_refuses_before_any_command() {
    for policy in ["", "video: non-strict\n"] {
        for pr in [false, true] {
            let (repo, app) = app_repo();
            let mut req = if pr { pr_request(&repo, &app) } else { request(&repo, &app, 30) };
            req.device = None;
            let yaml = std::fs::read_to_string(&req.config_path).unwrap();
            std::fs::write(
                &req.config_path,
                format!("{yaml}{policy}privateOnScreen:\n  texts: [Canary]\n"),
            )
            .unwrap();
            let mut mock = MockRunner::new();
            let receipt = run(&mut mock, &req);
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.code, FailureCode::ScenarioInvalid);
            assert!(
                failure.detail.contains("`privateOnScreen` is set and `video` is not strict"),
                "{failure:?}"
            );
            assert!(mock.calls.is_empty(), "{:?}", labels(&mock));
            assert!(!receipt.to_json().contains("Canary"));
        }
    }
}

// Source: AI-799. An older core ignores the list without a word, so a core that does not confirm all of it stops the run
// on the first call: before plan lines can reach Jev and before the device. No listed text is repeated.
#[test]
fn a_core_that_does_not_confirm_the_private_list_is_refused_on_the_first_call() {
    for confirmed in [None, Some(serde_json::json!(1)), Some(serde_json::json!(true))] {
        let (repo, app) = app_repo();
        let req = request(&repo, &app, 30);
        let yaml = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(
            &req.config_path,
            format!("{yaml}video: strict\nprivateOnScreen:\n  texts: [Canary, Sparrow]\n"),
        )
        .unwrap();
        let mut mock = MockRunner::new();
        mock.environment
            .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        let mut reply = serde_json::json!({"ok":true,"inputProtocol":1,"requiredInputs":[]});
        if let Some(confirmed) = confirmed {
            reply["privateOnScreen"] = confirmed;
        }
        mock.expect_run(
            "walk.js --preflight-stdin",
            CmdOutput::success(&reply.to_string()),
        );
        let receipt = run(&mut mock, &req);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused, "{reply}");
        assert!(
            failure.detail.contains("did not confirm the private texts in `privateOnScreen`"),
            "{failure:?}"
        );
        assert!(failure.next_action.contains("reinstall this QaReN release"), "{failure:?}");
        assert_eq!(mock.remaining(), 0);
        assert_eq!(mock.calls.len(), 2, "{:?}", labels(&mock));
        for text in ["Canary", "Sparrow"] {
            assert!(!receipt.to_json().contains(text));
            assert!(!format!("{:?}", mock.calls).contains(text));
        }
    }
}

// Source: AI-799. A pull request run with a list: the core gets it on stdin alone, the plan's public title is masked,
// and the run remembers that its failing picture must stay out.
#[test]
fn a_pr_run_masks_a_listed_text_in_its_title_and_holds_the_failing_picture() {
    let (pr, runner) = pr_run_with_listed_robin("Greet Robin", &[]);
    assert_eq!(
        core_request_payload(&runner.inner)["privateOnScreen"],
        serde_json::json!({"texts": ["Robin"]})
    );
    for call in &runner.inner.calls {
        assert!(!format!("{:?}", call).contains("Robin"), "{}", call.label);
    }
    assert_eq!(pr.plan_title.as_deref(), Some("Greet [REDACTED_INPUT]"));
    assert!(pr.failing_picture_held);
    assert_eq!(pr.video_publication, qaren::record::VideoPublication::Eligible);
}

// Source: AI-799. A runtime input that begins with a listed text is hidden whole in the public title, in any letter
// case: the listed text's mask must not leave the rest of the input readable.
#[test]
fn a_pr_run_masks_a_typed_value_that_holds_a_listed_text_whole_in_its_title() {
    let (pr, _) = pr_run_with_listed_robin("Greet ROBIN4711 today", &["Robin4711"]);
    assert_eq!(pr.plan_title.as_deref(), Some("Greet [REDACTED_INPUT] today"));
}

fn pr_run_with_listed_robin(
    title: &str,
    inputs: &[&str],
) -> (qaren::publish::PrRunRecord, PrRunner) {
    let (repo, app) = app_repo();
    std::fs::write(
        app.join("plan.md"),
        format!("# {title}\n\n1. Tap \"Tasks\"\n\u{2713} \"Tasks\"\n"),
    )
    .unwrap();
    let mut req = pr_request(&repo, &app);
    let yaml = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(
        &req.config_path,
        format!("{yaml}video: strict\nprivateOnScreen:\n  texts: [Robin]\n"),
    )
    .unwrap();
    req.runs_root = repo.join(".qaren/runs");
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight_requiring(mock, &repo, &wt, &[], &[]);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    mock.expect_spawn_failure("recordVideo", "recorder spawn failure");
    script_host_probe(mock, UDID, hosts_absent());
    let stdout = pr_pass_stdout().replace(
        r#""recoveries":0,"#,
        r#""recoveries":0,"videoPublication":"eligible","nonStrictPublication":"eligible","listed":{"texts":1,"unread":{"line":1}},"#,
    );
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    mock.expect_run("git", CmdOutput::success(""));
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run("gh pr view https://github.com/o/r/pull/12", pr_view_json(PR_HEAD));
    let scope = qaren::redact::InputValues::from_values(inputs.iter().map(|v| v.to_string()).collect());
    let receipt = qaren::redact::with_input_scope(std::sync::Arc::new(scope), || run(&mut runner, &req));
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    let pr: qaren::publish::PrRunRecord = serde_json::from_slice(
        &std::fs::read(req.runs_root.join(run_id()).join("pr.json")).unwrap(),
    )
    .unwrap();
    (pr, runner)
}
