use super::*;
use crate::exec::{CmdOutput, MockRunner, PipedChild, Spawned};
use serde_json::json;
use std::collections::VecDeque;

#[path = "../../../tests/common/canary.rs"]
#[allow(dead_code)]
mod canary;

const BIRTH: &str = "Wed Aug 12 10:00:00 2026";

struct TestRunner {
    inner: MockRunner,
    release_on_sleep: Option<PathBuf>,
    saw_slot: bool,
    spawn_error: bool,
    fault: Option<&'static str>,
    // The path of every log_lines call, in order.
    reads: Vec<PathBuf>,
    // (read number, ms): that read, the first being 1, takes that long on the scripted clock.
    slow_reads: Vec<(usize, u64)>,
    // (sleep number, ms): that sleep after the first read, the first being 1, ends that much late.
    late_sleep: Option<(usize, u64)>,
    sleeps_after_read: usize,
    // The scripted clock at each readiness identity probe of the expo process.
    probe_ms: Vec<u64>,
    // At each start of a held command: its pid, and the Metro group that the saved run record and the saved slot name.
    started: Vec<(i32, Option<i32>, Option<i32>)>,
}

impl Runner for TestRunner {
    fn env_var(&self, name: &str) -> Option<String> {
        self.inner.env_var(name)
    }
    fn env_names(&self) -> Vec<String> {
        self.inner.env_names()
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.rendered().contains("ps -p 6000 -o stat=") {
            self.probe_ms.push(self.inner.monotonic_ms());
        }
        self.inner.execute(spec, interruptible)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        let record = RunRecord::load(
            log.parent().unwrap().parent().unwrap().parent().unwrap(),
            "check-slot",
        )
        .unwrap();
        let dir = record
            .resources
            .build_lock
            .as_ref()
            .unwrap()
            .lock_dir
            .parent()
            .unwrap()
            .join("native-build-slot");
        self.saw_slot = buildplan::read_holder(&dir).is_some_and(|h| h.run_id == "check-slot");
        if self.spawn_error {
            return Err(std::io::Error::other("injected spawn failure"));
        }
        match self.fault {
            Some("save") => {
                std::fs::create_dir(
                    log.parent()
                        .unwrap()
                        .parent()
                        .unwrap()
                        .join(format!(".run.json.tmp.{}", std::process::id())),
                )
                .unwrap();
            }
            Some("expo-setup") => std::fs::write(
                record.candidate.project_root.join("package.json"),
                include_str!("../../../tests/fixtures/expo-setup/no-run-scripts-54-after.json"),
            )
            .unwrap(),
            Some("group") => {
                if dir.exists() {
                    std::fs::write(dir.join("holder.json"), "unreadable").unwrap();
                }
            }
            _ => {}
        }
        self.inner.spawn_piped_unchecked(spec, log)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.saw_slot = buildplan::read_holder(
            &log.parent()
                .unwrap()
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("locks/native-build-slot"),
        )
        .is_some_and(|h| h.run_id == "check-slot");
        if self.spawn_error {
            if self.fault == Some("spawn-release") {
                std::fs::write(
                    log.parent()
                        .unwrap()
                        .parent()
                        .unwrap()
                        .parent()
                        .unwrap()
                        .join("locks/native-build-slot/holder.json"),
                    "{",
                )
                .unwrap();
            }
            return Err(std::io::Error::other("injected spawn failure"));
        }
        match self.fault {
            Some("save") => {
                std::fs::create_dir(
                    log.parent()
                        .unwrap()
                        .parent()
                        .unwrap()
                        .join(format!(".run.json.tmp.{}", std::process::id())),
                )
                .unwrap();
            }
            Some("group") => {
                std::fs::write(
                    log.parent()
                        .unwrap()
                        .parent()
                        .unwrap()
                        .parent()
                        .unwrap()
                        .join("locks/native-build-slot/holder.json"),
                    "unreadable",
                )
                .unwrap();
            }
            _ => {}
        }
        self.inner.spawn_group_unchecked(spec, log)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        let run_dir = self.inner.spawned_logs.last().unwrap().ancestors().nth(2);
        let root = run_dir.unwrap().parent().unwrap();
        let saved = RunRecord::load(root, "check-slot").unwrap().resources;
        let slot = buildplan::read_holder(&root.join("locks/native-build-slot"));
        self.started.push((
            pid,
            saved.metro.map(|metro| metro.spawned.pgid),
            slot.and_then(|holder| holder.group),
        ));
        self.inner.start_held(pid)
    }
    fn log_lines(&mut self, log: &Path) -> Option<u64> {
        self.reads.push(log.to_path_buf());
        let read = self.reads.len();
        if let Some(&(_, ms)) = self.slow_reads.iter().find(|(n, _)| *n == read) {
            self.inner.sleep(Duration::from_millis(ms));
        }
        self.inner.log_lines(log)
    }
    fn sleep(&mut self, duration: Duration) {
        self.inner.sleep(duration);
        if !self.reads.is_empty() {
            self.sleeps_after_read += 1;
            if let Some((_, ms)) = self
                .late_sleep
                .filter(|(n, _)| *n == self.sleeps_after_read)
            {
                self.inner.sleep(Duration::from_millis(ms));
            }
        }
        if let Some(path) = self.release_on_sleep.take() {
            if self.fault == Some("wait-root") {
                let root = path.parent().unwrap();
                std::fs::rename(root, root.with_extension("retained")).unwrap();
                std::fs::write(root, "unavailable lock root").unwrap();
            } else {
                std::fs::remove_dir_all(path).unwrap();
            }
        }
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

struct Fixture {
    root: PathBuf,
    runner: TestRunner,
    record: RunRecord,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn fixture(name: &str, platform: Platform) -> Fixture {
    let root = std::env::temp_dir().join(format!("qaren-slot-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let scenario: Scenario =
        serde_yaml::from_str(include_str!("../../../scenarios/ios-simulator.yaml")).unwrap();
    let mut record: RunRecord = serde_json::from_value(json!({
        "schema":RUN_SCHEMA,"run_id":"check-slot","created_at":"2026-11-13T00:00:00Z",
        "scenario":scenario,"scenario_path":root.join("scenario.yaml"),"scenario_sha256":"0".repeat(64),
        "candidate":{"repo_root":root,"project_root":root.join("app"),"app_id":"com.example.app","git_sha":"b".repeat(40),"git_dirty":false},
        "phase":"building","resources":{},"history":[]
    })).unwrap();
    record.scenario.platform = platform;
    record.scenario.deadlines.build_seconds = 3;
    let mut runner = MockRunner::new();
    let holder = LockHolder {
        holder: "own-token".into(),
        run_id: record.run_id.clone(),
        identity: Some(crate::runrecord::PidIdentity {
            pid: std::process::id() as i32,
            started_at: BIRTH.into(),
            started_utc: None,
            command: crate::redact::OutputText::from_output("qaren prepare"),
        }),
        at: record.created_at.clone(),
        home: None,
        qaren_home: Some(root.clone()),
        group: None,
    };
    assert!(matches!(
        buildplan::claim_lock(
            &mut runner,
            &root.join("locks"),
            &format!("native-build-{}", platform_dir(platform)),
            &holder,
            LockPolicy::Strict
        ),
        LockOutcome::Claimed { .. }
    ));
    record.prepare = holder.identity.clone();
    record.resources.build_lock = Some(BuildLockResource {
        lock_dir: root
            .join("locks")
            .join(format!("native-build-{}", platform_dir(platform))),
        holder: holder.holder,
    });
    std::fs::create_dir_all(RunRecord::run_dir(&root, &record.run_id).join("logs")).unwrap();
    record.save(&root).unwrap();
    Fixture {
        root,
        runner: TestRunner {
            inner: runner,
            release_on_sleep: None,
            saw_slot: false,
            spawn_error: false,
            fault: None,
            reads: Vec::new(),
            slow_reads: Vec::new(),
            late_sleep: None,
            sleeps_after_read: 0,
            probe_ms: Vec::new(),
            started: Vec::new(),
        },
        record,
    }
}

fn finite_script(f: &mut Fixture, exit: Option<i32>) {
    f.runner
        .inner
        .expect_spawn_piped("compiler", 5000, "", exit);
    f.runner
        .inner
        .expect_run("ps -p 5000 -o lstart=", CmdOutput::success(BIRTH));
    f.runner
        .inner
        .expect_run("ps -p 5000 -o command=", CmdOutput::success("compiler"));
    f.runner
        .inner
        .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

#[test]
fn s1_s2_waiting_build_starts_after_the_foreign_slot_is_released() {
    for platform in [Platform::Ios, Platform::Android] {
        let mut f = fixture(&format!("released-{}", platform_dir(platform)), platform);
        let slot = f.foreign_slot();
        f.live_poll();
        f.runner.release_on_sleep = Some(slot.clone());
        finite_script(&mut f, Some(0));
        assert!(run_finite_build(
            &mut f.ctx(),
            &CmdSpec::new("native-compile", "compiler", &[], 3),
            BuildWork::Compile
        )
        .is_ok());
        assert!(f.runner.saw_slot);
        assert!(!slot.exists());
    }
}

#[test]
fn s4_proven_orphan_is_reclaimed_and_named() {
    let mut f = fixture("orphan", Platform::Ios);
    let slot = f.foreign_slot();
    f.runner
        .inner
        .expect_run("ps -p 4242 -o lstart=", CmdOutput::failed(1, ""));
    f.runner
        .inner
        .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    finite_script(&mut f, Some(0));
    let mut ctx = f.ctx();
    run_finite_build(
        &mut ctx,
        &CmdSpec::new("native-compile", "compiler", &[], 3),
        BuildWork::Compile,
    )
    .unwrap();
    assert!(ctx
        .notes
        .iter()
        .any(|(_, note)| note.contains("check-foreign")));
    assert!(!slot.exists());
}

#[test]
fn s8_s13_finished_failed_cancelled_or_expired_build_releases_only_its_slot() {
    for (name, exit, cancel) in [
        ("pass", Some(0), false),
        ("fail", Some(1), false),
        ("expired", None, false),
        ("cancel", None, true),
    ] {
        let mut f = fixture(name, Platform::Ios);
        finite_script(&mut f, exit);
        if cancel {
            f.runner.inner.cancel_at_ms = Some((1_770_000_000_100, "received SIGINT".into()));
        }
        let mut ctx = f.ctx();
        ctx.build_deadline_ms = Some(ctx.runner.monotonic_ms() + 1000);
        let result = run_finite_build(
            &mut ctx,
            &CmdSpec::new("native-compile", "compiler", &[], 3),
            BuildWork::Compile,
        );
        assert_eq!(result.is_ok(), name == "pass");
        assert!(f.runner.saw_slot);
        assert!(!f.root.join("locks/native-build-slot").exists());
        assert!(f.root.join("locks/native-build-ios").exists());
    }
}

#[test]
fn s12_a_build_that_cannot_spawn_releases_the_slot() {
    let mut f = fixture("spawn-error", Platform::Ios);
    f.runner.spawn_error = true;
    assert!(run_finite_build(
        &mut f.ctx(),
        &CmdSpec::new("native-compile", "compiler", &[], 3),
        BuildWork::Compile
    )
    .is_err());
    assert!(f.runner.saw_slot);
    assert!(!f.root.join("locks/native-build-slot").exists());
}

// Intent: an npm app's refusal never speaks of pnpm, also when its native build loses its private terminal.
#[test]
fn an_npm_apps_build_that_gets_no_terminal_blames_neither_npm_nor_pnpm() {
    let mut f = fixture("npm-spawn-error", Platform::Ios);
    f.record.candidate.package_manager = Some(crate::package_manager::Manager::Npm);
    f.runner.inner.expect_spawn_failure("compiler", "cannot give the command a private terminal (No space left on device (os error 28)); pnpm is not the cause: end unused terminal sessions or other runs on this computer, then re-run");
    let failure = run_finite_build(
        &mut f.ctx(),
        &CmdSpec::new("native-compile", "compiler", &[], 3),
        BuildWork::Compile,
    )
    .unwrap_err();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert!(failure.detail.contains("No space left on device (os error 28)); npm is not the cause"), "{}", failure.detail);
    assert!(!format!("{failure:?}").contains("pnpm"), "{failure:?}");
}

// Source: the first check of a fresh, committed Expo app must not fail on Expo's own edit of package.json, whichever
// package manager the app uses. The missing scripts are the wider of the two edits prebuild makes.
#[test]
fn expo_setup_of_an_npm_apps_prebuild_is_put_back() {
    const BEFORE: &str = include_str!("../../../tests/fixtures/expo-setup/no-run-scripts-54-before.json");
    let mut f = fixture("npm-expo-setup", Platform::Android);
    let app = f.root.join("app");
    std::fs::create_dir_all(&app).unwrap();
    let package = app.join("package.json");
    std::fs::write(&package, BEFORE).unwrap();
    let spec = crate::package_manager::app_cli_spec(
        native_prebuild_spec(&app, "android", 3, &[]),
        crate::package_manager::Manager::Npm,
        &app,
    )
    .unwrap();
    assert_eq!(spec.program, "node");
    f.runner.fault = Some("expo-setup");
    f.runner.inner.expect_spawn_piped("prebuild --platform android --clean", 5000, "", Some(0));
    f.runner.inner.expect_run("ps -p 5000 -o lstart=", CmdOutput::success(BIRTH));
    f.runner.inner.expect_run("ps -p 5000 -o command=", CmdOutput::success("node"));
    f.runner.inner.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let mut ctx = f.ctx();
    run_finite_build(&mut ctx, &spec, BuildWork::Prebuild).unwrap();
    let line = ctx.notes.iter().find(|(key, _)| key == "expo_setup").map(|(_, line)| line.as_str());
    assert_eq!(line, Some(r#"Expo's native setup changed the "android" and "ios" scripts in package.json; QaReN put the file back as it was"#));
    assert_eq!(std::fs::read_to_string(&package).unwrap(), BEFORE);
}

#[test]
fn s12_save_and_group_record_faults_never_open_the_build_gate() {
    for fault in ["save", "group"] {
        let mut f = fixture(&format!("fault-{fault}"), Platform::Ios);
        finite_script(&mut f, Some(0));
        f.runner.fault = Some(fault);
        assert!(run_finite_build(
            &mut f.ctx(),
            &CmdSpec::new("native-compile", "compiler", &[], 3),
            BuildWork::Compile
        )
        .is_err());
        assert!(f.runner.saw_slot);
        assert_eq!(f.runner.inner.piped_stdin_text(0), "");
        assert!(f.root.join("locks/native-build-slot").exists());
    }
}

#[test]
fn w5_lock_wait_producer_emits_safe_holder_facts() {
    let mut f = fixture("producer", Platform::Ios);
    f.foreign_slot();
    for _ in 0..3 {
        f.live_poll();
    }
    let path = f.root.join("events.jsonl");
    crate::events::init();
    crate::events::attach(&path);
    let mut ctx = f.ctx();
    let root = ctx.runs_root.join("locks");
    let holder = lock_holder_for(&mut ctx);
    assert!(claim_ios_build_lock(&mut ctx, &root, "native-build-slot", holder).is_err());
    crate::events::finish();
    let events = std::fs::read_to_string(path).unwrap();
    let stage: serde_json::Value = events
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|e| e["event"] == "stage" && e["payload"]["state"] == "running")
        .unwrap();
    assert_eq!(stage["payload"]["lock"], "native-build-slot");
    assert_eq!(stage["payload"]["holder"], "check-foreign");
    assert_eq!(stage["payload"]["holdMs"], 540000);
    assert!(!events.contains("foreign-token"));
}

#[test]
fn w5_unreadable_holder_stays_absent_from_queue_events() {
    let mut f = fixture("producer-unreadable", Platform::Ios);
    let slot = f.foreign_slot();
    std::fs::write(slot.join("holder.json"), "{").unwrap();
    let path = f.root.join("events.jsonl");
    crate::events::init();
    crate::events::attach(&path);
    let mut ctx = f.ctx();
    let root = ctx.runs_root.join("locks");
    let holder = lock_holder_for(&mut ctx);
    assert!(claim_ios_build_lock(&mut ctx, &root, "native-build-slot", holder).is_err());
    crate::events::finish();
    let stages: Vec<serde_json::Value> = std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|event| event["event"] == "stage")
        .collect();
    assert!(!stages.is_empty());
    assert!(stages
        .iter()
        .all(|event| event["payload"].get("holder").is_none()));
    assert_eq!(stages.last().unwrap()["payload"]["code"], "BUILD_CONTENDED");
}

#[test]
fn w6_producer_keeps_cancellation_and_lock_errors_distinct() {
    for (fault, expected) in [
        ("cancel", "RUN_CANCELLED"),
        ("wait-root", "RUN_RECORD_UPDATE_FAILED"),
    ] {
        let mut f = fixture(&format!("producer-{fault}"), Platform::Ios);
        let slot = f.foreign_slot();
        f.live_poll();
        if fault == "cancel" {
            f.runner.inner.cancel_at_ms = Some((1_770_000_001_000, "received SIGINT".into()));
        } else {
            f.runner.fault = Some(fault);
            f.runner.release_on_sleep = Some(slot);
        }
        let path = f.root.join("events.jsonl");
        crate::events::init();
        crate::events::attach(&path);
        let mut ctx = f.ctx();
        let root = ctx.runs_root.join("locks");
        let holder = lock_holder_for(&mut ctx);
        assert!(claim_ios_build_lock(&mut ctx, &root, "native-build-slot", holder).is_err());
        crate::events::finish();
        let failed: serde_json::Value = std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .find(|event| event["event"] == "stage" && event["payload"]["state"] == "failed")
            .unwrap();
        assert_eq!(failed["payload"]["code"], expected);
    }
}

#[test]
fn s7_cleanup_releases_a_retired_build_and_retains_unproven_spawn() {
    for pending in [false, true] {
        let mut f = fixture(&format!("cleanup-{pending}"), Platform::Ios);
        let slot = f.foreign_slot();
        let mut held = buildplan::read_holder(&slot).unwrap();
        held.run_id = "check-slot".into();
        held.holder = "own-token".into();
        buildplan::save_json(&slot.join("holder.json"), &held).unwrap();
        let mut stored = serde_json::to_value(&f.record).unwrap();
        stored["resources"]["build_slot"] =
            json!({"lock_dir":slot,"holder":"own-token","work":"finite"});
        f.record = serde_json::from_value(stored).unwrap();
        if pending {
            f.record.resources.begin_build().unwrap();
        }
        f.record.save(&f.root).unwrap();
        f.runner.inner.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        let receipt = crate::commands::cleanup::cleanup(&mut f.runner, &f.root, "check-slot");
        assert_eq!(slot.exists(), pending);
        assert!(receipt.cleanup.contains_key("build_slot"));
        if pending {
            assert!(receipt.cleanup["build_slot"].contains("unproven"));
        }
    }
}

fn expo_script(f: &mut Fixture, log: &str, ready: bool) {
    expo_script_with_identity(f, log, ready, true);
}

fn expo_script_with_identity(f: &mut Fixture, log: &str, ready: bool, identity: bool) {
    expo_spawn_script(f, log, identity);
    if !identity {
        return;
    }
    for _ in 0..if ready { 1 } else { 3 } {
        expo_turn(f, ready);
    }
}

fn expo_spawn_script(f: &mut Fixture, log: &str, identity: bool) {
    f.record.resources.adb_server = Some(crate::runrecord::AdbServerResource {
        spawned: Spawned {
            pid: 7100,
            pgid: 7100,
        },
        identity: None,
        server_port: 15037,
        log: f.root.join("adb.log"),
    });
    f.record.resources.adb_local_serial = Some("127.0.0.1:5555".into());
    f.record.resources.adb_path = Some(PathBuf::from("/fake/adb"));
    f.runner.inner.expect_spawn_with_log(
        "expo run:android",
        Spawned {
            pid: 6000,
            pgid: 6000,
        },
        log,
    );
    f.runner.inner.expect_run(
        "ps -p 6000 -o lstart=",
        if identity {
            CmdOutput::success(BIRTH)
        } else {
            CmdOutput::failed(1, "")
        },
    );
    f.runner.inner.expect_run(
        "ps -p 6000 -o command=",
        CmdOutput::success("expo run:android"),
    );
}

fn expo_turn(f: &mut Fixture, ready: bool) {
    let runner = &mut f.runner.inner;
    runner.expect_run("ps -p 6000 -o lstart=", CmdOutput::success(BIRTH));
    runner.expect_run("ps -p 6000 -o stat=", CmdOutput::success("S"));
    if !ready {
        runner.expect_run("lsof", CmdOutput::failed(1, ""));
        return;
    }
    runner.expect_run("lsof", CmdOutput::success("6001\n"));
    runner.expect_run("ps", CmdOutput::success("6000\n"));
    runner.expect_run("curl", CmdOutput::success("packager-status:running"));
    runner.expect_run(
        "shell pm path",
        CmdOutput::success("package:/data/app/base.apk\n"),
    );
    runner.expect_run("shell pidof", CmdOutput::success("12345\n"));
}

#[test]
fn s9_gradle_end_releases_the_slot_while_readiness_alone_does_not() {
    for (index, log, complete) in [
        (0, "task output\nBUILD SUCCESSFUL in 12s\n", true),
        (1, "BUILD FAILED in 12s\n", true),
        (2, "task output\n", false),
        (3, "prefix BUILD SUCCESSFUL in 12s\n", false),
        (4, "BUILD SUCCESSFUL in 12s", false),
    ] {
        let mut f = fixture(&format!("expo-{index}"), Platform::Android);
        expo_script(&mut f, log, true);
        let mut ctx = f.ctx();
        build_and_ready(&mut ctx).unwrap();
        assert!(ctx.record.resources.metro.is_some());
        assert_eq!(f.root.join("locks/native-build-slot").exists(), !complete);
        assert!(f.runner.saw_slot);
        assert_eq!(f.runner.inner.remaining(), 0);
    }
}

#[test]
fn android_combined_build_and_metro_log_failure_carries_a_pointer_not_its_lines() {
    let gradle = "> Task :app:mergeDebugResources";
    let mut f = fixture("expo-canary", Platform::Android);
    expo_script(&mut f, &format!("{gradle}\n{}\n", canary::line()), false);
    let mut ctx = f.ctx();
    let failure = build_and_ready(&mut ctx).unwrap_err();
    let receipt = ctx.fail(failure);
    canary::assert_log_pointer(
        &receipt.to_json(),
        &std::fs::read(RunRecord::path(&f.root, "check-slot")).unwrap(),
        &RunRecord::run_dir(&f.root, "check-slot").join("logs/build.log"),
        &[gradle],
    );
}

#[test]
fn s10_s14_readiness_timeout_retains_slot_until_metro_retirement_is_proven() {
    for retired in [false, true] {
        let mut f = fixture(&format!("expo-timeout-{retired}"), Platform::Android);
        expo_script(&mut f, "compiling\n", false);
        let mut ctx = f.ctx();
        let failure = build_and_ready(&mut ctx).unwrap_err();
        assert_eq!(failure.code, FailureCode::ReadyDeadlineExceeded);
        let limit = failure.limit.as_deref().unwrap();
        assert_eq!((limit.ended_by, limit.elapsed_s), (LimitEnd::Window, 9));
        assert!(ctx.record.resources.metro.is_some());
        ctx.record.resources.adb_server = None;
        ctx.record.resources.adb_local_serial = None;
        ctx.record.resources.adb_path = None;
        if !retired {
            ctx.record.resources.metro.as_mut().unwrap().identity = None;
        }
        ctx.save().unwrap();
        assert_reads(&f, 4);
        assert!(f.root.join("locks/native-build-slot").exists());
        f.runner.inner.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        if retired {
            f.runner
                .inner
                .expect_run("ps -p 6000 -o lstart=", CmdOutput::failed(1, ""));
        }
        f.runner.inner.expect_run("lsof", CmdOutput::failed(1, ""));
        f.runner.inner.expect_run(
            "ps -A",
            CmdOutput::success(if retired { "1 1 S\n" } else { "6000 6000 S\n" }),
        );
        if retired {
            f.runner
                .inner
                .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        }
        let receipt = crate::commands::cleanup::cleanup(&mut f.runner, &f.root, "check-slot");
        assert_eq!(f.root.join("locks/native-build-slot").exists(), !retired);
        if !retired {
            assert!(receipt.cleanup["build_slot"].contains("retained"));
        }
    }
}

impl Fixture {
    fn ctx(&mut self) -> Ctx<'_> {
        Ctx {
            runner: &mut self.runner,
            runs_root: self.root.clone(),
            native_cache_root: self.root.join("cache"),
            native_store_entry: None,
            plan_fingerprint: None,
            ios_observation: None,
            linkage_before_build: None,
            ios_generated_native: false,
            record: self.record.clone(),
            started_ms: 0,
            app_launched_ms: None,
            timings: Vec::new(),
            notes: Vec::new(),
            verb: "prepare",
            bundle_requests_at_launch: None,
            android_launch_url: None,
            manifest_warm: None,
            lane_owned: false,
            build_deadline_ms: None,
            build_limit: None,
            host_wait_ms: 0,
            continuation: None,
            mock_launch: None,
            check_video: None,
        }
    }
    fn foreign_slot(&mut self) -> PathBuf {
        let holder = LockHolder {
            holder: "foreign-token".into(),
            run_id: "check-foreign".into(),
            identity: Some(crate::runrecord::PidIdentity {
                pid: 4242,
                started_at: BIRTH.into(),
                started_utc: None,
                command: crate::redact::OutputText::from_output("qaren check"),
            }),
            at: timefmt::iso8601_utc(self.runner.now_epoch_ms() - 540_000),
            home: None,
            qaren_home: Some(self.root.join("foreign")),
            group: Some(777),
        };
        assert!(matches!(
            buildplan::claim_lock(
                &mut self.runner,
                &self.root.join("locks"),
                "native-build-slot",
                &holder,
                LockPolicy::Strict
            ),
            LockOutcome::Claimed { .. }
        ));
        self.root.join("locks/native-build-slot")
    }
    fn live_poll(&mut self) {
        self.runner
            .inner
            .expect_run("ps -p 4242 -o lstart=", CmdOutput::success(BIRTH));
        self.runner
            .inner
            .expect_run("ps -p 4242 -o stat=", CmdOutput::success("S"));
        self.runner
            .inner
            .expect_run("ps -A", CmdOutput::success("777 777 S\n"));
    }
}

#[test]
fn s1_s2_s3_both_platforms_wait_and_refuse_without_starting_a_build() {
    for platform in [Platform::Ios, Platform::Android] {
        let mut f = fixture(&format!("budget-{}", platform_dir(platform)), platform);
        let slot = f.foreign_slot();
        for _ in 0..3 {
            f.live_poll();
        }
        let failure = run_finite_build(
            &mut f.ctx(),
            &CmdSpec::new("native-compile", "compiler", &[], 3),
            BuildWork::Compile,
        )
        .unwrap_err();
        assert_eq!(failure.code, FailureCode::BuildContended);
        for expected in [
            "native-build-slot",
            "check-foreign",
            "alive: yes",
            "waited 3 s",
        ] {
            assert!(failure.detail.contains(expected), "{:?}", failure);
        }
        assert!(f.runner.inner.spawned_logs.is_empty());
        assert_eq!(f.runner.inner.remaining(), 0);
        assert_eq!(
            buildplan::read_holder(&slot).unwrap().run_id,
            "check-foreign"
        );
    }
}

#[test]
fn s11_b8_slot_wait_keeps_its_own_bound_when_the_window_has_less_left() {
    let mut f = fixture("shared-budget", Platform::Ios);
    f.foreign_slot();
    for _ in 0..3 {
        f.live_poll();
    }
    let mut ctx = f.ctx();
    ctx.build_deadline_ms = Some(ctx.runner.monotonic_ms() + 1000);
    let failure = run_finite_build(
        &mut ctx,
        &CmdSpec::new("native-compile", "compiler", &[], 3),
        BuildWork::Compile,
    )
    .unwrap_err();
    // The slot's refusal after its full limit of waiting, not the window's.
    assert_eq!(failure.code, FailureCode::BuildContended);
    assert!(failure.detail.contains("waited 3 s"), "{failure:?}");
    assert!(failure.limit.is_none());
}

#[test]
fn s11_lock_and_slot_waits_each_keep_their_own_bound_and_both_reach_the_receipt() {
    let mut f = fixture("two-waits", Platform::Ios);
    let slot = f.foreign_slot();
    let platform = f.root.join("locks/native-build-ios");
    let held = buildplan::read_holder(&slot).unwrap();
    buildplan::save_json(&platform.join("holder.json"), &held).unwrap();
    for _ in 0..4 {
        f.live_poll();
    }
    f.runner.release_on_sleep = Some(platform);
    let mut ctx = f.ctx();
    let root = ctx.runs_root.join("locks");
    let start = ctx.runner.monotonic_ms();
    assert_eq!(ctx.build_deadline_ms, None);
    claim_build_lock(&mut ctx, &root).unwrap();
    // B2: the window starts at the claim (after 1 s of waiting) and is three times the limit.
    assert_eq!(ctx.build_deadline_ms, Some(start + 1000 + 9000));
    let failure = run_finite_build(
        &mut ctx,
        &CmdSpec::new("native-compile", "compiler", &[], 3),
        BuildWork::Compile,
    )
    .unwrap_err();
    assert_eq!(failure.code, FailureCode::BuildContended);
    // Waiting for the lock (1 s) is not work; the slot then waits its own 3 s.
    assert_eq!(ctx.runner.monotonic_ms() - start, 4000);
    let receipt = finish_receipt(ctx, crate::receipt::ReceiptResult::Refused, Some(failure));
    assert_eq!(receipt.build_lock_waits.len(), 2);
    assert_eq!(
        receipt.build_lock_waits[0].lock.as_deref(),
        Some("native-build-ios")
    );
    assert_eq!(receipt.build_lock_waits[0].waited_s, 1);
    assert_eq!(
        receipt.build_lock_waits[1].lock.as_deref(),
        Some("native-build-slot")
    );
    assert_eq!(receipt.build_lock_waits[1].waited_s, 3);
    assert!(f.runner.inner.spawned_logs.is_empty());
}

#[test]
fn s9_a_late_complete_line_releases_the_slot_while_metro_keeps_running() {
    let mut f = fixture("expo-late", Platform::Android);
    expo_script(&mut f, "BUILD SUCCESSFUL in 12s", true);
    let mut ctx = f.ctx();
    build_and_ready(&mut ctx).unwrap();
    let mut completion = crate::native_build_slot::GradleCompletion::for_run(&ctx.record).unwrap();
    assert!(!completion.poll().unwrap());
    let log = ctx.record.resources.metro.as_ref().unwrap().log.clone();
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .open(log)
        .unwrap()
        .write_all(b"\n")
        .unwrap();
    assert!(completion.poll().unwrap());
    assert!(!ctx.runs_root.join("locks/native-build-slot").exists());
    assert!(ctx.record.resources.metro.is_some());
}

#[test]
fn s9_a_large_build_log_does_not_hide_its_complete_end_line() {
    let mut f = fixture("expo-large-log", Platform::Android);
    let log = format!("{}\nBUILD SUCCESSFUL in 12s\n", "x".repeat(1_100_000));
    expo_script(&mut f, &log, true);
    let mut ctx = f.ctx();
    build_and_ready(&mut ctx).unwrap();
    assert!(!ctx.runs_root.join("locks/native-build-slot").exists());
    assert!(ctx.record.resources.metro.is_some());
}

#[test]
fn s5_slot_never_reclaims_dead_holder_with_a_live_group_or_records() {
    for records in [false, true] {
        let mut f = fixture(&format!("dead-{records}"), Platform::Ios);
        let slot = f.foreign_slot();
        if records {
            std::fs::create_dir_all(f.root.join("foreign/runs/check-foreign")).unwrap();
            std::fs::write(f.root.join("foreign/runs/check-foreign/run.json"), "{}").unwrap();
        }
        for _ in 0..3 {
            f.runner
                .inner
                .expect_run("ps -p 4242 -o lstart=", CmdOutput::failed(1, ""));
            f.runner.inner.expect_run(
                "ps -A",
                CmdOutput::success(if records { "1 1 S\n" } else { "777 777 S\n" }),
            );
            if !records {
                f.runner
                    .inner
                    .expect_run("ps -A", CmdOutput::success("777 777 S\n"));
            }
        }
        let failure = run_finite_build(
            &mut f.ctx(),
            &CmdSpec::new("native-compile", "compiler", &[], 3),
            BuildWork::Compile,
        )
        .unwrap_err();
        assert_eq!(failure.code, FailureCode::BuildContended);
        assert!(slot.exists());
    }
}

#[test]
fn s12_expo_spawn_save_and_group_faults_keep_only_unproven_ownership() {
    for fault in ["spawn", "save", "group"] {
        let mut f = fixture(&format!("expo-fault-{fault}"), Platform::Android);
        expo_script(&mut f, "compiling\n", true);
        f.runner.fault = Some(fault);
        f.runner.spawn_error = fault == "spawn";
        let mut ctx = f.ctx();
        assert!(build_and_ready(&mut ctx).is_err());
        assert_eq!(
            ctx.runs_root.join("locks/native-build-slot").exists(),
            fault != "spawn"
        );
        assert!(f.runner.saw_slot);
        assert_eq!(f.runner.started, [], "{fault}: nobody could end this Metro");
    }
}

// The ask: after a qaren is killed while it starts expo run:android, its cleanup frees the machine's slot. A qaren of
// 2.6.0 or older let that command run at once, in a group it had not saved yet, so its slot stays.
#[test]
fn cleanup_frees_the_slot_of_a_qaren_killed_at_the_expo_start_but_not_of_an_older_one() {
    use crate::receipt::ReceiptResult;
    for (older, result) in [
        (false, ReceiptResult::Cleaned),
        (true, ReceiptResult::Failed),
    ] {
        let mut f = fixture(&format!("killed-at-start-{older}"), Platform::Android);
        expo_spawn_script(&mut f, "", true);
        // Every save after the spawn fails, so run.json stays as a kill at that moment leaves it.
        f.runner.fault = Some("save");
        build_and_ready(&mut f.ctx()).unwrap_err();
        let path = RunRecord::path(&f.root, "check-slot");
        let mut saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let resources = saved["resources"].as_object_mut().unwrap();
        resources.retain(|name, _| !name.starts_with("adb_"));
        if older {
            resources["build_slot"]["work"] = json!("metro_spawn_pending");
        }
        std::fs::write(&path, saved.to_string()).unwrap();
        std::fs::remove_dir(path.with_file_name(format!(".run.json.tmp.{}", std::process::id())))
            .unwrap();
        f.runner.inner.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        let receipt = crate::commands::cleanup::cleanup(&mut f.runner, &f.root, "check-slot");
        assert_eq!(receipt.result, result, "{:?}", receipt.cleanup);
        assert_eq!(f.root.join("locks/native-build-slot").exists(), older);
    }
}

// The ask: a qaren killed right after it starts Metro leaves none that its saved record does not name.
#[test]
fn expo_runs_only_after_the_saved_record_and_slot_name_its_group() {
    let mut f = fixture("expo-start-gate", Platform::Android);
    expo_script(&mut f, "compiling\n", true);
    build_and_ready(&mut f.ctx()).unwrap();
    assert_eq!(f.runner.started, [(6000, Some(6000), Some(6000))]);
}

#[test]
fn s14_cleanup_can_retry_slot_release_after_the_metro_record_is_retired() {
    for (name, inventory, released) in [
        ("absent", CmdOutput::success("1 1 S\n"), true),
        ("present", CmdOutput::success("6000 6000 S\n"), false),
        ("unknown", CmdOutput::failed(1, ""), false),
    ] {
        let mut f = fixture(&format!("release-retry-{name}"), Platform::Android);
        expo_script(&mut f, "compiling\n", true);
        f.runner
            .inner
            .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        let mut ctx = f.ctx();
        build_and_ready(&mut ctx).unwrap();
        let slot = ctx
            .record
            .resources
            .build_slot
            .as_ref()
            .unwrap()
            .lock
            .clone();
        let original = std::fs::read(slot.lock_dir.join("holder.json")).unwrap();
        std::fs::write(slot.lock_dir.join("holder.json"), "{").unwrap();
        let first =
            crate::commands::cleanup::cleanup_build_slot(ctx.runner, &mut ctx.record).unwrap();
        assert!(!first.clean());
        ctx.record.resources.metro = None;
        ctx.record.resources.adb_server = None;
        ctx.record.resources.adb_local_serial = None;
        ctx.record.resources.adb_path = None;
        ctx.save().unwrap();
        std::fs::write(slot.lock_dir.join("holder.json"), original).unwrap();
        f.runner.inner.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        f.runner.inner.expect_run("ps -A", inventory);
        let receipt = crate::commands::cleanup::cleanup(&mut f.runner, &f.root, "check-slot");
        assert_eq!(slot.lock_dir.exists(), !released);
        assert_eq!(
            receipt.cleanup["build_slot"].contains("retained"),
            !released
        );
    }
}

#[test]
fn s14_a_foreign_slot_is_never_reported_as_this_runs_retained_slot() {
    let mut f = fixture("foreign-after-completion", Platform::Android);
    expo_script(&mut f, "compiling\n", true);
    let mut ctx = f.ctx();
    build_and_ready(&mut ctx).unwrap();
    let slot = ctx
        .record
        .resources
        .build_slot
        .as_ref()
        .unwrap()
        .lock
        .clone();
    let mut next = buildplan::read_holder(&slot.lock_dir).unwrap();
    next.run_id = "check-next".into();
    next.holder = "next-holder".into();
    buildplan::save_json(&slot.lock_dir.join("holder.json"), &next).unwrap();
    ctx.record.resources.metro = None;
    let outcome =
        crate::commands::cleanup::cleanup_build_slot(ctx.runner, &mut ctx.record).unwrap();
    assert!(outcome.clean());
    assert_eq!(
        buildplan::read_holder(&slot.lock_dir).unwrap().run_id,
        "check-next"
    );
    assert!(ctx.record.resources.build_slot.is_none());
}

#[test]
fn s9_repeated_release_errors_add_only_one_readiness_note() {
    let mut f = fixture("release-notes", Platform::Android);
    expo_script(&mut f, "compiling\n", true);
    let mut ctx = f.ctx();
    build_and_ready(&mut ctx).unwrap();
    let slot = ctx
        .record
        .resources
        .build_slot
        .as_ref()
        .unwrap()
        .lock
        .clone();
    let log = ctx.record.resources.metro.as_ref().unwrap().log.clone();
    std::fs::write(slot.lock_dir.join("holder.json"), "{").unwrap();
    std::fs::write(log, "BUILD SUCCESSFUL in 12s\n").unwrap();
    f.record = ctx.record.clone();
    for _ in 0..3 {
        expo_turn(&mut f, false);
    }
    f.runner.reads.clear();
    let mut ctx = f.ctx();
    let failure = wait_ready(&mut ctx).unwrap_err();
    let limit = failure.limit.as_deref().unwrap();
    assert_eq!((limit.ended_by, limit.elapsed_s), (LimitEnd::Window, 9));
    assert_eq!(
        ctx.notes
            .iter()
            .filter(|(key, _)| key == "build_slot")
            .count(),
        1
    );
    assert_reads(&f, 4);
}

#[test]
fn s12_a_failed_slot_release_does_not_hide_the_expo_spawn_failure() {
    let mut f = fixture("spawn-and-release", Platform::Android);
    expo_script(&mut f, "", true);
    f.runner.spawn_error = true;
    f.runner.fault = Some("spawn-release");
    let mut ctx = f.ctx();
    let failure = build_and_ready(&mut ctx).unwrap_err();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert!(failure.detail.contains("injected spawn failure"));
    assert!(ctx.notes.iter().any(|(key, _)| key == "build_slot_release"));
}

fn colliding_foreign_slot(f: &mut Fixture) -> PathBuf {
    let dir = f.foreign_slot();
    let mut held = buildplan::read_holder(&dir).unwrap();
    held.run_id = f.record.run_id.clone();
    held.holder = android::holder(&held.run_id);
    buildplan::save_json(&dir.join("holder.json"), &held).unwrap();
    dir
}

#[test]
fn a_waiter_never_releases_another_homes_slot_with_the_same_run_id() {
    for cancelled in [false, true] {
        let mut f = fixture(&format!("same-run-id-{cancelled}"), Platform::Android);
        let dir = colliding_foreign_slot(&mut f);
        for _ in 0..3 {
            f.live_poll();
        }
        if cancelled {
            f.runner.inner.cancel_after = Some(("ps -A".into(), "cancelled".into()));
        }
        let mut ctx = f.ctx();
        let failure = claim_build_slot(&mut ctx).unwrap_err();
        assert_eq!(
            failure.code,
            if cancelled {
                FailureCode::RunCancelled
            } else {
                FailureCode::BuildContended
            }
        );
        let outcome =
            crate::commands::cleanup::cleanup_build_slot(ctx.runner, &mut ctx.record).unwrap();
        assert!(
            dir.exists(),
            "a waiting run released the foreign build slot: {}",
            outcome.render()
        );
        assert_eq!(
            buildplan::read_holder(&dir).unwrap().identity.unwrap().pid,
            4242
        );
        ctx.save().unwrap();
        // The cancelled wait leaves scripted polls behind, so cleanup gets its own script.
        let mut runner = MockRunner::new();
        runner.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        let receipt = crate::commands::cleanup::cleanup(&mut runner, &f.root, "check-slot");
        assert_eq!(receipt.cleanup["build_lock"], "removed");
        assert!(dir.exists());
    }
}

#[test]
fn c3_a_waiter_cannot_record_a_group_in_a_foreign_slot() {
    let mut f = fixture("foreign-group", Platform::Android);
    let dir = colliding_foreign_slot(&mut f);
    f.runner.inner.cancel_at_ms = Some((0, "cancel before claim".into()));
    let mut ctx = f.ctx();
    assert!(claim_build_slot(&mut ctx).is_err());
    let slot = ctx.record.resources.build_slot.as_ref().unwrap();
    assert!(
        buildplan::record_holder_group(&dir, &slot.lock.holder, &ctx.record.run_id, 999).is_err()
    );
    assert_eq!(buildplan::read_holder(&dir).unwrap().group, Some(777));
}

#[test]
fn c4_orphan_recovery_uses_the_holders_home_with_a_colliding_run_id() {
    for records in [false, true] {
        let mut f = fixture(&format!("orphan-collision-{records}"), Platform::Android);
        let dir = colliding_foreign_slot(&mut f);
        if records {
            let path = f.root.join("foreign/runs/check-slot");
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("run.json"), "{}").unwrap();
        }
        for _ in 0..if records { 3 } else { 1 } {
            f.runner
                .inner
                .expect_run("ps -p 4242 -o lstart=", CmdOutput::failed(1, ""));
            f.runner
                .inner
                .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        }
        let mut ctx = f.ctx();
        assert_eq!(claim_build_slot(&mut ctx).is_ok(), !records);
        let held = buildplan::read_holder(&dir).unwrap();
        assert_eq!(held.identity.unwrap().pid == 4242, records);
    }
}

#[test]
fn c5_the_real_claim_saves_one_private_token_and_reuses_it_after_interruption() {
    let mut f = fixture("persisted-token", Platform::Android);
    f.runner.inner.cancel_at_ms = Some((0, "interrupted before claim".into()));
    let mut ctx = f.ctx();
    assert!(claim_build_slot(&mut ctx).is_err());
    let stored = RunRecord::load(&ctx.runs_root, &ctx.record.run_id).unwrap();
    let lock = stored.resources.build_slot.as_ref().unwrap().lock.clone();
    assert!(!lock.lock_dir.exists());
    assert!(
        lock.holder.starts_with("qaren-check-slot-"),
        "{}",
        lock.holder
    );
    f.record = stored;
    f.runner.inner.cancel_at_ms = None;
    let mut ctx = f.ctx();
    claim_build_slot(&mut ctx).unwrap();
    assert_eq!(
        ctx.record
            .resources
            .build_slot
            .as_ref()
            .unwrap()
            .lock
            .holder,
        lock.holder
    );
    assert_eq!(
        buildplan::read_holder(&lock.lock_dir).unwrap().holder,
        lock.holder
    );
    release_build_slot(&mut ctx).unwrap();
    assert!(!lock.lock_dir.exists());
}

#[test]
fn c6_same_run_ids_in_two_homes_get_different_tokens() {
    for no_entropy in [false, true] {
        crate::lease::TOKEN_ENTROPY_UNAVAILABLE.with(|failed| failed.set(no_entropy));
        let mut a = fixture(&format!("identity-home-a-{no_entropy}"), Platform::Android);
        let mut b = fixture(&format!("identity-home-b-{no_entropy}"), Platform::Android);
        let mut ca = a.ctx();
        let mut cb = b.ctx();
        claim_build_slot(&mut ca).unwrap();
        claim_build_slot(&mut cb).unwrap();
        crate::lease::TOKEN_ENTROPY_UNAVAILABLE.with(|failed| failed.set(false));
        assert_ne!(
            ca.record.resources.build_slot.unwrap().lock.holder,
            cb.record.resources.build_slot.unwrap().lock.holder
        );
    }
}

#[test]
fn c8_unresolved_release_never_exposes_either_private_token() {
    let mut f = fixture("release-race", Platform::Android);
    let mut ctx = f.ctx();
    claim_build_slot(&mut ctx).unwrap();
    let slot = ctx.record.resources.build_slot.as_ref().unwrap().clone();
    let own = slot.lock.holder.clone();
    let foreign = "private-foreign-token-that-must-not-escape";
    crate::buildplan::RELEASE_RECHECK.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |isolated, leaf| {
            let mut held = buildplan::read_holder(isolated).unwrap();
            held.holder = foreign.into();
            buildplan::save_json(&isolated.join("holder.json"), &held).unwrap();
            std::fs::create_dir(leaf).unwrap();
        }))
    });
    let failure = release_build_slot(&mut ctx).unwrap_err();
    let notes = format!("{:?}", ctx.notes);
    ctx.save().unwrap();
    let root = ctx.runs_root.clone();
    let receipt = finish_receipt(ctx, crate::receipt::ReceiptResult::Refused, Some(failure));
    f.runner.inner.expect_run(
        &format!("ps -p {} -o lstart=", std::process::id()),
        CmdOutput::success(""),
    );
    let cleanup = crate::commands::cleanup::cleanup(&mut f.runner, &root, "check-slot");
    let public = format!(
        "{}\n{notes}\n{}",
        serde_json::to_string(&receipt).unwrap(),
        serde_json::to_string(&cleanup).unwrap()
    );
    for token in [own.as_str(), foreign] {
        assert!(!public.contains(token), "token escaped: {public}");
    }
    assert!(public.contains("native-build-slot"));
}

