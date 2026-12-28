mod common;

use qaren::candidate::{resolve, resolve_for_app, verify_unchanged_with, CandidateCheck};
use qaren::exec::{CmdOutput, CmdSpec, MockRunner, RealRunner, Runner};
use std::path::Path;

fn git(repo: &Path, args: &[&str]) {
    let output = RealRunner::new().run(&CmdSpec::new("git", "git", args, 20).cwd(repo));
    assert!(output.ok(), "{}", output.summary());
}

fn commit_all(repo: &Path) {
    git(repo, &["add", "."]);
    git(
        repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "baseline",
        ],
    );
}

fn drift_detail(result: Result<(), CandidateCheck>) -> String {
    match result {
        Err(CandidateCheck::Drifted(detail)) => detail,
        other => panic!("expected drift, got {other:?}"),
    }
}

const SHA256_OF_NOTHING: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

#[test]
fn watchman_cookies_do_not_change_candidate_cleanliness_or_fingerprints() {
    for (before, after, edit, expected_error) in [
        ("", "?? .watchman-cookie-host-123-4\0", false, None),
        ("?? .watchman-cookie-host-123-4\0", "", false, None),
        (
            "",
            "?? .watchman-cookie-host-123-4\0 M test-app/App.tsx\0",
            false,
            Some("cleanliness changed"),
        ),
        (
            " M test-app/App.tsx\0",
            " M test-app/App.tsx\0?? test-app/.watchman-cookie-host-123-4\0",
            false,
            None,
        ),
        (
            " M test-app/App.tsx\0",
            " M test-app/App.tsx\0?? test-app/.watchman-cookie-host-123-4\0",
            true,
            Some("contents changed"),
        ),
    ] {
        let repo = common::temp_repo();
        let app_file = repo.join("test-app/App.tsx");
        std::fs::write(&app_file, "before").unwrap();
        let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
        let mut runner = MockRunner::new();
        runner.expect_run("git", CmdOutput::success(&repo.to_string_lossy()));
        runner.expect_run("git", CmdOutput::success("abc"));
        runner.expect_run("git", CmdOutput::success(before));
        let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
        assert_eq!(baseline.git_dirty, before.contains("App.tsx"));
        if !baseline.git_dirty {
            let fingerprint = baseline.worktree_fingerprint.as_ref().unwrap();
            assert_eq!(fingerprint.digest(), SHA256_OF_NOTHING);
        }
        if edit {
            std::fs::write(app_file, "after").unwrap();
        }
        runner.expect_run("git", CmdOutput::success("abc"));
        runner.expect_run("git", CmdOutput::success(after));
        let result = verify_unchanged_with(&mut runner, &baseline, false);
        match expected_error {
            Some(expected) => assert!(
                matches!(&result, Err(CandidateCheck::Drifted(detail)) if detail.contains(expected)),
                "{result:?}"
            ),
            None => assert!(result.is_ok(), "{result:?}"),
        }
        assert_eq!(runner.remaining(), 0);
    }
}

fn check_integration_drift(extra_path: Option<&str>, tracked: bool) -> bool {
    let repo = common::temp_repo();
    let write = |path: &str, contents: &str| {
        let path = repo.join("test-app").join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    };
    if tracked {
        write(extra_path.unwrap(), "original\n");
    }
    git(&repo, &["init", "-q"]);
    commit_all(&repo);
    let scenario = common::scenario_from(
        "schema: qaren/1\nname: drift\nplatform: ios\ncandidate:\n  project_root: test-app\n  app_id: com.rndevagent.testapp\n  revision: HEAD\nbuild:\n  owner: qaren\nios:\n  device_type: iPhone\n  runtime: iOS\n",
    );
    let mut runner = RealRunner::new();
    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    assert!(!baseline.git_dirty);
    write(".qaren/integration/rn-session-adapter.cjs", "integration\n");
    assert!(verify_unchanged_with(&mut runner, &baseline, true).is_ok());
    let integrated_baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    assert_eq!(
        baseline.worktree_fingerprint,
        integrated_baseline.worktree_fingerprint
    );
    write(".qaren/integration/rn-session-metro.cjs", "integration\n");
    if let Some(path) = extra_path {
        write(path, "changed\n");
    }
    let result = verify_unchanged_with(&mut runner, &integrated_baseline, true);
    println!("{extra_path:?} (tracked={tracked}): {result:?}");
    result.is_ok()
}

#[test]
fn integration_saved_actions_and_project_profile_are_tolerated_in_a_real_checkout() {
    let accepted = [
        check_integration_drift(None, false),
        check_integration_drift(Some(".qaren/actions/new-flow.yaml"), false),
        check_integration_drift(Some(".qaren/config.yaml"), false),
        check_integration_drift(Some(".qaren/actions/existing.yaml"), true),
        check_integration_drift(Some(".qaren/actions/new-flow.yml"), false),
        check_integration_drift(Some(".qaren/actions/existing.yml"), true),
        check_integration_drift(Some(".qaren/actions/source.ts"), false),
        check_integration_drift(Some("App.tsx"), true),
        check_integration_drift(Some(".qaren/QA.md"), false),
        check_integration_drift(Some(".qaren/QA.md"), true),
        check_integration_drift(Some(".qaren/playbooks/login.md"), false),
        check_integration_drift(Some(".qaren/playbooks/login.md"), true),
        check_integration_drift(Some(".qaren/playbooks/notes.txt"), false),
    ];
    assert_eq!(
        accepted,
        [true, true, false, true, true, true, false, false, true, true, true, true, false]
    );
}

