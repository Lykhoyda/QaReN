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
fn git(dir: &Path, args: &[&str]) {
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
        .output()
        .unwrap();
    assert!(
        done.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&done.stderr)
    );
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

/// Runs `qaren update --json` in `cwd`, with `bin` first on PATH when given, sends qaren one
/// SIGINT as each `ready` file in turn is written, and answers its output and how long it took
/// to stop after the first.
fn interrupt_once_started(
    c: &Checkout,
    cwd: &Path,
    bin: Option<&Path>,
    ready: &[&Path],
) -> (Output, std::time::Duration) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_qaren"));
    if let Some(bin) = bin {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let dirs = std::iter::once(bin.to_path_buf()).chain(std::env::split_paths(&path));
        command.env("PATH", std::env::join_paths(dirs).unwrap());
    }
    let child = command
        .args(["update", "--json"])
        .current_dir(cwd)
        .env("QAREN_HOME", &c.home)
        .env("HOME", &c.user)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("QAREN_INSTALL_REPORT")
        .env_remove("QAREN_OFFLINE")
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
    let done = child.wait_with_output().unwrap();
    (done, stopped.elapsed())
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
        let head = Command::new("git")
            .args(["rev-parse", "--short=12", "HEAD"])
            .current_dir(&c.work)
            .output()
            .unwrap();
        let done = update_command(&c, &[])
            .env(key, other.join(below))
            .output()
            .unwrap();
        assert_eq!(done.status.code(), Some(0), "{key}: {}", text(&done.stderr));
        let installed = format!("installed qaren 2.6.0-dev.{}", text(&head.stdout).trim());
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
    let done = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .args(["update", "--json"])
        .current_dir(&c.work)
        .env("QAREN_HOME", "relative/home")
        .env("HOME", &c.user)
        .output()
        .unwrap();
    assert_eq!(done.status.code(), Some(2));
    let value: serde_json::Value = serde_json::from_slice(&done.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
    assert_eq!(value["schema"], "qaren/update/1");
    assert_eq!(value["outcome"], "refused");
    assert_eq!(value["error"]["kind"], "home-unavailable");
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
    let bin = c.user.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let ready = c.user.join("asked");
    let curl = bin.join("curl");
    std::fs::write(
        &curl,
        format!(
            "#!/bin/sh\necho asked > '{}'\nsleep 60 & wait\n",
            ready.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&curl, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    // Outside a checkout, the update only reads the latest release.
    let (done, stopped) = interrupt_once_started(&c, &c.user, Some(&bin), &[&ready]);
    assert!(stopped < std::time::Duration::from_secs(5), "{stopped:?}");
    assert_eq!(done.status.code(), Some(1), "{}", text(&done.stdout));
    let value: serde_json::Value = serde_json::from_slice(&done.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
    assert_eq!(value["error"]["kind"], "cancelled", "{value}");
}

// Intent: a stop is reported with the step it interrupted (packages/qaren-cli/README.md, Update).
#[test]
fn sigint_during_the_mark_question_names_that_step() {
    let c = checkout();
    let bin = c.user.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let ready = c.user.join("asked");
    let stand_in = bin.join("git");
    std::fs::write(
        &stand_in,
        format!(
            "#!/bin/sh\necho asked > '{}'\nsleep 60 & wait\n",
            ready.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(
        &stand_in,
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
    let (done, stopped) = interrupt_once_started(&c, &c.work, Some(&bin), &[&ready]);
    assert!(stopped < std::time::Duration::from_secs(5), "{stopped:?}");
    assert_eq!(done.status.code(), Some(1), "{}", text(&done.stdout));
    let value: serde_json::Value = serde_json::from_slice(&done.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", text(&done.stdout)));
    assert_eq!(value["error"]["kind"], "cancelled", "{value}");
    assert!(
        value["error"]["detail"]
            .as_str()
            .unwrap()
            .contains("during git config"),
        "{value}"
    );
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
    git(repo, &["config", "maintenance.loose-objects.enabled", "true"]);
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