#[test]
fn c2_cleanup_releases_the_owners_private_claim() {
    let mut f = fixture("private-owner-cleanup", Platform::Android);
    let mut ctx = f.ctx();
    claim_build_slot(&mut ctx).unwrap();
    let dir = ctx
        .record
        .resources
        .build_slot
        .as_ref()
        .unwrap()
        .lock
        .lock_dir
        .clone();
    ctx.save().unwrap();
    let root = ctx.runs_root.clone();
    drop(ctx);
    f.runner.inner.expect_run(
        &format!("ps -p {} -o lstart=", std::process::id()),
        CmdOutput::success(""),
    );
    let receipt = crate::commands::cleanup::cleanup(&mut f.runner, &root, "check-slot");
    assert_eq!(receipt.cleanup["build_slot"], "removed");
    assert!(!dir.exists());
}

#[test]
fn c7_wait_timeout_foreign_release_and_cleanup_keep_tokens_private() {
    let mut f = fixture("privacy-wait", Platform::Android);
    let dir = colliding_foreign_slot(&mut f);
    let foreign = buildplan::read_holder(&dir).unwrap().holder;
    for _ in 0..3 {
        f.live_poll();
    }
    let path = f.root.join("events.jsonl");
    crate::events::init();
    crate::events::attach(&path);
    let mut ctx = f.ctx();
    let failure = claim_build_slot(&mut ctx).unwrap_err();
    let lock = ctx
        .record
        .resources
        .build_slot
        .as_ref()
        .unwrap()
        .lock
        .clone();
    let release = crate::native_build_slot::release(&lock, &ctx.record.run_id);
    assert!(matches!(release, buildplan::ReleaseOutcome::Foreign(_)));
    let root = ctx.runs_root.clone();
    let receipt = ctx.fail(failure);
    f.runner.inner.expect_run(
        &format!("ps -p {} -o lstart=", std::process::id()),
        CmdOutput::success(""),
    );
    let cleanup = crate::commands::cleanup::cleanup(&mut f.runner, &root, "check-slot");
    crate::events::finish();
    let events = std::fs::read_to_string(path).unwrap();
    let watch = crate::watch::test_public_outputs(&events);
    let public = format!(
        "{events}\n{watch}\n{:?}\n{}\n{}",
        release,
        serde_json::to_string(&receipt).unwrap(),
        serde_json::to_string(&cleanup).unwrap()
    );
    for token in [lock.holder.as_str(), foreign.as_str()] {
        assert!(!public.contains(token), "private token in output: {public}");
        for log in &f.runner.inner.spawned_logs {
            assert!(!std::fs::read_to_string(log)
                .unwrap_or_default()
                .contains(token));
        }
    }
    assert!(dir.exists());
}