#[test]
fn phrase_named_files_preserve_native_fingerprints_and_drift_detection() {
    for tracked in [true, false] {
        let repo = common::temp_repo();
        let project = repo.join("test-app");
        std::fs::write(project.join("app.json"), r#"{"expo":{"name":"before"}}"#).unwrap();
        std::fs::create_dir_all(project.join("ios")).unwrap();
        std::fs::write(project.join("ios/Podfile"), "platform :ios, '15.0'\n").unwrap();
        let notes = project.join("private key notes.txt");
        if tracked {
            std::fs::write(&notes, "notes").unwrap();
        }
        git(&repo, &["init", "-q"]);
        commit_all(&repo);
        if !tracked {
            std::fs::write(&notes, "notes").unwrap();
        }
        let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
        let mut runner = RealRunner::new();
        let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
        // Only the host's Xcode availability may leave a real iOS fingerprint incomplete here.
        let complete_but_toolchain = |fp: &qaren::fingerprint::NativeFingerprint| {
            fp.incompleteness
                .iter()
                .all(|reason| reason.starts_with("toolchain identity unavailable"))
        };
        let before = qaren::fingerprint::compute(&mut runner, &repo, &project, "ios").unwrap();
        assert!(
            complete_but_toolchain(&before),
            "{:?}",
            before.incompleteness
        );
        assert!(before.native_dir_in_candidate);
        assert!(before.file_count >= 2);
        assert!(verify_unchanged_with(&mut runner, &baseline, false).is_ok());
        std::fs::write(project.join("app.json"), r#"{"expo":{"name":"after"}}"#).unwrap();
        let after = qaren::fingerprint::compute(&mut runner, &repo, &project, "ios").unwrap();
        assert_ne!(before.value, after.value, "tracked={tracked}");
        assert!(complete_but_toolchain(&after), "{:?}", after.incompleteness);
        let changed = resolve(&mut runner, &scenario, &repo).unwrap();
        assert_ne!(
            baseline.worktree_fingerprint, changed.worktree_fingerprint,
            "tracked={tracked}"
        );
        assert!(verify_unchanged_with(&mut runner, &baseline, false).is_err());
    }
}

// Intent: a run of `check` or `pr` that saves a block for an app below its project root has not changed the checkout it
// tests, as the README says of the selected app's saved state; the app's source files still count.
#[test]
fn saving_a_nested_apps_blocks_is_no_drift_and_changing_its_source_is() {
    let repo = common::temp_repo();
    let app = repo.join("test-app/apps/demo");
    let actions = app.join(".qaren/actions");
    std::fs::create_dir_all(&actions).unwrap();
    std::fs::write(app.join("App.tsx"), "original").unwrap();
    std::fs::write(actions.join("sign-in.yaml"), "committed").unwrap();
    git(&repo, &["init", "-q"]);
    commit_all(&repo);
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    let selected = app.canonicalize().unwrap();
    let mut runner = RealRunner::new();
    let baseline = resolve_for_app(&mut runner, &scenario, &repo, Some(&selected)).unwrap();
    std::fs::write(actions.join("sign-in.yaml"), "repaired").unwrap();
    std::fs::write(actions.join("tasks.yaml"), "new").unwrap();
    assert_eq!(verify_unchanged_with(&mut runner, &baseline, false), Ok(()));
    std::fs::write(app.join("App.tsx"), "changed").unwrap();
    let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
    assert!(detail.contains("test-app/apps/demo/App.tsx"), "{detail}");
    assert!(!detail.contains(".qaren"), "{detail}");
}

struct InstallMutation {
    inner: RealRunner,
    path: std::path::PathBuf,
}

impl Runner for InstallMutation {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> qaren::exec::CmdOutput {
        match spec.label.as_str() {
            "pnpm-fetch" => qaren::exec::CmdOutput::success("fetched"),
            "pnpm-install" => {
                std::fs::write(&self.path, "changed during install").unwrap();
                qaren::exec::CmdOutput::success("installed")
            }
            _ => self.inner.execute(spec, interruptible),
        }
    }
    fn spawn_group_unchecked(
        &mut self,
        _: &CmdSpec,
        _: &Path,
    ) -> std::io::Result<qaren::exec::Spawned> {
        unreachable!()
    }
    fn spawn_piped_unchecked(
        &mut self,
        _: &CmdSpec,
        _: &Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        unreachable!()
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.inner.sleep(d);
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
}

#[test]
fn same_status_dirty_and_untracked_content_changes_during_install_are_rejected() {
    use qaren::commands::prewarm::{prewarm, PrewarmArgs};
    for tracked in [true, false] {
        let repo = common::temp_repo();
        let file = repo.join("test-app/App.tsx");
        let scenario_path = repo.join("scenario.yaml");
        std::fs::write(&scenario_path, common::ios_scenario_yaml(8793)).unwrap();
        if tracked {
            std::fs::write(&file, "original").unwrap();
        }
        git(&repo, &["init", "-q"]);
        commit_all(&repo);
        std::fs::write(&file, "dirty before install").unwrap();
        let status = CmdSpec::new(
            "git-status",
            "git",
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            20,
        )
        .cwd(&repo);
        let before = RealRunner::new().run(&status).stdout;
        let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
        let baseline = resolve(&mut RealRunner::new(), &scenario, &repo).unwrap();
        assert!(verify_unchanged_with(&mut RealRunner::new(), &baseline, false).is_ok());
        let mut runner = InstallMutation {
            inner: RealRunner::new(),
            path: file,
        };
        let locks = common::temp_repo();
        let receipt = prewarm(&mut runner, &PrewarmArgs { scenario_path }, &locks.join("locks"));
        assert_eq!(before, RealRunner::new().run(&status).stdout);
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, qaren::failure::FailureCode::CandidateDrifted);
        assert!(
            failure.detail.contains(r#""test-app/App.tsx""#),
            "{failure:?}"
        );
        assert!(verify_unchanged_with(&mut RealRunner::new(), &baseline, false).is_err());
    }
}

// The lock root lives outside the checkout, as the host lock root does, so a claim never dirties the candidate.
fn committed_prewarm_repo() -> (common::TempRepo, std::path::PathBuf, common::TempRepo) {
    let repo = common::temp_repo();
    let scenario_path = repo.join("scenario.yaml");
    std::fs::write(&scenario_path, common::ios_scenario_yaml(8793)).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["add", "."]);
    git(
        &repo,
        &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline"],
    );
    (repo, scenario_path, common::temp_repo())
}

fn hold_checkout_lock(repo: &Path, lock_root: &Path, identity: qaren::runrecord::PidIdentity, group: Option<i32>) -> std::path::PathBuf {
    hold_checkout_lock_as(repo, lock_root, "other-run", identity, group)
}

fn hold_checkout_lock_as(
    repo: &Path,
    lock_root: &Path,
    run_id: &str,
    identity: qaren::runrecord::PidIdentity,
    group: Option<i32>,
) -> std::path::PathBuf {
    std::fs::create_dir_all(lock_root).unwrap();
    let holder = qaren::buildplan::LockHolder {
        holder: format!("deps-install-{run_id}"),
        run_id: run_id.into(),
        identity: Some(identity),
        at: "2026-08-12T16:01:00Z".into(),
        home: None,
        // A QaReN home with no run record: no cleanup can release this holder.
        qaren_home: Some(repo.join("gone-home")),
        group,
    };
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    assert!(matches!(
        qaren::buildplan::claim_lock(&mut qaren::exec::MockRunner::new(), lock_root, &name, &holder, qaren::buildplan::LockPolicy::Strict),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    lock_root.join(name)
}

// The holder of a prewarm whose process has exited, with the facts a real prewarm claim writes.
fn dead_prewarm_identity() -> qaren::runrecord::PidIdentity {
    let mut exited = std::process::Command::new("true").spawn().unwrap();
    let pid = exited.id() as i32;
    let identity = qaren::runrecord::capture_pid_identity(&mut RealRunner::new(), pid);
    exited.wait().unwrap();
    identity.unwrap_or_else(|| common::identity(pid, "Wed Aug 12 15:59:00 2026"))
}

// Everything except pnpm runs for real, such as ps and git. pnpm fetch and pnpm install each run as a stand-in
// shell through the real start gate, in a process group of their own: the stand-in copies the checkout's install
// lock holder as pnpm would see it when it starts. `leave_child` names the pnpm step whose stand-in leaves a detached
// child behind in its group, as a pnpm that spawned a lingering helper would, and `inventory_fails` names the step
// after whose start the process-group inventory is unreadable.
struct LockWatch {
    inner: RealRunner,
    lock_dir: std::path::PathBuf,
    // Per stand-in, in order: its label, its group and the holder it saw.
    gated: Vec<(String, i32, Option<qaren::buildplan::LockHolder>)>,
    // Whether pnpm fetch's group was already gone when pnpm install's group was recorded.
    fetch_gone_before_install: Option<bool>,
    leave_child: Option<&'static str>,
    inventory_fails: Option<&'static str>,
    out: std::path::PathBuf,
}

impl LockWatch {
    fn new(lock_dir: std::path::PathBuf, out: std::path::PathBuf) -> Self {
        Self {
            inner: RealRunner::new(),
            lock_dir,
            gated: Vec::new(),
            fetch_gone_before_install: None,
            leave_child: None,
            inventory_fails: None,
            out,
        }
    }

    fn group(&self, label: &str) -> Option<i32> {
        self.gated.iter().find(|(l, ..)| l == label).map(|(_, group, _)| *group)
    }

    fn seen(&self, label: &str) -> Option<qaren::buildplan::LockHolder> {
        self.gated.iter().find(|(l, ..)| l == label).and_then(|(.., held)| held.clone())
    }
}

impl Drop for LockWatch {
    fn drop(&mut self) {
        if let Some(pgid) = self.leave_child.and_then(|label| self.group(label)) {
            unsafe { libc::kill(-pgid, libc::SIGKILL) };
        }
    }
}

impl Runner for LockWatch {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> qaren::exec::CmdOutput {
        if spec.label == "ps-groups" && self.inventory_fails.is_some_and(|label| self.group(label).is_some()) {
            return qaren::exec::CmdOutput::failed(1, "ps: operation not permitted");
        }
        self.inner.execute(spec, interruptible)
    }
    fn run_gated(
        &mut self,
        spec: &CmdSpec,
        opened: &mut dyn FnMut(i32, Option<qaren::runrecord::PidIdentity>) -> bool,
    ) -> (qaren::exec::CmdOutput, Option<i32>) {
        if !matches!(spec.label.as_str(), "pnpm-fetch" | "pnpm-install") {
            return self.inner.run_gated(spec, opened);
        }
        let script = if self.leave_child == Some(spec.label.as_str()) {
            "cat \"$1/holder.json\" > \"$2\"; (sleep 30 </dev/null >/dev/null 2>&1 &)"
        } else {
            "cat \"$1/holder.json\" > \"$2\""
        };
        let lock_dir = self.lock_dir.display().to_string();
        let out = self.out.display().to_string();
        let _ = std::fs::remove_file(&self.out);
        let standin = CmdSpec::new(&spec.label, "/bin/sh", &["-c", script, "sh", &lock_dir, &out], 30);
        let fetch = (spec.label == "pnpm-install").then(|| self.group("pnpm-fetch")).flatten();
        let mut group = None;
        let mut fetch_gone = None;
        let result = self.inner.run_gated(&standin, &mut |pid, identity| {
            group = Some(pid);
            fetch_gone = fetch.map(|pgid| unsafe { libc::kill(-pgid, 0) } == -1);
            opened(pid, identity)
        });
        if spec.label == "pnpm-install" {
            self.fetch_gone_before_install = fetch_gone;
        }
        let seen = std::fs::read(&self.out).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        if let Some(group) = group {
            self.gated.push((spec.label.clone(), group, seen));
        }
        result
    }
    fn spawn_group_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<qaren::exec::Spawned> {
        unreachable!()
    }
    fn spawn_piped_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<qaren::exec::PipedChild> {
        unreachable!()
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.inner.sleep(d);
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
}

// Prewarm writes the checkout's node_modules with pnpm, so it refuses before fetching while another live run holds
// that checkout's install lock, and leaves that lock alone.
#[test]
fn prewarm_refuses_before_fetching_while_another_run_holds_the_checkouts_install_lock() {
    use qaren::commands::prewarm::{prewarm, PrewarmArgs};
    let (repo, scenario_path, locks) = committed_prewarm_repo();
    let lock_root = locks.join("locks");
    let alive = qaren::runrecord::capture_pid_identity(&mut RealRunner::new(), std::process::id() as i32).unwrap();
    let lock = hold_checkout_lock(&repo, &lock_root, alive, None);
    let installed = repo.join("installed");
    let mut runner = InstallMutation {
        inner: RealRunner::new(),
        path: installed.clone(),
    };
    let receipt = prewarm(&mut runner, &PrewarmArgs { scenario_path }, &lock_root);
    let failure = receipt.failure.unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", qaren::failure::FailureCode::BuildContended), "{failure:?}");
    assert!(!installed.exists(), "no pnpm install ran");
    assert_eq!(qaren::buildplan::read_holder(&lock).unwrap().run_id, "other-run");
}

// While prewarm's pnpm fetch and pnpm install run, the lock names the prewarm, so an npm run that starts
// then refuses; once prewarm ends the lock is gone. Each pnpm group is written into the lock before that pnpm
// starts, and fetch's group is gone before install's is written, so a later claim can always prove the writer gone.
#[test]
fn prewarm_holds_the_checkouts_install_lock_only_while_pnpm_installs() {
    use qaren::commands::prewarm::{prewarm, PrewarmArgs};
    let (repo, scenario_path, locks) = committed_prewarm_repo();
    let lock_root = locks.join("locks");
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    let mut runner = LockWatch::new(lock_root.join(&name), locks.join("seen-holder.json"));
    let receipt = prewarm(&mut runner, &PrewarmArgs { scenario_path }, &lock_root);
    assert!(receipt.failure.is_none(), "{:?}", receipt.failure);
    let owner = std::process::id() as i32;
    let (fetch, install) = (runner.group("pnpm-fetch").unwrap(), runner.group("pnpm-install").unwrap());
    assert!(fetch != install && fetch != owner && install != owner, "{fetch} {install} {owner}");
    for (label, group) in [("pnpm-fetch", fetch), ("pnpm-install", install)] {
        let holder = runner.seen(label).expect("the lock is held while pnpm runs");
        assert!(holder.run_id.starts_with("prewarm-"), "{}", holder.run_id);
        assert_eq!(holder.identity.as_ref().map(|i| i.pid), Some(owner), "{label}");
        assert_eq!(holder.group, Some(group), "{label}: pnpm's group is in the lock before pnpm starts");
    }
    assert_eq!(runner.fetch_gone_before_install, Some(true));
    assert!(!lock_root.join(&name).exists(), "released once prewarm finished");
    assert!(!receipt.outcomes.contains_key("deps_install_lock"), "{:?}", receipt.outcomes);
}

// A pnpm group still present after pnpm returns, or one whose presence cannot be read, may still write
// node_modules, so prewarm refuses as unproven ownership and keeps the lock naming that group. After pnpm fetch,
// that also means pnpm install never starts.
#[test]
fn prewarm_keeps_the_install_lock_while_pnpms_group_is_not_proven_gone() {
    use qaren::commands::prewarm::{prewarm, PrewarmArgs};
    for (step, case) in [
        ("pnpm-install", "surviving"),
        ("pnpm-install", "unreadable"),
        ("pnpm-fetch", "surviving"),
        ("pnpm-fetch", "unreadable"),
    ] {
        let case = format!("{step} {case}");
        let case = case.as_str();
        let (repo, scenario_path, locks) = committed_prewarm_repo();
        let lock_root = locks.join("locks");
        let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
        let mut runner = LockWatch::new(lock_root.join(&name), locks.join("seen-holder.json"));
        runner.leave_child = case.ends_with("surviving").then_some(step);
        runner.inventory_fails = case.ends_with("unreadable").then_some(step);
        let receipt = prewarm(&mut runner, &PrewarmArgs { scenario_path }, &lock_root);
        let failure = receipt.failure.clone().expect(case);
        assert_eq!(
            (failure.phase.as_str(), failure.code),
            ("deps", qaren::failure::FailureCode::OwnershipUnproven),
            "{case} {failure:?}"
        );
        assert!(failure.detail.to_string().contains("not proven gone"), "{case} {failure:?}");
        let group = runner.group(step).expect(case);
        let held = qaren::buildplan::read_holder(&lock_root.join(&name)).expect("the lock is kept");
        assert!(held.run_id.starts_with("prewarm-"), "{case} {}", held.run_id);
        assert_eq!(held.group, Some(group), "{case}");
        if step == "pnpm-fetch" {
            assert_eq!(runner.group("pnpm-install"), None, "{case}: pnpm install started");
        }
    }
}

// A prewarm that died holding the lock left no run record for cleanup. Its holder names the prewarm's own process
// and, once pnpm fetch was about to start, fetch's group; a prewarm stopped before that names no group, since no
// pnpm may start before its group is written. Once the prewarm's process and any named group are gone, the next
// prewarm releases the lock, says so, and installs.
#[test]
fn a_lock_left_by_a_dead_prewarm_is_released_by_the_next_prewarm() {
    use qaren::commands::prewarm::{prewarm, PrewarmArgs};
    for stopped_before_fetch in [false, true] {
        let (repo, scenario_path, locks) = committed_prewarm_repo();
        let lock_root = locks.join("locks");
        let owner = dead_prewarm_identity();
        let group = (!stopped_before_fetch).then(|| dead_prewarm_identity().pid);
        let lock = hold_checkout_lock_as(&repo, &lock_root, "prewarm-0123456789ab", owner, group);
        let mut runner = LockWatch::new(lock.clone(), locks.join("seen-holder.json"));
        let receipt = prewarm(&mut runner, &PrewarmArgs { scenario_path }, &lock_root);
        assert!(receipt.failure.is_none(), "stopped_before_fetch={stopped_before_fetch} {:?}", receipt.failure);
        let seen = runner.seen("pnpm-install").expect("pnpm install ran under the new claim");
        assert!(seen.run_id.starts_with("prewarm-") && seen.run_id != "prewarm-0123456789ab", "{}", seen.run_id);
        let note = receipt.outcomes.get("deps_install_lock").expect("the release is named");
        assert!(note.contains("prewarm-0123456789ab"), "{note}");
        assert!(!lock.exists());
    }
}

// The dead prewarm's lock stays while the group it named still runs, or while its own process is alive.
#[test]
fn a_lock_left_by_a_prewarm_is_kept_while_its_process_or_group_is_alive() {
    use qaren::commands::prewarm::{prewarm, PrewarmArgs};
    use std::os::unix::process::CommandExt;
    let mut writer = std::process::Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
    let alive = qaren::runrecord::capture_pid_identity(&mut RealRunner::new(), std::process::id() as i32).unwrap();
    for (owner, group, code) in [
        (dead_prewarm_identity(), Some(writer.id() as i32), qaren::failure::FailureCode::OwnershipUnproven),
        (alive, None, qaren::failure::FailureCode::BuildContended),
    ] {
        let (repo, scenario_path, locks) = committed_prewarm_repo();
        let lock_root = locks.join("locks");
        let lock = hold_checkout_lock_as(&repo, &lock_root, "prewarm-0123456789ab", owner, group);
        let mut runner = LockWatch::new(lock.clone(), locks.join("seen-holder.json"));
        let receipt = prewarm(&mut runner, &PrewarmArgs { scenario_path }, &lock_root);
        let failure = receipt.failure.clone().expect("refused");
        assert_eq!((failure.phase.as_str(), failure.code), ("deps", code), "{failure:?}");
        assert!(runner.gated.is_empty(), "no pnpm started");
        assert_eq!(qaren::buildplan::read_holder(&lock).unwrap().run_id, "prewarm-0123456789ab");
    }
    let _ = writer.kill();
    let _ = writer.wait();
}

// Intent: a check of a checkout holding a very large untracked file must not read that file, must say so
// at once, and must still notice when the file, or any ordinary file, changes.
const LARGE_FILE_BYTES: u64 = 10 * 1024 * 1024 * 1024;

fn checkout_with_large_untracked_file(path: &str) -> common::TempRepo {
    use std::os::unix::fs::PermissionsExt;
    let repo = common::temp_repo();
    git(&repo, &["init", "-q"]);
    commit_all(&repo);
    std::fs::create_dir_all(repo.join(path).parent().unwrap()).unwrap();
    let file = std::fs::File::create(repo.join(path)).unwrap();
    file.set_len(LARGE_FILE_BYTES).unwrap();
    file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600))
        .unwrap();
    // Write-only, so any attempt to read its content fails instead of taking minutes.
    file.set_permissions(std::fs::Permissions::from_mode(0o200))
        .unwrap();
    repo
}

#[test]
fn a_very_large_untracked_file_is_compared_without_reading_it() {
    use std::os::unix::fs::FileExt;
    let repo = checkout_with_large_untracked_file("emulator.img");
    let image = repo.join("emulator.img");
    std::fs::write(repo.join("test-app/notes.ts"), "untouched").unwrap();
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    let mut runner = RealRunner::new();
    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    assert!(baseline.git_dirty);
    assert_eq!(verify_unchanged_with(&mut runner, &baseline, false), Ok(()));

    let file = std::fs::File::options().write(true).open(&image).unwrap();
    file.write_all_at(b"guest write", LARGE_FILE_BYTES / 2)
        .unwrap();
    let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
    assert!(
        detail.starts_with(r#"worktree contents changed: "emulator.img" (10.0 GiB) ("#)
            && detail.contains(".gitignore"),
        "a same-size write must be drift naming only the large file, with the advice: {detail}"
    );

    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    let modified = std::fs::metadata(&image).unwrap().modified().unwrap();
    file.set_len(LARGE_FILE_BYTES + 1).unwrap();
    file.set_modified(modified).unwrap();
    let result = verify_unchanged_with(&mut runner, &baseline, false);
    assert!(
        matches!(&result, Err(CandidateCheck::Drifted(_))),
        "a new size must be drift: {result:?}"
    );
}

#[test]
fn an_ordinary_file_beside_a_very_large_one_is_still_compared_by_content() {
    let repo = checkout_with_large_untracked_file("emulator.img");
    let notes = repo.join("test-app/notes.ts");
    std::fs::write(&notes, "before").unwrap();
    let modified = std::fs::metadata(&notes).unwrap().modified().unwrap();
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    let mut runner = RealRunner::new();
    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    std::fs::write(&notes, "edited").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&notes)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
    assert!(
        detail.starts_with(r#"worktree contents changed: "test-app/notes.ts"; "#),
        "{detail}"
    );
    for words in ["emulator.img", ".gitignore"] {
        assert!(
            !detail.contains(words),
            "the large file did not change: {detail}"
        );
    }
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

// An app with two local Expo modules, one in modules/ and one linked there from another folder of the app. Its
// .gitignore is the one Expo writes: only the native folders at the app's root.
fn checkout_with_local_modules() -> common::TempRepo {
    let repo = common::temp_repo();
    let app = repo.join("test-app");
    write(&app.join(".gitignore"), "node_modules/\n/ios\n/android\n");
    for (module, script) in [
        ("modules/meter", "build.gradle"),
        ("native-src/link", "build.gradle.kts"),
    ] {
        let module = app.join(module);
        write(&module.join("expo-module.config.json"), "{}\n");
        write(&module.join("index.ts"), "export {};\n");
        write(&module.join("android").join(script), "// a library\n");
        write(&module.join("android").join(SOURCE_KT), "package expo\n");
    }
    // Each module also brings its own Gradle plugin: one build with only a build script, as in Expo's own packages, and
    // one with only a settings script at its top.
    for file in [
        "modules/meter/meter-gradle-plugin/build.gradle.kts",
        "modules/meter/meter-gradle-plugin/src/main/kotlin/expo/modules/meter/MeterPlugin.kt",
        "native-src/link/link-gradle-plugin/settings.gradle.kts",
        "native-src/link/link-gradle-plugin/plugin/build.gradle.kts",
    ] {
        write(&app.join(file), "// the plugin\n");
    }
    std::os::unix::fs::symlink("../native-src/link", app.join("modules/link")).unwrap();
    git(&repo, &["init", "-q"]);
    commit_all(&repo);
    repo
}

const SOURCE_KT: &str = "src/main/java/expo/modules/build/Info.kt";

// Paths Gradle wrote for these two modules in a real check, the second one compiling C++, and the ones it and Kotlin
// write for a build of their own: Kotlin leaves its log there after a compiler error.
fn gradle_builds_the_modules(repo: &Path, contents: &str) {
    let app = repo.join("test-app");
    for file in [
        "modules/meter/android/build/generated/source/buildConfig/debug/expo/modules/meter/BuildConfig.java",
        "modules/meter/android/build/intermediates/runtime_library_classes_jar/debug/bundleLibRuntimeToJarDebug/classes.jar",
        "native-src/link/android/build/intermediates/compile_library_classes_jar/debug/bundleLibCompileToJarDebug/classes.jar",
        "native-src/link/android/.cxx/Debug/4h2p2n6i/arm64-v8a/build.ninja",
        "modules/meter/meter-gradle-plugin/build/libs/meter-gradle-plugin.jar",
        "modules/meter/meter-gradle-plugin/.gradle/9.3.1/fileHashes/fileHashes.lock",
        "modules/meter/meter-gradle-plugin/.kotlin/errors/errors-1766812345678.log",
        "native-src/link/link-gradle-plugin/.gradle/buildOutputCleanup/buildOutputCleanup.lock",
        "native-src/link/link-gradle-plugin/.kotlin/errors/errors-1766812345678.log",
    ] {
        write(&app.join(file), contents);
    }
}

// Intent: a check that builds an app with a local Expo module gives the app's verdict when Git does not ignore the
// module's build output, for a module in modules/ and for one linked from another folder of the app.
#[test]
fn gradle_output_of_local_modules_is_no_drift_and_no_local_change() {
    type Step = fn(&Path);
    let nothing: Step = |_| {};
    let cases: [(&str, Step, Step); 4] = [
        ("a first build", nothing, |repo| {
            gradle_builds_the_modules(repo, "built")
        }),
        (
            "a rebuild over output Git lists as untracked",
            |repo| gradle_builds_the_modules(repo, "built"),
            |repo| gradle_builds_the_modules(repo, "rebuilt"),
        ),
        (
            "a rebuild over output committed by accident",
            |repo| {
                gradle_builds_the_modules(repo, "built");
                write(
                    &repo.join("test-app/modules/meter/android/build/tmp/stale"),
                    "",
                );
                commit_all(repo);
            },
            |repo| {
                gradle_builds_the_modules(repo, "rebuilt");
                std::fs::remove_file(repo.join("test-app/modules/meter/android/build/tmp/stale"))
                    .unwrap();
            },
        ),
        ("a C++ dependency that CMake clones", nothing, |repo| {
            let clone = repo.join(
                "test-app/native-src/link/android/.cxx/Debug/4h2p2n6i/arm64-v8a/_deps/json-src",
            );
            write(&clone.join("json.hpp"), "");
            git(&clone, &["init", "-q"]);
        }),
    ];
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    for (case, before, build) in cases {
        let repo = checkout_with_local_modules();
        before(&repo);
        let mut runner = RealRunner::new();
        let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
        assert!(!baseline.git_dirty, "{case}");
        build(&repo);
        assert_eq!(
            verify_unchanged_with(&mut runner, &baseline, false),
            Ok(()),
            "{case}"
        );
        assert!(
            !resolve(&mut runner, &scenario, &repo).unwrap().git_dirty,
            "{case}: the next check must not report local changes"
        );
    }
}

// Intent: leaving out Gradle's output must not hide a person's own files, whatever their folder is named.
#[test]
fn a_persons_file_changed_beside_gradle_output_is_still_drift() {
    type Edit = fn(&Path);
    let cases: [(&str, Edit, &str); 10] = [
        (
            "a source package named build",
            |app| write(&app.join("modules/meter/android").join(SOURCE_KT), "edited"),
            r#""test-app/modules/meter/android/src/main/java/expo/modules/build/Info.kt""#,
        ),
        (
            "the module's own JavaScript build",
            |app| write(&app.join("modules/meter/build/index.js"), "edited"),
            r#""test-app/modules/meter/build/index.js""#,
        ),
        (
            "the build script",
            |app| {
                write(
                    &app.join("native-src/link/android/build.gradle.kts"),
                    "edited",
                )
            },
            r#""test-app/native-src/link/android/build.gradle.kts""#,
        ),
        (
            "an android/build folder that no build script stands beside",
            |app| write(&app.join("docs/android/build/notes.md"), "edited"),
            r#""test-app/docs/android/build/notes.md""#,
        ),
        (
            "the source of the module's own Gradle plugin",
            |app| {
                write(
                    &app.join("modules/meter/meter-gradle-plugin/src/main/kotlin/expo/modules/meter/MeterPlugin.kt"),
                    "edited",
                )
            },
            r#""test-app/modules/meter/meter-gradle-plugin/src/main/kotlin/expo/modules/meter/MeterPlugin.kt""#,
        ),
        (
            "a .gradle folder that no Gradle script stands beside",
            |app| write(&app.join("docs/.gradle/notes.md"), "edited"),
            r#""test-app/docs/.gradle/notes.md""#,
        ),
        (
            "a .kotlin folder that no Gradle script stands beside",
            |app| write(&app.join("docs/.kotlin/notes.md"), "edited"),
            r#""test-app/docs/.kotlin/notes.md""#,
        ),
        (
            "a JavaScript build beside nothing but a settings script",
            |app| {
                write(
                    &app.join("native-src/link/link-gradle-plugin/build/index.js"),
                    "edited",
                )
            },
            r#""test-app/native-src/link/link-gradle-plugin/build/index.js""#,
        ),
        (
            "a file named build beside a build script",
            |app| {
                std::fs::remove_dir_all(app.join("modules/meter/android/build")).unwrap();
                write(&app.join("modules/meter/android/build"), "edited");
            },
            r#""test-app/modules/meter/android/build""#,
        ),
        (
            "a source file moved into the output",
            |app| {
                git(
                    app,
                    &[
                        "mv",
                        "modules/meter/index.ts",
                        "modules/meter/android/build/index.ts",
                    ],
                )
            },
            r#""test-app/modules/meter/android/build/index.ts", "test-app/modules/meter/index.ts""#,
        ),
    ];
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    for (case, edit, named) in cases {
        let repo = checkout_with_local_modules();
        let mut runner = RealRunner::new();
        let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
        gradle_builds_the_modules(&repo, "built");
        edit(&repo.join("test-app"));
        let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
        assert!(
            detail.contains(&format!("cleanliness changed: {named}; ")),
            "{case}: {detail}"
        );
    }
}

const METER: &str = "test-app/modules/meter";

// An app whose local Expo module is a repository of its own: a submodule of the checkout, or one the checkout does not
// know. The module holds another submodule, and neither ignores what Gradle writes.
fn checkout_with_module_repository(submodule: bool) -> common::TempRepo {
    let repo = common::temp_repo();
    git(&repo, &["init", "-q"]);
    commit_all(&repo);
    let module = repo.join(METER);
    write(&module.join("expo-module.config.json"), "{}\n");
    write(&module.join("index.ts"), "export {};\n");
    write(&module.join("android/build.gradle"), "// a library\n");
    write(&module.join("android").join(SOURCE_KT), "package expo\n");
    write(&module.join("cpp/json/json.hpp"), "#pragma once\n");
    git(&module.join("cpp/json"), &["init", "-q"]);
    commit_all(&module.join("cpp/json"));
    git(&module, &["init", "-q"]);
    add_submodule(&module, "cpp/json");
    commit_all(&module);
    if submodule {
        add_submodule(&repo, METER);
        commit_all(&repo);
    }
    repo
}

// Git takes the repository that is already there and fetches nothing.
fn add_submodule(repo: &Path, path: &str) {
    let url = "https://example.invalid/module.git";
    git(repo, &["submodule", "--quiet", "add", url, path]);
}

fn gradle_builds_the_meter(repo: &Path, contents: &str) {
    let file =
        "android/build/generated/source/buildConfig/debug/expo/modules/meter/BuildConfig.java";
    write(&repo.join(METER).join(file), contents);
}

fn commit_in_the_meter(repo: &Path, contents: &str) {
    let module = repo.join(METER);
    write(&module.join("index.ts"), contents);
    commit_all(&module);
}

// Intent: a check gives the app's verdict when a submodule, such as a local Expo module kept as its own repository,
// holds changed or untracked files, and a failure names the file there that changed during the run.
#[test]
fn local_changes_in_a_module_repository_are_compared_and_named_like_the_apps_own() {
    type Step = fn(&Path);
    let nothing: Step = |_| {};
    let edit: Step = |repo| write(&repo.join(METER).join("index.ts"), "edited");
    let build: Step = |repo| gradle_builds_the_meter(repo, "built");
    // The last column holds the paths below the module that the failure names, and none for no change.
    let cases: [(&str, Step, Step, &[&str]); 12] = [
        (
            "an edited and an untracked file that stay as they are",
            |repo| {
                write(&repo.join(METER).join("index.ts"), "edited");
                write(&repo.join(METER).join("notes.txt"), "x");
            },
            nothing,
            &[],
        ),
        ("a first build", nothing, build, &[]),
        (
            "a rebuild beside a person's edit",
            |repo| {
                gradle_builds_the_meter(repo, "built");
                write(&repo.join(METER).join("index.ts"), "edited");
            },
            |repo| gradle_builds_the_meter(repo, "rebuilt"),
            &[],
        ),
        (
            "a build after the module's new commit was staged",
            |repo| {
                commit_in_the_meter(repo, "next");
                git(repo, &["add", "."]);
            },
            build,
            &[],
        ),
        ("an edit", nothing, edit, &["/index.ts"]),
        (
            "an edited file edited again",
            |repo| write(&repo.join(METER).join("index.ts"), "first edit"),
            edit,
            &["/index.ts"],
        ),
        (
            "an edit where Git also counts the person's stashes",
            |repo| {
                write(&repo.join("test-app/package.json"), "stashed");
                let name = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
                git(repo, &[&name[..], &["stash", "-q"]].concat());
                git(repo, &["config", "status.showStash", "true"]);
            },
            edit,
            &["/index.ts"],
        ),
        (
            "a new file and an edit beside an unchanged edit, during a build",
            edit,
            |repo| {
                gradle_builds_the_meter(repo, "built");
                write(&repo.join(METER).join("android").join(SOURCE_KT), "edited");
                write(&repo.join(METER).join("notes.txt"), "x");
            },
            &[
                "/android/src/main/java/expo/modules/build/Info.kt",
                "/notes.txt",
            ],
        ),
        (
            "the only edit undone",
            edit,
            |repo| git(&repo.join(METER), &["checkout", "-q", "index.ts"]),
            &["/index.ts"],
        ),
        (
            "an edit in the module's own submodule",
            nothing,
            |repo| write(&repo.join(METER).join("cpp/json/json.hpp"), "edited"),
            &["/cpp/json/json.hpp"],
        ),
        (
            "a new commit",
            nothing,
            |repo| commit_in_the_meter(repo, "next"),
            &[""],
        ),
        (
            "a second new commit",
            |repo| commit_in_the_meter(repo, "next"),
            |repo| commit_in_the_meter(repo, "last"),
            &[""],
        ),
    ];
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    for (case, before, change, named) in cases {
        for submodule in [true, false] {
            let case = format!("{case}, submodule: {submodule}");
            let repo = checkout_with_module_repository(submodule);
            before(&repo);
            let mut runner = RealRunner::new();
            let baseline = resolve(&mut runner, &scenario, &repo).expect(&case);
            change(&repo);
            let result = verify_unchanged_with(&mut runner, &baseline, false);
            if named.is_empty() {
                assert_eq!(result, Ok(()), "{case}");
                continue;
            }
            // Git lists a repository it does not know with a slash at the end.
            let named: Vec<String> = named
                .iter()
                .map(|file| match (*file, submodule) {
                    ("", false) => format!("{:?}", format!("{METER}/")),
                    (file, _) => format!("{:?}", format!("{METER}{file}")),
                })
                .collect();
            let detail = drift_detail(result);
            assert!(
                detail.contains(&format!(" changed: {}; ", named.join(", "))),
                "{case}: {detail}"
            );
        }
    }
}

// Runs each command as a process does that Git started for a hook in this checkout.
struct StartedByGit {
    inner: RealRunner,
    git_dir: String,
}

impl Runner for StartedByGit {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        let spec = spec.clone().env("GIT_DIR", &self.git_dir);
        self.inner.execute(&spec, interruptible)
    }
    fn spawn_group_unchecked(
        &mut self,
        _: &CmdSpec,
        _: &Path,
    ) -> std::io::Result<qaren::exec::Spawned> {
        unreachable!()
    }
    fn spawn_piped_unchecked(
        &mut self,
        _: &CmdSpec,
        _: &Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        unreachable!()
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.inner.sleep(d);
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
}

// Intent: a check names the file in a submodule that changed during the run, also when Git started the check, as in a
// hook, and so named its own repository to every command below.
#[test]
fn a_check_that_git_started_still_reads_each_module_repository_itself() {
    type Step = fn(&Path, &str);
    let edit_inner: Step = |repo, text| write(&repo.join(METER).join("cpp/json/json.hpp"), text);
    let steps = [
        (edit_inner, "/cpp/json/json.hpp"),
        (commit_in_the_meter as Step, ""),
    ];
    for (step, named) in steps {
        let repo = checkout_with_module_repository(true);
        step(&repo, "changed before the run");
        let mut runner = StartedByGit {
            inner: RealRunner::new(),
            git_dir: repo.join(".git").to_string_lossy().into_owned(),
        };
        let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
        let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
        assert_eq!(verify_unchanged_with(&mut runner, &baseline, false), Ok(()));
        step(&repo, "changed during the run");
        let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
        let named = format!("contents changed: {:?}; ", format!("{METER}{named}"));
        assert!(detail.contains(&named), "{detail}");
    }
}

// Intent: a check gives the app's verdict for a submodule that a person told Git not to look for new files in.
#[test]
fn a_new_file_that_git_ignores_in_a_submodule_is_no_change() {
    let repo = checkout_with_module_repository(true);
    let ignore = format!("submodule.{METER}.ignore");
    git(&repo, &["config", &ignore, "untracked"]);
    write(&repo.join(METER).join("index.ts"), "edited");
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    let mut runner = RealRunner::new();
    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    write(&repo.join(METER).join("ios/build/meter.o"), "built");
    assert_eq!(verify_unchanged_with(&mut runner, &baseline, false), Ok(()));
}

// Intent: when a run fails because the checkout changed, the failure names the file that changed.
#[test]
fn drift_names_each_file_that_changed_and_no_other() {
    use std::os::unix::fs::PermissionsExt;
    type Change = fn(&Path);
    let edit: Change = |repo| std::fs::write(repo.join("test-app/App.tsx"), "edited").unwrap();
    let cases: [(&str, Change, Change, &str); 9] = [
        (
            "an edit in a clean checkout",
            |_| {},
            edit,
            r#"cleanliness changed: "test-app/App.tsx"; "#,
        ),
        (
            "a nested repository appearing in a clean checkout",
            |_| {},
            |repo| {
                std::fs::create_dir(repo.join("clone")).unwrap();
                git(&repo.join("clone"), &["init", "-q"]);
                std::fs::write(repo.join("clone/readme"), "x").unwrap();
            },
            r#"cleanliness changed: "clone/", "clone/readme"; "#,
        ),
        (
            "the only change undone",
            edit,
            |repo| git(repo, &["checkout", "-q", "test-app/App.tsx"]),
            r#"cleanliness changed: "test-app/App.tsx"; "#,
        ),
        (
            "a second edit beside an unchanged one",
            edit,
            |repo| std::fs::write(repo.join("test-app/Other.tsx"), "edited").unwrap(),
            r#"contents changed: "test-app/Other.tsx"; "#,
        ),
        (
            "one of two edits undone",
            |repo| {
                std::fs::write(repo.join("test-app/App.tsx"), "edited").unwrap();
                std::fs::write(repo.join("test-app/Other.tsx"), "edited").unwrap();
            },
            |repo| git(repo, &["checkout", "-q", "test-app/Other.tsx"]),
            r#"contents changed: "test-app/Other.tsx"; "#,
        ),
        (
            "an edited file staged and one made executable",
            |repo| {
                std::fs::write(repo.join("test-app/App.tsx"), "edited").unwrap();
                std::fs::write(repo.join("test-app/Other.tsx"), "edited").unwrap();
                std::fs::write(repo.join("untouched.txt"), "x").unwrap();
            },
            |repo| {
                git(repo, &["add", "test-app/App.tsx"]);
                std::fs::set_permissions(
                    repo.join("test-app/Other.tsx"),
                    std::fs::Permissions::from_mode(0o755),
                )
                .unwrap();
            },
            r#"contents changed: "test-app/App.tsx", "test-app/Other.tsx"; "#,
        ),
        (
            "a file deleted and another renamed",
            |repo| std::fs::write(repo.join("untouched.txt"), "x").unwrap(),
            |repo| {
                std::fs::remove_file(repo.join("test-app/App.tsx")).unwrap();
                git(repo, &["mv", "test-app/Other.tsx", "test-app/New.tsx"]);
            },
            r#"contents changed: "test-app/App.tsx", "test-app/New.tsx", "test-app/Other.tsx"; "#,
        ),
        (
            "more files than one line can name",
            |_| {},
            |repo| {
                for n in 1..=7 {
                    std::fs::write(repo.join(format!("new-{n}.txt")), "x").unwrap();
                }
            },
            r#"cleanliness changed: "new-1.txt", "new-2.txt", "new-3.txt", "new-4.txt", "new-5.txt" and 2 more; "#,
        ),
        // The words "private key" in a failure detail withhold the whole detail.
        (
            "a file name that would withhold the message",
            edit,
            |repo| std::fs::write(repo.join("Private Key.txt"), "x").unwrap(),
            "contents changed: a file whose name is withheld; ",
        ),
    ];
    for (case, before, change, expected) in cases {
        let repo = common::temp_repo();
        std::fs::write(repo.join("test-app/App.tsx"), "original").unwrap();
        std::fs::write(repo.join("test-app/Other.tsx"), "another original").unwrap();
        git(&repo, &["init", "-q"]);
        commit_all(&repo);
        before(&repo);
        let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
        let mut runner = RealRunner::new();
        let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
        assert_eq!(
            verify_unchanged_with(&mut runner, &baseline, false),
            Ok(()),
            "{case}"
        );
        change(&repo);
        let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
        assert!(detail.contains(expected), "{case}: {detail}");
    }
}

// A handoff is verified by a later command from its saved record, which holds the one fingerprint only.
#[test]
fn a_saved_candidate_holds_no_file_and_its_drift_says_so() {
    let dirty = " M test-app/App.tsx\0?? notes.txt\0";
    let (repo, baseline) = mock_baseline_with(dirty, |repo| {
        std::fs::write(repo.join("test-app/App.tsx"), "edited").unwrap();
    });
    let saved = serde_json::to_string(&baseline).unwrap();
    assert!(!saved.contains("notes.txt"), "{saved}");
    let saved: qaren::candidate::Candidate = serde_json::from_str(&saved).unwrap();
    let verify = |status: &str| {
        let mut runner = MockRunner::new();
        runner.expect_run("git", CmdOutput::success("abc"));
        runner.expect_run("git", CmdOutput::success(status));
        verify_unchanged_with(&mut runner, &saved, false)
    };
    assert_eq!(verify(dirty), Ok(()));
    std::fs::write(repo.join("test-app/App.tsx"), "edited again").unwrap();
    let detail = drift_detail(verify(dirty));
    assert!(
        detail.contains("the run record does not hold which file changed")
            && !detail.contains("notes.txt"),
        "{detail}"
    );
}

#[test]
fn a_changed_file_that_cannot_be_read_is_named() {
    let dirty = "?? notes.txt\0";
    let (repo, baseline) = mock_baseline_with(dirty, |repo| {
        std::fs::write(repo.join("notes.txt"), "x").unwrap();
    });
    std::fs::remove_file(repo.join("notes.txt")).unwrap();
    std::fs::create_dir(repo.join("notes.txt")).unwrap();
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(dirty));
    let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
    assert!(detail.contains(r#""notes.txt""#), "{detail}");
}

// The second file is a native input, which the build decision reads in full: the line must say that is slow.
#[test]
fn a_command_names_a_very_large_untracked_file_until_git_ignores_it() {
    for path in ["emulator.img", "test-app/assets/intro.mov"] {
        let repo = checkout_with_large_untracked_file(path);
        let scenario = repo.join("scenario.yaml");
        std::fs::write(&scenario, common::ios_scenario_yaml(8793)).unwrap();
        // No pnpm on this PATH: prewarm stops right after it has recorded the checkout.
        let stderr = || {
            let output = std::process::Command::new(env!("CARGO_BIN_EXE_qaren"))
                .arg("prewarm")
                .arg(&scenario)
                .env("QAREN_HOME", repo.join("test-app/node_modules/home"))
                .env("PATH", "/usr/bin:/bin")
                .output()
                .unwrap();
            String::from_utf8(output.stderr).unwrap()
        };
        let named = stderr();
        for words in [
            format!("{path:?} (10.0 GiB)").as_str(),
            "under the app's assets/, in full: that is slow",
            ".gitignore",
        ] {
            assert!(named.contains(words), "{path}: {words}: {named}");
        }
        std::fs::write(repo.join(".gitignore"), format!("{path}\n")).unwrap();
        let ignored = stderr();
        assert!(!ignored.contains(path), "{ignored}");
    }
}

fn mock_baseline(status: &str) -> (common::TempRepo, qaren::candidate::Candidate) {
    mock_baseline_with(status, |_| {})
}

fn git_spawn_failure() -> CmdOutput {
    CmdOutput {
        exit_code: None,
        stderr: "No such file or directory (os error 2)".into(),
        ..Default::default()
    }
}

fn git_timeout() -> CmdOutput {
    CmdOutput {
        timed_out: true,
        ..Default::default()
    }
}

fn assert_unreadable(result: Result<(), CandidateCheck>, expected: &str) {
    assert!(
        matches!(&result, Err(CandidateCheck::Unreadable(detail)) if detail.contains(expected)),
        "{result:?}"
    );
}

#[test]
fn a_failed_git_read_is_unreadable_never_drift() {
    let not_a_repo = || {
        CmdOutput::failed(
            128,
            "fatal: not a git repository (or any of the parent directories): .git",
        )
    };
    for head in [not_a_repo(), git_timeout(), git_spawn_failure()] {
        let (_repo, baseline) = mock_baseline("");
        let mut runner = MockRunner::new();
        runner.expect_run("git", head);
        assert_unreadable(
            verify_unchanged_with(&mut runner, &baseline, false),
            "git rev-parse HEAD failed",
        );
        assert_eq!(runner.remaining(), 0);
    }
    for status in [
        not_a_repo(),
        CmdOutput::failed(128, "fatal: cannot open '.git/index': Permission denied"),
        CmdOutput::failed(128, "fatal: index file corrupt"),
        git_timeout(),
        git_spawn_failure(),
    ] {
        let (_repo, baseline) = mock_baseline("");
        let mut runner = MockRunner::new();
        runner.expect_run("git", CmdOutput::success("abc"));
        runner.expect_run("git", status);
        assert_unreadable(
            verify_unchanged_with(&mut runner, &baseline, true),
            "git status --porcelain=v1 -z failed",
        );
        assert_eq!(runner.remaining(), 0);
    }
}

#[test]
fn a_missing_repository_or_project_root_is_unreadable_without_running_git() {
    for (missing, expected) in [("", "repository root"), ("test-app", "project root")] {
        let (repo, baseline) = mock_baseline("");
        std::fs::remove_dir_all(repo.join(missing)).unwrap();
        let mut runner = MockRunner::new();
        assert_unreadable(
            verify_unchanged_with(&mut runner, &baseline, true),
            expected,
        );
        assert!(runner.calls.is_empty(), "no git call may run");
    }
}

#[test]
fn an_integration_filter_read_failure_is_unreadable_not_a_cleanliness_flip() {
    let modified = " M test-app/package.json\0";
    // git show HEAD:<path> fails.
    let (_repo, baseline) = mock_baseline("");
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(modified));
    runner.expect_run("git", CmdOutput::failed(128, "fatal: bad object HEAD"));
    assert_unreadable(
        verify_unchanged_with(&mut runner, &baseline, true),
        "git show HEAD:test-app/package.json failed",
    );
    assert_eq!(runner.remaining(), 0);

    // The tracked-identity git read fails after an integration-only delta.
    let (_repo, baseline) = mock_baseline("");
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(modified));
    runner.expect_run("git", CmdOutput::success("{}"));
    runner.expect_run(
        "ls-tree",
        CmdOutput::failed(128, "fatal: not a git repository"),
    );
    runner.expect_run("ls-files", CmdOutput::success(""));
    assert_unreadable(
        verify_unchanged_with(&mut runner, &baseline, true),
        "git ls-tree HEAD failed",
    );
    assert_eq!(runner.remaining(), 0);

    // The working file cannot be read.
    let (repo, baseline) = mock_baseline("");
    std::fs::remove_file(repo.join("test-app/package.json")).unwrap();
    std::fs::create_dir(repo.join("test-app/package.json")).unwrap();
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(modified));
    runner.expect_run("git", CmdOutput::success("{}"));
    assert_unreadable(
        verify_unchanged_with(&mut runner, &baseline, true),
        "cannot read test-app/package.json",
    );
    assert_eq!(runner.remaining(), 0);

    // A readable but non-integration delta stays a cleanliness flip.
    let (_repo, baseline) = mock_baseline("");
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(modified));
    runner.expect_run("git", CmdOutput::success("{\"name\":\"other\"}"));
    let result = verify_unchanged_with(&mut runner, &baseline, true);
    assert!(
        matches!(&result, Err(CandidateCheck::Drifted(d)) if d.contains("cleanliness changed")),
        "{result:?}"
    );
}

#[test]
fn readable_changes_stay_drift_and_unchanged_deletions_and_renames_verify() {
    let (_repo, baseline) = mock_baseline("");
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("def"));
    let result = verify_unchanged_with(&mut runner, &baseline, false);
    assert!(
        matches!(&result, Err(CandidateCheck::Drifted(d)) if d.contains("HEAD moved")),
        "{result:?}"
    );

    let dirty = " D test-app/gone.ts\0R  test-app/new.ts\0test-app/old.ts\0";
    let (repo, baseline) = mock_baseline_with(dirty, |repo| {
        std::fs::write(repo.join("test-app/new.ts"), "renamed").unwrap();
    });
    assert!(baseline.git_dirty);
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(dirty));
    let result = verify_unchanged_with(&mut runner, &baseline, false);
    assert!(result.is_ok(), "{result:?}");
    std::fs::write(repo.join("test-app/new.ts"), "edited").unwrap();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(dirty));
    let result = verify_unchanged_with(&mut runner, &baseline, false);
    assert!(
        matches!(&result, Err(CandidateCheck::Drifted(d)) if d.contains("contents changed")),
        "{result:?}"
    );
}

