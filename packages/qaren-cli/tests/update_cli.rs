// `qaren update` through the real binary: what reaches stdout and stderr, compact and --verbose,
// and the --json answer when the QaReN home cannot be used. A stand-in source installer builds
// nothing but writes like the real one.
mod common;

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

// A GitHub token shape that must reach neither the terminal nor the kept log.
const TOKEN: &str = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
const SHA: &str = "7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e";

fn git(dir: &Path, args: &[&str]) {
    let done = Command::new("git")
        .args([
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
    _root: common::TempRepo,
    work: PathBuf,
    home: PathBuf,
    user: PathBuf,
}

fn checkout() -> Checkout {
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
    git(&seed, &["add", "-A"]);
    git(&seed, &["commit", "-qm", "seed"]);
    let upstream = root.join("upstream.git");
    git(
        &root,
        &[
            "clone",
            "-q",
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
            upstream.to_str().unwrap(),
            work.to_str().unwrap(),
        ],
    );
    Checkout {
        _root: root,
        work,
        home,
        user,
    }
}

fn update(c: &Checkout, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_qaren"))
        .arg("update")
        .args(args)
        .current_dir(&c.work)
        .env("QAREN_HOME", &c.home)
        .env("HOME", &c.user)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("QAREN_PROGRESS")
        .env_remove("QAREN_INSTALL_REPORT")
        .output()
        .unwrap()
}

fn logs(c: &Checkout) -> usize {
    std::fs::read_dir(c.home.join("logs"))
        .map(|d| d.count())
        .unwrap_or(0)
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[test]
fn verbose_adds_the_build_output_to_stderr_and_keeps_its_log() {
    let c = checkout();
    let compact = update(&c, &[]);
    let (out, err) = (text(&compact.stdout), text(&compact.stderr));
    assert_eq!(compact.status.code(), Some(0), "{err}");
    assert!(out.starts_with("installed qaren 2.6.0-dev."), "{out}");
    assert!(!out.contains("preflight"), "phase lines reached stdout: {out}");
    assert!(err.contains("preflight"), "{err}");
    assert!(!err.contains("yarn install noise"), "{err}");
    assert_eq!(logs(&c), 0, "a passing compact build kept its log");

    let verbose = update(&c, &["--force", "--verbose"]);
    let (out, err) = (text(&verbose.stdout), text(&verbose.stderr));
    assert_eq!(verbose.status.code(), Some(0), "{err}");
    assert!(out.starts_with("already current: qaren 2.6.0-dev."), "{out}");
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