#[test]
fn review_s1_identity_capture_failure_can_release_only_a_proven_absent_group() {
    for (name, inventory, released) in [
        ("absent", CmdOutput::success("1 1 S\n"), true),
        ("present", CmdOutput::success("6000 6000 S\n"), false),
        ("unknown", CmdOutput::failed(1, ""), false),
    ] {
        let mut f = fixture(&format!("identity-lost-{name}"), Platform::Android);
        expo_script_with_identity(&mut f, "compiling\n", false, false);
        let mut ctx = f.ctx();
        let failure = build_and_ready(&mut ctx).unwrap_err();
        assert_eq!(failure.code, FailureCode::BuildFailed);
        assert!(failure.detail.contains("exited immediately"));
        assert!(ctx
            .record
            .resources
            .metro
            .as_ref()
            .unwrap()
            .identity
            .is_none());
        ctx.record.resources.adb_server = None;
        ctx.record.resources.adb_local_serial = None;
        ctx.record.resources.adb_path = None;
        ctx.save().unwrap();
        f.runner.inner.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        f.runner.inner.expect_run("lsof", CmdOutput::failed(1, ""));
        f.runner.inner.expect_run("ps -A", inventory);
        let receipt = crate::commands::cleanup::cleanup(&mut f.runner, &f.root, "check-slot");
        assert_eq!(f.root.join("locks/native-build-slot").exists(), !released);
        assert_eq!(
            receipt.cleanup["build_slot"].contains("retained"),
            !released
        );
        assert_eq!(f.runner.inner.remaining(), 0);
    }
}