fn mock_baseline_with(
    status: &str,
    prepare: impl FnOnce(&Path),
) -> (common::TempRepo, qaren::candidate::Candidate) {
    let repo = common::temp_repo();
    prepare(&repo);
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success(&repo.to_string_lossy()));
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(status));
    // An npm app's install modes are asked while it is validated.
    if repo.join("test-app/package-lock.json").exists() {
        runner.expect_run(
            "npm config get dry-run package-lock-only",
            CmdOutput::success("dry-run=false\npackage-lock-only=false\n"),
        );
    }
    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    (repo, baseline)
}

#[test]
fn a_deleted_lockfile_is_drift_but_an_unreadable_lockfile_is_unreadable() {
    let lockfile = |repo: &Path| repo.join("test-app/pnpm-lock.yaml");
    // The deletion shows in git status first: a cleanliness flip.
    let (repo, baseline) = mock_baseline("");
    std::fs::remove_file(lockfile(&repo)).unwrap();
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(" D test-app/pnpm-lock.yaml\0"));
    let result = verify_unchanged_with(&mut runner, &baseline, false);
    assert!(
        matches!(&result, Err(CandidateCheck::Drifted(d)) if d.contains("cleanliness changed")),
        "{result:?}"
    );
    // An ignored lockfile's deletion reaches the byte comparison: still drift.
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(""));
    assert_eq!(
        verify_unchanged_with(&mut runner, &baseline, false),
        Err(CandidateCheck::Drifted("pnpm-lock.yaml changed".into()))
    );

    let (repo, baseline) = mock_baseline("");
    std::fs::remove_file(lockfile(&repo)).unwrap();
    std::fs::create_dir(lockfile(&repo)).unwrap();
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(""));
    assert_unreadable(
        verify_unchanged_with(&mut runner, &baseline, false),
        "cannot read pnpm-lock.yaml",
    );
}

