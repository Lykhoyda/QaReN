// Hermetic `qaren update` journeys: real git on fixture checkouts, a stand-in source installer that
// builds nothing but answers like ensure-qaren.sh, and a stand-in for GitHub's releases API.

use super::domain::*;
use super::*;
use std::path::PathBuf;

const OLD: &str = "1d9e04aa1d9e04aa1d9e04aa1d9e04aa1d9e04aa1d9e04aa1d9e04aa1d9e04aa";
const NEW: &str = "7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e7f3a2c1e";
// A GitHub token shape the build log must never keep.
const TOKEN: &str = "ghp_0123456789abcdefghijABCDEFGHIJ012345";

struct Fixture {
    root: crate::test_tmp::TestDir,
    home: PathBuf,
    user_home: PathBuf,
    path_dir: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let root = crate::test_tmp::TestDir::new(&format!("qaren-update-{name}"));
        let home = root.join("home");
        let user_home = root.join("user");
        let path_dir = user_home.join(".local/bin");
        std::fs::create_dir_all(&path_dir).unwrap();
        Fixture {
            root,
            home,
            user_home,
            path_dir,
        }
    }

    fn run(&self, cwd: &Path, options: UpdateOptions) -> (UpdateReport, String) {
        self.run_with(cwd, options, &Releases(Ok(release_json("v2.6.0"))), false)
    }

    fn run_with(
        &self,
        cwd: &Path,
        options: UpdateOptions,
        port: &dyn ReleasePort,
        offline: bool,
    ) -> (UpdateReport, String) {
        let env = Environment {
            release: port,
            current_version: "2.5.1",
            current_binary: Some(PathBuf::from("/opt/qaren/runtime/2.5.1/bin/qaren")),
            offline,
            path_env: Some(std::env::join_paths([self.path_dir.clone()]).unwrap()),
            home_dir: Some(self.user_home.clone()),
        };
        let mut out = Vec::new();
        let report = update(cwd, &self.home, options, &env, &mut out);
        (report, String::from_utf8(out).unwrap())
    }

    fn installer_ran(&self) -> bool {
        self.home.join("installer-ran").exists()
    }
}

struct Releases(Result<String, String>);

impl ReleasePort for Releases {
    fn latest(&self) -> Result<String, String> {
        self.0.clone()
    }
}

fn release_json(tag: &str) -> String {
    serde_json::json!({
        "tag_name": tag,
        "html_url": format!("https://github.com/Lykhoyda/QaReN/releases/tag/{tag}"),
        "published_at": "2026-12-15T10:02:11Z",
        "body": "### Minor Changes\n\n- Add `Double tap`\n- Add Android `--installed-app`\n",
    })
    .to_string()
}