#[test]
fn review_s2_core_wait_releases_a_late_gradle_completion_before_teardown() {
    let mut f = fixture("core-slot-poller", Platform::Android);
    expo_script(&mut f, "compiling\n", true);
    let mut ctx = f.ctx();
    build_and_ready(&mut ctx).unwrap();
    let slot = ctx
        .record
        .resources
        .build_slot
        .as_ref()
        .unwrap()
        .lock
        .lock_dir
        .clone();
    let log = ctx.record.resources.metro.as_ref().unwrap().log.clone();
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    let request = crate::core::CoreRequest {
        run_id: ctx.record.run_id.clone(),
        t0: ctx.runner.now_epoch_ms(),
        walk_budget_ms: 60_000,
        step_budget_ms: None,
        attach_budget_ms: 10_000,
        plan: "1. Check app\n".into(),
        prepared: json!({"hash":"fixture","blocks":[]}),
        preflight_calls: vec![],
        platform: "android".into(),
        app_id: "com.example.app".into(),
        app_root: ctx.runs_root.join("app"),
        own_blocks_only: false,
        run_dir: run_dir.clone(),
        lease: "fixture".into(),
        login_block: None,
        login_marker: None,
        app_source: None,
        screen_content: None,
        interaction: None,
        mock_scenario: None,
        play_protect_auto_decline: None,
        continued: None,
        private_history: false,
        pace_ms: None,
        video_policy: Default::default(),
        target: crate::core::CoreTarget {
            device_id: "fixture-device".into(),
            device_name: "fixture".into(),
            metro_port: 8791,
            metro_url_for_device: "http://127.0.0.1:8791".into(),
            worktree: ctx.runs_root.join("app"),
            metro_bundle_requests: None,
            manifest_warm: None,
            warm_lane: false,
            android_launch_url: None,
            ios_physical: None,
        },
    };
    let record = ctx.record.clone();
    let stdout = format!(
        "{}\n{}\n",
        json!({"v":1,"runId":"check-slot","seq":2,"type":"resource","payload":{"kind":"runner_driver","pid":9001}}),
        json!({"v":1,"runId":"check-slot","seq":3,"type":"result","payload":{"verdict":"PASS","path":"walk","blocks":[],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0}})
    );
    f.runner
        .inner
        .expect_spawn_piped("core-fixture", 9000, &stdout, Some(0));
    let mut child = crate::core::spawn(
        &mut f.runner,
        &CmdSpec::new("core", "core-fixture", &[], 60),
        &run_dir.join("logs/core.log"),
        &request,
    )
    .unwrap();
    child.watch_build_slot(&record);
    let mut appended = false;
    let outcome = crate::core::wait(
        &mut f.runner,
        child,
        crate::core::Budgets {
            walk_seconds: 60,
            step_seconds: 10,
        },
        &mut |runner, _| {
            assert!(slot.exists());
            std::fs::write(&log, "compiling\nBUILD SUCCESSFUL in 3s\n").unwrap();
            appended = true;
            runner.sleep(Duration::from_millis(1000));
        },
    );
    assert!(appended);
    assert!(matches!(outcome.verdict, crate::core::Verdict::Pass));
    assert!(
        !slot.exists(),
        "core wait must release the slot before any teardown"
    );
    assert!(record.resources.metro.is_some());
}