#[test]
fn a_real_checkout_whose_path_or_repository_vanishes_is_unreadable_but_a_new_commit_is_drift() {
    let repo = common::temp_repo();
    git(&repo, &["init", "-q"]);
    git(&repo, &["add", "."]);
    let commit = |message: &str| {
        git(
            &repo,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                message,
            ],
        )
    };
    commit("baseline");
    let scenario = common::scenario_from(
        "schema: qaren/1\nname: vanish\nplatform: ios\ncandidate:\n  project_root: test-app\n  app_id: com.rndevagent.testapp\n  revision: HEAD\nbuild:\n  owner: qaren\nios:\n  device_type: iPhone\n  runtime: iOS\n",
    );
    let mut runner = RealRunner::new();
    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();
    assert!(verify_unchanged_with(&mut runner, &baseline, true).is_ok());

    let unmounted = repo.with_extension("unmounted");
    let result = {
        let _away = common::rename_away(&repo, &unmounted);
        verify_unchanged_with(&mut runner, &baseline, true)
    };
    println!("path vanished: {result:?}");
    assert!(
        matches!(&result, Err(CandidateCheck::Unreadable(d)) if d.contains("repository root")),
        "{result:?}"
    );

    std::fs::rename(repo.join(".git"), repo.join(".git-gone")).unwrap();
    let result = verify_unchanged_with(&mut runner, &baseline, true);
    std::fs::rename(repo.join(".git-gone"), repo.join(".git")).unwrap();
    println!("repository vanished: {result:?}");
    assert!(
        matches!(&result, Err(CandidateCheck::Unreadable(d)) if d.contains("git rev-parse HEAD failed")),
        "{result:?}"
    );

    assert!(verify_unchanged_with(&mut runner, &baseline, true).is_ok());
    commit("moved");
    let result = verify_unchanged_with(&mut runner, &baseline, true);
    println!("new commit: {result:?}");
    assert!(
        matches!(&result, Err(CandidateCheck::Drifted(d)) if d.contains("HEAD moved")),
        "{result:?}"
    );
}

