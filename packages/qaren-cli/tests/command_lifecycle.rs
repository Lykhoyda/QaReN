mod common;

use qaren::events::{self, Envelope};
use qaren::exec::{CmdSpec, RealRunner, Runner};
use std::time::{Duration, Instant};

fn assert_pair(path: &std::path::Path, label: &str, ok: bool) {
    events::finish();
    let stored = std::fs::read_to_string(path).unwrap();
    let commands: Vec<Envelope> = stored
        .lines()
        .map(|line| serde_json::from_str::<Envelope>(line).unwrap())
        .filter(|event| event.event == "cmd")
        .collect();
    assert_eq!(commands.len(), 2, "{stored}");
    assert_eq!(commands[0].payload["edge"], "start");
    assert_eq!(commands[1].payload["edge"], "end");
    assert_eq!(commands[0].payload["label"], label);
    assert_eq!(commands[1].payload["label"], label);
    assert_eq!(commands[1].payload["ok"], ok);
    assert!(commands[1].payload["ms"].is_u64());
    assert!(!stored.contains("private-canary"));
}

#[test]
fn piped_completion_pairs_once_and_preserves_exit_codes() {
    for code in [0, 7] {
        let dir = common::temp_repo();
        let path = dir.join("events.jsonl");
        events::init();
        events::attach(&path);
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let mut child = runner
            .spawn_piped(
                &CmdSpec::new("core-walk", "/bin/sh", &["-c", &format!("exit {code}")], 5)
                    .env("COMMAND_TEST_VALUE", "private-canary"),
                &dir.join("stderr.log"),
            )
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let exit = loop {
            if let Some(exit) = child.handle.try_wait().unwrap() {
                break exit;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(exit, code);
        assert_eq!(child.handle.try_wait().unwrap(), Some(code));
        assert_pair(&path, "core-walk", code == 0);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn failed_piped_spawn_pairs_once_and_preserves_causal_error() {
    for fail_log in [false, true] {
        let dir = common::temp_repo();
        let path = dir.join("events.jsonl");
        events::init();
        events::attach(&path);
        let executable = if fail_log {
            dir.join("missing-log-helper")
        } else {
            env!("CARGO_BIN_EXE_qaren").into()
        };
        let mut runner = RealRunner::with_log_executable(executable);
        let result = runner.spawn_piped(
            &CmdSpec::new("core-walk", "/nonexistent/private-canary", &[], 5),
            &dir.join("stderr.log"),
        );
        let error = result.err().expect("spawn must fail");
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        assert_eq!(error.raw_os_error(), Some(libc::ENOENT));
        assert_pair(&path, "core-walk", false);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn killed_piped_child_pairs_once_before_subsequent_waits() {
    let dir = common::temp_repo();
    let path = dir.join("events.jsonl");
    events::init();
    events::attach(&path);
    let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
    let mut child = runner
        .spawn_piped(
            &CmdSpec::new("core-walk", "/bin/cat", &[], 5),
            &dir.join("stderr.log"),
        )
        .unwrap();
    assert_eq!(child.handle.try_wait().unwrap(), None);
    child.handle.kill_group();
    assert_eq!(child.handle.try_wait().unwrap(), Some(-1));
    assert_eq!(child.handle.try_wait().unwrap(), Some(-1));
    assert_pair(&path, "core-walk", false);
    std::fs::remove_dir_all(dir).unwrap();
}

fn reap_by_deadline(runner: &mut RealRunner, pid: i32) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !runner.try_reap(pid) {
        if Instant::now() >= deadline {
            unsafe { libc::kill(-pid, libc::SIGKILL) };
            panic!("group leader did not exit within budget");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!runner.try_reap(pid));
}

#[test]
fn grouped_completion_pairs_once_for_each_grouped_caller_label() {
    for label in [
        "expo-start",
        "ssh-tunnel",
        "adb-private-server",
        "adb-usb-server",
        "expo-run-android",
        "simctl-record-video",
    ] {
        for code in [0, 7] {
            let dir = common::temp_repo();
            let path = dir.join("events.jsonl");
            events::init();
            events::attach(&path);
            let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
            let spawned = runner
                .spawn_group(
                    &CmdSpec::new(label, "/bin/sh", &["-c", &format!("exit {code}")], 5)
                        .env("COMMAND_TEST_VALUE", "private-canary"),
                    &dir.join("group.log"),
                )
                .unwrap();
            assert_eq!(spawned.pid, spawned.pgid);
            assert!(!runner.try_reap(-1));
            reap_by_deadline(&mut runner, spawned.pid);
            runner.flush_logs().unwrap();
            assert_pair(&path, label, code == 0);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn failed_grouped_spawn_pairs_once_and_preserves_causal_error() {
    for fail_log in [false, true] {
        let dir = common::temp_repo();
        let path = dir.join("events.jsonl");
        events::init();
        events::attach(&path);
        let executable = if fail_log {
            dir.join("missing-log-helper")
        } else {
            env!("CARGO_BIN_EXE_qaren").into()
        };
        let mut runner = RealRunner::with_log_executable(executable);
        let error = runner
            .spawn_group(
                &CmdSpec::new("expo-start", "/nonexistent/private-canary", &[], 5),
                &dir.join("group.log"),
            )
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        assert_eq!(error.raw_os_error(), Some(libc::ENOENT));
        assert!(!runner.try_reap(-1));
        assert_pair(&path, "expo-start", false);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn signaled_grouped_children_pair_only_after_actual_reaping() {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGKILL] {
        let dir = common::temp_repo();
        let path = dir.join("events.jsonl");
        events::init();
        events::attach(&path);
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let spawned = runner
            .spawn_group(
                &CmdSpec::new("expo-start", "/bin/sleep", &["30"], 5),
                &dir.join("group.log"),
            )
            .unwrap();
        assert!(!runner.try_reap(spawned.pid));
        assert_eq!(unsafe { libc::kill(-spawned.pgid, signal) }, 0);
        reap_by_deadline(&mut runner, spawned.pid);
        runner.flush_logs().unwrap();
        assert_pair(&path, "expo-start", false);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

// A gated command starts only after its process group has been handed to the caller to record, and never starts
// when the caller cannot record it.
#[test]
fn a_gated_command_starts_only_after_its_group_is_recorded_and_never_when_it_cannot_be() {
    for recorded in [true, false] {
        let dir = common::temp_repo();
        let marker = dir.join("started");
        let spec = CmdSpec::new("gated-probe", "/bin/sh", &["-c", "echo yes > \"$1\"", "sh", &marker.to_string_lossy()], 30);
        let mut handed = None;
        let mut started_before_recording = None;
        let (output, group) = RealRunner::new().run_gated(&spec, &mut |pid, _identity| {
            started_before_recording = Some(marker.exists());
            handed = Some(pid);
            recorded
        });
        assert_eq!(started_before_recording, Some(false), "recorded={recorded}");
        assert_ne!(handed, Some(std::process::id() as i32));
        if recorded {
            assert!(output.ok(), "{}", output.summary());
            assert_eq!(group, handed);
            assert_eq!(std::fs::read_to_string(&marker).unwrap(), "yes\n");
        } else {
            assert!(!output.ok());
            assert!(!marker.exists(), "the command ran although its group was not recorded");
        }
    }
}

// The start gate is a bash shell kept from reading a startup file, but the command it starts sees the BASH_ENV it
// would see when started directly: absent, removed or set to a file, which the gate shell itself never reads.
#[test]
fn a_gated_command_sees_the_bash_env_a_direct_start_would_give_it() {
    let dir = common::temp_repo();
    let startup = dir.join("startup.sh");
    let sourced = dir.join("sourced");
    std::fs::write(&startup, format!("echo yes > '{}'\n", sourced.display())).unwrap();
    let base = CmdSpec::new("gated-env", "/usr/bin/env", &[], 30);
    let named = |text: &str| -> Vec<String> {
        text.lines()
            .filter(|l| l.starts_with("BASH_ENV="))
            .map(str::to_string)
            .collect()
    };
    for (case, spec) in [
        ("inherited", base.clone()),
        ("set", base.clone().env("BASH_ENV", &startup.to_string_lossy())),
        ("removed", base.clone().env("BASH_ENV", "/dev/null").env_remove("BASH_ENV")),
    ] {
        let direct = RealRunner::new().run(&spec);
        let (gated, group) = RealRunner::new().run_gated(&spec, &mut |_, _| true);
        assert!(direct.ok() && gated.ok() && group.is_some(), "{case}");
        assert_eq!(named(&gated.stdout), named(&direct.stdout), "{case}");
        assert!(!sourced.exists(), "{case}: the gate shell read the startup file");
    }
    let set = RealRunner::new().run_gated(&base.clone().env("BASH_ENV", &startup.to_string_lossy()), &mut |_, _| true).0;
    assert_eq!(named(&set.stdout), [format!("BASH_ENV={}", startup.display())]);
}