#[test]
fn cleanup_retains_expo_slot_until_all_descendants_are_absent() {
    for (name, metro_inventory, inventory, released) in [
        (
            "absent",
            CmdOutput::success("1 1 S\n"),
            CmdOutput::success("1 1 S\n"),
            true,
        ),
        (
            "descendant",
            CmdOutput::success("6001 6000 S\n"),
            CmdOutput::success("6001 6000 S\n"),
            false,
        ),
        (
            "unknown",
            CmdOutput::failed(1, ""),
            CmdOutput::failed(1, ""),
            false,
        ),
        (
            "changed",
            CmdOutput::success("1 1 S\n"),
            CmdOutput::success("6001 6000 S\n"),
            false,
        ),
    ] {
        let mut f = fixture(&format!("dead-expo-leader-{name}"), Platform::Android);
        expo_script(&mut f, "compiling\n", true);
        let mut ctx = f.ctx();
        build_and_ready(&mut ctx).unwrap();
        ctx.record.resources.adb_server = None;
        ctx.record.resources.adb_local_serial = None;
        ctx.record.resources.adb_path = None;
        ctx.save().unwrap();
        f.runner.inner.expect_run(
            &format!("ps -p {} -o lstart=", std::process::id()),
            CmdOutput::success(""),
        );
        f.runner
            .inner
            .expect_run("ps -p 6000 -o lstart=", CmdOutput::failed(1, ""));
        f.runner.inner.expect_run("lsof", CmdOutput::failed(1, ""));
        f.runner.inner.expect_run("ps -A", metro_inventory);
        f.runner.inner.expect_run("ps -A", inventory);
        let receipt = crate::commands::cleanup::cleanup(&mut f.runner, &f.root, "check-slot");
        assert_eq!(
            receipt.cleanup["metro"] == "absent",
            matches!(name, "absent" | "changed")
        );
        assert_eq!(f.root.join("locks/native-build-slot").exists(), !released);
        let stored = RunRecord::load(&f.root, "check-slot").unwrap();
        assert_eq!(stored.resources.build_slot.is_some(), !released);
        assert_eq!(
            receipt.cleanup["build_slot"].contains("retained"),
            !released
        );
        assert_eq!(f.runner.inner.remaining(), 0);
    }
}

#[test]
fn external_cleanup_requires_build_slot_owner_death_before_touching_resources() {
    for platform in [Platform::Ios, Platform::Android] {
        for work in ["finite", "pending", "metro"] {
            for owner in ["alive", "unknown", "missing", "dead", "reused"] {
                let mut f = fixture(
                    &format!("cleanup-owner-{}-{work}-{owner}", platform_dir(platform)),
                    platform,
                );
                let mut ctx = f.ctx();
                claim_build_slot(&mut ctx).unwrap();
                ctx.record.resources.build_slot.as_mut().unwrap().work = match work {
                    "pending" => BuildSlotWork::MetroSpawnPending,
                    "metro" => BuildSlotWork::Metro { pgid: 6000 },
                    _ => BuildSlotWork::Finite,
                };
                if owner == "missing" {
                    ctx.record.prepare = None;
                }
                ctx.save().unwrap();
                let path = RunRecord::path(&ctx.runs_root, "check-slot");
                let before = std::fs::read(&path).unwrap();
                let slot = ctx
                    .record
                    .resources
                    .build_slot
                    .as_ref()
                    .unwrap()
                    .lock
                    .lock_dir
                    .clone();
                let holder = std::fs::read(slot.join("holder.json")).unwrap();
                drop(ctx);
                if owner != "missing" {
                    f.runner.inner.expect_run(
                        &format!("ps -p {} -o lstart=", std::process::id()),
                        match owner {
                            "alive" => CmdOutput::success(BIRTH),
                            "unknown" => CmdOutput::failed(1, "ps denied"),
                            "reused" => CmdOutput::success("Wed Aug 12 10:01:00 2026"),
                            _ => CmdOutput::success(""),
                        },
                    );
                    if owner == "alive" {
                        f.runner.inner.expect_run("stat=", CmdOutput::success("S"));
                    }
                }
                let gone = matches!(owner, "dead" | "reused");
                if gone && work == "metro" {
                    f.runner
                        .inner
                        .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
                }
                let receipt =
                    crate::commands::cleanup::cleanup(&mut f.runner, &f.root, "check-slot");
                if gone {
                    assert_eq!(slot.exists(), work == "pending");
                    assert_ne!(receipt.result, crate::receipt::ReceiptResult::Refused);
                } else {
                    assert_eq!(receipt.result, crate::receipt::ReceiptResult::Refused);
                    assert_eq!(std::fs::read(&path).unwrap(), before);
                    assert_eq!(std::fs::read(slot.join("holder.json")).unwrap(), holder);
                    assert!(receipt.cleanup["build_slot"].starts_with("refused"));
                    assert!(f
                        .runner
                        .inner
                        .calls
                        .iter()
                        .all(|call| call.label.starts_with("ps-")));
                }
                assert_eq!(f.runner.inner.remaining(), 0);
            }
        }
    }
}

// AI-471: the build's own clock, through the same finite runner.

fn growing(reads: u64) -> VecDeque<Option<u64>> {
    (0..=reads).map(Some).collect()
}

fn compile_spec(ctx: &Ctx) -> CmdSpec {
    CmdSpec::new(
        "native-compile",
        "compiler",
        &[],
        build_work_seconds_left(ctx),
    )
}