// npm app support: an npm candidate records its manager and its own lockfile's hash, and drift names that lockfile.
#[test]
fn an_npm_candidate_drifts_on_its_own_lockfile_and_names_it() {
    use qaren::package_manager::Manager;
    let contents = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";
    let (repo, baseline) = mock_baseline_with("", |repo| {
        let app = repo.join("test-app");
        std::fs::remove_file(app.join("pnpm-lock.yaml")).unwrap();
        std::fs::write(app.join("package-lock.json"), contents).unwrap();
        std::fs::write(app.join("package.json"), "{\"packageManager\": \"npm@11.6.0\"}\n").unwrap();
    });
    assert_eq!(baseline.package_manager, Some(Manager::Npm));
    assert_eq!(
        baseline.lockfile_sha256.as_deref(),
        Some(qaren::candidate::sha256_hex(contents.as_bytes()).as_str())
    );
    std::fs::write(repo.join("test-app/package-lock.json"), format!("{contents}\n")).unwrap();
    let mut runner = MockRunner::new();
    runner.expect_run("git", CmdOutput::success("abc"));
    runner.expect_run("git", CmdOutput::success(""));
    assert_eq!(
        verify_unchanged_with(&mut runner, &baseline, false),
        Err(CandidateCheck::Drifted("package-lock.json changed".into()))
    );
}

