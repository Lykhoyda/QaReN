// An integration test because a command started in its own group needs the built `qaren` to drain its log.
mod common;

use qaren::exec::{CmdSpec, RealRunner, Runner};
use std::path::PathBuf;
use std::time::{Duration, Instant};

// Intent: QaReN asks Git about checkouts only, whichever way it starts the command.
#[test]
fn every_way_of_starting_git_tells_it_to_read_checkouts_only() {
    let owner = common::temp_dir("qaren-git-start");
    let dir = std::fs::canonicalize(&*owner).unwrap();
    let seen = dir.join("seen");
    // The stand-in writes only into the folder named in it, and stops if that folder or a file is a link.
    let stand_in = format!(
        r#"#!/bin/sh
here='{}'
[ "$(cd -P -- "$here" && pwd -P)" = "$here" ] && [ ! -L "$here/seen.new" ] && [ ! -L "$here/seen" ] || exit 97
printf '%s\n' "$@" > "$here/seen.new" && /bin/mv "$here/seen.new" "$here/seen"
"#,
        dir.display()
    );
    // A child writes the stand-in: a handle of this process could leak into another child and keep the file busy.
    let written = std::process::Command::new("/bin/sh")
        .args(["-c", r#"printf '%s' "$1" > "$0" && chmod 755 "$0""#])
        .arg(dir.join("git"))
        .arg(stand_in)
        .status();
    assert!(written.unwrap().success());
    let spec = CmdSpec::new("git-probe", "git", &["status"], 20).env("PATH", dir.to_str().unwrap());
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

    // Intent: a test stand-in never writes outside its own folder.
    let elsewhere = common::temp_dir("qaren-git-start-elsewhere");
    for name in ["seen.new", "seen"] {
        std::os::unix::fs::symlink(elsewhere.join(name), dir.join(name)).unwrap();
        assert_eq!(runner.run(&spec).exit_code, Some(97), "{name}");
        assert!(!elsewhere.join(name).exists(), "{name}");
        std::fs::remove_file(dir.join(name)).unwrap();
    }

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