fn timed_out(f: &mut Fixture, limit: u64, counts: VecDeque<Option<u64>>) -> (Failure, u64) {
    f.record.scenario.deadlines.build_seconds = limit;
    finite_script(f, None);
    f.runner.inner.scripted_log_lines = counts;
    let mut ctx = f.ctx();
    let start = ctx.runner.monotonic_ms();
    let spec = compile_spec(&ctx);
    let failure = run_finite_build(&mut ctx, &spec, BuildWork::Compile).unwrap_err();
    (failure, start)
}

#[test]
fn b3_idle_window_and_ceiling_numbers() {
    for (limit, idle) in [
        (30, 300),
        (1200, 300),
        (1600, 400),
        (2400, 600),
        (7200, 600),
    ] {
        assert_eq!(build_idle_seconds(limit), idle, "limit {limit}");
    }
    for (limit, ceiling) in [
        (30, 90),
        (600, 1800),
        (2400, 7200),
        (5000, 7200),
        (7200, 7200),
    ] {
        assert_eq!(build_ceiling_seconds(limit), ceiling, "limit {limit}");
    }
}

#[test]
fn b9_android_gradle_past_its_limit_passes_while_it_writes() {
    let mut f = fixture("android-long", Platform::Android);
    f.record.scenario.deadlines.build_seconds = 2400;
    f.runner
        .inner
        .expect_spawn_piped_exiting_after("compiler", 5000, 0, 3_300_000);
    f.runner
        .inner
        .expect_run("ps -p 5000 -o lstart=", CmdOutput::success(BIRTH));
    f.runner
        .inner
        .expect_run("ps -p 5000 -o command=", CmdOutput::success("compiler"));
    f.runner
        .inner
        .expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    f.runner.inner.scripted_log_lines = growing(3400);
    let mut ctx = f.ctx();
    let spec = compile_spec(&ctx);
    assert_eq!(spec.timeout_seconds, 7200);
    run_finite_build(&mut ctx, &spec, BuildWork::Compile).unwrap();
    let took = ctx
        .timings
        .iter()
        .find(|(k, _)| k == "native_build")
        .unwrap()
        .1;
    assert!((3_300_000..3_300_200).contains(&took), "{took}");
    assert!(ctx
        .notes
        .iter()
        .any(|(k, v)| k == "build_limit" && v.starts_with("limit 2400 s; the build took 3300 s")));
}

#[test]
fn b9_android_gradle_that_stands_still_is_cut_one_idle_window_after_its_last_line() {
    let mut f = fixture("android-still", Platform::Android);
    let (failure, _) = timed_out(&mut f, 2400, growing(2000));
    let limit = failure.limit.as_deref().unwrap();
    assert_eq!(limit.ended_by, LimitEnd::NoProgress);
    assert_eq!(limit.elapsed_s, 2600);
    assert_eq!(limit.last_progress_age_s, Some(600));
    assert_eq!(limit.next_limit_s, Some(2400));
    assert_eq!(
        failure.build_recovery().unwrap().reason,
        RecoveryReason::BuildTimeLimit
    );
}

#[test]
fn b10_android_compile_that_always_writes_ends_at_its_ceiling() {
    let mut f = fixture("android-ceiling", Platform::Android);
    let (failure, _) = timed_out(&mut f, 2400, growing(7300));
    let limit = failure.limit.as_deref().unwrap();
    assert_eq!(limit.ended_by, LimitEnd::Window);
    assert_eq!((limit.elapsed_s, limit.window_s), (7200, 7200));
    assert_eq!(limit.next_limit_s, None);
    assert!(failure.next_action.contains("project's own tools"));
}

#[test]
fn b10_a_smaller_count_is_a_new_baseline_and_growth_after_it_counts() {
    let mut f = fixture("baseline", Platform::Android);
    let mut counts = growing(100);
    counts.extend(std::iter::repeat_n(Some(5), 100));
    counts.extend(std::iter::repeat_n(None, 199));
    counts.push_back(Some(6));
    let (failure, _) = timed_out(&mut f, 600, counts);
    let limit = failure.limit.as_deref().unwrap();
    // 6 after the new baseline of 5 is growth at 400 s: alive to 400 + 300, not cut at 600.
    assert_eq!(
        (limit.ended_by, limit.elapsed_s),
        (LimitEnd::NoProgress, 700)
    );
}

#[test]
fn b10_a_count_file_that_appears_late_counts_as_growth_once() {
    let mut f = fixture("late-count", Platform::Android);
    let mut counts: VecDeque<_> = std::iter::repeat_n(None, 60).collect();
    counts.extend(std::iter::repeat_n(Some(40), 400));
    let (failure, _) = timed_out(&mut f, 300, counts);
    let limit = failure.limit.as_deref().unwrap();
    assert_eq!(
        (limit.ended_by, limit.elapsed_s),
        (LimitEnd::NoProgress, 360)
    );
    assert_eq!(limit.last_progress_age_s, Some(300));
}

#[test]
fn b10_prebuild_keeps_its_own_limit_and_names_what_it_was_given() {
    for (left_ms, elapsed, given) in [
        (9_000_000, 3, "the limit of 3 s"),
        (1000, 1, "what was left of the build window"),
    ] {
        let mut f = fixture(&format!("prebuild-{elapsed}"), Platform::Ios);
        finite_script(&mut f, None);
        f.runner.inner.scripted_log_lines = growing(10);
        let mut ctx = f.ctx();
        ctx.build_deadline_ms = Some(ctx.runner.monotonic_ms() + left_ms);
        let spec = CmdSpec::new("expo-prebuild", "compiler", &[], build_seconds_left(&ctx));
        let failure = run_finite_build(&mut ctx, &spec, BuildWork::Prebuild).unwrap_err();
        let limit = failure.limit.as_deref().unwrap();
        assert_eq!(limit.phase, "prebuild");
        assert_eq!(limit.ended_by, LimitEnd::CommandLimit);
        assert_eq!((limit.elapsed_s, limit.limit_s), (elapsed, elapsed));
        assert_eq!((limit.idle_s, limit.last_progress_age_s), (None, None));
        assert!(failure.detail.contains(given), "{failure:?}");
        assert!(!ctx.timings.iter().any(|(k, _)| k == "native_build"));
        // Prebuild has no progress rule: it never reads the line count.
        assert_eq!(f.runner.inner.scripted_log_lines.len(), 11);
    }
}

fn seed_timings(f: &Fixture, platform: &str, app_id: &str, work_s: u64) {
    crate::build_timings::append(
        &crate::build_timings::path(&f.root, platform, app_id).unwrap(),
        crate::build_timings::Sample {
            work_s,
            at: "2026-11-15T00:00:00Z".into(),
        },
    )
    .unwrap();
}

#[test]
fn l6_a_learned_limit_leaves_the_slot_wait_and_prebuild_on_the_configured_limit() {
    let mut f = fixture("learned-slot", Platform::Ios);
    seed_timings(&f, "ios", "com.example.app", 30);
    f.foreign_slot();
    for _ in 0..3 {
        f.live_poll();
    }
    let mut ctx = f.ctx();
    learn_build_limit(&mut ctx);
    assert_eq!(build_limit_seconds(&ctx), 45);
    // The compile itself would get the learned ceiling; the slot wait still ends after 3 s.
    let spec = compile_spec(&ctx);
    assert_eq!(spec.timeout_seconds, 135);
    let failure = run_finite_build(&mut ctx, &spec, BuildWork::Compile).unwrap_err();
    assert_eq!(failure.code, FailureCode::BuildContended);
    assert!(failure.detail.contains("waited 3 s"), "{failure:?}");
    drop(ctx);
    let mut f = fixture("learned-prebuild", Platform::Ios);
    seed_timings(&f, "ios", "com.example.app", 30);
    finite_script(&mut f, None);
    let mut ctx = f.ctx();
    learn_build_limit(&mut ctx);
    ctx.build_deadline_ms = Some(ctx.runner.monotonic_ms() + 9_000_000);
    let spec = CmdSpec::new("expo-prebuild", "compiler", &[], build_seconds_left(&ctx));
    let failure = run_finite_build(&mut ctx, &spec, BuildWork::Prebuild).unwrap_err();
    let limit = failure.limit.as_deref().unwrap();
    assert_eq!((limit.elapsed_s, limit.limit_s), (3, 3));
    assert!(!limit.learned);
}

#[test]
fn g3_a_learned_limit_is_per_platform_and_per_app() {
    let mut f = fixture("per-platform", Platform::Ios);
    seed_timings(&f, "ios", "com.example.app", 30);
    let mut ctx = f.ctx();
    learn_build_limit(&mut ctx);
    assert_eq!(build_limit_seconds(&ctx), 45);
    assert!(ctx.notes.iter().any(|(k, v)| k == "build_limit_learned"
        && v == "limit 45 s, learned from 1 earlier builds on this machine (configured 3 s)"));
    drop(ctx);
    f.record.scenario.platform = Platform::Android;
    let mut ctx = f.ctx();
    learn_build_limit(&mut ctx);
    assert_eq!(build_limit_seconds(&ctx), 3);
    drop(ctx);
    f.record.scenario.platform = Platform::Ios;
    f.record.candidate.app_id = "com.example.other".into();
    let mut ctx = f.ctx();
    learn_build_limit(&mut ctx);
    assert_eq!(build_limit_seconds(&ctx), 3);
    assert!(ctx.notes.is_empty());
}

// AI-471 slice 4a: the expo run:android wait goes on past its limit while the count grows.

enum TurnEnd {
    Pending,
    Ready,
    Dead,
}

fn expo_wait(
    f: &mut Fixture,
    limit: u64,
    counts: VecDeque<Option<u64>>,
    pending: usize,
    end: TurnEnd,
) {
    f.record.scenario.deadlines.build_seconds = limit;
    expo_spawn_script(f, "compiling\n", true);
    for _ in 0..pending {
        expo_turn(f, false);
    }
    match end {
        TurnEnd::Pending => {}
        TurnEnd::Ready => expo_turn(f, true),
        TurnEnd::Dead => f
            .runner
            .inner
            .expect_run("ps -p 6000 -o lstart=", CmdOutput::failed(1, "")),
    }
    f.runner.inner.scripted_log_lines = counts;
}

// Every count read was of the recorded log, the count queue is used up and the script is exhausted.
fn assert_reads(f: &Fixture, reads: usize) {
    let log = RunRecord::run_dir(&f.root, "check-slot").join("logs/build.log");
    assert_eq!(f.runner.reads, vec![log; reads]);
    assert!(f.runner.inner.scripted_log_lines.is_empty());
    assert_eq!(f.runner.inner.remaining(), 0);
}

// A passing wait's timings and notes.
fn waited(f: &mut Fixture) -> (Vec<(String, u64)>, Vec<(String, String)>) {
    let mut ctx = f.ctx();
    build_and_ready(&mut ctx).unwrap();
    (ctx.timings, ctx.notes)
}

fn flat(mut counts: VecDeque<Option<u64>>, value: u64, times: usize) -> VecDeque<Option<u64>> {
    counts.extend(std::iter::repeat_n(Some(value), times));
    counts
}

fn timing(timings: &[(String, u64)]) -> Vec<u64> {
    timings
        .iter()
        .filter(|(key, _)| key == "expo_run_android")
        .map(|(_, ms)| *ms)
        .collect()
}

fn limit_note(notes: &[(String, String)]) -> Vec<&str> {
    notes
        .iter()
        .filter(|(key, _)| key == "build_limit")
        .map(|(_, note)| note.as_str())
        .collect()
}

// (ended_by, elapsed_s, last_progress_age_s, next_limit_s, window_s)
fn cut_facts(failure: &Failure) -> (LimitEnd, u64, Option<u64>, Option<u64>, u64) {
    assert_eq!(
        failure.code,
        FailureCode::ReadyDeadlineExceeded,
        "{failure:?}"
    );
    assert_eq!(failure.phase, "build");
    let limit = failure.limit.as_deref().expect("limit facts");
    assert_eq!(limit.phase, "expo_run_android");
    (
        limit.ended_by,
        limit.elapsed_s,
        limit.last_progress_age_s,
        limit.next_limit_s,
        limit.window_s,
    )
}