// `git commit`, `git push` (`git-receive-pack`) and `git pull` start `git maintenance run --auto`
// in the background once `.git/objects/17` crosses Git's loose-object limit (2 in Apple Git, 28 in
// upstream Git); background `repack -d` deletes loose objects while local `git clone` copies
// `.git/objects` without a lock or while the test drops its temporary directory.
fn git(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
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
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

// A checkout whose stand-in installer installs a complete runtime recording `sha`, says what
// ensure-qaren.sh says on stderr and fills QAREN_INSTALL_REPORT the way its write_report does.
fn checkout(f: &Fixture, version: &str, sha: &str) -> PathBuf {
    checkout_with(f, version, sha, |_| {})
}

fn checkout_with(
    f: &Fixture,
    version: &str,
    sha: &str,
    prepare_seed: impl FnOnce(&Path),
) -> PathBuf {
    let upstream = f.root.join("upstream.git");
    let seed = f.root.join("seed");
    std::fs::create_dir_all(&seed).unwrap();
    git(&seed, &["init", "-q"]);
    write_checkout_files(&seed, f, version, sha);
    prepare_seed(&seed);
    git(&seed, &["add", "-A"]);
    git(&seed, &["commit", "-qm", "seed"]);
    // `git push` clears `GIT_CONFIG_PARAMETERS` before running `git-receive-pack` in a local bare
    // remote, and `qaren update` runs `git pull` without the test helper's `-c` flags, so each
    // cloned repository records `maintenance.auto=false` in its own config at clone time.
    git(
        &f.root,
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
    let work = f.root.join("checkout");
    git(
        &f.root,
        &[
            "clone",
            "-q",
            "-c",
            "maintenance.auto=false",
            upstream.to_str().unwrap(),
            work.to_str().unwrap(),
        ],
    );
    work
}

fn write_checkout_files(dir: &Path, f: &Fixture, version: &str, sha: &str) {
    std::fs::create_dir_all(dir.join("scripts")).unwrap();
    std::fs::create_dir_all(dir.join("packages/qaren-plugin/.claude-plugin")).unwrap();
    std::fs::write(
        dir.join("packages/qaren-plugin/.claude-plugin/plugin.json"),
        format!("{{\"name\":\"qaren\",\"version\":\"{version}\"}}\n"),
    )
    .unwrap();
    let script = format!(
        r#"set -eu
touch "{marker}"
printf '%s\n' "$@" > "{args}"
echo "yarn install noise {TOKEN}" >&2
v="{version}-dev.$(git rev-parse --short=12 HEAD)"
rd="{runtime}/$v"
echo "qaren: installing v$v (darwin-arm64) into $rd" >&2
echo "qaren: verified bytes (6529429), sha256 (7f3a2c1e7f3a…), archive (148 entries, 18.4 MiB unpacked)" >&2
mkdir -p "$rd/bin" "$rd/runtime/qa"
printf '#!/bin/sh\n' > "$rd/bin/qaren"; chmod 755 "$rd/bin/qaren"
printf '// walk\n' > "$rd/runtime/qa/walk.js"
printf '%s\n' "$v" > "$rd/VERSION"
printf '%s\n' {sha} > "$rd/.tarball-sha256"
echo "qaren: installed $rd/bin/qaren" >&2
status=kept
if [ "${{1:-}}" = --link ]; then
  ln -sfn "$rd/bin/qaren" "{link}"
  status=linked
fi
if [ -n "${{QAREN_INSTALL_REPORT:-}}" ]; then
  printf '{{"binary":"%s","bytes":6529429,"entries":148,"link_notice":null,"link_path":"%s","link_status":"%s","link_target":"%s","name":"qaren-%s-darwin-arm64.tar.gz","sha256":"{sha}","status":"installed","unpacked_bytes":19293798,"version":"%s"}}\n' \
    "$rd/bin/qaren" "{link}" "$status" "$rd/bin/qaren" "$v" "$v" > "$QAREN_INSTALL_REPORT"
fi
echo "$rd/bin/qaren"
"#,
        marker = f.home.join("installer-ran").display(),
        args = f.home.join("installer-args").display(),
        runtime = f.home.join("runtime").display(),
        link = f.path_dir.join("qaren").display(),
    );
    std::fs::write(dir.join("scripts/install-qaren-from-source.sh"), script).unwrap();
    // The plugin installer `--link` alone reaches: it records its arguments and the manifest it was
    // handed, links the manifest's version's binary as ensure-qaren.sh does, and reports like its
    // write_report on its reuse path.
    std::fs::create_dir_all(dir.join("packages/qaren-plugin/scripts")).unwrap();
    let plugin = format!(
        r#"set -eu
printf '%s\n' "$@" > "{args}"
manifest="$(dirname "$0")/../runner-manifest.json"
cp "$manifest" "{manifest}"
v=$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$manifest")
bin="{runtime}/$v/bin/qaren"
[ -f "$bin" ]
ln -sfn "$bin" "{link}"
printf '{{"binary":"%s","link_path":"%s","link_status":"linked","link_target":"%s","status":"already-installed","version":"%s"}}\n' "$bin" "{link}" "$bin" "$v" > "$QAREN_INSTALL_REPORT"
"#,
        args = f.home.join("plugin-args").display(),
        manifest = f.home.join("plugin-manifest.json").display(),
        runtime = f.home.join("runtime").display(),
        link = f.path_dir.join("qaren").display(),
    );
    std::fs::write(
        dir.join("packages/qaren-plugin/scripts/ensure-qaren.sh"),
        plugin,
    )
    .unwrap();
}

fn push_upstream_commit(f: &Fixture, version: &str, sha: &str, subject: &str) -> String {
    let other = f.root.join("other");
    if !other.exists() {
        git(
            &f.root,
            &[
                "clone",
                "-q",
                f.root.join("upstream.git").to_str().unwrap(),
                other.to_str().unwrap(),
            ],
        );
    }
    write_checkout_files(&other, f, version, sha);
    std::fs::write(other.join("change.txt"), subject).unwrap();
    git(&other, &["add", "-A"]);
    git(&other, &["commit", "-qm", subject]);
    git(&other, &["push", "-q", "origin", "HEAD"]);
    git(&other, &["rev-parse", "--short=12", "HEAD"])
}

fn head(work: &Path) -> String {
    git(work, &["rev-parse", "--short=12", "HEAD"])
}

fn install_runtime(f: &Fixture, version: &str, sha: &str) {
    let dir = runtime::runtime_dir(&f.home, version);
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    std::fs::create_dir_all(dir.join("runtime/qa")).unwrap();
    std::fs::write(dir.join("bin/qaren"), "#!/bin/sh\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(
        dir.join("bin/qaren"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    std::fs::write(dir.join("runtime/qa/walk.js"), "// walk\n").unwrap();
    std::fs::write(dir.join("VERSION"), format!("{version}\n")).unwrap();
    std::fs::write(dir.join(runtime::RECORD), format!("{sha}\n")).unwrap();
}

fn stage<'r>(report: &'r UpdateReport, name: &str) -> &'r StageRecord {
    report
        .stages
        .iter()
        .find(|s| s.name == name)
        .unwrap_or_else(|| panic!("no {name} stage: {:#?}", report.stages))
}

fn logs(f: &Fixture) -> Vec<String> {
    std::fs::read_dir(f.home.join("logs"))
        .map(|dir| {
            dir.flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn a_pull_reports_the_version_and_commit_diff_and_the_verified_build() {
    let f = Fixture::new("updated");
    let work = checkout(&f, "2.5.1", OLD);
    let old_head = head(&work);
    let old_version = dev_version("2.5.1", &old_head);
    install_runtime(&f, &old_version, OLD);
    let new_head = push_upstream_commit(&f, "2.6.0", NEW, "feat: tap twice");
    let new_version = dev_version("2.6.0", &new_head);

    let (report, progress) = f.run(&work, UpdateOptions::default());

    assert_eq!(report.outcome, UpdateOutcome::Updated, "{progress}");
    assert_eq!(report.exit_code(), 0);
    assert_eq!(report.before.as_ref().unwrap().version, old_version);
    assert_eq!(
        report.before.as_ref().unwrap().branch.as_deref(),
        Some("develop")
    );
    assert_eq!(report.after.as_ref().unwrap().version, new_version);
    assert_eq!(
        report.after.as_ref().unwrap().build_sha256.as_deref(),
        Some(NEW)
    );
    let changes = report.changes.as_ref().unwrap();
    assert_eq!(changes.commits, Some(1));
    assert!(
        stage(&report, "pull")
            .details
            .iter()
            .any(|d| d.starts_with("· ") && d.ends_with(" feat: tap twice")),
        "{progress}"
    );
    assert!(
        changes.subjects[0].ends_with(" feat: tap twice"),
        "{changes:?}"
    );
    let names: Vec<_> = report.stages.iter().map(|s| s.name).collect();
    assert_eq!(
        names,
        ["preflight", "pull", "build", "verify", "install", "link"]
    );
    assert!(stage(&report, "pull")
        .details
        .contains(&format!("version {old_version} → {new_version}")));
    let artifact = report.artifact.as_ref().unwrap();
    assert_eq!((artifact.bytes, artifact.entries), (6529429, Some(148)));
    assert_eq!(
        stage(&report, "verify").details,
        ["bytes 6,529,429 · sha256 7f3a2c1e7f3a… · ustar 148 entries (18.4 MiB unpacked)"]
    );
    // Without --link the installer links nothing here, and no qaren is on PATH.
    assert_eq!(report.link.as_ref().unwrap().status, LinkStatus::Absent);
    assert!(
        progress.contains(&format!("current  {old_version}  (develop @ {old_head})")),
        "{progress}"
    );
    assert!(
        progress.contains("✓ pull        fast-forwarded"),
        "{progress}"
    );
    assert!(
        !progress.contains("yarn install noise"),
        "phased output hides raw build lines: {progress}"
    );
    let summary = present::summary(&report);
    assert!(
        summary.starts_with(&format!(
            "updated qaren {old_version} → {new_version} (build 7f3a2c1e) in "
        )),
        "{summary}"
    );
    // The previous build stays installed beside the new one; nothing is left in logs.
    assert_eq!(
        runtime::build_record(&f.home, &old_version).as_deref(),
        Some(OLD)
    );
    assert!(logs(&f).is_empty(), "{:?}", logs(&f));
}

#[test]
fn an_installed_commit_skips_the_build_until_forced() {
    let f = Fixture::new("current");
    let work = checkout(&f, "2.6.0", NEW);
    let version = dev_version("2.6.0", &head(&work));
    install_runtime(&f, &version, NEW);

    let (report, progress) = f.run(&work, UpdateOptions::default());
    assert_eq!(report.outcome, UpdateOutcome::AlreadyCurrent, "{progress}");
    assert!(
        !f.installer_ran(),
        "the installer ran for an installed commit"
    );
    assert_eq!(stage(&report, "build").status, StageStatus::Skipped);
    assert!(stage(&report, "build").summary.contains("--force"));
    assert!(stage(&report, "verify").ms.is_some(), "{progress}");
    assert!(stage(&report, "link").ms.is_some(), "{progress}");
    assert_eq!(report.link.as_ref().unwrap().status, LinkStatus::Absent);
    assert!(present::summary(&report).starts_with(&format!(
        "already current: qaren {version} (build 7f3a2c1e)"
    )));

    let (forced, _) = f.run(
        &work,
        UpdateOptions {
            force: true,
            ..Default::default()
        },
    );
    assert!(f.installer_ran(), "--force did not rebuild");
    assert_eq!(
        forced.outcome,
        UpdateOutcome::AlreadyCurrent,
        "same tarball bytes"
    );
}

#[test]
fn a_rebuild_that_changes_the_tarball_reports_both_builds() {
    let f = Fixture::new("rebuilt");
    let work = checkout(&f, "2.6.0", NEW);
    let version = dev_version("2.6.0", &head(&work));
    install_runtime(&f, &version, OLD);
    let (report, _) = f.run(
        &work,
        UpdateOptions {
            force: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::Rebuilt);
    assert!(present::summary(&report).starts_with(&format!(
        "rebuilt qaren {version} (build 1d9e04aa → 7f3a2c1e)"
    )));
}

#[test]
fn an_incomplete_runtime_is_built_even_without_new_commits() {
    let f = Fixture::new("incomplete");
    let work = checkout(&f, "2.6.0", NEW);
    let installed = dev_version("2.6.0", &head(&work));
    install_runtime(&f, &installed, OLD);
    std::fs::remove_file(runtime::runtime_dir(&f.home, &installed).join("runtime/qa/walk.js"))
        .unwrap();
    let (report, progress) = f.run(&work, UpdateOptions::default());
    assert!(f.installer_ran(), "{progress}");
    assert_eq!(report.outcome, UpdateOutcome::Rebuilt, "{progress}");
    assert!(runtime::incomplete(&f.home, &installed).is_none());
}

#[test]
fn check_reads_the_remote_without_changing_the_checkout() {
    let f = Fixture::new("check");
    let work = checkout(&f, "2.6.0", OLD);
    let version = dev_version("2.6.0", &head(&work));
    install_runtime(&f, &version, OLD);
    let (report, _) = f.run(
        &work,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::UpToDate);
    assert_eq!(report.installed, Some(true));
    assert!(present::summary(&report).contains(&format!("qaren {version} is installed")));

    std::fs::remove_dir_all(runtime::runtime_dir(&f.home, &version)).unwrap();
    let (report, _) = f.run(
        &work,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(report.installed, Some(false));
    assert!(
        present::summary(&report).contains("is not installed"),
        "{}",
        present::summary(&report)
    );
    install_runtime(&f, &version, OLD);

    push_upstream_commit(&f, "2.6.0", NEW, "fix: one");
    let refs = git(&work, &["for-each-ref"]);
    let objects = git(&work, &["count-objects", "-v"]);
    let index = std::fs::read(work.join(".git/index")).unwrap();
    let index_time = std::fs::metadata(work.join(".git/index"))
        .unwrap()
        .modified()
        .unwrap();
    // A tracked file whose stat no longer matches the index is what a status refresh rewrites.
    std::fs::File::options()
        .write(true)
        .open(work.join("scripts/install-qaren-from-source.sh"))
        .unwrap()
        .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5))
        .unwrap();
    let before = head(&work);
    let (report, progress) = f.run(
        &work,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::UpdateAvailable, "{progress}");
    assert_eq!(report.exit_code(), 0);
    assert!(
        stage(&report, "check").summary.contains("not fetched"),
        "{progress}"
    );
    assert_eq!(head(&work), before);
    assert_eq!(git(&work, &["for-each-ref"]), refs);
    assert_eq!(git(&work, &["count-objects", "-v"]), objects);
    assert_eq!(std::fs::read(work.join(".git/index")).unwrap(), index);
    assert_eq!(
        std::fs::metadata(work.join(".git/index"))
            .unwrap()
            .modified()
            .unwrap(),
        index_time
    );
    assert!(!f.installer_ran());

    // Once fetched, the check counts the commits it would pull.
    git(&work, &["fetch", "-q"]);
    let (report, _) = f.run(
        &work,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(report.changes.as_ref().unwrap().commits, Some(1));
    assert!(
        present::summary(&report).starts_with("update available: 1 new commit on origin/develop")
    );

    // Behind with this commit installed and the home link on a release, --link would link the
    // build made after the pull, so the advice keeps running this build apart from linking.
    let release = "2.5.1";
    install_runtime(&f, release, OLD);
    std::os::unix::fs::symlink(
        runtime::binary(&f.home, release),
        f.path_dir.join("qaren"),
    )
    .unwrap();
    let (report, progress) = f.run(
        &work,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::UpdateAvailable, "{progress}");
    assert_eq!(report.installed, Some(true), "{progress}");
    let hint = report.link.as_ref().unwrap().hint.clone().unwrap();
    assert_eq!(
        hint,
        format!(
            "run this build as {}, or run `qaren update --link` to pull the upstream commits and point it at the build made from them",
            runtime::binary(&f.home, &version).display()
        )
    );
    std::fs::remove_file(f.path_dir.join("qaren")).unwrap();

    // Behind with no runtime, the build the advice promises is the one made after the pull.
    std::fs::remove_dir_all(runtime::runtime_dir(&f.home, &version)).unwrap();
    let (report, progress) = f.run(
        &work,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::UpdateAvailable, "{progress}");
    assert_eq!(
        stage(&report, "verify").details,
        ["qaren update pulls the upstream commits, then builds and installs the result"],
        "{progress}"
    );
    let hint = report.link.as_ref().unwrap().hint.clone().unwrap();
    assert!(
        hint.contains(
            "run qaren update to pull the upstream commits, then build and install the result"
        ),
        "{hint}"
    );
    assert!(!hint.contains("this commit"), "{hint}");
}

#[test]
fn link_on_an_installed_commit_links_without_a_rebuild() {
    let f = Fixture::new("link");
    let work = checkout(&f, "2.6.0", NEW);
    let version = dev_version("2.6.0", &head(&work));
    install_runtime(&f, &version, NEW);
    let (report, progress) = f.run(
        &work,
        UpdateOptions {
            link: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::AlreadyCurrent, "{progress}");
    assert!(!f.installer_ran(), "--link rebuilt an installed commit");
    let args = std::fs::read_to_string(f.home.join("plugin-args")).unwrap();
    assert!(
        args.starts_with("--install\n--link\n--from-file\n"),
        "{args}"
    );
    let manifest: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(f.home.join("plugin-manifest.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(manifest["version"], version.as_str());
    // Ask: run QaReN on hosted x86_64 Linux CI; the link manifest names this system's own row.
    let platform = if cfg!(target_os = "linux") {
        "linux-x64-gnu"
    } else {
        "darwin-arm64"
    };
    assert_eq!(
        manifest["assets"]["qaren"].as_object().unwrap().len(),
        1,
        "{manifest}"
    );
    assert_eq!(manifest["assets"]["qaren"][platform]["sha256"], NEW);
    assert_eq!(
        manifest["assets"]["qaren"][platform]["name"],
        format!("qaren-{version}-{platform}.tar.gz").as_str()
    );
    let link = report.link.as_ref().unwrap();
    assert_eq!(link.status, LinkStatus::Linked, "{progress}");
    let written = f.path_dir.join("qaren");
    assert_eq!(link.path.as_deref(), Some(written.as_path()));
    assert_eq!(
        std::fs::canonicalize(&written).unwrap(),
        std::fs::canonicalize(runtime::binary(&f.home, &version)).unwrap()
    );
    assert!(stage(&report, "link").ms.is_some());
    assert!(
        logs(&f).is_empty(),
        "the link step left files behind: {:?}",
        logs(&f)
    );
}

#[test]
fn link_on_a_new_build_is_passed_to_the_installer() {
    let f = Fixture::new("link-build");
    let work = checkout(&f, "2.6.0", NEW);
    let (report, _) = f.run(
        &work,
        UpdateOptions {
            link: true,
            ..Default::default()
        },
    );
    assert!(f.installer_ran());
    assert_eq!(
        std::fs::read_to_string(f.home.join("installer-args")).unwrap(),
        "--link\n"
    );
    assert!(!f.home.join("plugin-args").exists());
    assert_eq!(report.link.as_ref().unwrap().status, LinkStatus::Linked);
    assert!(stage(&report, "link").ms.is_some());
}

#[test]
fn a_written_link_path_does_not_reach_first_is_named_beside_the_one_it_finds() {
    let f = Fixture::new("link-shadowed");
    let work = checkout(&f, "2.6.0", NEW);
    let earlier = f.root.join("earlier-bin");
    std::fs::create_dir_all(&earlier).unwrap();
    let other = earlier.join("qaren");
    std::fs::write(&other, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&other, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let env = Environment {
        release: &Releases(Ok(release_json("v2.6.0"))),
        current_version: "2.5.1",
        current_binary: None,
        offline: false,
        path_env: Some(std::env::join_paths([earlier.clone(), f.path_dir.clone()]).unwrap()),
        home_dir: Some(f.user_home.clone()),
    };
    let options = UpdateOptions {
        link: true,
        ..Default::default()
    };
    let report = update(&work, &f.home, options, &env, &mut Vec::new());
    assert_eq!(
        report.outcome,
        UpdateOutcome::Installed,
        "{:?}",
        report.error
    );
    let link = report.link.as_ref().unwrap();
    assert_eq!(link.status, LinkStatus::Kept);
    assert_eq!(link.path.as_deref(), Some(other.as_path()));
    assert_eq!(
        link.written.as_deref(),
        Some(f.path_dir.join("qaren").as_path())
    );
    assert!(
        link.hint
            .as_deref()
            .is_some_and(|h| h.contains("before ~/.local/bin on PATH")),
        "{:?}",
        link.hint
    );
}

#[test]
fn an_earlier_path_entry_running_this_build_keeps_the_written_link_apart() {
    let f = Fixture::new("link-same-binary");
    let work = checkout(&f, "2.6.0", NEW);
    let earlier = f.root.join("earlier-bin");
    std::fs::create_dir_all(&earlier).unwrap();
    let other = earlier.join("qaren");
    // The earlier entry reaches the build only through the link the installer writes.
    std::os::unix::fs::symlink(f.path_dir.join("qaren"), &other).unwrap();
    let env = Environment {
        release: &Releases(Ok(release_json("v2.6.0"))),
        current_version: "2.5.1",
        current_binary: None,
        offline: false,
        path_env: Some(std::env::join_paths([earlier.clone(), f.path_dir.clone()]).unwrap()),
        home_dir: Some(f.user_home.clone()),
    };
    let options = UpdateOptions {
        link: true,
        ..Default::default()
    };
    let mut out = Vec::new();
    let report = update(&work, &f.home, options, &env, &mut out);
    assert_eq!(
        report.outcome,
        UpdateOutcome::Installed,
        "{:?}",
        report.error
    );
    let link = report.link.as_ref().unwrap();
    assert_eq!(link.status, LinkStatus::Current, "{link:?}");
    assert_eq!(link.path.as_deref(), Some(other.as_path()));
    let written = f.path_dir.join("qaren");
    assert_eq!(link.written.as_deref(), Some(written.as_path()));
    let shown = String::from_utf8(out).unwrap();
    assert!(shown.contains(&other.display().to_string()), "{shown}");
    assert!(shown.contains(&written.display().to_string()), "{shown}");
}

#[test]
fn a_home_file_the_installer_keeps_is_named_beside_the_qaren_path_finds() {
    let f = Fixture::new("link-kept-file");
    let work = checkout(&f, "2.6.0", NEW);
    edit_installer(
        &work,
        |t| {
            t.replace(
                "  ln -sfn \"$rd/bin/qaren\" \"{link}\"\n  status=linked\n"
                    .replace("{link}", &f.path_dir.join("qaren").display().to_string())
                    .as_str(),
                "  status=kept\n",
            )
            .replace(
                "\"link_notice\":null",
                "\"link_notice\":\"the home file is not a qaren install link\"",
            )
        },
        "installer keeps a home file",
    );
    std::fs::write(f.path_dir.join("qaren"), "not a link\n").unwrap();
    let earlier = f.root.join("earlier-bin");
    std::fs::create_dir_all(&earlier).unwrap();
    let other = earlier.join("qaren");
    std::fs::write(&other, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&other, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let env = Environment {
        release: &Releases(Ok(release_json("v2.6.0"))),
        current_version: "2.5.1",
        current_binary: None,
        offline: false,
        path_env: Some(std::env::join_paths([earlier.clone()]).unwrap()),
        home_dir: Some(f.user_home.clone()),
    };
    let options = UpdateOptions {
        link: true,
        ..Default::default()
    };
    let report = update(&work, &f.home, options, &env, &mut Vec::new());
    assert_eq!(report.outcome, UpdateOutcome::Installed, "{:?}", report.error);
    let link = report.link.as_ref().unwrap();
    assert_eq!(link.status, LinkStatus::Kept);
    assert_eq!(link.path.as_deref(), Some(other.as_path()));
    let hint = link.hint.as_deref().unwrap_or_default();
    assert!(hint.contains("is not a qaren install link"), "{hint}");
    assert!(hint.contains("run this build as"), "{hint}");
}

#[test]
fn a_failed_build_keeps_a_private_redacted_log_and_names_it() {
    let f = Fixture::new("build-fails");
    let work = checkout(&f, "2.6.0", NEW);
    std::fs::write(
        work.join("scripts/install-qaren-from-source.sh"),
        format!("echo 'Compiling qaren' >&2\necho 'token {TOKEN}' >&2\necho 'error[E0433]: failed to resolve' >&2\nexit 3\n"),
    )
    .unwrap();
    git(&work, &["commit", "-qam", "broken installer"]);
    git(&work, &["push", "-q", "origin", "HEAD"]);

    let (report, progress) = f.run(&work, UpdateOptions::default());

    assert_eq!(report.outcome, UpdateOutcome::Failed);
    assert_eq!(report.exit_code(), 1);
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::BuildFailed);
    assert_eq!(
        error.tail.last().map(String::as_str),
        Some("error[E0433]: failed to resolve")
    );
    assert!(
        error.tail.iter().all(|line| !line.contains(TOKEN)),
        "{:?}",
        error.tail
    );
    assert_eq!(stage(&report, "build").status, StageStatus::Failed);
    assert!(
        stage(&report, "build")
            .summary
            .ends_with("exited with code 3"),
        "{progress}"
    );
    let log = error.log.as_ref().unwrap();
    let text = std::fs::read_to_string(log).unwrap();
    assert!(
        text.contains("error[E0433]") && !text.contains(TOKEN),
        "{text}"
    );
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        std::fs::metadata(log).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(logs(&f).len(), 1, "only the log stays: {:?}", logs(&f));
    let block = present::error_block(error);
    assert!(block.contains("log:") && block.contains("next:"), "{block}");
}

#[test]
fn verbose_streams_the_build_and_keeps_its_log() {
    let f = Fixture::new("verbose");
    let work = checkout(&f, "2.6.0", NEW);
    let (report, progress) = f.run(
        &work,
        UpdateOptions {
            verbose: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::Installed);
    assert!(progress.contains("    │ yarn install noise"), "{progress}");
    assert!(!progress.contains(TOKEN), "{progress}");
    assert_eq!(logs(&f).len(), 1);
}

#[test]
fn a_dirty_checkout_is_refused_with_its_counts() {
    let f = Fixture::new("dirty");
    let work = checkout(&f, "2.6.0", NEW);
    git(&work, &["config", "status.showUntrackedFiles", "no"]);
    std::fs::write(work.join("scratch.txt"), "local").unwrap();
    std::fs::write(work.join("scripts/install-qaren-from-source.sh"), "edited").unwrap();
    let before = head(&work);
    let (report, _) = f.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::DirtyCheckout);
    assert_eq!(report.exit_code(), 2);
    assert_eq!(
        stage(&report, "preflight").summary,
        "checkout has local changes (1 modified, 1 untracked)"
    );
    assert!(error.next.contains("commit or stash"));
    assert_eq!(head(&work), before);
    assert!(!f.installer_ran());
    assert!(!f.home.join("runtime").exists());
}

#[test]
fn a_detached_head_is_refused() {
    let f = Fixture::new("detached");
    let work = checkout(&f, "2.6.0", NEW);
    git(&work, &["checkout", "-q", "--detach"]);
    let (report, _) = f.run(&work, UpdateOptions::default());
    assert_eq!(report.error.as_ref().unwrap().kind, ErrorKind::DetachedHead);
    assert!(stage(&report, "preflight")
        .summary
        .starts_with("HEAD is detached at "));
    assert!(!f.installer_ran());
}

#[test]
fn a_branch_without_an_upstream_is_refused() {
    let f = Fixture::new("no-upstream");
    let work = checkout(&f, "2.6.0", NEW);
    git(&work, &["branch", "--unset-upstream"]);
    push_upstream_commit(&f, "2.6.0", NEW, "unseen");
    let before = head(&work);
    let (report, _) = f.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::NoUpstream);
    assert!(
        error.next.contains("--set-upstream-to=<remote>/<branch>"),
        "{error:?}"
    );
    assert_eq!(head(&work), before);
    assert!(!f.installer_ran());
    assert!(!f.home.join("runtime").exists());
}

#[test]
fn a_diverged_branch_is_refused_with_gits_reason() {
    let f = Fixture::new("diverged");
    let work = checkout(&f, "2.6.0", NEW);
    push_upstream_commit(&f, "2.6.0", NEW, "theirs");
    std::fs::write(work.join("b.txt"), "ours").unwrap();
    git(&work, &["add", "-A"]);
    git(&work, &["commit", "-qm", "ours"]);
    let before = head(&work);
    let (report, _) = f.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::Diverged, "{error:?}");
    assert!(
        error.next.contains("git rebase '@{upstream}'"),
        "{error:?}"
    );
    assert!(
        error
            .tail
            .iter()
            .any(|l| l.to_lowercase().contains("fast-forward")),
        "git's own message is passed on: {error:?}"
    );
    assert_eq!(head(&work), before);
    assert!(!f.installer_ran());
    assert!(!f.home.join("runtime").exists());
}

#[test]
fn the_version_is_read_after_the_pull() {
    let f = Fixture::new("version-bump");
    let work = checkout(&f, "1.0.13", OLD);
    push_upstream_commit(&f, "2.0.0", NEW, "version bump");
    let (report, _) = f.run(&work, UpdateOptions::default());
    assert!(report
        .after
        .as_ref()
        .unwrap()
        .version
        .starts_with("2.0.0-dev."));
    assert!(
        !f.home.join("runtime/2.0.0").exists(),
        "a release folder was written"
    );
}

#[test]
fn json_carries_the_same_facts_as_one_document() {
    let f = Fixture::new("json");
    let work = checkout(&f, "2.6.0", NEW);
    let (report, _) = f.run(
        &work,
        UpdateOptions {
            json: true,
            ..Default::default()
        },
    );
    let text = present::json(&report);
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["schema"], "qaren/update/1");
    assert_eq!(value["mode"], "source");
    assert_eq!(value["outcome"], "installed");
    assert_eq!(value["artifact"]["bytes"], 6529429);
    assert_eq!(value["link"]["status"], "absent");
    assert_eq!(value["stages"][0]["name"], "preflight");
    assert_eq!(value["stages"][0]["status"], "passed");
    assert!(value["elapsed_ms"].is_u64());
    assert_eq!(text.matches("\"schema\"").count(), 1);
}

#[test]
fn outside_a_checkout_it_compares_with_the_latest_release() {
    let f = Fixture::new("outside");
    let (report, progress) = f.run(&f.root, UpdateOptions::default());
    assert_eq!(report.mode, UpdateMode::Release);
    assert_eq!(report.outcome, UpdateOutcome::Guidance);
    assert_eq!(report.exit_code(), 2);
    let release = report.release.as_ref().unwrap();
    assert!(release.update_available);
    assert!(
        progress.contains("✓ check       v2.6.0 available (published 2026-12-15)"),
        "{progress}"
    );
    let summary = present::summary(&report);
    assert!(
        summary.starts_with("update available: qaren 2.5.1 → 2.6.0\n"),
        "{summary}"
    );
    assert!(summary.contains("  · Add `Double tap`\n"), "{summary}");
    assert!(
        summary.contains("--branch v2.6.0 https://github.com/Lykhoyda/QaReN.git"),
        "{summary}"
    );
    for command in [
        "claude plugin marketplace update qaren\n",
        "claude plugin update qaren@qaren",
        "codex plugin marketplace upgrade qaren\n",
        "codex plugin add qaren@qaren\n",
        "cursor-agent plugin marketplace update https://github.com/Lykhoyda/QaReN\n",
    ] {
        assert!(summary.contains(command), "{command}: {summary}");
    }
    assert!(
        !f.home.exists(),
        "the release check wrote to the QaReN home"
    );

    let (checked, _) = f.run(
        &f.root,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(checked.outcome, UpdateOutcome::UpdateAvailable);
    assert_eq!(checked.exit_code(), 0);

    let (latest, _) = f.run_with(
        &f.root,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
        &Releases(Ok(release_json("v2.5.1"))),
        false,
    );
    assert_eq!(latest.outcome, UpdateOutcome::UpToDate);
    assert!(present::summary(&latest).starts_with("up to date: qaren 2.5.1 (latest release 2.5.1)"));
}

#[test]
fn outside_a_checkout_offline_and_failed_reads_degrade_to_guidance() {
    let f = Fixture::new("outside-offline");
    let (offline, _) = f.run_with(
        &f.root,
        UpdateOptions::default(),
        &Releases(Err("unused".into())),
        true,
    );
    assert_eq!(stage(&offline, "check").status, StageStatus::Notice);
    assert!(present::summary(&offline)
        .starts_with("latest release unknown (QAREN_OFFLINE=1 is set); this is qaren 2.5.1"));
    assert!(present::summary(&offline).contains("how to update"));
    let (failed, _) = f.run_with(
        &f.root,
        UpdateOptions::default(),
        &Releases(Err("GitHub could not be reached".into())),
        false,
    );
    assert_eq!(
        failed.release.as_ref().unwrap().unavailable.as_deref(),
        Some("GitHub could not be reached")
    );
    assert_eq!(failed.outcome, UpdateOutcome::Guidance);
    assert_eq!(failed.exit_code(), 2);

    let (checked, _) = f.run_with(
        &f.root,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
        &Releases(Err("GitHub could not be reached".into())),
        false,
    );
    assert_eq!(checked.outcome, UpdateOutcome::Unknown);
    assert_eq!(checked.exit_code(), 0);
    assert!(present::summary(&checked).starts_with("latest release unknown"));
}

#[test]
fn outside_a_checkout_release_text_cannot_drive_the_terminal() {
    let f = Fixture::new("outside-hostile");
    let body = serde_json::json!({
        "tag_name": "v9.0.0",
        "html_url": "https://evil.example/",
        "body": "- clear\u{1b}[2J screen\n",
    })
    .to_string();
    let (report, _) = f.run_with(
        &f.root,
        UpdateOptions::default(),
        &Releases(Ok(body)),
        false,
    );
    let summary = present::summary(&report);
    assert!(!summary.contains('\u{1b}'), "{summary:?}");
    assert!(!summary.contains("evil.example"), "{summary}");
}

#[test]
fn dirty_counts_read_porcelain_status() {
    let counts = DirtyCounts::read("M  a\n M b\nMM c\n?? d\n");
    assert_eq!(
        counts,
        DirtyCounts {
            staged: 2,
            modified: 2,
            untracked: 1
        }
    );
    assert_eq!(counts.describe(), "2 staged, 2 modified, 1 untracked");
    assert!(DirtyCounts::read("").is_clean());
}

#[test]
fn pull_errors_are_told_apart() {
    let unreachable = pull_error(
        "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com\n",
        "develop",
        "origin/develop",
    );
    assert_eq!(unreachable.kind, ErrorKind::RemoteUnreachable);
    let other = pull_error("error: cannot lock ref\n", "develop", "origin/develop");
    assert_eq!(other.kind, ErrorKind::GitFailed);
    assert_eq!(other.tail, ["error: cannot lock ref"]);
}

#[test]
fn check_tells_a_branch_ahead_of_its_upstream_from_a_diverged_one() {
    let f = Fixture::new("check-direction");
    let work = checkout(&f, "2.6.0", NEW);
    std::fs::write(work.join("local.txt"), "mine").unwrap();
    git(&work, &["add", "-A"]);
    git(&work, &["commit", "-qm", "local only"]);
    let check = UpdateOptions {
        check: true,
        ..Default::default()
    };
    let (ahead, progress) = f.run(&work, check);
    assert_eq!(ahead.outcome, UpdateOutcome::Ahead, "{progress}");
    assert_eq!(ahead.exit_code(), 0);
    assert_eq!(ahead.ahead, Some(1));
    let summary = present::summary(&ahead);
    assert!(
        summary.starts_with("nothing to pull: develop has 1 commit that origin/develop lacks"),
        "{summary}"
    );
    assert!(!summary.contains("matches"), "{summary}");

    push_upstream_commit(&f, "2.6.0", NEW, "theirs");
    git(&work, &["fetch", "-q"]);
    let before = head(&work);
    let (diverged, progress) = f.run(&work, check);
    let error = diverged.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::Diverged, "{progress}");
    assert_eq!(diverged.exit_code(), 2);
    assert!(
        error.next.contains("git fetch && git rebase '@{upstream}'"),
        "{error:?}"
    );
    assert_eq!(head(&work), before);
}

#[test]
fn a_branch_name_longer_than_a_shown_line_is_still_read_whole() {
    let f = Fixture::new("long-branch");
    let work = checkout(&f, "2.6.0", NEW);
    let branch = format!("feature/{}", "x".repeat(MAX_LINE + 20));
    git(
        &work,
        &["checkout", "-q", "-b", &branch, "--track", "origin/develop"],
    );
    let (report, progress) = f.run(
        &work,
        UpdateOptions {
            check: true,
            ..Default::default()
        },
    );
    assert_eq!(report.outcome, UpdateOutcome::UpToDate, "{progress}");
    assert!(report.error.is_none(), "{:?}", report.error);

    // Refused, the clipped display name stays out of its next step.
    let g = Fixture::new("long-branch-untracked");
    let work = checkout(&g, "2.6.0", NEW);
    git(&work, &["checkout", "-q", "-b", &branch]);
    let (report, progress) = g.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::NoUpstream, "{progress}");
    assert!(error.detail.contains('…'), "{error:?}");
    assert!(!error.next.contains('…'), "{error:?}");
}

#[test]
fn an_installer_that_exits_0_with_an_incomplete_runtime_fails_and_keeps_its_log() {
    let f = Fixture::new("incomplete-after");
    let work = checkout(&f, "2.6.0", NEW);
    let script = work.join("scripts/install-qaren-from-source.sh");
    let text = std::fs::read_to_string(&script).unwrap();
    std::fs::write(
        &script,
        text.replace("printf '// walk\\n' > \"$rd/runtime/qa/walk.js\"\n", ""),
    )
    .unwrap();
    git(&work, &["commit", "-qam", "installer forgets walk.js"]);
    git(&work, &["push", "-q", "origin", "HEAD"]);
    let (report, progress) = f.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::InstallIncomplete, "{progress}");
    assert_eq!(report.exit_code(), 1);
    assert!(error.detail.contains("walk.js"), "{error:?}");
    assert!(
        report
            .stages
            .iter()
            .all(|s| s.status != StageStatus::Passed || s.name == "preflight" || s.name == "pull"),
        "success stages before the runtime was checked: {:#?}",
        report.stages
    );
    assert!(error.log.as_ref().is_some_and(|l| l.is_file()));
}

#[test]
fn private_key_output_is_withheld_from_the_terminal_the_tail_and_the_log() {
    let f = Fixture::new("private-key");
    let work = checkout(&f, "2.6.0", NEW);
    std::fs::write(
        work.join("scripts/install-qaren-from-source.sh"),
        "echo 'Compiling qaren' >&2\necho '-----BEGIN OPENSSH PRIVATE KEY-----' >&2\necho 'b3BlbnNzaC1rZXktdjEAAAAA' >&2\necho 'error: boom' >&2\nexit 3\n",
    )
    .unwrap();
    git(&work, &["commit", "-qam", "leaky installer"]);
    git(&work, &["push", "-q", "origin", "HEAD"]);
    let (report, progress) = f.run(
        &work,
        UpdateOptions {
            verbose: true,
            ..Default::default()
        },
    );
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::BuildFailed);
    assert!(!progress.contains("b3BlbnNzaC1rZXk"), "{progress}");
    assert!(!progress.contains("error: boom"), "{progress}");
    assert_eq!(error.tail, [crate::redact::PRIVATE_KEY_WITHHELD]);
    let log = std::fs::read_to_string(error.log.as_ref().unwrap()).unwrap();
    assert!(!log.contains("b3BlbnNzaC1rZXk"), "{log}");
    assert!(log.contains(crate::redact::PRIVATE_KEY_WITHHELD), "{log}");
}

#[test]
fn a_helper_left_holding_stderr_does_not_hold_the_update() {
    let f = Fixture::new("leftover-helper");
    let work = checkout(&f, "2.6.0", NEW);
    let pid_file = f.root.join("helper.pid");
    let script = work.join("scripts/install-qaren-from-source.sh");
    let text = std::fs::read_to_string(&script).unwrap();
    std::fs::write(
        &script,
        format!("sleep 60 & echo $! > '{}'\n{text}", pid_file.display()),
    )
    .unwrap();
    git(&work, &["commit", "-qam", "installer leaves a helper"]);
    git(&work, &["push", "-q", "origin", "HEAD"]);
    let began = std::time::Instant::now();
    let (report, progress) = f.run(&work, UpdateOptions::default());
    assert_eq!(report.outcome, UpdateOutcome::Installed, "{progress}");
    assert!(progress.contains("still held its output"), "{progress}");
    assert!(
        began.elapsed() < std::time::Duration::from_secs(20),
        "{:?}",
        began.elapsed()
    );
    let helper: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let state = std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", &helper.to_string()])
        .output()
        .unwrap();
    let state = String::from_utf8_lossy(&state.stdout).trim().to_string();
    assert!(
        state.is_empty() || state.starts_with('Z'),
        "helper still {state}"
    );
}

#[test]
fn logs_are_created_private_and_an_existing_directory_keeps_its_mode() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new("log-dir");
    let work = checkout(&f, "2.6.0", NEW);
    f.run(
        &work,
        UpdateOptions {
            verbose: true,
            ..Default::default()
        },
    );
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&f.home.join("logs")), 0o700);

    let g = Fixture::new("log-dir-shared");
    std::fs::create_dir_all(g.home.join("logs")).unwrap();
    std::fs::set_permissions(g.home.join("logs"), std::fs::Permissions::from_mode(0o750)).unwrap();
    let work = checkout(&g, "2.6.0", NEW);
    g.run(&work, UpdateOptions::default());
    assert_eq!(mode(&g.home.join("logs")), 0o750);
}

#[test]
fn a_bad_qaren_home_still_answers_json_with_one_document() {
    let report = home_refusal(
        Path::new("/nonexistent"),
        PathBuf::from("relative/home"),
        "QAREN_HOME must be an absolute path",
    );
    assert_eq!(report.exit_code(), 2);
    let value: serde_json::Value = serde_json::from_str(&present::json(&report)).unwrap();
    assert_eq!(value["outcome"], "refused");
    assert_eq!(value["error"]["kind"], "home-unavailable");
}

fn edit_installer(work: &Path, edit: impl Fn(String) -> String, subject: &str) {
    let script = work.join("scripts/install-qaren-from-source.sh");
    let text = std::fs::read_to_string(&script).unwrap();
    let edited = edit(text.clone());
    assert_ne!(edited, text, "the edit changed nothing");
    std::fs::write(&script, edited).unwrap();
    git(work, &["commit", "-qam", subject]);
    git(work, &["push", "-q", "origin", "HEAD"]);
}

#[test]
fn an_install_report_naming_another_build_fails_the_install() {
    let f = Fixture::new("report-disagrees");
    let work = checkout(&f, "2.6.0", NEW);
    edit_installer(
        &work,
        |t| {
            t.replace(
                "\"$v\" \"$v\" > \"$QAREN_INSTALL_REPORT\"",
                "\"$v\" 9.9.9 > \"$QAREN_INSTALL_REPORT\"",
            )
        },
        "installer reports another version",
    );
    let (report, progress) = f.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::InstallIncomplete, "{progress}");
    assert!(error.detail.contains("9.9.9"), "{error:?}");
    assert!(error.log.as_ref().is_some_and(|l| l.is_file()));

    let g = Fixture::new("report-other-binary");
    let work = checkout(&g, "2.6.0", NEW);
    edit_installer(
        &work,
        |t| t.replace("echo \"$rd/bin/qaren\"\n", "echo /usr/bin/true\n"),
        "installer prints another binary",
    );
    let (report, progress) = g.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::InstallIncomplete, "{progress}");
    assert!(error.detail.contains("/usr/bin/true"), "{error:?}");
}