// Native build reuse is keyed to what an npm install reads: package-lock.json's bytes even when Git ignores the file,
// and the manager. pnpm's fingerprint never reads them.
#[test]
fn native_fingerprints_follow_the_selected_lockfile_and_manager_and_leave_pnpm_alone() {
    use qaren::fingerprint::{compute, compute_with};
    use qaren::package_manager::Manager;
    let repo = common::temp_repo();
    let project = repo.join("test-app");
    std::fs::write(project.join("package.json"), "{\"name\": \"fingerprint-app\"}\n").unwrap();
    std::fs::create_dir_all(project.join("ios")).unwrap();
    std::fs::write(project.join("ios/Podfile"), "platform :ios, '15.0'\n").unwrap();
    std::fs::create_dir_all(project.join("android")).unwrap();
    std::fs::write(project.join("android/build.gradle"), "// app\n").unwrap();
    std::fs::write(repo.join(".gitignore"), "package-lock.json\n").unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["add", "."]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    let lock = project.join("package-lock.json");
    std::fs::write(&lock, "{\"lockfileVersion\": 3}\n").unwrap();
    let mut runner = RealRunner::new();
    for platform in ["ios", "android"] {
        let mut value = |manager| compute_with(&mut runner, &repo, &project, platform, manager).unwrap().value;
        let pnpm = value(None);
        let npm_before = value(Some(Manager::Npm));
        assert_ne!(npm_before, pnpm, "{platform}");
        std::fs::write(&lock, "{\"lockfileVersion\": 3, \"packages\": {}}\n").unwrap();
        assert_ne!(npm_before, value(Some(Manager::Npm)), "{platform}: an ignored package-lock.json changed");
        assert_eq!(pnpm, value(None), "{platform}: pnpm reads no npm lockfile");
        assert_eq!(pnpm, compute(&mut runner, &repo, &project, platform).unwrap().value, "{platform}");
        std::fs::write(&lock, "{\"lockfileVersion\": 3}\n").unwrap();
    }
}

