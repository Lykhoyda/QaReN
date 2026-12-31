mod common;

use common::{live, live_in, none_live, session_of, within_3s};
use qaren::adapters::android::build_spec;
use qaren::adapters::metro::{start_spec, Listen};
use qaren::adapters::pnpm::{
    group_probe_spec, prove_group, source, GroupOutcome, GroupProof, GROUP_OK, PROBE_ATTEMPTS,
};
use qaren::commands::cleanup::cleanup;
use qaren::commands::doctor::{doctor, Status};
use qaren::commands::prepare::gated_build;
use qaren::exec::Spawned;
use qaren::exec::{CmdOutput, CmdSpec, MockRunner, RealRunner, Runner};
use qaren::runrecord::{capture_pid_identity, MetroResource, Phase};
use std::io::Write;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::process::Command;
use std::time::{Duration, Instant};

// Intent: doctor tries pnpm in a folder of its own, where nothing above counts, and says when it could not remove it.
#[test]
fn doctor_tries_pnpm_in_a_folder_of_its_own() {
    const SEEN: [&str; 6] = ["folder", "files", "yaml", "package", "workspace", "spec"];
    let default = serde_json::json!({"private": true});
    let named = serde_json::json!({"packageManager": "pnpm@11.5.2", "private": true});
    for (app_package, probe_package, caller_spec, child_spec, stays) in [
        ("{}", &default, "1", "0", None),
        (r#"{"packageManager":"pnpm@11.5.2"}"#, &named, "0", "unset", None),
        ("{}", &default, "1", "0", Some("")),
        ("{}", &default, "1", "0", Some("unproven")),
    ] {
        let root = common::temp_repo();
        let app = root.join("test-app");
        let package = app.join("package.json");
        std::fs::write(&package, app_package).unwrap();
        let qaren_home = root.join("home/.qaren");
        std::fs::create_dir_all(&qaren_home).unwrap();
        std::fs::write(qaren_home.join("pnpm-workspace.yaml"), "").unwrap();
        let bin = root.join("bin");
        std::fs::create_dir(&bin).unwrap();
        let pnpm = bin.join("pnpm");
        // The stand-in writes only into the folder named in it, and stops if that folder or a file is a link.
        let stand_in = format!(
            r#"#!/bin/sh
if [ "$1" = --version ]; then
  printf '11.5.2\n'
  exit 0
fi
here='{here}'
[ "$(cd -P -- "$here" && pwd -P)" = "$here" ] || exit 97
for name in {names}; do [ ! -L "$here/seen.$name" ] || exit 97; done
pwd -P > "$here/seen.folder"
ls -A > "$here/seen.files"
if [ -f pnpm-workspace.yaml ] && [ ! -L pnpm-workspace.yaml ] && [ ! -s pnpm-workspace.yaml ]; then
  echo empty
else
  echo other
fi > "$here/seen.yaml"
cat package.json > "$here/seen.package"
above=$(pwd -P)
while [ "$above" != / ] && [ ! -f "$above/pnpm-workspace.yaml" ]; do above=${{above%/*}}; above=${{above:-/}}; done
printf '%s\n' "$above" > "$here/seen.workspace"
printf '%s\n' "${{COREPACK_ENABLE_PROJECT_SPEC-unset}}" > "$here/seen.spec"
if [ -e "$here/stays" ]; then
  cwd=$(pwd -P)
  [ "${{cwd%/*}}" = '{parent}' ] || exit 97
  case ${{cwd##*/}} in pnpm-probe-*) ;; *) exit 97 ;; esac
  chmod 500 .
  if [ "$(cat "$here/stays")" = unproven ]; then exit 0; fi
fi
if [ "$1" = --silent ]; then shift; fi
shift
exec "$@"
"#,
            here = root.display(),
            parent = qaren_home.display(),
            names = SEEN.join(" ")
        );
        // A child writes the stand-in: a handle of this process could leak into another child and keep the file busy.
        let written = Command::new("/bin/sh")
            .args(["-c", r#"printf '%s' "$1" > "$0" && chmod 755 "$0""#])
            .arg(&pnpm)
            .arg(stand_in)
            .status();
        assert!(written.unwrap().success());

        // Intent: a test stand-in never writes outside its own folder.
        let elsewhere = common::temp_dir("qaren-pnpm-elsewhere");
        for name in SEEN {
            let link = root.join(format!("seen.{name}"));
            symlink(elsewhere.join(name), &link).unwrap();
            let refused = Command::new(&pnpm)
                .args(["exec", "true"])
                .current_dir(&app)
                .status()
                .unwrap();
            assert_eq!(refused.code(), Some(97), "{name}");
            assert!(!elsewhere.join(name).exists(), "{name}");
            std::fs::remove_file(link).unwrap();
        }
        std::fs::write(root.join("stays"), "").unwrap();
        for other in [elsewhere.join("pnpm-probe-0-0"), qaren_home.join("other")] {
            std::fs::create_dir(&other).unwrap();
            std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o700)).unwrap();
            let refused = Command::new(&pnpm)
                .args(["exec", "true"])
                .current_dir(&other)
                .status()
                .unwrap();
            assert_eq!(refused.code(), Some(97), "{other:?}");
            let mode = std::fs::metadata(&other).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700, "{other:?}");
        }
        std::fs::remove_file(root.join("stays")).unwrap();

        if let Some(stays) = stays {
            std::fs::write(root.join("stays"), stays).unwrap();
        }
        let config = root.join("config.yaml");
        std::fs::write(&config, "appId: com.example.fixture\n").unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(["doctor", "--json", "--config"])
            .arg(&config)
            .current_dir(&app)
            .env("HOME", root.join("home"))
            .env("QAREN_HOME", &qaren_home)
            .env("COREPACK_ENABLE_PROJECT_SPEC", caller_spec)
            .env(
                "PATH",
                format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()),
            )
            .output()
            .unwrap();
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let row = report["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == "pnpm-source")
            .unwrap();
        let said = |what: &str| {
            std::fs::read_to_string(root.join(format!("seen.{what}")))
                .unwrap()
                .trim_end()
                .to_string()
        };
        let folder = std::path::PathBuf::from(said("folder"));
        assert_eq!(folder.parent(), Some(qaren_home.as_path()));
        assert_eq!(said("workspace"), said("folder"));
        assert_eq!(said("files"), "package.json\npnpm-workspace.yaml");
        assert_eq!(said("yaml"), "empty");
        let written: serde_json::Value = serde_json::from_str(&said("package")).unwrap();
        assert_eq!(&written, probe_package);
        assert_eq!(said("spec"), child_spec);
        assert_eq!(std::fs::read_to_string(&package).unwrap(), app_package);
        if let Some(stays) = stays {
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(row["status"], "warn", "{row}");
            let detail = row["detail"].as_str().unwrap();
            assert!(
                detail.contains(&format!("the test folder {} was not removed", folder.display())),
                "{detail}"
            );
            let fix = row["fix"].as_str().unwrap();
            assert!(fix.ends_with("remove that folder, then re-run qaren doctor"), "{fix}");
            if stays == "unproven" {
                assert!(detail.contains("PNPM_PROCESS_GROUP_UNSUPPORTED"), "{detail}");
                assert!(fix.starts_with("qaren check tests the app's own pnpm"), "{fix}");
            }
        } else {
            assert_eq!(row["status"], "pass", "{row}");
            assert!(!folder.exists());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn exec_probe_leaves_dependency_installation_to_the_deps_stage() {
    let root = common::temp_repo();
    let bin = root.join("bin");
    std::fs::create_dir(&bin).unwrap();
    let pnpm = bin.join("pnpm");
    // Like pnpm 11+, `exec` first installs missing dependencies unless verifyDepsBeforeRun is false.
    std::fs::write(
        &pnpm,
        "#!/bin/sh\n[ \"${pnpm_config_verify_deps_before_run:-install}\" = false ] || /bin/mkdir node_modules || exit 1\nshift; shift; exec \"$@\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&pnpm, std::fs::Permissions::from_mode(0o755)).unwrap();
    let output = RealRunner::new().run(&group_probe_spec(&root).env("PATH", bin.to_str().unwrap()));
    assert!(output.ok(), "{output:?}");
    assert_eq!(output.stdout, GROUP_OK);
    assert!(!root.join("node_modules").exists());
    std::fs::remove_dir_all(root).unwrap();
}

// Source: pnpm must not rewrite the lockfile while a build runs. This is the one `pnpm exec` that no
// `qaren check` flow reaches, and its niced form reaches pnpm through another program.
#[test]
fn android_prepare_build_leaves_dependency_installation_to_the_deps_stage() {
    for niced in [false, true] {
        let root = common::temp_repo();
        let bin = root.join("bin");
        std::fs::create_dir(&bin).unwrap();
        let pnpm = bin.join("pnpm");
        std::fs::write(
            &pnpm,
            "#!/bin/sh\n[ \"${pnpm_config_verify_deps_before_run:-install}\" = false ] || /bin/mkdir node_modules\n",
        )
        .unwrap();
        std::fs::set_permissions(&pnpm, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let spec = build_spec(&root, "emulator-5554", 5037, 8081, 30, niced, None);
        let output = RealRunner::new().run(&spec.env("PATH", &path));
        assert!(output.ok(), "{output:?}");
        assert!(!root.join("node_modules").exists(), "niced: {niced}");
        std::fs::remove_dir_all(root).unwrap();
    }
}

// Intent: Gradle and an explicit Xcode workspace are no pnpm commands, but their build scripts
// can start pnpm, which must not install again either.
#[test]
fn direct_native_builds_leave_dependency_installation_to_the_deps_stage() {
    let root = common::temp_repo();
    let bin = root.join("bin");
    std::fs::create_dir_all(root.join("android")).unwrap();
    std::fs::create_dir(&bin).unwrap();
    let program = |path: &std::path::Path, body: &str| {
        std::fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    let installed = root.join("installed-again");
    program(
        &bin.join("pnpm"),
        &format!("echo started\n[ \"${{pnpm_config_verify_deps_before_run:-install}}\" = false ] || : > '{}'", installed.display()),
    );
    program(&bin.join("xcrun"), "exec pnpm exec true");
    program(&root.join("android/gradlew"), "exec pnpm exec true");
    let workspace = qaren::scenario::IosWorkspaceBuild {
        workspace: "ios/App.xcworkspace".into(),
        scheme: "App".into(),
    };
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    for spec in [
        qaren::adapters::android::gradle_assemble_spec(&root, "arm64-v8a", 30, None),
        qaren::adapters::ios::build_spec(&root, &root.join("out"), 30, Some(&workspace), None, false),
    ] {
        let output = RealRunner::new().run(&spec.clone().env("PATH", &path));
        assert_eq!((output.exit_code, output.stdout.as_str()), (Some(0), "started\n"), "{output:?}");
        assert!(!installed.exists(), "{}", spec.label);
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn exec_probe_accepts_preserved_groups_and_refuses_bootstrap_group_changes() {
    // Newer pnpm releases move the command only without a terminal and must pass; a shim that always moves it must not.
    for body in [
        "shift; exec \"$@\"",
        "shift; { : < /dev/tty; } 2>/dev/null || set -m; \"$@\" & wait $!",
        // pnpm 8.15.9 prints this on stdout, also with --silent, when .npmrc names an unset variable.
        "echo ' WARN  Issue while reading \"/app/.npmrc\". Failed to replace env in config: ${TOKEN}'; shift; exec \"$@\"",
        "shift; set -m; : moved; \"$@\" & child=$!; wait \"$child\"",
        "echo qaren-pnpm-group-ok; exit 1",
    ] {
        let refused = body.contains(": moved") || body.ends_with("exit 1");
        let root = common::temp_repo();
        let bin = root.join("bin with spaces");
        std::fs::create_dir(&bin).unwrap();
        let launcher = bin.join("pnpm");
        std::fs::write(
            &launcher,
            format!(
                "#!/bin/bash\nif [ \"$1\" = --silent ]; then shift; else printf 'Already up to date\\nDone in 25ms using pnpm v11.5.2\\n'; fi\n{body}\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::create_dir(root.join("home")).unwrap();
        let spec = group_probe_spec(&root).env("PATH", bin.to_str().unwrap());
        let output = RealRunner::new().run(&spec);
        assert_eq!(output.ok(), !refused, "{body}: {output:?}");
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert("PATH".into(), bin.display().to_string());
        for hint in [
            "xcodebuild",
            "simctl list runtimes",
            "node --version",
            "pnpm --version",
            "corepack --version",
            "pod --version",
            "df -Pk",
        ] {
            runner.expect_run(hint, CmdOutput::failed(1, "unavailable"));
            if hint == "xcodebuild" && cfg!(target_os = "macos") {
                runner.expect_run("xcrun swift --version", CmdOutput::failed(1, "unavailable"));
            }
        }
        runner.expect_run("QAREN_PNPM_LAUNCH_GROUP", output);
        runner.expect_run(
            "--git-common-dir",
            CmdOutput::failed(128, "not a git checkout"),
        );
        runner.expect_run("ps -axww", CmdOutput::failed(1, "unavailable"));
        if cfg!(target_os = "macos") {
            for hint in ["simctl list devices", "vm_stat", "sysctl", "top"] {
                runner.expect_run(hint, CmdOutput::failed(1, "unavailable"));
            }
        } else {
            for hint in [
                "/proc/meminfo",
                "/proc/loadavg /proc/stat",
                "/proc/stat",
                "java -version",
                "lsof -v",
            ] {
                runner.expect_run(hint, CmdOutput::failed(1, "unavailable"));
            }
        }
        runner.expect_run("watch-list", CmdOutput::failed(1, "unavailable"));
        let report = doctor(
            &mut runner,
            &root,
            &root.join("home"),
            &root,
            None,
            root.join("runtime"),
            None,
        );
        let row = report
            .checks
            .iter()
            .find(|row| row.id == "pnpm-source")
            .unwrap();
        assert!(row.detail.contains(launcher.to_str().unwrap()));
        if refused {
            assert_eq!(row.status, Status::Warn, "{body}");
            assert!(row.detail.contains("PNPM_PROCESS_GROUP_UNSUPPORTED"));
            assert!(row
                .fix
                .as_ref()
                .unwrap()
                .contains("installed pnpm executable first"));
        } else {
            assert_eq!(row.status, Status::Pass, "{body}");
            assert!(row.fix.is_none());
        }
        let json: serde_json::Value = serde_json::from_str(&report.to_json()).unwrap();
        let json_row = json["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == "pnpm-source")
            .unwrap();
        assert_eq!(
            json_row["status"],
            if refused {
                "warn"
            } else {
                "pass"
            }
        );
        assert_eq!(runner.remaining(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn source_reports_first_executable_path_entry_and_its_resolved_target() {
    let root = common::temp_repo();
    let bin = root.join("bin");
    let target = root.join("corepack/dist/pnpm.js");
    std::fs::create_dir(&bin).unwrap();
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, "#!/usr/bin/env node\n").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
    symlink(&target, bin.join("pnpm")).unwrap();
    let mut runner = MockRunner::new();
    runner
        .environment
        .insert("PATH".into(), format!("{}:/usr/bin", bin.display()));
    assert_eq!(source(&runner), Some((bin.join("pnpm"), target)));
    std::fs::remove_dir_all(root).unwrap();
}

fn timed_out() -> CmdOutput {
    CmdOutput {
        timed_out: true,
        duration_ms: 30_000,
        ..Default::default()
    }
}

// Each scripted probe call advances the clock 30 s; pauses advance it by their length.
fn prove(outputs: Vec<CmdOutput>, budget_seconds: u64) -> (MockRunner, GroupProof) {
    let mut runner = MockRunner::new();
    runner.advance_on = Some(("QAREN_PNPM_LAUNCH_GROUP".into(), 30_000));
    for output in outputs {
        runner.expect_run("QAREN_PNPM_LAUNCH_GROUP", output);
    }
    let proof = prove_group(
        &mut runner,
        &group_probe_spec(std::path::Path::new("/app")),
        PROBE_ATTEMPTS,
        budget_seconds,
    );
    (runner, proof)
}

fn bounds(runner: &MockRunner) -> Vec<u64> {
    runner.calls.iter().map(|c| c.timeout_seconds).collect()
}

#[test]
fn proved_first_try_runs_once() {
    let (runner, proof) = prove(vec![CmdOutput::success(GROUP_OK)], 900);
    assert_eq!(proof.outcome, GroupOutcome::Proved);
    assert_eq!(proof.attempts.len(), 1);
    assert_eq!(bounds(&runner), [30]);
}

#[test]
fn wrong_group_is_unproven_without_retry() {
    for output in [
        CmdOutput::failed(1, ""),
        CmdOutput::success("qaren-pnpm-group-ok\nmore\n"),
        CmdOutput::success("not qaren-pnpm-group-ok\n"),
        CmdOutput::success(""),
    ] {
        let (runner, proof) = prove(vec![output], 900);
        assert_eq!(proof.outcome, GroupOutcome::Unproven);
        assert_eq!(proof.attempts.len(), 1);
        assert_eq!(runner.remaining(), 0);
    }
}

// Without a terminal to give, a failed probe says nothing about pnpm.
#[test]
fn a_computer_without_a_free_terminal_is_not_blamed_on_pnpm() {
    let mut runner = MockRunner::new();
    runner.no_terminal =
        Some("cannot give the command a private terminal (No space left on device)".into());
    runner.expect_run("QAREN_PNPM_LAUNCH_GROUP", CmdOutput::failed(1, ""));
    let spec = group_probe_spec(std::path::Path::new("/app"));
    let proof = prove_group(&mut runner, &spec, PROBE_ATTEMPTS, 900);
    assert_eq!(
        proof.outcome,
        GroupOutcome::NoTerminal(runner.no_terminal.clone().unwrap())
    );
    assert_eq!(proof.attempts.len(), 1);
}

#[test]
fn probe_timeout_once_then_proved_doubles_the_bound() {
    let (runner, proof) = prove(vec![timed_out(), CmdOutput::success(GROUP_OK)], 900);
    assert_eq!(proof.outcome, GroupOutcome::Proved);
    assert_eq!(proof.attempts.len(), 2);
    assert_eq!(bounds(&runner), [30, 60]);
    assert_eq!(proof.elapsed_ms, 61_000);
    assert_eq!(runner.remaining(), 0);
}

#[test]
fn probe_timing_out_every_attempt_stops_at_the_cap() {
    let (runner, proof) = prove(vec![timed_out(), timed_out(), timed_out()], 900);
    assert_eq!(proof.outcome, GroupOutcome::TimedOut);
    assert_eq!(proof.attempts.len(), 3);
    assert_eq!(bounds(&runner), [30, 60, 120]);
    assert_eq!(proof.elapsed_ms, 93_000);
    assert_eq!(runner.remaining(), 0);
}

#[test]
fn probe_clips_the_second_bound_to_the_remaining_budget() {
    let (runner, proof) = prove(vec![timed_out(), timed_out()], 60);
    assert_eq!(proof.outcome, GroupOutcome::TimedOut);
    assert_eq!(bounds(&runner), [30, 29]);
    assert_eq!(proof.elapsed_ms, 61_000);
}

#[test]
fn probe_admits_no_retry_under_one_second() {
    let (runner, proof) = prove(vec![timed_out(), timed_out()], 61);
    assert_eq!(bounds(&runner), [30, 30]);
    assert_eq!(proof.elapsed_ms, 61_000);
    let (runner, proof) = prove(vec![timed_out(), timed_out(), timed_out()], 64);
    assert_eq!(bounds(&runner), [30, 33, 1]);
    assert_eq!(proof.elapsed_ms, 93_000);
}

#[test]
fn probe_timeout_then_finished_failure_is_unproven() {
    let (runner, proof) = prove(vec![timed_out(), CmdOutput::failed(1, "")], 900);
    assert_eq!(proof.outcome, GroupOutcome::Unproven);
    assert_eq!(proof.attempts.len(), 2);
    assert_eq!(runner.remaining(), 0);
}

#[test]
fn probe_stops_on_cancellation_between_attempts() {
    let mut runner = MockRunner::new();
    runner.advance_on = Some(("QAREN_PNPM_LAUNCH_GROUP".into(), 30_000));
    runner.cancel_after = Some(("QAREN_PNPM_LAUNCH_GROUP".into(), "interrupted".into()));
    runner.expect_run("QAREN_PNPM_LAUNCH_GROUP", timed_out());
    let proof = prove_group(
        &mut runner,
        &group_probe_spec(std::path::Path::new("/app")),
        PROBE_ATTEMPTS,
        900,
    );
    assert_eq!(proof.outcome, GroupOutcome::TimedOut);
    assert_eq!(proof.attempts.len(), 1);
    assert_eq!(proof.elapsed_ms, 30_000);
}

// As pnpm 11.27.1 and later and 12.6.0 and later: without a controlling terminal the command gets a group of its own,
// and pnpm waits for it after a TERM.
const MOVING_PNPM: &str = r#"#!/bin/bash
while [ "${1#-}" != "$1" ]; do shift; done
shift
{ : < /dev/tty; } 2>/dev/null || set -m
trap : TERM
"$@" & child=$!
while :; do wait $child; code=$?; kill -0 $child 2>/dev/null || exit $code; done
"#;

// Stands in for expo: writes its group and pid, counts, and ignores TERM and HUP. On `ask` it fills the private
// terminal, then answers with the group of a pnpm command it starts itself. It ends by itself when the test removes
// `alive`, or after about 60 s, so no test signals a pid from a file. In bash, because dash as this script's shell would
// itself drop the scoped registry that it reports.
const SERVER: &str = r#"#!/bin/bash
trap '' TERM HUP
/usr/bin/env | grep '^npm_config_@acme:registry=' > registry
echo "$(/bin/ps -o pgid= -p $$) $$" > who.new; /bin/mv who.new who
i=0
while [ -e alive ] && [ $i -lt 600 ]; do
  i=$((i+1)); echo $i > beat.new; /bin/mv beat.new beat; /bin/sleep 0.1
  if [ -e ask ]; then
    /bin/rm ask; head -c 300000 /dev/zero > /dev/tty
    pnpm exec /bin/sh -c '/bin/ps -o pgid= -p $$' > nested.new; /bin/mv nested.new nested
  fi
done
"#;

struct Served(common::TempRepo);

impl Served {
    fn new() -> Self {
        let root = common::temp_repo();
        std::fs::create_dir(root.join("bin")).unwrap();
        for (name, text) in [("pnpm", MOVING_PNPM), ("expo", SERVER)] {
            let file = root.join("bin").join(name);
            // The metro-bind job runs these tests again with real pnpm releases that move a command.
            if let Some(real) = std::env::var_os("QAREN_TEST_PNPM").filter(|_| name == "pnpm") {
                println!("pnpm under test: {}", std::path::Path::new(&real).display());
                symlink(real, &file).unwrap();
                continue;
            }
            // Copied by another process: a sibling test's spawn may still hold a file this process wrote.
            let text_file = root.join(name);
            std::fs::write(&text_file, text).unwrap();
            let copied = Command::new("/usr/bin/install")
                .args(["-m", "755"])
                .args([&text_file, &file])
                .status();
            assert!(copied.unwrap().success());
        }
        // Real pnpm before 12 runs no command in a folder without a package.
        std::fs::write(root.join("package.json"), r#"{"private":true}"#).unwrap();
        std::fs::write(root.join("alive"), "").unwrap();
        Self(root)
    }

    fn on_path(&self, spec: CmdSpec) -> CmdSpec {
        spec.env("PATH", &path_with(&self.0))
    }

    fn numbers(&self, name: &str) -> Vec<i32> {
        numbers(&self.0, name)
    }

    // The server counted further within `wait`; a stopped or stuck one does not.
    fn progresses(&self, wait: u64) -> bool {
        let before = self.numbers("beat");
        let until = Instant::now() + Duration::from_millis(wait);
        while Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
            if self.numbers("beat") != before {
                return true;
            }
        }
        false
    }
}

impl Drop for Served {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.join("alive"));
    }
}

fn numbers(root: &std::path::Path, name: &str) -> Vec<i32> {
    for _ in 0..200 {
        if let Ok(text) = std::fs::read_to_string(root.join(name)) {
            return text
                .split_whitespace()
                .map(|n| n.parse().unwrap())
                .collect();
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("{name} was never written");
}

fn path_with(root: &std::path::Path) -> String {
    format!(
        "{}:{}",
        root.join("bin").display(),
        std::env::var("PATH").unwrap()
    )
}

fn real_runner() -> RealRunner {
    RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into())
}

fn metro(root: &std::path::Path) -> CmdSpec {
    start_spec(root, 8099, Listen::Loopback, false, &[], None)
}

// Node's main thread can be gone a moment before the whole process is.
fn reaped(runner: &mut RealRunner, pid: i32) -> bool {
    within_3s(|| runner.try_reap(pid))
}

const RUN_ID: &str = "pnpm-launch";

fn record_metro(runner: &mut RealRunner, root: &std::path::Path, spawned: Spawned) {
    let mut record = common::base_record(
        root,
        &common::ios_scenario_yaml(8099),
        RUN_ID,
        Phase::Walking,
    );
    record.resources.metro = Some(MetroResource {
        port: 8099,
        endpoint: "http://127.0.0.1:8099".into(),
        identity: capture_pid_identity(runner, spawned.pid),
        spawned,
        log: root.join("log"),
    });
    record.save(&root.join("runs")).unwrap();
}

// The stop of `qaren cleanup`: TERM, then KILL, to a group whose recorded leader it proves.
fn cleaned(app: &Served) -> String {
    let receipt = cleanup(&mut real_runner(), &app.0.join("runs"), RUN_ID);
    receipt.cleanup["metro"].clone()
}

// The ask for newer pnpm without a terminal: QaReN must own and end what a newer pnpm starts, also when QaReN has no terminal.
// The bug of a launcher in dash: a scoped registry that the user gives through the environment never reached pnpm.
// The bug of a launcher in bash: the user's TMOUT also limited how long the launcher lets a captured command run.
#[test]
fn every_launch_keeps_the_pnpm_command_in_the_group_qaren_records_and_ends() {
    let from_user = |spec: CmdSpec| {
        spec.env("npm_config_@acme:registry", "https://registry.example/")
            .env("TMOUT", "1")
    };
    let other = Served::new();
    let mut unrelated = Command::new(other.0.join("bin/expo"))
        .current_dir(&other.0)
        .spawn()
        .unwrap();
    for route in ["metro", "android", "gate", "captured", "private"] {
        let app = Served::new();
        let root: &std::path::Path = &app.0;
        let log = root.join("log");
        let mut runner = real_runner();
        let group = match route {
            "metro" | "android" => {
                let spec = if route == "metro" {
                    metro(root)
                } else {
                    build_spec(root, "emulator-5554", 5037, 8099, 60, true, None)
                };
                let spec = from_user(app.on_path(spec)).held();
                let spawned = runner.spawn_group(&spec, &log).unwrap();
                runner.start_held(spawned.pid).unwrap();
                assert_eq!(app.numbers("who")[0], spawned.pgid, "{route}");
                assert!(app.progresses(5000), "{route}");
                if route == "metro" {
                    record_metro(&mut runner, &app.0, spawned.clone());
                    // The runner is still the parent, as in a check that ends its own Metro.
                    let receipt = cleanup(&mut runner, &root.join("runs"), RUN_ID);
                    assert_eq!(receipt.cleanup["metro"], "removed");
                } else {
                    // The runner has not waited for its child, so the number is still that child's.
                    let killed = Command::new("/bin/kill")
                        .args(["-KILL", "--", &format!("-{}", spawned.pgid)])
                        .status();
                    assert!(killed.unwrap().success());
                    assert!(none_live(spawned.pgid), "{route}");
                    assert!(reaped(&mut runner, spawned.pid));
                }
                spawned.pgid
            }
            // The gate of every native build, with a build script that calls pnpm.
            "gate" => {
                let build =
                    CmdSpec::new("native-compile", "/bin/bash", &["-c", "pnpm exec expo"], 60);
                let gate = gated_build(&build.cwd(root), true);
                let gate = from_user(app.on_path(gate));
                let mut child = runner.spawn_piped(&gate, &log).unwrap();
                child.stdin.write_all(b"start\n").unwrap();
                drop(child.stdin);
                assert_eq!(app.numbers("who")[0], child.pid, "{route}");
                assert!(app.progresses(5000), "{route}");
                child.handle.kill_group();
                child.pid
            }
            _ => {
                let spec = CmdSpec::new("pnpm-install", "pnpm", &["exec", "expo"], 5).cwd(root);
                let spec = from_user(app.on_path(spec));
                // The private one is how the native fingerprint asks Expo.
                assert!(if route == "captured" {
                    runner.run(&spec).timed_out
                } else {
                    runner.run_private(&spec, b"").timed_out()
                });
                assert!(app.numbers("beat")[0] > 1, "{route}: the server never ran");
                app.numbers("who")[0]
            }
        };
        assert!(none_live(group), "{route}: {:?}", live(group));
        assert!(!app.progresses(600), "{route}");
        assert_eq!(
            std::fs::read_to_string(root.join("registry")).unwrap(),
            "npm_config_@acme:registry=https://registry.example/\n",
            "{route}"
        );
        assert_eq!(runner.left_running(), None, "{route}");
        assert!(
            other.progresses(5000),
            "{route}: a process QaReN did not start was stopped"
        );
    }
    drop(other);
    unrelated.wait().unwrap();
}

// The bug of a launcher in bash: its warning about an LC_ALL that this computer lacks counted as an error of pnpm, so
// the dependency cache switched itself off.
#[test]
fn a_captured_pnpm_command_reports_no_error_but_its_own() {
    let mut spec = CmdSpec::new("captured", "pnpm", &["/no/such/file"], 5);
    // Launched as pnpm is, but not a shell script, which could print the same warning itself.
    spec.program = "/bin/cat".into();
    let output = real_runner().run(&spec.env("LC_ALL", "xx_YY.UTF-8"));
    assert_eq!(output.exit_code, Some(1));
    assert_eq!(output.stderr.lines().count(), 1, "{}", output.stderr);
    assert!(output.stderr.contains("cat: /no/such/file: "));
}

// Only a pnpm launch changes: another program stays in QaReN's own session, whatever its arguments say.
#[test]
fn a_command_that_only_mentions_pnpm_gets_no_private_terminal() {
    let app = Served::new();
    let spec = CmdSpec::new(
        "tool",
        "/bin/sh",
        &["-c", "read held", "pnpm", "exec", "expo"],
        5,
    )
    .cwd(&app.0);
    let mut child = real_runner()
        .spawn_piped(&spec, &app.0.join("log"))
        .unwrap();
    let [session, own] = [child.pid, 0].map(|pid| session_of(pid).unwrap());
    drop(child.stdin);
    assert!(within_3s(|| child.handle.try_wait().unwrap().is_some()));
    assert_eq!(session, own);
}

// A held Metro outlives QaReN. It must stay in its recorded group with every pnpm command it starts, may print on its
// terminal as much as it likes, and `qaren cleanup` must end it.
#[test]
fn metro_stays_in_its_group_after_the_qaren_that_started_it_has_exited() {
    let app = Served::new();
    let caller = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "caller_that_starts_metro_and_exits"])
        .env("QAREN_TEST_APP", app.0.as_os_str())
        .status()
        .unwrap();
    assert!(caller.success());
    let recorded = app.numbers("recorded")[0];
    assert_eq!(app.numbers("who")[0], recorded);
    std::fs::write(app.0.join("ask"), "").unwrap();
    assert_eq!(app.numbers("nested")[0], recorded);
    assert!(app.progresses(5000));
    assert_eq!(cleaned(&app), "removed");
    assert!(none_live(recorded), "{:?}", live(recorded));
}

#[test]
#[ignore = "the caller half of metro_stays_in_its_group_after_the_qaren_that_started_it_has_exited"]
fn caller_that_starts_metro_and_exits() {
    let root = std::path::PathBuf::from(std::env::var_os("QAREN_TEST_APP").unwrap());
    let mut runner = real_runner();
    let spec = metro(&root).env("PATH", &path_with(&root)).held();
    let spawned = runner.spawn_group(&spec, &root.join("log")).unwrap();
    record_metro(&mut runner, &root, spawned.clone());
    runner.start_held(spawned.pid).unwrap();
    std::fs::write(root.join("recorded"), spawned.pgid.to_string()).unwrap();
}

// The ask: a qaren killed with SIGKILL leaves no install running, and no Metro that its run record does not name. The
// server ignores HUP, as an install script can, so the hangup of the private terminal alone does not end it.
#[test]
fn a_killed_qaren_leaves_no_install_and_no_metro_it_did_not_record() {
    for (route, group_in) in [("install", "who"), ("metro", "spawned")] {
        let app = Served::new();
        let mut caller = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "caller_that_is_killed"])
            .env("QAREN_TEST_APP", app.0.as_os_str())
            .env("QAREN_TEST_ROUTE", route)
            .spawn()
            .unwrap();
        let group = app.numbers(group_in)[0];
        let running = live(group);
        caller.kill().unwrap();
        caller.wait().unwrap();
        assert!(!running.is_empty(), "{route}: nothing ran at the kill");
        assert!(none_live(group), "{route}: {:?}", live(group));
        assert_eq!(app.0.join("who").exists(), route == "install");
    }
}

#[test]
#[ignore = "the caller half of a_killed_qaren_leaves_no_install_and_no_metro_it_did_not_record"]
fn caller_that_is_killed() {
    let root = std::path::PathBuf::from(std::env::var_os("QAREN_TEST_APP").unwrap());
    let mut runner = real_runner();
    if std::env::var("QAREN_TEST_ROUTE").unwrap() == "install" {
        let spec = CmdSpec::new("pnpm-install", "pnpm", &["exec", "expo"], 60).cwd(&root);
        runner.run(&spec.env("PATH", &path_with(&root)));
        panic!("the install ended before the kill");
    }
    let spec = metro(&root).env("PATH", &path_with(&root)).held();
    let spawned = runner.spawn_group(&spec, &root.join("log")).unwrap();
    std::fs::write(root.join("spawned.new"), spawned.pgid.to_string()).unwrap();
    std::fs::rename(root.join("spawned.new"), root.join("spawned")).unwrap();
    std::thread::sleep(Duration::from_secs(60));
}

// The same promise for the install of a run or a prewarm, which waits at a gate until its group is recorded: pnpm then
// runs in that recorded group, and a killed qaren leaves nothing of it. The launcher that ends the group runs inside
// the gate and must still see qaren's end of its input close.
#[test]
fn a_killed_qaren_leaves_no_install_that_waited_for_its_group_to_be_recorded() {
    let app = Served::new();
    let mut caller = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "caller_whose_recorded_install_is_killed"])
        .env("QAREN_TEST_APP", app.0.as_os_str())
        .spawn()
        .unwrap();
    let group = app.numbers("who")[0];
    let running = live(group);
    caller.kill().unwrap();
    caller.wait().unwrap();
    assert!(!running.is_empty(), "nothing ran at the kill");
    assert_eq!(app.numbers("recorded")[0], group);
    assert!(none_live(group), "{:?}", live(group));
}

#[test]
#[ignore = "the caller half of a_killed_qaren_leaves_no_install_that_waited_for_its_group_to_be_recorded"]
fn caller_whose_recorded_install_is_killed() {
    let root = std::path::PathBuf::from(std::env::var_os("QAREN_TEST_APP").unwrap());
    let spec = CmdSpec::new("pnpm-install", "pnpm", &["exec", "expo"], 60).cwd(&root);
    real_runner().run_gated(&spec.env("PATH", &path_with(&root)), &mut |pid, _| {
        std::fs::write(root.join("recorded"), pid.to_string()).unwrap();
        true
    });
    panic!("the install ended before the kill");
}

// Nobody types on the private terminal, and what is printed there is read at once and kept nowhere.
#[test]
fn a_command_that_uses_the_private_terminal_neither_hangs_nor_leaves_what_it_prints() {
    let app = Served::new();
    let script = "read answer < /dev/tty; echo \"read $?\"; echo tty-only > /dev/tty; head -c 300000 /dev/zero > /dev/tty; echo \"wrote $?\"; echo err >&2";
    let spec = |seconds| {
        app.on_path(
            CmdSpec::new(
                "pnpm-install",
                "pnpm",
                &["exec", "/bin/sh", "-c", script],
                seconds,
            )
            .cwd(&app.0),
        )
    };
    let output = real_runner().run(&spec(10));
    // pnpm 11 may first say that the folder is up to date.
    assert!(output.stdout.ends_with("read 1\nwrote 0\n"), "{output:?}");
    assert!(
        output.stderr.contains("err") && !format!("{output:?}").contains("tty-only"),
        "{output:?}"
    );
    let (mut runner, log) = (real_runner(), app.0.join("log"));
    let spawned = runner.spawn_group(&spec(10), &log).unwrap();
    let kept = |text: &str| std::fs::read_to_string(&log).unwrap().contains(text);
    let until = Instant::now() + Duration::from_secs(10);
    while !(kept("wrote 0") && kept("err")) {
        assert!(
            Instant::now() < until,
            "{}",
            std::fs::read_to_string(&log).unwrap()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(kept("read 1") && !kept("tty-only"));
    assert!(none_live(spawned.pgid) && reaped(&mut runner, spawned.pid));
    // With registry credentials nothing the command prints is kept, on the terminal or elsewhere.
    let withheld = app.0.join("withheld");
    let spawned = runner
        .spawn_group(
            &spec(10).registry_auth_env(&["NPM_TOKEN".into()]),
            &withheld,
        )
        .unwrap();
    // Its log never says when it is done. `none_live` allows only for a teardown, so its 3 s must start at the command's
    // exit, not at the start and not when the group is empty.
    let until = Instant::now() + Duration::from_secs(10);
    while !runner.child_exited(spawned.pid) {
        assert!(Instant::now() < until, "the command did not end");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(none_live(spawned.pgid) && reaped(&mut runner, spawned.pid));
    runner.flush_logs().unwrap();
    let text = std::fs::read_to_string(&withheld).unwrap();
    assert!(text.contains("[private output withheld]"), "{text}");
    assert!(
        !["tty-only", "read 1", "wrote 0", "err"]
            .iter()
            .any(|kept| text.contains(kept)),
        "{text}"
    );
    // macOS keeps a killed process that is printing to a terminal until its other end is read or closed. The stop
    // then waits 5 s in vain and leaves it.
    let script = "exec cat /dev/zero > /dev/tty";
    let spec = CmdSpec::new(
        "pnpm-install",
        "pnpm",
        &["exec", "/bin/sh", "-c", script],
        4,
    );
    let output = real_runner().run(&app.on_path(spec.cwd(&app.0)));
    assert!(output.timed_out && output.duration_ms < 8000, "{output:?}");
}

// An app's install script can leave a process behind and still succeed. QaReN ends it when it is in the group QaReN
// owns; one in another group it names and does not signal.
#[test]
fn what_a_finished_command_leaves_running_is_ended_or_named() {
    for moved in [false, true] {
        let app = Served::new();
        let script = format!(
            "{} expo & while [ ! -e who ]; do /bin/sleep 0.05; done; exit 0",
            if moved { "set -m;" } else { "" }
        );
        let spec = CmdSpec::new(
            "pnpm-install",
            "pnpm",
            &["exec", "/bin/bash", "-c", &script],
            20,
        );
        let mut runner = real_runner();
        let output = runner.run(&app.on_path(spec.cwd(&app.0)));
        assert!(output.ok(), "{output:?}");
        let [group, pid] = app.numbers("who")[..] else {
            panic!()
        };
        if !moved {
            assert!(none_live(group), "{:?}", live(group));
            assert_eq!(runner.left_running(), None);
            continue;
        }
        assert!(app.progresses(5000));
        let left = runner.left_running().unwrap();
        assert!(left.starts_with("unresolved: "), "{left}");
        assert!(
            left.contains(&format!("{pid} (from pnpm-install)")),
            "{left}"
        );
        assert!(left.contains("not signalled"), "{left}");
        assert!(app.progresses(5000));
        std::fs::remove_file(app.0.join("alive")).unwrap();
        assert!(none_live(group));
    }
}

// What QaReN says about a worker that a finished command left in a group of its own, while a limit of this computer is
// used up: the worker's pid and the answer.
fn told_under_a_limit(limit: &str) -> (i32, String) {
    let app = Served::new();
    let caller = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "caller_whose_limit_is_used_up"])
        .env("QAREN_TEST_APP", app.0.as_os_str())
        .env("QAREN_TEST_LIMIT", limit)
        .status()
        .unwrap();
    assert!(caller.success());
    assert!(app.progresses(5000));
    let left = std::fs::read_to_string(app.0.join("left")).unwrap();
    (app.numbers("who")[1], left)
}

// The bug: on a busy computer `ps` gave QaReN no list in time, so QaReN did not know what was left. Here `ps` cannot
// even start.
#[test]
fn what_a_command_leaves_is_named_when_no_other_program_can_start() {
    // SAFETY: geteuid only reads.
    if unsafe { libc::geteuid() } == 0 {
        return; // The limit on processes does not bind root.
    }
    let (pid, left) = told_under_a_limit("processes");
    // A look can also meet a short-lived child of the worker, so the number of processes is open.
    assert!(left.starts_with("unresolved: "), "{left}");
    assert!(
        left.contains(&format!("{pid} (from pnpm-install)")),
        "{left}"
    );
}

// The ask: a list that cannot be read is told as unknown with the reason, never as nothing left. Only Linux needs a
// file handle to read it.
#[test]
#[cfg(target_os = "linux")]
fn what_a_command_leaves_is_unknown_when_the_list_cannot_be_read() {
    let (_, left) = told_under_a_limit("files");
    assert!(left.starts_with("unknown: "), "{left}");
    assert!(
        left.ends_with(": pnpm-install (Too many open files (os error 24))"),
        "{left}"
    );
}

#[test]
#[ignore = "the caller half of told_under_a_limit"]
fn caller_whose_limit_is_used_up() {
    let root = std::path::PathBuf::from(std::env::var_os("QAREN_TEST_APP").unwrap());
    let limit = match std::env::var("QAREN_TEST_LIMIT").unwrap().as_str() {
        "processes" => libc::RLIMIT_NPROC,
        _ => libc::RLIMIT_NOFILE,
    };
    // Nothing else ends this shell when the server never writes `who`: a command that is only started has no time limit.
    let script = "set -m; expo & i=0; while [ -e alive ] && [ ! -e who ] && [ $i -lt 400 ]; do \
                  i=$((i+1)); /bin/sleep 0.05; done; exit 0";
    let spec = CmdSpec::new(
        "pnpm-install",
        "pnpm",
        &["exec", "/bin/bash", "-c", script],
        20,
    )
    .cwd(&root);
    let mut runner = real_runner();
    let spawned = runner
        .spawn_group(&spec.env("PATH", &path_with(&root)), &root.join("log"))
        .unwrap();
    numbers(&root, "who");
    // Only the soft limit changes, and the hard one is read again each time: macOS lowers the hard limit on processes to
    // the most one user may have as soon as it is set, and then only root can raise it.
    let set_soft = |soft: libc::rlim_t| {
        let mut now = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: getrlimit writes one rlimit of this process.
        assert_eq!(unsafe { libc::getrlimit(limit, &mut now) }, 0);
        let before = now.rlim_cur;
        now.rlim_cur = soft.min(now.rlim_max);
        // SAFETY: setrlimit reads one rlimit.
        assert_eq!(unsafe { libc::setrlimit(limit, &now) }, 0);
        before
    };
    let before = set_soft(0);
    let other = Command::new("/bin/ps").output();
    let ended = reaped(&mut runner, spawned.pid);
    let left = runner.left_running();
    set_soft(before);
    assert!(other.is_err(), "the limit had no effect");
    assert!(ended);
    std::fs::write(root.join("left"), left.unwrap_or_default()).unwrap();
}

// The bug: Linux shows a process without its group, or as ended, while it removes it, but also while one of its threads
// replaces it. The look for live processes stopped there, and later passed over the living one.
#[test]
fn the_look_for_live_processes_finds_one_that_its_own_thread_replaces() {
    use std::os::unix::process::CommandExt;
    let mut ended = Command::new("/bin/echo").spawn().unwrap();
    ended.wait().unwrap();
    let mut sleep = Command::new("/bin/sleep");
    let mut sleep = sleep.arg("30").process_group(0).spawn().unwrap();
    let (gone, pid) = (ended.id() as i32, sleep.id() as i32);
    let session = session_of(0).unwrap();
    // As ps on Linux prints such rows, each for the process it is about.
    let skipped = live_in(&format!(" {gone} 4294967295 X+\n"), gone);
    let rows = ["4294967295 X+".to_string(), format!("{pid} Zl+")]
        .map(|row| format!(" {gone} 4294967295 X+\n {pid} {row}\n"));
    // It leads its group and is only a member of its session, so each look finds it in another way.
    let found = [pid, session].map(|leader| rows.clone().map(|rows| live_in(&rows, leader)));
    sleep.kill().unwrap();
    sleep.wait().unwrap();
    assert!(skipped.is_empty(), "{skipped:?}");
    assert_eq!(found, [[[pid], [pid]], [[pid], [pid]]]);
}

// The same for a command that QaReN logs and stops itself, such as a Metro on pnpm 12.6.0 whose worker has its own group.
#[test]
fn a_worker_outside_the_group_of_a_stopped_command_is_named() {
    let app = Served::new();
    let script = "set -m; expo & wait";
    let spec = CmdSpec::new("metro", "pnpm", &["exec", "/bin/bash", "-c", script], 20).cwd(&app.0);
    let mut runner = real_runner();
    let spawned = runner
        .spawn_group(&app.on_path(spec), &app.0.join("log"))
        .unwrap();
    let [group, pid] = app.numbers("who")[..] else {
        panic!()
    };
    assert_ne!(group, spawned.pgid);
    record_metro(&mut runner, &app.0, spawned);
    let receipt = cleanup(&mut runner, &app.0.join("runs"), RUN_ID);
    assert_eq!(receipt.cleanup["metro"], "removed");
    let left = runner.left_running().unwrap();
    assert!(left.contains(&format!("{pid} (from metro)")), "{left}");
    assert!(app.progresses(5000));
}

// The log helper reads the private terminal. When it dies, QaReN runs nothing more, as before, and the terminal hangs
// up: the command ends instead of waiting for a reader, and `qaren cleanup` finds nothing left.
#[test]
fn a_command_whose_terminal_reader_dies_ends() {
    let app = Served::new();
    let run = "echo $$ > who; while :; do /bin/sleep 0.1; done";
    let spec = CmdSpec::new("metro", "pnpm", &["exec", "/bin/sh", "-c", run], 20)
        .count_lines() // Puts the log's own name into the helper's arguments.
        .cwd(&app.0);
    let mut runner = real_runner();
    let spawned = runner
        .spawn_group(&app.on_path(spec), &app.0.join("log"))
        .unwrap();
    record_metro(&mut runner, &app.0, spawned.clone());
    app.numbers("who");
    let listed = Command::new("/bin/ps")
        .args(["-A", "-o", "pid=,args="])
        .output()
        .unwrap();
    let readers: Vec<i32> = String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter(|row| {
            row.contains("--internal-redact-log") && row.contains(app.0.to_str().unwrap())
        })
        .map(|row| row.split_whitespace().next().unwrap().parse().unwrap())
        .collect();
    let [reader] = readers[..] else {
        panic!("{readers:?}")
    };
    // SAFETY: the helper is this process's own child, which the runner has not waited for.
    assert_eq!(unsafe { libc::kill(reader, libc::SIGKILL) }, 0);
    assert!(none_live(spawned.pgid), "{:?}", live(spawned.pgid));
    assert!(runner
        .run(&CmdSpec::new("after", "/bin/echo", &[], 5))
        .stderr
        .contains("log redactor failed"));
    assert!(reaped(&mut runner, spawned.pid));
    assert_eq!(cleaned(&app), "absent");
}
