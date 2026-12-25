#![cfg(unix)]
mod common;

use qaren::commands::cleanup::Outcome;
use qaren::exec::{CmdOutput, CmdSpec, PipedChild, RealRunner, Runner, Spawned};
use qaren::record;
use qaren::runrecord::{capture_pid_identity, Phase, RecorderKind, RecorderResource, RunRecord};
use std::path::{Path, PathBuf};
use std::time::Duration;

const CLEAN_RECORDER: &str = "trap 'exit 0' INT; while :; do sleep 0.1; done";
const SURVIVING_MEMBER: &str =
    "trap 'exit 0' INT; (trap '' INT; while :; do sleep 0.1; done) & while :; do sleep 0.1; done";

fn runner() -> RealRunner {
    RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into())
}

fn walking_record() -> (common::TempRepo, RunRecord) {
    let repo = common::temp_repo();
    let record = common::base_record(
        &repo,
        &common::ios_scenario_yaml(8791),
        "check-20261003T000000Z",
        Phase::Walking,
    );
    std::fs::create_dir_all(RunRecord::run_dir(&repo, &record.run_id).join("logs")).unwrap();
    record.save(&repo).unwrap();
    (repo, record)
}

fn own_recorder(runner: &mut dyn Runner, record: &mut RunRecord, root: &Path, script: &str) -> i32 {
    let log = RunRecord::run_dir(root, &record.run_id).join("logs/recorder.log");
    let spawned = runner
        .spawn_group(
            &CmdSpec::new("fake-recorder", "/bin/sh", &["-c", script], 0),
            &log,
        )
        .unwrap();
    // Let the shell install its trap before it is interrupted.
    std::thread::sleep(Duration::from_millis(300));
    let birth = capture_pid_identity(runner, spawned.pid).expect("recorder identity");
    record.resources.recorder = Some(RecorderResource {
        pid: Some(spawned.pid),
        birth: Some(birth),
        pulled_sha256: None,
        kind: RecorderKind::IosSimulator,
        device: "fixture-device".into(),
        output: PathBuf::from("raw.mov"),
    });
    spawned.pid
}

fn target<'a>(kind: &str, adb: &'a Path) -> record::RecordTarget<'a> {
    match kind {
        "ios" => record::RecordTarget::Ios("fixture-device"),
        _ => record::RecordTarget::Android {
            adb,
            port: 5155,
            serial: "fixture-device",
        },
    }
}