#[test]
fn r1_a_wait_that_keeps_growing_passes_after_its_limit() {
    let mut f = fixture("wait-growing", Platform::Android);
    expo_wait(&mut f, 2400, growing(660), 660, TurnEnd::Ready);
    let (timings, notes) = waited(&mut f);
    assert_eq!(timing(&timings), vec![3_300_000]);
    assert_eq!(
        limit_note(&notes),
        vec!["limit 2400 s; readiness was confirmed after 3300 s; window 7200 s"]
    );
    let spec = f
        .runner
        .inner
        .calls
        .iter()
        .find(|call| call.label == "expo-run-android")
        .unwrap();
    assert!(spec.count_lines);
    assert_eq!(
        f.runner.inner.spawned_logs,
        vec![RunRecord::run_dir(&f.root, "check-slot").join("logs/build.log")]
    );
    assert_reads(&f, 661);
}

fn r2_counts() -> VecDeque<Option<u64>> {
    flat(growing(401), 401, 120)
}

#[test]
fn r2_growth_that_ends_is_cut_one_idle_window_after_it() {
    let mut f = fixture("wait-idle", Platform::Android);
    expo_wait(&mut f, 2400, r2_counts(), 521, TurnEnd::Pending);
    let log = RunRecord::run_dir(&f.root, "check-slot").join("logs/build.log");
    let mut ctx = f.ctx();
    let failure = build_and_ready(&mut ctx).unwrap_err();
    assert_eq!(failure.code, FailureCode::ReadyDeadlineExceeded);
    assert_eq!(failure.phase, "build");
    assert_eq!(
        failure.limit.as_deref().unwrap(),
        &LimitFacts {
            phase: "expo_run_android".into(),
            setting: "deadlines.build_seconds".into(),
            limit_s: 2400,
            window_s: 7200,
            idle_s: Some(600),
            elapsed_s: 2600,
            ended_by: LimitEnd::NoProgress,
            last_progress_age_s: Some(600),
            next_limit_s: Some(2400),
            learned: false,
            manager: None,
        }
    );
    assert_eq!(
        failure.build_recovery().unwrap().reason,
        RecoveryReason::BuildTimeLimit
    );
    assert_eq!(
        failure.detail.to_string(),
        format!(
            "QaReN stopped waiting for expo run:android after 2600 s. The 2400 s limit was reached and the wait observed no increase in the output count for 600 s. QaReN sent no signal to the process; run this run's cleanup to retire its recorded group; see {}",
            log.display()
        )
    );
    assert_eq!(failure.next_action.to_string(), "run again");
    assert_eq!(
        failure.log.as_ref().unwrap().file.to_string(),
        log.display().to_string()
    );
    assert!(ctx.record.resources.metro.is_some());
    assert!(ctx.record.resources.build_slot.is_some());
    assert_reads(&f, 522);
}

#[test]
fn r2b_a_count_on_the_turn_the_idle_cut_was_due_keeps_the_wait() {
    let mut f = fixture("wait-idle-late", Platform::Android);
    let counts = flat(flat(growing(401), 401, 119), 402, 121);
    expo_wait(&mut f, 2400, counts, 641, TurnEnd::Pending);
    let failure = build_and_ready(&mut f.ctx()).unwrap_err();
    assert_eq!(
        cut_facts(&failure),
        (LimitEnd::NoProgress, 3200, Some(600), Some(2400), 7200)
    );
    assert_reads(&f, 642);
}

#[test]
fn r3_a_silent_wait_is_cut_at_its_limit_or_window() {
    for (name, limit, counts, pending, want) in [
        (
            "a",
            2400,
            VecDeque::new(),
            481,
            (LimitEnd::NoProgress, 2400, Some(2400), Some(2400), 7200),
        ),
        (
            "b",
            100,
            flat(growing(19), 19, 42),
            61,
            (LimitEnd::Window, 300, Some(210), Some(300), 300),
        ),
        (
            "c",
            3,
            VecDeque::new(),
            3,
            (LimitEnd::Window, 9, Some(9), Some(9), 9),
        ),
    ] {
        let mut f = fixture(&format!("wait-silent-{name}"), Platform::Android);
        expo_wait(&mut f, limit, counts, pending, TurnEnd::Pending);
        let failure = build_and_ready(&mut f.ctx()).unwrap_err();
        assert_eq!(cut_facts(&failure), want, "R3{name}");
        assert_reads(&f, pending + 1);
    }
}

#[test]
fn r4_a_wait_that_always_grows_ends_at_its_window() {
    for (name, limit, counts, pending, want) in [
        (
            "a",
            600,
            growing(361),
            361,
            (LimitEnd::Window, 1800, Some(0), Some(1800), 1800),
        ),
        (
            "b",
            2400,
            growing(1441),
            1441,
            (LimitEnd::Window, 7200, Some(0), None, 7200),
        ),
        (
            "c",
            2400,
            flat(growing(1321), 1321, 120),
            1441,
            (LimitEnd::Window, 7200, Some(600), None, 7200),
        ),
    ] {
        let mut f = fixture(&format!("wait-window-{name}"), Platform::Android);
        expo_wait(&mut f, limit, counts, pending, TurnEnd::Pending);
        let failure = build_and_ready(&mut f.ctx()).unwrap_err();
        assert_eq!(cut_facts(&failure), want, "R4{name}");
        if name == "b" {
            assert!(
                failure.next_action.contains("cannot extend it"),
                "{failure:?}"
            );
            assert!(failure.detail.starts_with(
                "QaReN stopped waiting for expo run:android after 7200 s: the wait reached the end of its window of 7200 s; the age since the last observed count increase, or since wait entry if none was observed, was 0 s; QaReN sent no signal to the process; run this run's cleanup to retire its recorded group; see "
            ), "{failure:?}");
        }
        assert_reads(&f, pending + 1);
    }
}

#[test]
fn r5_the_cut_receipt_names_cleanup_then_the_limits_remedy() {
    let mut f = fixture("wait-receipt", Platform::Android);
    expo_wait(&mut f, 2400, r2_counts(), 521, TurnEnd::Pending);
    let mut ctx = f.ctx();
    let failure = build_and_ready(&mut ctx).unwrap_err();
    let receipt = ctx.fail(failure);
    let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
    assert_eq!(json["result"], "failed");
    assert_eq!(json["failure"]["limit"]["phase"], "expo_run_android");
    let next = "qaren cleanup check-slot --json; only after cleanup completes: run again";
    assert_eq!(json["failure"]["next_action"], next);
    assert_eq!(json["next_action"], next);
    for recovery in [&json["recovery"], &json["failure"]["recovery"]] {
        assert_eq!(recovery["reason"], "build_time_limit", "{json}");
        assert_eq!(recovery["next_rung"], 1);
        assert_eq!(recovery["own_run_id"], "check-slot");
        assert_eq!(
            recovery["ladder"][0]["instruction"],
            "after `qaren cleanup <own-run-id> --json` has succeeded: run again"
        );
    }
    assert!(json["outcomes"].get("build_failure_next_action").is_none());
    assert_reads(&f, 522);
}

#[test]
fn r6_a_process_proven_dead_while_growing_is_a_build_failure() {
    let mut f = fixture("wait-dead", Platform::Android);
    expo_wait(&mut f, 2400, growing(600), 600, TurnEnd::Dead);
    let failure = build_and_ready(&mut f.ctx()).unwrap_err();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert!(failure.detail.starts_with("build/metro process exited"));
    assert!(failure.limit.is_none());
    assert_reads(&f, 601);
}

#[test]
fn r8a_a_ready_result_that_returns_after_the_window_passes() {
    let mut f = fixture("wait-late-ready", Platform::Android);
    expo_wait(&mut f, 3, VecDeque::new(), 0, TurnEnd::Ready);
    f.runner.inner.advance_on = Some(("pm path".into(), 12_000));
    let (timings, notes) = waited(&mut f);
    assert_eq!(timing(&timings), vec![12_000]);
    assert_eq!(
        limit_note(&notes),
        vec!["limit 3 s; readiness was confirmed after 12 s; window 9 s"]
    );
    assert_reads(&f, 1);
}

#[test]
fn r8b_a_pending_result_that_returns_after_the_window_is_cut() {
    let mut f = fixture("wait-late-pending", Platform::Android);
    expo_wait(&mut f, 3, VecDeque::new(), 1, TurnEnd::Pending);
    f.runner.inner.advance_on = Some(("lsof".into(), 12_000));
    let failure = build_and_ready(&mut f.ctx()).unwrap_err();
    assert_eq!(
        cut_facts(&failure),
        (LimitEnd::Window, 12, Some(12), Some(9), 9)
    );
    assert_reads(&f, 2);
}

#[test]
fn r8c_a_late_wake_past_the_window_probes_no_more() {
    let mut f = fixture("wait-late-wake", Platform::Android);
    expo_wait(
        &mut f,
        3,
        [0, 1, 1, 2].into_iter().map(Some).collect(),
        2,
        TurnEnd::Pending,
    );
    f.runner.late_sleep = Some((2, 1000));
    let failure = build_and_ready(&mut f.ctx()).unwrap_err();
    assert_eq!(
        cut_facts(&failure),
        (LimitEnd::Window, 10, Some(0), Some(9), 9)
    );
    assert_eq!(f.runner.probe_ms.len(), 2);
    assert_reads(&f, 4);
}

#[test]
fn r8d_a_slow_read_across_the_limit_lets_the_next_turn_probe_at_once() {
    let mut f = fixture("wait-slow-silent", Platform::Android);
    expo_wait(&mut f, 2400, VecDeque::new(), 480, TurnEnd::Ready);
    f.runner.slow_reads = vec![(481, 6000)];
    let (timings, _) = waited(&mut f);
    assert_eq!(timing(&timings), vec![2_401_000]);
    assert_reads(&f, 481);
}

#[test]
fn r8e_growth_returned_by_a_slow_read_is_dated_at_its_return() {
    let mut f = fixture("wait-slow-growth", Platform::Android);
    let counts = flat(flat(VecDeque::new(), 0, 480), 1, 121);
    expo_wait(&mut f, 2400, counts, 600, TurnEnd::Pending);
    f.runner.slow_reads = vec![(481, 6000)];
    let failure = build_and_ready(&mut f.ctx()).unwrap_err();
    assert_eq!(
        cut_facts(&failure),
        (LimitEnd::NoProgress, 3001, Some(600), Some(2400), 7200)
    );
    assert_reads(&f, 601);
}

#[test]
fn r8f_slow_reads_past_the_window_report_at_the_last_reads_return() {
    let mut f = fixture("wait-slow-window", Platform::Android);
    expo_wait(&mut f, 3, VecDeque::new(), 2, TurnEnd::Pending);
    f.runner.slow_reads = vec![(3, 45_000), (4, 50_000)];
    let start = f.runner.inner.monotonic_ms();
    let failure = build_and_ready(&mut f.ctx()).unwrap_err();
    assert_eq!(
        cut_facts(&failure),
        (LimitEnd::Window, 100, Some(100), Some(9), 9)
    );
    assert_eq!(f.runner.probe_ms, vec![start, start + 5000]);
    assert_reads(&f, 4);
}

#[test]
fn r9_ready_or_dead_on_the_limit_turn_of_a_silent_wait_is_returned() {
    let mut f = fixture("wait-limit-ready", Platform::Android);
    expo_wait(&mut f, 2400, VecDeque::new(), 480, TurnEnd::Ready);
    let (timings, notes) = waited(&mut f);
    assert_eq!(timing(&timings), vec![2_400_000]);
    assert!(limit_note(&notes).is_empty());
    assert_reads(&f, 481);

    let mut f = fixture("wait-limit-dead", Platform::Android);
    expo_wait(&mut f, 2400, VecDeque::new(), 480, TurnEnd::Dead);
    let failure = build_and_ready(&mut f.ctx()).unwrap_err();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert!(failure.limit.is_none());
    assert_reads(&f, 481);
}