// Source: Expo's own edit of package.json must not fail the first check; one more change still must.
#[test]
fn expo_setup_put_back_is_no_drift_and_one_more_script_still_is() {
    const BEFORE: &str = include_str!("fixtures/expo-setup/default-59-before.json");
    const AFTER: &str = include_str!("fixtures/expo-setup/default-59-after.json");
    let repo = common::temp_repo();
    let package = repo.join("test-app/package.json");
    std::fs::write(&package, BEFORE).unwrap();
    git(&repo, &["init", "-q"]);
    commit_all(&repo);
    let scenario = common::scenario_from(&common::ios_scenario_yaml(8793));
    let mut runner = RealRunner::new();
    let baseline = resolve(&mut runner, &scenario, &repo).unwrap();

    std::fs::write(&package, AFTER).unwrap();
    qaren::expo_setup::put_back(&package, BEFORE, false);
    assert_eq!(verify_unchanged_with(&mut runner, &baseline, false), Ok(()));

    let mine = AFTER.replace("\"scripts\": {", "\"scripts\": {\n    \"mine\": \"x\",");
    assert_ne!(mine, AFTER);
    std::fs::write(&package, &mine).unwrap();
    qaren::expo_setup::put_back(&package, BEFORE, false);
    let detail = drift_detail(verify_unchanged_with(&mut runner, &baseline, false));
    assert!(detail.contains(r#""test-app/package.json""#), "{detail}");
    assert_eq!(std::fs::read_to_string(&package).unwrap(), mine);
}