fn ps_stat(pid: i32) -> String {
    let output = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "stat="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn kill_group(pgid: i32) {
    let _ = std::process::Command::new("/bin/kill")
        .args(["-KILL", "--", &format!("-{pgid}")])
        .status();
}

// The same real runner without one ability: to reap its children, as before owner reaping, or to read when a process
// started, as when ps fails.
struct Without(&'static str, RealRunner);

impl Runner for Without {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if self.0 == spec.label {
            return CmdOutput::failed(1, "");
        }
        self.1.execute(spec, interruptible)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.1.start_held(pid)
    }
    fn try_reap(&mut self, pid: i32) -> bool {
        self.0 != "reap" && self.1.try_reap(pid)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.1.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.1.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: Duration) {
        self.1.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.1.now_epoch_ms()
    }
    fn monotonic_ms(&self) -> u64 {
        self.1.monotonic_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.1.commands_executed()
    }
}

#[test]
fn a_clean_recorder_stop_is_removed_once_its_owner_reaps_the_leader() {
    let (root, mut record) = walking_record();
    let mut runner = runner();
    let pid = own_recorder(&mut runner, &mut record, &root, CLEAN_RECORDER);

    let outcome = record::stop(&mut runner, &mut record, &root);

    assert_eq!(outcome, Outcome::Removed);
    assert_eq!(ps_stat(pid), "", "the leader is reaped, not a zombie");
    assert!(record.resources.recorder.is_none());
}

#[test]
fn without_owner_reaping_the_same_clean_stop_stays_unresolved() {
    let (root, mut record) = walking_record();
    let mut runner = Without("reap", runner());
    let pid = own_recorder(&mut runner, &mut record, &root, CLEAN_RECORDER);

    let outcome = record::stop(&mut runner, &mut record, &root);

    assert!(matches!(outcome, Outcome::Unresolved(_)), "{outcome:?}");
    assert!(
        ps_stat(pid).starts_with('Z'),
        "an unreaped leader is a zombie"
    );
    assert!(record.resources.recorder.is_some());
    // Dropping the runner drops its Child handles; the zombie is reaped when this test process exits.
}

#[test]
fn a_surviving_group_member_keeps_the_recorder_unresolved_and_owned() {
    let (root, mut record) = walking_record();
    let mut runner = runner();
    let pid = own_recorder(&mut runner, &mut record, &root, SURVIVING_MEMBER);

    let outcome = record::stop(&mut runner, &mut record, &root);
    kill_group(pid);

    assert!(matches!(outcome, Outcome::Unresolved(_)), "{outcome:?}");
    assert!(
        record.resources.recorder.is_some(),
        "ownership retained for a retry"
    );
}

#[test]
fn a_zombie_leader_is_not_a_release_for_a_runner_that_does_not_own_it() {
    let (root, mut record) = walking_record();
    let mut owner = runner();
    let zombie = own_recorder(&mut owner, &mut record, &root, CLEAN_RECORDER);
    assert_eq!(unsafe { libc::getpgid(zombie) }, zombie);
    assert!(std::process::Command::new("/bin/kill")
        .args(["-INT", &zombie.to_string()])
        .status()
        .unwrap()
        .success());
    for _ in 0..100 {
        if ps_stat(zombie).starts_with('Z') {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        ps_stat(zombie).starts_with('Z'),
        "fixture must leave a zombie leader"
    );
    let mut runner = runner();

    let outcome = record::stop(&mut runner, &mut record, &root);
    assert!(owner.try_reap(zombie));

    assert!(matches!(outcome, Outcome::Unresolved(_)), "{outcome:?}");
    assert!(record.resources.recorder.is_some());
}

// It is alive but not let run, so it waits at its gate. Teardown has to end it there: a wait for as long as this qaren
// lives would keep the recorder unresolved and the device lease with it.
#[test]
fn a_recorder_whose_identity_cannot_be_read_is_ended_and_released() {
    for kind in ["ios", "android"] {
        let (root, mut record) = walking_record();
        let mut runner = Without("ps-lstart", runner());
        let adb = Path::new("/usr/bin/true");

        let status = record::start(&mut runner, &mut record, &root, target(kind, adb)).unwrap_err();

        let expected = record::VideoStatus::unavailable("recorder identity was not persisted".into());
        assert_eq!(status, expected, "{kind}");
        let saved = RunRecord::load(&root, &record.run_id).unwrap();
        for recorder in [record.resources.recorder, saved.resources.recorder] {
            assert!(recorder.is_none(), "{kind}: {recorder:?}");
        }
    }
}

// The ask: a qaren killed with SIGKILL right after it starts a recorder leaves none that its run record does not name.
// The stand-in ps ends the qaren that asks it for the recorder's identity, which comes before the save.
#[test]
fn a_killed_qaren_leaves_no_recorder_that_it_did_not_record() {
    for kind in ["ios", "android"] {
        let (root, record) = walking_record();
        let bin = root.join("bin");
        std::fs::create_dir(&bin).unwrap();
        let ran = root.join("ran");
        let recorder = format!(
            "case \"$*\" in *record*) echo >> '{}'; exec sleep 60;; esac",
            ran.display()
        );
        let asked = root.join("asked");
        let ps = format!("echo \"$2\" > '{}'; kill -KILL $PPID", asked.display());
        for (name, script) in [("xcrun", &recorder), ("adb", &recorder), ("ps", &ps)] {
            use std::os::unix::fs::PermissionsExt;
            let path = bin.join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let ended = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "caller_that_is_killed"])
            .env("PATH", path)
            .env("QAREN_TEST_ROOT", root.as_os_str())
            .env("QAREN_TEST_RUN", &record.run_id)
            .env("QAREN_TEST_RECORDER", kind)
            .status()
            .unwrap();
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(ended.signal(), Some(libc::SIGKILL), "{kind}: {ended:?}");
        let group: i32 = std::fs::read_to_string(&asked)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let ended = common::none_live(group);
        kill_group(group);
        assert!(ended, "{kind}: a process of the recorder's group runs on");
        assert!(!ran.exists(), "{kind}: the recorder ran");
        let saved = RunRecord::load(&root, &record.run_id).unwrap();
        assert!(saved.resources.recorder.is_none(), "{kind}");
    }
}

#[test]
#[ignore = "the caller half of a_killed_qaren_leaves_no_recorder_that_it_did_not_record"]
fn caller_that_is_killed() {
    let root = PathBuf::from(std::env::var_os("QAREN_TEST_ROOT").unwrap());
    let mut record = RunRecord::load(&root, &std::env::var("QAREN_TEST_RUN").unwrap()).unwrap();
    let adb = root.join("bin/adb");
    let target = target(&std::env::var("QAREN_TEST_RECORDER").unwrap(), &adb);
    let _ = record::start(&mut runner(), &mut record, &root, target);
    panic!("the recorder's start ended before the kill");
}