#[test]
fn a_disagreeing_report_times_install_from_the_install_start() {
    let f = Fixture::new("report-disagrees-timed");
    let work = checkout(&f, "2.6.0", NEW);
    edit_installer(
        &work,
        |t| {
            t.replace(
                "echo \"qaren: installing",
                "sleep 2\necho \"qaren: installing",
            )
            .replace(
                "\"$v\" \"$v\" > \"$QAREN_INSTALL_REPORT\"",
                "\"$v\" 9.9.9 > \"$QAREN_INSTALL_REPORT\"",
            )
        },
        "a slow build, then a report naming another version",
    );
    let (report, progress) = f.run(&work, UpdateOptions::default());
    let install = stage(&report, "install");
    assert_eq!(install.status, StageStatus::Failed, "{progress}");
    // The two seconds belong to the build; install starts at the installer's verified line.
    assert!(install.ms.is_some_and(|ms| ms < 1500), "{:?}", install.ms);
}

#[test]
fn a_failure_after_the_install_line_is_a_link_failure() {
    let f = Fixture::new("link-fails");
    let work = checkout(&f, "2.6.0", NEW);
    edit_installer(
        &work,
        |t| t.replace("status=kept\n", "exit 3\n"),
        "installer fails while linking",
    );
    let (report, progress) = f.run(&work, UpdateOptions::default());
    let error = report.error.as_ref().unwrap();
    assert_eq!(error.kind, ErrorKind::BuildFailed, "{progress}");
    assert!(error.detail.contains("during link"), "{error:?}");
    assert!(
        error.detail.contains("qaren update --link retries it"),
        "{error:?}"
    );
    assert_eq!(stage(&report, "link").status, StageStatus::Failed);
}

