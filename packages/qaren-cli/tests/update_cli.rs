// `qaren update` through the real binary: what reaches stdout and stderr, compact and --verbose,
// and the --json answer when the QaReN home cannot be used. A stand-in source installer builds
// nothing but writes like the real one.
mod common;

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

// A GitHub token shape that must reach neither the terminal nor the kept log.
const TOKEN: &str = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
const SHA: &str = "7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e";

// `git commit`, `git push` (`git-receive-pack`) and `git pull` start `git maintenance run --auto`
// in the background, which repacks once `.git/objects/17` crosses the version's loose-object limit
// (2 in Git 2.54.0 to 2.55.1, where `maintenance.geometric-repack.auto` defaulted to 100; 28 in
// Git 2.53 and older or 2.56 and newer, where the default is 6700); background `repack -d` deletes
// loose objects while local `git clone` copies `.git/objects` without a lock or while the test
// drops its temporary directory.
fn git(dir: &Path, args: &[&str]) -> String {
    let done = Command::new("git")
        .args([
            "-c",
            "maintenance.auto=false",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "init.defaultBranch=develop",
        ])
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_CONFIG")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .output()
        .unwrap();
    assert!(
        done.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&done.stderr)
    );
    String::from_utf8_lossy(&done.stdout).trim().to_string()
}

struct Checkout {
    root: common::TempRepo,
    work: PathBuf,
    home: PathBuf,
    user: PathBuf,
}

fn checkout() -> Checkout {
    checkout_with(|_| {})
}

fn checkout_with(prepare_seed: impl FnOnce(&Path)) -> Checkout {
    let root = common::temp_dir("qaren-update-cli");
    let seed = root.join("seed");
    let home = root.join("qaren-home");
    let user = root.join("user");
    std::fs::create_dir_all(seed.join("scripts")).unwrap();
    std::fs::create_dir_all(seed.join("packages/qaren-plugin/.claude-plugin")).unwrap();
    std::fs::create_dir_all(&user).unwrap();
    std::fs::write(
        seed.join("packages/qaren-plugin/.claude-plugin/plugin.json"),
        "{\"name\":\"qaren\",\"version\":\"2.6.0\"}\n",
    )
    .unwrap();
    std::fs::write(
        seed.join("scripts/install-qaren-from-source.sh"),
        format!(
            r#"set -eu
echo "yarn install noise {TOKEN}" >&2
v="2.6.0-dev.$(git rev-parse --short=12 HEAD)"
rd="$QAREN_HOME/runtime/$v"
echo "qaren: installing v$v (darwin-arm64) into $rd" >&2
echo "qaren: verified bytes (6529429), sha256 (7f3a2c1e7f3a…), archive (148 entries, 18.4 MiB unpacked)" >&2
mkdir -p "$rd/bin" "$rd/runtime/qa"
printf '#!/bin/sh\n' > "$rd/bin/qaren"; chmod 755 "$rd/bin/qaren"
printf '// walk\n' > "$rd/runtime/qa/walk.js"
printf '%s\n' "$v" > "$rd/VERSION"
printf '%s\n' {SHA} > "$rd/.tarball-sha256"
echo "qaren: installed $rd/bin/qaren" >&2
echo "$rd/bin/qaren"
"#
        ),
    )
    .unwrap();
    git(&seed, &["init", "-q"]);
    prepare_seed(&seed);
    git(&seed, &["add", "-A"]);
    git(&seed, &["commit", "-qm", "seed"]);
    let upstream = root.join("upstream.git");
    // `git push` clears `GIT_CONFIG_PARAMETERS` before running `git-receive-pack` in a local bare
    // remote, and `qaren update` runs `git pull` without the test helper's `-c` flags, so each
    // cloned repository records `maintenance.auto=false` in its own config at clone time.
    git(
        &root,
        &[
            "clone",
            "-q",
            "-c",
            "maintenance.auto=false",
            "--bare",
            seed.to_str().unwrap(),
            upstream.to_str().unwrap(),
        ],
    );
    let work = root.join("checkout");
    git(
        &root,
        &[
            "clone",
            "-q",
            "-c",
            "maintenance.auto=false",
            upstream.to_str().unwrap(),
            work.to_str().unwrap(),
        ],
    );
    git(&work, &["config", "qaren.sourceInstall", "true"]);
    Checkout {
        root,
        work,
        home,
        user,
    }
}

