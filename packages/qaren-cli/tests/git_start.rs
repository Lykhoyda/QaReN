// An integration test because a command started in its own group needs the built `qaren` to drain its log.
mod common;

use qaren::exec::{CmdSpec, RealRunner, Runner};
use std::path::PathBuf;
use std::time::{Duration, Instant};

// Intent: QaReN asks Git about checkouts only, whichever way it starts the command.
#[test]
fn every_way_of_starting_git_tells_it_to_read_checkouts_only() {
    let dir = common::temp_dir("qaren-git-start");
    let seen = dir.join("seen");
    // A child writes the stand-in: a handle of this process could leak into another child and keep the file busy.
    let write = r##"printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "$SEEN.new" && /bin/mv "$SEEN.new" "$SEEN"\n' > "$0" && chmod 755 "$0""##;
    let written = std::process::Command::new("/bin/sh").args(["-c", write]).arg(dir.join("git")).status();
    assert!(written.unwrap().success());
    let spec = CmdSpec::new("git-probe", "git", &["status"], 20)
        .env("PATH", dir.to_str().unwrap())
        .env("SEEN", seen.to_str().unwrap());
    let mut runner = RealRunner::with_log_executable(PathBuf::from(env!("CARGO_BIN_EXE_qaren")));
    let log = dir.join("log");
    let arguments = |way: &str| {
        let began = Instant::now();
        while !seen.exists() {
            assert!(began.elapsed() < Duration::from_secs(10), "{way} started no git");
            std::thread::sleep(Duration::from_millis(10));
        }
        let arguments = std::fs::read_to_string(&seen).unwrap();
        std::fs::remove_file(&seen).unwrap();
        arguments
    };
    let expected = "-c\nsafe.bareRepository=explicit\nstatus\n";

    runner.run(&spec);
    assert_eq!(arguments("run"), expected, "run");
    runner.run_private(&spec, b"");
    assert_eq!(arguments("run_private"), expected, "run_private");
    runner.run_gated(&spec, &mut |_, _| true);
    assert_eq!(arguments("run_gated"), expected, "run_gated");
    runner.spawn_group(&spec, &log).unwrap();
    assert_eq!(arguments("spawn_group"), expected, "spawn_group");
    let mut piped = runner.spawn_piped(&spec, &log).unwrap();
    assert_eq!(arguments("spawn_piped"), expected, "spawn_piped");
    let began = Instant::now();
    while piped.handle.try_wait().unwrap().is_none() {
        assert!(began.elapsed() < Duration::from_secs(10), "the piped git did not end");
        std::thread::sleep(Duration::from_millis(10));
    }
}