#[test]
fn a_build_the_installer_reused_shows_verify_and_install_as_skipped() {
    let f = Fixture::new("reused");
    let work = checkout(&f, "2.6.0", NEW);
    edit_installer(
        &work,
        |t| {
            t.replace(
                "echo \"qaren: installing v$v (darwin-arm64) into $rd\" >&2\n",
                "echo \"qaren: v$v is already installed and verified at $rd\" >&2\n",
            )
            .replace("echo \"qaren: verified bytes (6529429), sha256 (7f3a2c1e7f3a…), archive (148 entries, 18.4 MiB unpacked)\" >&2\n", "")
            .replace("echo \"qaren: installed $rd/bin/qaren\" >&2\n", "")
            .replace("\"status\":\"installed\"", "\"status\":\"already-installed\"")
        },
        "installer reuses the runtime",
    );
    let (report, progress) = f.run(&work, UpdateOptions::default());
    assert!(report.error.is_none(), "{progress}");
    assert_eq!(
        stage(&report, "verify").status,
        StageStatus::Skipped,
        "{progress}"
    );
    assert_eq!(
        stage(&report, "install").status,
        StageStatus::Skipped,
        "{progress}"
    );
    assert!(
        stage(&report, "install").summary.starts_with("reused "),
        "{progress}"
    );
}