fn update(c: &Checkout, args: &[&str]) -> Output {
    update_command(c, args).output().unwrap()
}

fn update_command(c: &Checkout, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_qaren"));
    command
        .arg("update")
        .args(args)
        .current_dir(&c.work)
        .env("QAREN_HOME", &c.home)
        .env("HOME", &c.user)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("QAREN_PROGRESS")
        .env_remove("QAREN_INSTALL_REPORT");
    command
}

fn logs(c: &Checkout) -> usize {
    std::fs::read_dir(c.home.join("logs"))
        .map(|d| d.count())
        .unwrap_or(0)
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// A program first on PATH that writes only inside its own folder, named in the script, and stops
/// before writing when that folder or a file it writes is a link.
fn stand_in(folder: &Path, name: &str, body: &str) -> PathBuf {
    std::fs::create_dir_all(folder).unwrap();
    let folder = std::fs::canonicalize(folder).unwrap();
    let script = folder.join(name);
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\nhere='{}'\n[ \"$(cd -P -- \"$here\" && pwd -P)\" = \"$here\" ] && \
             [ ! -L \"$here/calls\" ] && [ ! -L \"$here/asked\" ] || exit 97\n{body}\n",
            folder.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    folder
}

/// Waits for `child`, which is killed and fails the test when it runs past 60 s.
fn finished(mut child: std::process::Child) -> Output {
    let began = std::time::Instant::now();
    while child.try_wait().unwrap().is_none() {
        if began.elapsed() > std::time::Duration::from_secs(60) {
            let _ = child.kill();
            panic!("qaren did not finish within 60 s");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    child.wait_with_output().unwrap()
}

fn path_with(bin: &Path) -> std::ffi::OsString {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dirs = std::iter::once(bin.to_path_buf()).chain(std::env::split_paths(&path));
    std::env::join_paths(dirs).unwrap()
}

/// Sends qaren one SIGINT as each `ready` file in turn is written, and answers its output and how
/// long it took to stop after the first.
fn interrupt(mut command: Command, ready: &[&Path]) -> (Output, std::time::Duration) {
    let child = command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stopped = None;
    for ready in ready {
        let began = std::time::Instant::now();
        while !ready.exists() || std::fs::read_to_string(ready).unwrap().trim().is_empty() {
            assert!(
                began.elapsed() < std::time::Duration::from_secs(30),
                "{} was never written",
                ready.display()
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
        stopped.get_or_insert_with(std::time::Instant::now);
    }
    let stopped = stopped.expect("no signal was sent");
    let done = finished(child);
    (done, stopped.elapsed())
}

/// Runs `qaren update --json` in `cwd`, with `bin` first on PATH when given, and interrupts it.
fn interrupt_once_started(
    c: &Checkout,
    cwd: &Path,
    bin: Option<&Path>,
    ready: &[&Path],
) -> (Output, std::time::Duration) {
    let mut command = update_command(c, &["--json"]);
    command.current_dir(cwd).env_remove("QAREN_OFFLINE");
    if let Some(bin) = bin {
        command.env("PATH", path_with(bin));
    }
    interrupt(command, ready)
}

#[test]
fn verbose_adds_the_build_output_to_stderr_and_keeps_its_log() {
    let c = checkout();
    let compact = update(&c, &[]);
    let (out, err) = (text(&compact.stdout), text(&compact.stderr));
    assert_eq!(compact.status.code(), Some(0), "{err}");
    assert!(out.starts_with("installed qaren 2.6.0-dev."), "{out}");
    assert!(
        !out.contains("preflight"),
        "phase lines reached stdout: {out}"
    );
    assert!(err.contains("preflight"), "{err}");
    assert!(!err.contains("yarn install noise"), "{err}");
    assert_eq!(logs(&c), 0, "a passing compact build kept its log");

    let verbose = update(&c, &["--force", "--verbose"]);
    let (out, err) = (text(&verbose.stdout), text(&verbose.stderr));
    assert_eq!(verbose.status.code(), Some(0), "{err}");
    assert!(
        out.starts_with("already current: qaren 2.6.0-dev."),
        "{out}"
    );
    assert!(!out.contains("yarn install noise"), "{out}");
    assert!(err.contains("    │ yarn install noise"), "{err}");
    assert!(!err.contains(TOKEN) && !out.contains(TOKEN), "{err}");
    assert_eq!(logs(&c), 1, "--verbose did not keep its log");
    let log = std::fs::read_dir(c.home.join("logs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let kept = std::fs::read_to_string(&log).unwrap();
    assert!(kept.contains("yarn install noise"), "{kept}");
    assert!(!kept.contains(TOKEN), "{kept}");
    assert!(err.contains(&log.display().to_string()), "{err}");
}

// Intent of the tests from here to the bare layout: update runs the installer script only for a
// clone whose own Git settings hold qaren.sourceInstall.
fn nothing_ran(c: &Checkout, mut command: Command, exit: i32, why: &str) {
    let done = command.env("QAREN_OFFLINE", "1").output().unwrap();
    let (out, err) = (text(&done.stdout), text(&done.stderr));
    assert_eq!(done.status.code(), Some(exit), "{err}");
    assert!(err.contains("release install"), "{err}");
    assert!(err.contains(why), "{err}");
    assert!(err.contains("qaren-cli/README.md#update"), "{err}");
    assert!(
        !out.contains("install-qaren-from-source") && !err.contains("install-qaren-from-source"),
        "{out}{err}"
    );
    assert!(!c.home.join("runtime").exists(), "the installer ran");
}

const UNMARKED: &str = "this clone is not marked as a QaReN source install; nothing in it was run";
const UNREADABLE: &str = "Git could not read this clone's settings; nothing in it was run";

fn copy_installer(c: &Checkout, folder: &Path) {
    std::fs::create_dir_all(folder.join("scripts")).unwrap();
    std::fs::copy(
        c.work.join("scripts/install-qaren-from-source.sh"),
        folder.join("scripts/install-qaren-from-source.sh"),
    )
    .unwrap();
}

#[test]
fn an_unmarked_clone_runs_nothing_from_the_folder() {
    let c = checkout();
    git(&c.work, &["config", "--unset", "qaren.sourceInstall"]);
    nothing_ran(&c, update_command(&c, &[]), 2, UNMARKED);
}

#[test]
fn check_in_an_unmarked_clone_exits_0_with_the_notice() {
    let c = checkout();
    git(&c.work, &["config", "--unset", "qaren.sourceInstall"]);
    nothing_ran(&c, update_command(&c, &["--check"]), 0, UNMARKED);
}

#[test]
fn a_mark_on_the_repository_around_the_folder_does_not_count() {
    let c = checkout();
    let folder = c.work.join("vendored");
    copy_installer(&c, &folder);
    let mut command = update_command(&c, &[]);
    command.current_dir(&folder);
    nothing_ran(&c, command, 2, UNREADABLE);
}

#[test]
fn an_inherited_git_dir_does_not_lend_its_mark() {
    let c = checkout();
    let marked = c.root.join("marked");
    git(&c.root, &["init", "-q", marked.to_str().unwrap()]);
    git(&marked, &["config", "qaren.sourceInstall", "true"]);
    git(&c.work, &["config", "--unset", "qaren.sourceInstall"]);
    let mut command = update_command(&c, &[]);
    command.env("GIT_DIR", marked.join(".git"));
    nothing_ran(&c, command, 2, UNMARKED);
}

/// A second clone for the environment to point at, marked or not.
fn other_clone(c: &Checkout, marked: bool) -> PathBuf {
    let other = c.root.join("elsewhere");
    git(&c.root, &["init", "-q", other.to_str().unwrap()]);
    git(&other, &["commit", "-qm", "elsewhere", "--allow-empty"]);
    if marked {
        git(&other, &["config", "qaren.sourceInstall", "true"]);
    }
    other
}

#[test]
fn an_inherited_git_common_dir_does_not_lend_its_mark() {
    let c = checkout();
    let other = other_clone(&c, true);
    git(&c.work, &["config", "--unset", "qaren.sourceInstall"]);
    let mut command = update_command(&c, &[]);
    command.env("GIT_COMMON_DIR", other.join(".git"));
    nothing_ran(&c, command, 2, UNMARKED);
}

// Intent: the mark, the pull and the build use the clone update runs in, whatever the environment
// points Git at.
#[test]
fn a_source_update_stays_in_the_current_clone_under_redirecting_git_settings() {
    for (key, below) in [
        ("GIT_DIR", ".git"),
        ("GIT_WORK_TREE", ""),
        ("GIT_COMMON_DIR", ".git"),
    ] {
        let c = checkout();
        let other = other_clone(&c, false);
        let head = git(&c.work, &["rev-parse", "--short=12", "HEAD"]);
        let done = update_command(&c, &[])
            .env(key, other.join(below))
            .output()
            .unwrap();
        assert_eq!(done.status.code(), Some(0), "{key}: {}", text(&done.stderr));
        let installed = format!("installed qaren 2.6.0-dev.{head}");
        assert!(
            text(&done.stdout).starts_with(&installed),
            "{key}: {}",
            text(&done.stdout)
        );
    }
}

#[test]
fn a_linked_worktree_of_a_marked_clone_updates_from_source() {
    let c = checkout();
    git(
        &c.work,
        &[
            "worktree",
            "add",
            "-q",
            "--track",
            "-b",
            "side",
            "../side",
            "origin/develop",
        ],
    );
    let done = update_command(&c, &[])
        .current_dir(c.root.join("side"))
        .output()
        .unwrap();
    assert_eq!(done.status.code(), Some(0), "{}", text(&done.stderr));
    assert!(
        text(&done.stdout).starts_with("installed qaren 2.6.0-dev."),
        "{}",
        text(&done.stdout)
    );
}

#[test]
fn a_marked_bare_repository_layout_does_not_stand_in_for_a_clone() {
    let c = checkout();
    // A bare repository's layout with the mark in its config, and no clone of its own.
    let folder = c.root.join("bare");
    git(&c.root, &["init", "-q", "--bare", folder.to_str().unwrap()]);
    git(&folder, &["config", "qaren.sourceInstall", "true"]);
    copy_installer(&c, &folder);
    std::fs::create_dir_all(folder.join(".git")).unwrap();
    let mut command = update_command(&c, &[]);
    command.current_dir(&folder);
    nothing_ran(&c, command, 2, UNREADABLE);
}

#[test]
fn a_plain_update_keeps_its_exit_code_when_stderr_has_no_reader() {
    let c = checkout();
    std::fs::write(c.work.join("local-edit"), "x").unwrap();
    // The dirty checkout ends in an error block, the folder outside a checkout in the guidance note.
    for (cwd, guides) in [(&c.work, false), (&c.user, true)] {
        let mut command = update_command(&c, &[]);
        command.current_dir(cwd).env("QAREN_OFFLINE", "1");
        let done = common::readerless(&mut command, libc::STDERR_FILENO)
            .output()
            .unwrap();
        assert_eq!(text(&done.stdout).contains("how to update"), guides);
        assert_eq!(done.status.code(), Some(2), "{}", cwd.display());
    }
}

#[test]
fn json_answers_with_one_document_when_the_home_cannot_be_used() {
    let c = checkout();
    let bin = recording_git(&c);
    let done = update_command(&c, &["--json"])
        .env("QAREN_HOME", "relative/home")
        .env("PATH", path_with(&bin))
        .output()
        .unwrap();
    assert_eq!(done.status.code(), Some(2));
    let value: serde_json::Value = serde_json::from_slice(&done.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
    assert_eq!(value["schema"], "qaren/update/1");
    assert_eq!(value["outcome"], "refused");
    assert_eq!(value["error"]["kind"], "home-unavailable");
    assert_eq!(
        value.get("mode"),
        None,
        "the clone was not examined: {value}"
    );
    assert_eq!(calls(&bin), 0, "the refused home asked Git something");
    assert!(!c.work.join("relative").exists());
}

#[test]
fn sigint_stops_the_installer_group_and_answers_cancelled() {
    let c = checkout();
    let pid_file = c.user.join("helper.pid");
    std::fs::write(
        c.work.join("scripts/install-qaren-from-source.sh"),
        format!(
            "echo building >&2\nsleep 60 & echo $! > '{}'\nwait\n",
            pid_file.display()
        ),
    )
    .unwrap();
    git(&c.work, &["commit", "-qam", "slow installer"]);
    git(&c.work, &["push", "-q", "origin", "HEAD"]);
    let (done, stopped) = interrupt_once_started(&c, &c.work, None, &[&pid_file]);
    assert!(stopped < std::time::Duration::from_secs(5), "{stopped:?}");
    assert_eq!(done.status.code(), Some(1), "{}", text(&done.stderr));
    let value: serde_json::Value = serde_json::from_slice(&done.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
    assert_eq!(value["error"]["kind"], "cancelled");
    assert!(
        value["error"]["detail"]
            .as_str()
            .unwrap()
            .contains("SIGINT"),
        "{value}"
    );
    let helper = std::fs::read_to_string(&pid_file).unwrap();
    let state = Command::new("ps")
        .args(["-o", "stat=", "-p", helper.trim()])
        .output()
        .unwrap();
    let state = text(&state.stdout).trim().to_string();
    assert!(
        state.is_empty() || state.starts_with('Z'),
        "helper still {state}"
    );
    let left: Vec<String> = std::fs::read_dir(c.home.join("logs"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        left.iter().all(|n| !n.ends_with(".install-report.json")),
        "{left:?}"
    );
    assert!(
        left.iter().any(|n| n.ends_with(".log")),
        "the log was not kept: {left:?}"
    );
}

#[test]
fn sigint_lets_the_installer_put_the_previous_runtime_back() {
    let c = checkout();
    let runtime = c.user.join("runtime");
    std::fs::create_dir_all(runtime.join("current")).unwrap();
    let ready = c.user.join("moved");
    // Like ensure-qaren.sh: the previous runtime is moved aside, and an EXIT trap moves it back
    // when the install ends early on INT, TERM or HUP.
    std::fs::write(
        c.work.join("scripts/install-qaren-from-source.sh"),
        format!(
            "r='{runtime}'\nmv \"$r/current\" \"$r/previous\"\n\
             trap 'mv \"$r/previous\" \"$r/current\"' EXIT\ntrap 'exit 130' INT TERM HUP\n\
             echo moved > '{ready}'\nsleep 60 & wait\n",
            runtime = runtime.display(),
            ready = ready.display()
        ),
    )
    .unwrap();
    git(&c.work, &["commit", "-qam", "slow installer"]);
    git(&c.work, &["push", "-q", "origin", "HEAD"]);
    let (done, stopped) = interrupt_once_started(&c, &c.work, None, &[&ready]);
    assert!(stopped < std::time::Duration::from_secs(5), "{stopped:?}");
    assert_eq!(done.status.code(), Some(1), "{}", text(&done.stderr));
    assert!(
        runtime.join("current").is_dir(),
        "the previous runtime was not put back"
    );
    assert!(!runtime.join("previous").exists());
}

#[test]
fn sigint_during_the_release_check_answers_cancelled() {
    let c = checkout();
    let bin = stand_in(
        &c.user.join("bin"),
        "curl",
        "echo asked > \"$here/asked\"\nsleep 60 & wait",
    );
    let ready = bin.join("asked");
    // Outside a checkout, the update only reads the latest release.
    let (done, stopped) = interrupt_once_started(&c, &c.user, Some(&bin), &[&ready]);
    assert!(stopped < std::time::Duration::from_secs(5), "{stopped:?}");
    assert_eq!(done.status.code(), Some(1), "{}", text(&done.stdout));
    let value: serde_json::Value = serde_json::from_slice(&done.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
    assert_eq!(value["error"]["kind"], "cancelled", "{value}");
}

/// The same `git` for every call, recorded. The call numbered in `hold`, if any, is held for up to
/// 60 s and then fails without reaching Git.
fn recording_git(c: &Checkout) -> PathBuf {
    stand_in(
        &c.user.join("bin"),
        "git",
        &format!(
            "printf '%s\\n' \"$*\" >> \"$here/calls\"\n\
             n=$(wc -l < \"$here/calls\")\n\
             if [ -f \"$here/hold\" ] && [ \"$n\" -eq \"$(cat \"$here/hold\")\" ]; then\n\
             echo held > \"$here/asked\"; sleep 60 & wait\nexit 1\nfi\nexec '{}' \"$@\"",
            real_git().display()
        ),
    )
}

fn real_git() -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|dir| dir.join("git"))
        .find(|git| git.is_file())
        .unwrap()
}

fn calls(bin: &Path) -> usize {
    std::fs::read_to_string(bin.join("calls")).map_or(0, |text| text.lines().count())
}

/// A marked clone one commit behind its remote upstream or, with `local_upstream`, one commit ahead
/// of a local one, with an installer whose own Git call stays out of the record.
fn one_commit_apart(local_upstream: bool) -> Checkout {
    let c = checkout_with(|seed| {
        let installer = seed.join("scripts/install-qaren-from-source.sh");
        let text = std::fs::read_to_string(&installer).unwrap();
        let real = format!("$('{}' rev-parse", real_git().display());
        std::fs::write(&installer, text.replace("$(git rev-parse", &real)).unwrap();
    });
    git(&c.work, &["commit", "-qm", "next", "--allow-empty"]);
    git(&c.work, &["push", "-q", "origin", "HEAD"]);
    if local_upstream {
        git(&c.work, &["branch", "base", "HEAD~1"]);
        git(&c.work, &["branch", "-q", "--set-upstream-to=base"]);
    } else {
        git(&c.work, &["reset", "-q", "--hard", "HEAD~1"]);
    }
    c
}

// Intent: a stop that cuts a Git step short takes no answer from it, starts no later step, and is
// reported as cancelled naming that step (packages/qaren-cli/README.md, Update).
#[test]
fn a_stop_during_any_git_step_names_it_and_starts_no_later_one() {
    // One name for each Git call, in order: reading HEAD and listing commits take two calls each.
    let head = ["git rev-parse HEAD"; 2];
    let source = ["git config", "git status"];
    let source = [&source[..], &head, &["git symbolic-ref", "git rev-parse"]].concat();
    let pull = [
        &source[..],
        &["git pull"],
        &head,
        &["reading the pulled commits"; 2],
    ]
    .concat();
    let branch = ["git config"; 2];
    let compare = ["git cat-file", "git merge-base"];
    let count = ["counting the upstream commits"; 2];
    let remote = [&source[..], &branch, &["git ls-remote"], &compare, &count].concat();
    let local = ["reading the upstream branch"];
    // A branch ahead of its upstream takes a second ancestry question and its own count.
    let own = ["counting the branch's commits"; 2];
    let local = [
        &source[..],
        &branch,
        &local,
        &compare,
        &["git merge-base"],
        &own,
    ]
    .concat();
    for (args, local_upstream, home, steps) in [
        (&["--json"][..], false, None, pull),
        (&["--json", "--check"], false, None, remote),
        (&["--json", "--check"], true, None, local),
        (&["--json"], false, Some("relative/home"), Vec::new()),
    ] {
        let command = |c: &Checkout, bin: &Path| {
            let mut command = update_command(c, args);
            command.env("PATH", path_with(bin));
            if let Some(home) = home {
                command.env("QAREN_HOME", home);
            }
            command
        };
        let c = one_commit_apart(local_upstream);
        let bin = recording_git(&c);
        let mut whole = command(&c, &bin);
        whole
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let done = finished(whole.spawn().unwrap());
        let expected = if home.is_some() { 2 } else { 0 };
        assert_eq!(done.status.code(), Some(expected), "{}", text(&done.stdout));
        // A new Git step fails here until its name joins the list.
        assert_eq!(calls(&bin), steps.len(), "{args:?}");
        for (i, step) in steps.iter().enumerate() {
            let c = one_commit_apart(local_upstream);
            let bin = recording_git(&c);
            std::fs::write(bin.join("hold"), (i + 1).to_string()).unwrap();
            let (done, stopped) = interrupt(command(&c, &bin), &[&bin.join("asked")]);
            assert!(stopped < std::time::Duration::from_secs(5), "{stopped:?}");
            assert_eq!(
                done.status.code(),
                Some(1),
                "{step}: {}",
                text(&done.stdout)
            );
            let value: serde_json::Value = serde_json::from_slice(&done.stdout)
                .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
            assert_eq!(value["error"]["kind"], "cancelled", "{step}: {value}");
            let detail = value["error"]["detail"].as_str().unwrap();
            assert!(
                detail.contains(&format!("during {step}:")),
                "{step}: {detail}"
            );
            assert_eq!(
                calls(&bin),
                i + 1,
                "{step} was followed by another Git call"
            );
        }
    }
}

// Intent: a test stand-in keeps to its own folder, even when a file in it is a link.
#[test]
fn a_stand_in_refuses_to_write_through_a_link() {
    let own = common::temp_dir("qaren-stand-in");
    let other = common::temp_dir("qaren-stand-in-other");
    let bin = stand_in(&own.join("bin"), "git", "echo call >> \"$here/calls\"");
    std::os::unix::fs::symlink(other.join("calls"), bin.join("calls")).unwrap();
    let done = Command::new(bin.join("git")).status().unwrap();
    assert_eq!(done.code(), Some(97));
    assert!(!other.join("calls").exists());
}

#[test]
fn a_second_sigint_does_not_cut_the_installers_rollback_short() {
    let c = checkout();
    let runtime = c.user.join("runtime");
    std::fs::create_dir_all(runtime.join("current")).unwrap();
    let moved = c.user.join("moved");
    let restoring = c.user.join("restoring");
    // The EXIT trap takes a second to put the previous runtime back; the second SIGINT arrives
    // while it runs.
    std::fs::write(
        c.work.join("scripts/install-qaren-from-source.sh"),
        format!(
            "r='{runtime}'\nmv \"$r/current\" \"$r/previous\"\n\
             trap 'echo yes > \"{restoring}\"; sleep 1; mv \"$r/previous\" \"$r/current\"' EXIT\n\
             trap 'exit 130' INT TERM HUP\necho moved > '{moved}'\nsleep 60 & wait\n",
            runtime = runtime.display(),
            restoring = restoring.display(),
            moved = moved.display()
        ),
    )
    .unwrap();
    git(&c.work, &["commit", "-qam", "slow rollback"]);
    git(&c.work, &["push", "-q", "origin", "HEAD"]);
    let (done, stopped) = interrupt_once_started(&c, &c.work, None, &[&moved, &restoring]);
    assert!(stopped < std::time::Duration::from_secs(10), "{stopped:?}");
    assert_eq!(done.status.code(), Some(1), "{}", text(&done.stderr));
    let value: serde_json::Value = serde_json::from_slice(&done.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
    assert_eq!(value["error"]["kind"], "cancelled", "{value}");
    assert!(
        runtime.join("current").is_dir(),
        "qaren update exited before the previous runtime was put back"
    );
}

fn arm_synchronous_auto_repack(repo: &Path) {
    // `auto=-1` tells `git maintenance run --auto` to repack loose objects on every run without
    // depending on SHA-1 object prefixes or version-specific thresholds, and `gc.autoDetach=false`
    // makes any unblocked maintenance run finish before `git` returns so no sleep is needed.
    git(
        repo,
        &["config", "maintenance.loose-objects.enabled", "true"],
    );
    git(repo, &["config", "maintenance.loose-objects.auto", "-1"]);
    git(repo, &["config", "gc.autoDetach", "false"]);
}

fn pack_files(git_dir: &Path) -> usize {
    std::fs::read_dir(git_dir.join("objects/pack"))
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".pack"))
                .count()
        })
        .unwrap_or(0)
}

#[test]
fn fixture_repositories_never_repack_loose_objects_across_seed_push_and_pull() {
    let c = checkout_with(arm_synchronous_auto_repack);
    let seed_git = c.root.join("seed/.git");
    let upstream = c.root.join("upstream.git");
    assert_eq!(
        pack_files(&seed_git),
        0,
        "seed wrote a packfile during commit"
    );

    for repo in [&upstream, &c.work] {
        arm_synchronous_auto_repack(repo);
    }
    let other = c.root.join("other");
    git(
        &c.root,
        &[
            "clone",
            "-q",
            upstream.to_str().unwrap(),
            other.to_str().unwrap(),
        ],
    );
    std::fs::write(other.join("change.txt"), "feat: keep loose objects\n").unwrap();
    git(&other, &["add", "-A"]);
    git(&other, &["commit", "-qm", "feat: keep loose objects"]);
    git(&other, &["push", "-q", "origin", "HEAD"]);

    let done = update(&c, &[]);
    assert_eq!(done.status.code(), Some(0), "{}", text(&done.stderr));
    assert!(
        text(&done.stdout).starts_with("updated qaren 2.6.0-dev."),
        "{}",
        text(&done.stdout)
    );

    for (name, git_dir) in [
        ("upstream.git", upstream),
        ("checkout/.git", c.work.join(".git")),
    ] {
        assert_eq!(pack_files(&git_dir), 0, "{name} wrote a packfile");
    }
}