const S: u64 = 1000;

fn progress_at(limit_s: u64, last_count: u64, last_growth_ms: u64) -> ReadyProgress {
    ReadyProgress {
        last_count,
        last_growth_ms,
        ..ReadyProgress::new(0, limit_s, None)
    }
}

fn pend(at_ms: u64, read_ms: u64, count: Option<u64>) -> Turn {
    Turn {
        probed: true,
        at_ms,
        count,
        read_ms,
    }
}

fn cut_ms(ended_by: LimitEnd, elapsed_ms: u64, age_ms: u64) -> Step {
    Step::Cut {
        ended_by,
        elapsed_ms,
        age_ms,
    }
}

#[test]
fn u_decide_rows() {
    use LimitEnd::{NoProgress, Window};
    let p3 = |c, g| progress_at(3, c, g);
    let p2400 = |c, g| progress_at(2400, c, g);
    // (row, state before, turn, step, (last_count, last_growth_ms) after)
    #[rustfmt::skip]
    let rows = [
        ("U1", p3(0, 0), pend(5 * S, 5 * S, Some(0)), Step::Sleep(4 * S), (0, 0)),
        ("U2", p3(0, 0), pend(9 * S, 9 * S, Some(0)), cut_ms(Window, 9 * S, 9 * S), (0, 0)),
        ("U3", p3(1, 0), Turn { probed: false, at_ms: 10 * S, count: Some(2), read_ms: 10 * S },
            cut_ms(Window, 10 * S, 0), (2, 10 * S)),
        ("U4", p3(0, 0), pend(12 * S, 12 * S, Some(0)), cut_ms(Window, 12 * S, 12 * S), (0, 0)),
        ("U5", p2400(0, 0), pend(2395 * S, 2395 * S, Some(0)), Step::Sleep(5 * S), (0, 0)),
        ("U6", p2400(0, 0), pend(2400 * S, 2400 * S, Some(0)),
            cut_ms(NoProgress, 2400 * S, 2400 * S), (0, 0)),
        ("U7", p2400(0, 0), pend(2_399_990, 2_400_010, Some(0)), Step::Sleep(0), (0, 0)),
        ("U8", p2400(0, 0), pend(2395 * S, 2401 * S, Some(1)), Step::Sleep(5 * S), (1, 2401 * S)),
        ("U9", p2400(1, 2401 * S), pend(2996 * S, 2996 * S, Some(1)), Step::Sleep(5 * S),
            (1, 2401 * S)),
        ("U10", p2400(1, 2401 * S), pend(3001 * S, 3001 * S, Some(2)), Step::Sleep(5 * S),
            (2, 3001 * S)),
        ("U11", p2400(1, 2401 * S), pend(3001 * S, 3001 * S, Some(1)),
            cut_ms(NoProgress, 3001 * S, 600 * S), (1, 2401 * S)),
        ("U12", p2400(1, 2401 * S), pend(2995 * S, 2995 * S, Some(1)), Step::Sleep(5 * S),
            (1, 2401 * S)),
        ("U13", p2400(1321, 6600 * S), pend(7200 * S, 7200 * S, Some(1321)),
            cut_ms(Window, 7200 * S, 600 * S), (1321, 6600 * S)),
        ("U14", p2400(401, 2000 * S), pend(2600 * S, 2600 * S, Some(402)), Step::Sleep(5 * S),
            (402, 2600 * S)),
        ("U15", p2400(1440, 7195 * S), pend(7200 * S, 7200 * S, Some(1441)),
            cut_ms(Window, 7200 * S, 0), (1441, 7200 * S)),
        ("U16", p3(0, 0), pend(12 * S, 13 * S, Some(1)), cut_ms(Window, 13 * S, 0), (1, 13 * S)),
        ("U17", p2400(10, 2000 * S), pend(2600 * S, 2600 * S, Some(3)),
            cut_ms(NoProgress, 2600 * S, 600 * S), (3, 2000 * S)),
        ("U18", p2400(5, 2000 * S), pend(2600 * S, 2600 * S, None),
            cut_ms(NoProgress, 2600 * S, 600 * S), (5, 2000 * S)),
        ("U19", p2400(0, 0), pend(2_399_999, 2_399_999, Some(0)), Step::Sleep(1), (0, 0)),
        ("U20", p3(0, 0), pend(8 * S, 9_500, Some(0)), Step::Sleep(0), (0, 0)),
        ("U21", p2400(7, 6599 * S), pend(7_199_990, 7_200_010, Some(7)),
            cut_ms(NoProgress, 7_200_010, 601_010), (7, 6599 * S)),
        ("U22", p2400(0, 0), pend(2400 * S, 2401 * S, Some(0)),
            cut_ms(NoProgress, 2401 * S, 2401 * S), (0, 0)),
        ("U23", p2400(0, 0), pend(2400 * S, 2401 * S, Some(1)), Step::Sleep(5 * S), (1, 2401 * S)),
        ("U24", p3(0, 0), pend(12 * S, 60 * S, Some(0)), cut_ms(Window, 60 * S, 60 * S), (0, 0)),
        ("U25", p3(0, 0), pend(12 * S, 60 * S, Some(1)), cut_ms(Window, 60 * S, 0), (1, 60 * S)),
        ("U26", progress_at(200, 0, 0), pend(300 * S, 300 * S, Some(0)),
            cut_ms(NoProgress, 300 * S, 300 * S), (0, 0)),
        ("U27", progress_at(100, 0, 0), pend(300 * S, 300 * S, Some(0)),
            cut_ms(Window, 300 * S, 300 * S), (0, 0)),
        ("U28", progress_at(200, 0, 0), pend(295 * S, 295 * S, Some(0)), Step::Sleep(5 * S),
            (0, 0)),
        ("U29", p2400(1, 2000 * S), pend(2599 * S, 2601 * S, Some(1)), Step::Sleep(0),
            (1, 2000 * S)),
    ];
    assert_eq!(rows.len(), 29);
    for (row, mut state, turn, want, after) in rows {
        assert_eq!(state.decide(turn), want, "{row}");
        assert_eq!((state.last_count, state.last_growth_ms), after, "{row}");
    }
    let p = p3(0, 0);
    assert!(p.admits(9 * S));
    assert!(!p.admits(9 * S + 1));
    assert!(!p.admits(10 * S));
    assert!(p2400(0, 0).admits(2400 * S));
}

// xorshift64*, a fixed seed: no crate.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    // Mostly small, sometimes large.
    fn delay(&mut self, usual: u64, rare: u64) -> u64 {
        let max = if self.below(10) == 0 { rare } else { usual };
        self.below(max + 1)
    }
}

#[test]
fn p_seeded_turns_keep_the_invariants() {
    let tick = READY_TICK.as_millis() as u64;
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let (mut idle_cuts, mut window_cuts, mut readies, mut refused) = (0u32, 0u32, 0u32, 0u32);
    for case in 0..20_000u32 {
        let limit_s = [30, 60, 100, 200, 400, 1200, 2400, 7200][rng.below(8) as usize];
        // Publication instants of the count file, ms from the wait's start, ascending.
        let mut publications = Vec::new();
        let mut t = 0u64;
        let horizon = limit_s * 3 * 1000 + 600_000;
        let style = rng.below(4);
        while t < horizon {
            t += match style {
                0 => 1_000 + rng.below(30_000),
                1 => 1_000 + rng.below(700_000),
                2 => horizon,
                _ => 1_000 + rng.below(310_000),
            };
            if style != 2 && rng.below(40) == 0 {
                break;
            }
            publications.push(t);
        }
        let ready_at = (rng.below(3) == 0).then(|| rng.below(horizon));

        let mut now = 0u64;
        let mut progress = ReadyProgress::new(0, limit_s, Some(0));
        let (limit_ms, idle_ms, window_ms) =
            (progress.limit_ms, progress.idle_ms, progress.window_ms);
        let mut zero_sleeps = 0u32;
        // The sample instant of the read that last saw growth, or the baseline's.
        let mut growth_sample = 0u64;
        for turns in 1u32.. {
            assert!(turns < 2_000_000, "case {case}: the wait does not end");
            let admitted = progress.admits(now);
            if admitted {
                // Invariant 3: no turn with a sample after the window probes.
                assert!(now <= window_ms, "case {case}");
                now += rng.delay(800, 120_000);
                if ready_at.is_some_and(|r| r <= now) {
                    readies += 1;
                    break;
                }
            } else {
                refused += 1;
            }
            let at_ms = now;
            // A read samples the file somewhere inside its own duration.
            let read_takes = rng.delay(5, 20_000);
            let sample = now + rng.below(read_takes + 1);
            now += read_takes;
            let before = progress.last_count;
            let count = publications.partition_point(|&p| p <= sample) as u64;
            let step = progress.decide(Turn {
                probed: admitted,
                at_ms,
                count: Some(count),
                read_ms: now,
            });
            if count > before {
                growth_sample = sample;
                // Invariant 1: growth is stamped at the read's return.
                assert_eq!(progress.last_growth_ms, now, "case {case}");
            }
            match step {
                Step::Sleep(ms) => {
                    assert!(admitted, "case {case}: a refused turn went on");
                    assert!(
                        at_ms < window_ms,
                        "case {case}: pending at the window went on"
                    );
                    assert!(ms <= tick);
                    zero_sleeps = if ms == 0 { zero_sleeps + 1 } else { 0 };
                    assert!(zero_sleeps <= 2, "case {case}: the loop spins");
                    now += ms + rng.delay(3, 90_000);
                }
                Step::Cut {
                    ended_by,
                    elapsed_ms,
                    age_ms,
                } => {
                    // Invariant 6 and the facts at the read's return.
                    assert!(
                        elapsed_ms >= limit_ms,
                        "case {case}: a cut before the limit"
                    );
                    assert_eq!(elapsed_ms, now, "case {case}");
                    assert_eq!(age_ms, now - progress.last_growth_ms, "case {case}");
                    match ended_by {
                        LimitEnd::NoProgress => {
                            idle_cuts += 1;
                            assert!(admitted, "case {case}");
                            assert!(
                                at_ms >= limit_ms && at_ms < window_ms && age_ms >= idle_ms,
                                "case {case}"
                            );
                            assert!(
                                at_ms - progress.last_growth_ms >= idle_ms,
                                "case {case}: idle was not due at the pending result"
                            );
                            // Invariant 4: no observed increase for the idle window.
                            assert!(sample - growth_sample >= idle_ms, "case {case}");
                            assert!(
                                !publications
                                    .iter()
                                    .any(|&p| p > at_ms - idle_ms && p <= sample),
                                "case {case}: cut although the count grew within the idle window"
                            );
                        }
                        LimitEnd::Window => {
                            window_cuts += 1;
                            assert!(elapsed_ms >= window_ms, "case {case}");
                            assert!(
                                at_ms > window_ms || (admitted && at_ms == window_ms),
                                "case {case}: the window was not due at the deciding observation"
                            );
                        }
                        LimitEnd::CommandLimit => {
                            panic!("case {case}: the wait has no command limit")
                        }
                    }
                    break;
                }
            }
        }
    }
    assert!(
        idle_cuts > 1000 && window_cuts > 1000 && readies > 1000 && refused > 100,
        "no_progress {idle_cuts}, window {window_cuts}, ready {readies}, refused {refused}"
    );
}

// An Xcode or Gradle script may call pnpm, which needs a terminal to stay in the recorded build group.
#[test]
fn a_direct_native_build_gets_a_private_terminal() {
    let mut f = fixture("terminal", Platform::Android);
    finite_script(&mut f, Some(0));
    run_finite_build(
        &mut f.ctx(),
        &CmdSpec::new("native-compile", "compiler", &[], 3),
        BuildWork::Compile,
    )
    .unwrap();
    let build = f
        .runner
        .inner
        .calls
        .iter()
        .find(|spec| spec.program == "/bin/bash");
    assert!(build.unwrap().private_terminal);
}