#[test]
fn an_installer_flooding_stdout_neither_hangs_nor_passes_as_a_binary() {
    let f = Fixture::new("stdout-flood");
    let work = checkout(&f, "2.6.0", NEW);
    edit_installer(
        &work,
        |t| {
            t.replace(
                "set -eu\n",
                "set -eu\nhead -c 300000 /dev/zero | tr '\\0' x\necho\n",
            )
        },
        "installer floods stdout",
    );
    let began = std::time::Instant::now();
    let (report, progress) = f.run(&work, UpdateOptions::default());
    assert!(
        began.elapsed() < std::time::Duration::from_secs(20),
        "{:?}",
        began.elapsed()
    );
    assert_eq!(
        report.error.as_ref().map(|e| e.kind),
        Some(ErrorKind::InstallIncomplete),
        "{progress}"
    );
}

#[test]
fn a_home_whose_parent_is_missing_is_refused_without_creating_it() {
    let mut f = Fixture::new("home-parent");
    f.home = f.root.join("missing").join("home");
    let work = checkout(&f, "2.6.0", NEW);
    let (report, progress) = f.run(&work, UpdateOptions::default());
    assert_eq!(
        report.error.as_ref().map(|e| e.kind),
        Some(ErrorKind::HomeUnavailable),
        "{progress}"
    );
    assert!(!f.root.join("missing").exists());
    assert!(!f.installer_ran());
}

// 28 integers whose `<n>\n` Git blob SHA-1 starts with `17`: one past upstream Git's 27-object
// `gc.auto` limit in `.git/objects/17` (`(6700 + 255) / 256`) and well past Apple Git's 1-object
// limit. Setting `autoDetach=false` makes any unblocked maintenance repack finish synchronously
// before `git` returns, so the assertion needs no sleep or timing loop.
const LOOSE_17_SEEDS: [u16; 28] = [
    263, 410, 523, 790, 901, 944, 1155, 1377, 1598, 1737, 1818, 2276, 2472, 2506, 2531, 2972, 3126,
    3404, 3480, 3790, 4027, 4447, 4980, 5147, 5574, 5627, 5630, 5849,
];

fn count_entries(dir: &Path, suffix: Option<&str>) -> usize {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| {
                    suffix.is_none_or(|ext| e.file_name().to_string_lossy().ends_with(ext))
                })
                .count()
        })
        .unwrap_or(0)
}

#[test]
fn fixture_repositories_never_repack_loose_objects_across_seed_push_and_pull() {
    let f = Fixture::new("no-auto-repack");
    let work = checkout_with(&f, "2.5.1", OLD, |seed| {
        git(seed, &["config", "maintenance.autoDetach", "false"]);
        git(seed, &["config", "gc.autoDetach", "false"]);
        let blobs = seed.join("loose-17");
        std::fs::create_dir_all(&blobs).unwrap();
        for n in LOOSE_17_SEEDS {
            std::fs::write(blobs.join(format!("{n}.txt")), format!("{n}\n")).unwrap();
        }
    });
    let seed_git = f.root.join("seed/.git");
    let upstream = f.root.join("upstream.git");
    assert!(
        count_entries(&seed_git.join("objects/17"), None) >= LOOSE_17_SEEDS.len(),
        "seed repacked objects/17 during commit"
    );
    assert_eq!(
        count_entries(&seed_git.join("objects/pack"), Some(".pack")),
        0
    );

    for repo in [&upstream, &work] {
        git(repo, &["config", "maintenance.autoDetach", "false"]);
        git(repo, &["config", "gc.autoDetach", "false"]);
    }
    install_runtime(&f, &dev_version("2.5.1", &head(&work)), OLD);
    push_upstream_commit(&f, "2.6.0", NEW, "feat: keep loose objects");
    let (report, progress) = f.run(&work, UpdateOptions::default());
    assert_eq!(report.outcome, UpdateOutcome::Updated, "{progress}");

    for (name, git_dir) in [("upstream.git", upstream), ("checkout/.git", work.join(".git"))] {
        assert!(
            count_entries(&git_dir.join("objects/17"), None) >= LOOSE_17_SEEDS.len(),
            "{name} repacked objects/17"
        );
        assert_eq!(
            count_entries(&git_dir.join("objects/pack"), Some(".pack")),
            0,
            "{name} wrote a packfile"
        );
    }
}
