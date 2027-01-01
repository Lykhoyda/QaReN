#![allow(dead_code)]

pub mod canary;
pub mod host;
pub mod press_guard;
pub mod still_scroll;

use qaren::candidate::Candidate;
use qaren::exec::{CmdOutput, MockRunner};
use qaren::runrecord::{Phase, PidIdentity, RunRecord, RUN_SCHEMA};
use qaren::scenario::Scenario;
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

static COUNTER: AtomicU32 = AtomicU32::new(0);

pub struct TempRepo(PathBuf);

impl std::ops::Deref for TempRepo {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<Path> for TempRepo {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<std::ffi::OsStr> for TempRepo {
    fn as_ref(&self) -> &std::ffi::OsStr {
        self.0.as_os_str()
    }
}

// A test may have left a directory it made unreadable or read-only; removal needs it open again.
fn unlock(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return;
    };
    if !meta.is_dir() {
        return;
    }
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            unlock(&entry.path());
        }
    }
}

impl Drop for TempRepo {
    fn drop(&mut self) {
        if std::fs::remove_dir_all(&self.0).is_ok() {
            return;
        }
        unlock(&self.0);
        match std::fs::remove_dir_all(&self.0) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                eprintln!("cannot remove {}: {e}", self.0.display())
            }
            _ => {}
        }
    }
}

// Creates `<temp>/<prefix>-<pid>-<n>-<nanos>` and fails if that name exists, so the folder is this
// owner's alone. Fill it through the returned owner; it is removed when the owner drops.
pub fn temp_dir(prefix: &str) -> TempRepo {
    use std::os::unix::fs::DirBuilderExt;
    // A recycled PID must not reopen a leftover tree that already contains runs.
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().canonicalize().unwrap().join(format!(
        "{prefix}-{}-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst),
        nonce
    ));
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    TempRepo(dir)
}

// Each case is a whole run with child processes of its own, so only a few go at a time.
pub fn each<T: Sync>(cases: &[T], check: impl Fn(&T) + Sync) {
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..3 {
            scope.spawn(|| {
                while let Some(case) = cases.get(next.fetch_add(1, Ordering::SeqCst)) {
                    check(case);
                }
            });
        }
    });
}

// What the model was asked, if anything: how often, for how many tokens and in what median time, then
// each time's question ids.
pub fn asked(jev: &serde_json::Value) -> Option<String> {
    let calls = jev["callDetails"].as_array().into_iter().flatten();
    let ids = |call: &serde_json::Value| {
        let ids = call["questionIds"].as_array().unwrap().iter();
        ids.map(|id| id.as_str().unwrap())
            .collect::<Vec<_>>()
            .join("+")
    };
    let calls: Vec<String> = calls.map(ids).collect();
    let any = jev["calls"].as_u64().is_some_and(|count| count > 0) || !calls.is_empty();
    let [count, tokens, ms] = ["calls", "inputTokens", "medianMs"].map(|key| &jev[key]);
    any.then(|| format!("asked {count} for {tokens} in {ms}: {}", calls.join(" ")))
}

// A terminal of this size: the side that shows what was written to it, then the side to write to.
pub fn terminal(width: u16, height: u16) -> (std::fs::File, std::fs::File) {
    use std::os::fd::{AsRawFd, FromRawFd};
    let (mut shows, mut takes) = (-1, -1);
    let mut size = libc::winsize {
        ws_row: height,
        ws_col: width,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let none = std::ptr::null_mut();
    let opened = unsafe { libc::openpty(&mut shows, &mut takes, none, none.cast(), &mut size) };
    assert_eq!(opened, 0);
    let [shows, takes] = [shows, takes].map(|fd| unsafe { std::fs::File::from_raw_fd(fd) });
    let nonblocking = unsafe { libc::fcntl(shows.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    assert_ne!(nonblocking, -1);
    (shows, takes)
}

// All that a viewer writes to its terminal until it ends by itself, as it must within five seconds.
pub fn shown(mut viewer: std::process::Command, width: u16, height: u16) -> String {
    use std::io::Read;
    let (mut terminal, output) = terminal(width, height);
    let input = std::process::Stdio::null();
    // `viewer` keeps its side of the terminal open, so what the program wrote last is still there to read.
    let mut child = viewer.stdin(input).stdout(output).spawn().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let mut bytes = Vec::new();
    loop {
        let ended = child.try_wait().unwrap();
        // It has read all there is once it ends in an error; a program that is gone writes no more.
        let _ = terminal.read_to_end(&mut bytes);
        if let Some(status) = ended {
            assert!(status.success());
            return String::from_utf8(bytes).unwrap();
        }
        if std::time::Instant::now() >= deadline {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("the viewer did not exit");
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

// Renames `from` to `to` now and back again when the returned value drops, so a panic while the
// path is away leaves no stray sibling of an owned folder.
pub struct RenamedAway {
    from: PathBuf,
    to: PathBuf,
}

pub fn rename_away(from: &Path, to: &Path) -> RenamedAway {
    std::fs::rename(from, to).unwrap();
    RenamedAway {
        from: from.to_path_buf(),
        to: to.to_path_buf(),
    }
}

impl Drop for RenamedAway {
    fn drop(&mut self) {
        if let Err(e) = std::fs::rename(&self.to, &self.from) {
            eprintln!("cannot move {} back: {e}", self.to.display());
        }
    }
}

pub fn temp_repo() -> TempRepo {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_dir("qaren-test");
    std::fs::create_dir_all(dir.join("test-app")).unwrap();
    std::fs::write(dir.join("test-app").join("package.json"), "{}").unwrap();
    std::fs::create_dir_all(dir.join("test-app/node_modules/.bin")).unwrap();
    std::fs::write(
        dir.join("test-app/node_modules/.bin/expo"),
        "mock local expo",
    )
    .unwrap();
    std::fs::set_permissions(
        dir.join("test-app/node_modules/.bin/expo"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    std::fs::write(
        dir.join("test-app").join("pnpm-lock.yaml"),
        "lockfileVersion: 9\n",
    )
    .unwrap();
    dir
}

pub fn script_tracked_file_identity(mock: &mut MockRunner, path: &str, mode: &str) {
    let oid = "a".repeat(40);
    mock.expect_run(
        "ls-tree",
        CmdOutput::success(&format!("{mode} blob {oid}\t{path}\0")),
    );
    mock.expect_run(
        "ls-files",
        CmdOutput::success(&format!("{mode} {oid} 0\t{path}\0")),
    );
}

pub const EXPO_FINGERPRINT_CLI: &str =
    "/repo/node_modules/.pnpm/@expo+fingerprint@0.19.10/node_modules/@expo/fingerprint/bin/cli.js";

pub fn script_expo_fingerprint(mock: &mut MockRunner, hash: &str, xcode: &str) {
    mock.expect_run("require.resolve", CmdOutput::success(EXPO_FINGERPRINT_CLI));
    mock.expect_run(
        "fingerprint:generate --platform ios",
        CmdOutput::success(&format!(
            "{}\n",
            serde_json::json!({"sources": [{"type": "contents", "id": "expoConfig", "contents": "{}"}], "hash": hash})
        )),
    );
    mock.expect_run("xcodebuild -version", CmdOutput::success(xcode));
    script_swift(mock);
}

pub fn stored_record(
    store_root: &std::path::Path,
    platform: &str,
    fingerprint: &str,
) -> Option<qaren::buildplan::StoreRecord> {
    let dir =
        qaren::buildplan::store_dir(store_root, platform, "com.rndevagent.testapp", fingerprint);
    let root = qaren::buildplan::open_native_store_root(store_root, false).unwrap()?;
    let entry = root
        .entry(dir.strip_prefix(store_root).unwrap(), false)
        .unwrap()?;
    qaren::buildplan::load_store_record(&entry).unwrap()
}

pub fn seed_store(
    store_root: &std::path::Path,
    platform: &str,
    fingerprint: &str,
    src: &std::path::Path,
    kind: qaren::buildplan::ArtifactKind,
) -> qaren::buildplan::CachedArtifact {
    use qaren::buildplan::{
        hash_artifact, open_native_store_root, publish_store_record, store_dir, StoreRecord,
    };
    assert_eq!(kind, qaren::buildplan::ArtifactKind::AppBundle);
    let dir = store_dir(store_root, platform, "com.rndevagent.testapp", fingerprint);
    let root = open_native_store_root(store_root, true).unwrap().unwrap();
    let entry = root
        .entry(dir.strip_prefix(store_root).unwrap(), true)
        .unwrap()
        .unwrap();
    let artifact = entry
        .copy_app(
            &MockRunner::new(),
            src,
            std::ffi::OsStr::new("seed-run"),
            &hash_artifact(src).unwrap(),
        )
        .unwrap()
        .retain();
    let record = StoreRecord {
        artifact: artifact.clone(),
        built_at: "2026-10-11T00:00:00Z".to_string(),
        candidate_sha: "a".repeat(40),
    };
    assert!(publish_store_record(&entry, &record).unwrap());
    artifact
}

pub const XCODE_VERSION: &str = "Xcode 27.0\nBuild version 27A266a\n";

// The Metro mapping's removal, between its guard going up and coming down.
pub fn script_reverse_removal(mock: &mut MockRunner, removal: CmdOutput) {
    mock.expect_run(
        "reverse localabstract:qaren-reverse-guard-8791 tcp:8791",
        CmdOutput::success(""),
    );
    mock.expect_run("reverse --remove tcp:8791", removal);
    mock.expect_run(
        "reverse --remove localabstract:qaren-reverse-guard-8791",
        CmdOutput::success(""),
    );
}

pub fn script_reverse_removed(mock: &mut MockRunner) {
    script_reverse_removal(mock, CmdOutput::success(""));
    mock.expect_run("reverse --list", CmdOutput::success(""));
}

pub fn script_xcode(mock: &mut MockRunner) {
    mock.expect_run("xcodebuild -version", CmdOutput::success(XCODE_VERSION));
    script_swift(mock);
}

pub fn script_expo_fingerprint_unresolvable(mock: &mut MockRunner) {
    mock.expect_run(
        "require.resolve",
        CmdOutput::failed(
            1,
            "Error: Cannot find module '@expo/fingerprint/bin/cli.js'",
        ),
    );
}

pub fn ios_scenario_yaml(port: u16) -> String {
    format!(
        "schema: qaren/1\nname: ios-simulator\nplatform: ios\ncandidate:\n  project_root: test-app\n  app_id: com.rndevagent.testapp\n  revision: HEAD\n  dev_client_scheme: rndatest\nmetro:\n  port: {port}\nios:\n  device_type: com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro\n  runtime: com.apple.CoreSimulator.SimRuntime.iOS-26-4\n"
    )
}

pub fn android_scenario_yaml(port: u16) -> String {
    format!(
        "schema: qaren/1\nname: nuc-android\nplatform: android\ncandidate:\n  project_root: test-app\n  app_id: com.rndevagent.testapp\n  revision: HEAD\nmetro:\n  port: {port}\nandroid:\n  ssh_host: nuc\n  farm_path: bin/android-farm\n  slot: 1\n  adb_server_port: 15037\n"
    )
}

pub fn scenario_from(yaml: &str) -> Scenario {
    let scenario: Scenario = serde_yaml::from_str(yaml).unwrap();
    scenario.validate().unwrap();
    scenario
}

pub fn identity(pid: i32, started_at: &str) -> PidIdentity {
    PidIdentity {
        pid,
        started_at: started_at.to_string(),
        started_utc: None,
        command: qaren::redact::OutputText::from_output("node metro"),
    }
}

// Every live process of the session or group numbered `leader`: a counter that stands still also fits a stopped
// process, this does not.
pub fn live(leader: i32) -> Vec<i32> {
    let listed = std::process::Command::new("/bin/ps")
        .args(["-A", "-o", "pid=,pgid=,stat="])
        .output()
        .unwrap();
    live_in(&String::from_utf8(listed.stdout).unwrap(), leader)
}

pub fn live_in(listed: &str, leader: i32) -> Vec<i32> {
    listed
        .lines()
        .filter_map(|line| {
            let row: Vec<&str> = line.split_whitespace().collect();
            let pid: i32 = row[0].parse().unwrap();
            // Group -1, as ps prints it: Linux shows it for a process that it removes, but for a moment also for a
            // living one that another of its threads replaces.
            let group = match row[1] {
                // SAFETY: getpgid only reads.
                "4294967295" => looked_up(pid, unsafe { libc::getpgid(pid) })?,
                // With `l` there are more threads, and only the first has ended.
                _ if row[2].starts_with('Z') && !row[2].contains('l') => return None,
                group => group.parse().unwrap(),
            };
            (group == leader || session_of(pid) == Some(leader)).then_some(pid)
        })
        .collect()
}

pub fn session_of(pid: i32) -> Option<i32> {
    // SAFETY: getsid only reads.
    looked_up(pid, unsafe { libc::getsid(pid) })
}

// What getpgid or getsid just answered about `pid`; None for a process that is gone. A refusal says nothing about the
// process, so it fails the test.
fn looked_up(pid: i32, answer: i32) -> Option<i32> {
    if answer >= 0 {
        return Some(answer);
    }
    let why = std::io::Error::last_os_error();
    assert_eq!(why.raw_os_error(), Some(libc::ESRCH), "{pid}: {why}");
    None
}

pub fn none_live(leader: i32) -> bool {
    within_3s(|| live(leader).is_empty())
}

// Only a look that starts after the 3 seconds can say no: a slow ps hands over a list that is already old.
pub fn within_3s(mut done: impl FnMut() -> bool) -> bool {
    let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let last = std::time::Instant::now() > until;
        if done() {
            return true;
        }
        if last {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

// What run.json named when the held command `pid` was let run.
pub fn resources_at_start(mock: &MockRunner, pid: i32) -> qaren::runrecord::Resources {
    let start = mock.started_held.iter().find(|(held, _)| *held == pid);
    let (_, saved) = start.expect("the command must be held, then let run");
    serde_json::from_str::<RunRecord>(saved).unwrap().resources
}

// The run's own qaren, process 999 in base_record, is proven gone. Cleanup asks this before anything else.
pub fn owner_gone(mock: &mut MockRunner) {
    mock.expect_run("ps -p 999 -o lstart=", CmdOutput::success(""));
}

pub fn base_record(
    repo_root: &std::path::Path,
    yaml: &str,
    run_id: &str,
    phase: Phase,
) -> RunRecord {
    let scenario = scenario_from(yaml);
    RunRecord {
        schema: RUN_SCHEMA.to_string(),
        run_id: run_id.to_string(),
        created_at: "2026-08-12T16:00:00Z".to_string(),
        machine: None,
        scenario,
        scenario_path: repo_root.join("scenario.yaml"),
        scenario_sha256: "0".repeat(64),
        plan_sha256: None,
        plan_marker_lines: None,
        candidate: Candidate {
            repo_root: repo_root.to_path_buf(),
            project_root: repo_root.join("test-app"),
            app_root: None,
            app_id: "com.rndevagent.testapp".to_string(),
            git_sha: "b".repeat(40),
            git_dirty: false,
            lockfile_sha256: Some("c".repeat(64)),
            worktree_fingerprint: Some(
                qaren::candidate::worktree_fingerprint(repo_root, "", &Default::default()).unwrap(),
            ),
            package_manager: None,
        },
        phase,
        substage: None,
        prepare: Some(identity(999, "Wed Aug 12 15:00:00 2026")),
        // Only phases reached after build planning carry a recorded plan,
        // matching what production records can actually contain.
        build: matches!(phase, Phase::Building | Phase::Ready | Phase::Cleaned).then(|| {
            qaren::buildplan::BuildPlan {
                decision: qaren::buildplan::BuildDecision::Clean,
                fingerprint: format!("rnfp1:{}", "e".repeat(64)),
                reason: qaren::redact::OutputText::from_output("no native cache state recorded for this worktree/app; compatibility is unprovable"
                        ),
                evidence: Vec::new(),
                artifact: None,
                regenerate_native_dir: false,
                source: None,
                supplied_path: None,
                native_source_proof: None,
            }
        }),
        handoff: None,
        resources: Default::default(),
        failure: None,
        history: Vec::new(),
        terminal: None,
        held: None,
        build_lock: None,
        build_lock_waits: Vec::new(),
        runtime_version: None,
        metro_bind: None,
        play_protect: None,
        app_process: None,
        mock: None,
        continuation: None,
        pace_ms: None,
    }
}

pub const APP_CLIP_ID: &str = "com.rndevagent.testapp.Clip";

pub fn ios_app_info() -> String {
    ios_app_info_of("com.rndevagent.testapp")
}

pub fn ios_app_info_of(bundle_id: &str) -> String {
    serde_json::json!({
        "CFBundleIdentifier": bundle_id,
        "CFBundlePackageType": "APPL",
        "CFBundleSupportedPlatforms": ["iPhoneSimulator"],
        "CFBundleExecutable": "binary",
        "CFBundleURLTypes": [{"CFBundleURLSchemes": ["rndatest"]}]
    })
    .to_string()
}

pub fn write_ios_app(path: &std::path::Path) {
    write_ios_app_of(path, "com.rndevagent.testapp");
}

pub fn write_ios_app_of(path: &std::path::Path, bundle_id: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path).unwrap();
    std::fs::write(path.join("Info.plist"), ios_app_info_of(bundle_id)).unwrap();
    std::fs::write(path.join("binary"), b"mock simulator executable").unwrap();
    std::fs::set_permissions(path.join("binary"), std::fs::Permissions::from_mode(0o755)).unwrap();
}

pub fn write_ios_workspace(root: &std::path::Path, workspace: &str) {
    let path = root.join(workspace);
    std::fs::create_dir_all(&path).unwrap();
    std::fs::write(path.join("contents.xcworkspacedata"), "<Workspace/>").unwrap();
    std::fs::write(root.join("ios/Podfile"), "platform :ios, '15.0'\n").unwrap();
}

pub const IOS_NATIVE_FILES: &str = "test-app/ios/Podfile\0";
pub const APP_RUNNING: &str = "512\t0\tUIKitApplication:com.rndevagent.testapp[abc]";

pub fn script_ios_app_verification(mock: &mut MockRunner) {
    mock.expect_run("plutil", CmdOutput::success(&ios_app_info()));
    mock.expect_run(
        "vtool -show-build",
        CmdOutput::success("Load command 9\n cmd LC_BUILD_VERSION\n platform IOSSIMULATOR\n"),
    );
    mock.expect_run("otool -L", CmdOutput::success("test.app/binary:\n"));
    mock.expect_run("nm -j -U", CmdOutput::success(IOS_LAUNCHER_SYMBOLS));
    mock.expect_run(
        "otool -v -s __TEXT __cstring",
        CmdOutput::success("0000000100012345  --initialUrl\n"),
    );
}

pub const IOS_LAUNCHER_SYMBOLS: &str = "+[EXDevLauncherController initialUrlFromProcessInfo]\n-[EXDevLauncherController start:launchOptions:]\n-[EXDevLauncherController loadApp:withProjectUrl:onSuccess:onError:]\n";

pub const IOS_BUILD_HELP: &str = "Usage\n  npx expo run:ios\nOptions\n  --no-bundler                     Skip starting the Metro bundler\n  -d, --device [device]            Device name, UDID, or \"generic\" for build-only\n  -o, --output <path>              Directory to output the built app binary\n";

// The label of each start of a pnpm app's own `expo` or `node`, after proving that it goes through QaReN's script once,
// also when the command is asked for a second time, and that no other command does.
pub fn app_starts(calls: &[qaren::exec::CmdSpec]) -> Vec<String> {
    let mut labels = Vec::new();
    for call in calls {
        let started = call.started();
        let scripts = |spec: &qaren::exec::CmdSpec| spec.args.iter().filter(|arg| arg.contains("qaren-stop $1")).count();
        assert_eq!(scripts(call), 0, "{}: the command a person reads stays short", call.label);
        assert_eq!(started.started().args, started.args, "{}", call.label);
        let words: Vec<&str> = std::iter::once(call.program.as_str())
            .chain(call.args.iter().map(String::as_str))
            .filter(|word| !word.starts_with("--config."))
            .collect();
        let own = words.iter().any(|word| word.ends_with("node_modules/.bin/expo"))
            || words.windows(3).any(|w| w[0] == "pnpm" && w[1] == "exec" && matches!(w[2], "expo" | "node"));
        assert_eq!(scripts(&started), usize::from(own), "{}: {}", call.label, call.rendered());
        if own {
            labels.push(call.label.clone());
        }
    }
    labels
}

pub fn script_ios_deps(mock: &mut MockRunner) {
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("expo run:ios --help", CmdOutput::success(IOS_BUILD_HELP));
}

// `prepublish` scripts the drift checks that run under the build lock before cache publication.
pub fn script_finite_ios_build(mock: &mut MockRunner, prepublish: impl FnOnce(&mut MockRunner)) {
    script_finite_ios_build_with(mock, "expo run:ios", prepublish);
}

pub fn script_finite_ios_build_with(
    mock: &mut MockRunner,
    command: &str,
    prepublish: impl FnOnce(&mut MockRunner),
) {
    script_finite_ios_build_launch(
        mock,
        command,
        CmdOutput::success(""),
        prepublish,
        |m| script_proven_install(m, CmdOutput::success("")),
        script_ios_launch,
    );
}

pub fn script_finite_ios_build_launch(
    mock: &mut MockRunner,
    command: &str,
    defaults: CmdOutput,
    prepublish: impl FnOnce(&mut MockRunner),
    install: impl FnOnce(&mut MockRunner),
    launch: impl FnOnce(&mut MockRunner),
) {
    script_finite_ios_build_only(mock, command);
    prepublish(mock);
    script_ios_after_publish(mock, defaults, install, launch);
}

// The gated native build and its artifact verification, all under the build lock.
pub fn script_finite_ios_build_only(mock: &mut MockRunner, command: &str) {
    mock.expect_spawn_piped(command, 5000, "", Some(0));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    script_ios_app_verification(mock);
}

// The same, for a build that runs `after_ms` on the scripted clock before it exits 0.
pub fn script_finite_ios_build_exiting_after(mock: &mut MockRunner, command: &str, after_ms: u64) {
    mock.expect_spawn_piped_exiting_after(command, 5000, 0, after_ms);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    script_ios_app_verification(mock);
}

// After the lock is released: re-verify the published artifact, start Metro, install and launch.
pub fn script_ios_after_publish(
    mock: &mut MockRunner,
    defaults: CmdOutput,
    install: impl FnOnce(&mut MockRunner),
    launch: impl FnOnce(&mut MockRunner),
) {
    script_ios_app_verification(mock);
    script_ios_metro_spawn(mock);
    install(mock);
    script_ios_metro_wait_and_launch_with(mock, defaults, launch);
}

pub const CREATED_UDID: &str = "AAAABBBB-1111-2222-3333-444455556666";

pub fn sim_inventory(udid: &str, state: &str) -> String {
    serde_json::json!({"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-4": [{
        "udid": udid,
        "name": "qaren-sim",
        "state": state,
        "isAvailable": true,
        "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
    }]}})
    .to_string()
}

// Each install attempt first proves the created simulator is still Booted.
pub fn script_install_proof(mock: &mut MockRunner) {
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&sim_inventory(CREATED_UDID, "Booted")),
    );
}

pub fn script_proven_install(mock: &mut MockRunner, output: CmdOutput) {
    script_install_proof(mock);
    mock.expect_run("simctl install", output);
}

pub fn script_ios_install_and_launch(mock: &mut MockRunner) {
    script_ios_install_and_launch_with(mock, CmdOutput::success(""));
}

pub fn script_devmenu_defaults(mock: &mut MockRunner, result: CmdOutput) {
    for _ in 0..3 {
        mock.expect_run("defaults write", result.clone());
    }
}

pub fn script_ios_install_and_launch_with(mock: &mut MockRunner, defaults: CmdOutput) {
    script_ios_app_verification(mock);
    script_ios_metro_spawn(mock);
    script_proven_install(mock, CmdOutput::success(""));
    script_ios_metro_wait_and_launch(mock, defaults);
}

pub fn script_ios_metro_spawn(mock: &mut MockRunner) {
    script_ios_metro_spawn_with_options(mock, CmdOutput::success("undefined\n"));
}

pub fn script_ios_metro_spawn_with_options(mock: &mut MockRunner, output: CmdOutput) {
    mock.expect_run("pnpm config get node-options", output);
    mock.expect_spawn(
        "expo start",
        qaren::exec::Spawned {
            pid: 6000,
            pgid: 6000,
        },
    );
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("node expo start"));
}

pub fn script_ios_metro_cleanup(mock: &mut MockRunner) {
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    mock.expect_run("lstart=", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

// Hints only the bind observation's commands contain: the listener read and the two `/status` probes.
pub const LISTEN_READ: &str = "-nP -iTCP:";
pub const V4_PROBE: &str = "%{http_code} http://127.0.0.1:";
pub const V6_PROBE: &str = "-g http://[::1]:";

// `lsof -nP -iTCP:<port> -sTCP:LISTEN` with one row per (pid, NAME), as measured on macOS.
pub fn listening(rows: &[(i32, &str)]) -> CmdOutput {
    let mut out =
        String::from("COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME\n");
    for (pid, name) in rows {
        out.push_str(&format!(
            "node    {pid} user   21u  IPv4 0x1d2e3f4a5b6c7d8e      0t0  TCP {name} (LISTEN)\n"
        ));
    }
    CmdOutput::success(&out)
}

// curl -w '\n%{http_code}' appends the status code on its own line.
pub fn packager_running() -> CmdOutput {
    CmdOutput::success("packager-status:running\n200")
}

// A child spawned by another test can keep a dropped listener alive until exec.
// Bind the client explicitly so Linux cannot reuse its port for a self-connect.
// Connect it so macOS refuses a new connection instead of silently dropping it.
pub fn with_refused_port<T>(probe: impl FnOnce(u16) -> T) -> T {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    #[cfg(target_os = "linux")]
    let kind = libc::SOCK_STREAM | libc::SOCK_CLOEXEC;
    #[cfg(not(target_os = "linux"))]
    let kind = libc::SOCK_STREAM;
    let raw = unsafe { libc::socket(libc::AF_INET, kind, 0) };
    assert!(raw >= 0, "socket: {}", std::io::Error::last_os_error());
    // A successful socket call returns a fresh descriptor with no other owner.
    let fd = unsafe { OwnedFd::from_raw_fd(raw) };
    #[cfg(not(target_os = "linux"))]
    assert_eq!(
        unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) },
        0,
        "fcntl: {}",
        std::io::Error::last_os_error()
    );
    let len = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
    let mut addr = libc::sockaddr_in {
        #[cfg(target_os = "macos")]
        sin_len: len as u8,
        sin_family: libc::AF_INET as libc::sa_family_t,
        sin_port: 0,
        sin_addr: libc::in_addr {
            s_addr: libc::INADDR_LOOPBACK.to_be(),
        },
        sin_zero: [0; 8],
    };
    // The address and length describe the same live IPv4 structure.
    let result = unsafe { libc::bind(fd.as_raw_fd(), std::ptr::from_ref(&addr).cast(), len) };
    assert_eq!(result, 0, "bind: {}", std::io::Error::last_os_error());

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    addr.sin_port = listener.local_addr().unwrap().port().to_be();
    let result = unsafe { libc::connect(fd.as_raw_fd(), std::ptr::from_ref(&addr).cast(), len) };
    assert_eq!(result, 0, "connect: {}", std::io::Error::last_os_error());
    let socket = std::net::TcpStream::from(fd);
    probe(socket.local_addr().unwrap().port())
}

pub fn connection_refused() -> CmdOutput {
    CmdOutput {
        stdout: "\n000".into(),
        ..CmdOutput::failed(7, "")
    }
}

pub fn probe_timed_out() -> CmdOutput {
    CmdOutput {
        stdout: "\n000".into(),
        ..CmdOutput::failed(28, "")
    }
}

// One turn of the iOS wait once the port is ours: QaReN's Metro answers on 127.0.0.1 only, and the
// listener read after that answer shows 127.0.0.1 only.
pub fn script_metro_bind_ready(mock: &mut MockRunner) {
    script_metro_bind_ready_then(mock, listening(&[(6001, "127.0.0.1:8791")]));
}

// The ready turn of a first iOS start, with the listener read taken after Metro answered.
pub fn script_metro_bind_ready_then(mock: &mut MockRunner, after_answer: CmdOutput) {
    mock.expect_run(LISTEN_READ, listening(&[(6001, "127.0.0.1:8791")]));
    mock.expect_run(V4_PROBE, packager_running());
    mock.expect_run(V6_PROBE, connection_refused());
    mock.expect_run(LISTEN_READ, after_answer);
}

// A wait turn whose Metro holds the port but answers on neither address yet.
pub fn script_metro_bind_not_ready(mock: &mut MockRunner) {
    mock.expect_run(LISTEN_READ, listening(&[(6001, "127.0.0.1:8791")]));
    mock.expect_run(V4_PROBE, connection_refused());
    mock.expect_run(V6_PROBE, connection_refused());
}

// Metro answers on [::1] only: the turn's reads, two more IPv4 looks and the last listener read.
pub fn script_metro_bind_ipv6_only(mock: &mut MockRunner, port: u16) {
    let v6 = format!("[::1]:{port}");
    mock.expect_run(LISTEN_READ, listening(&[(6001, &v6)]));
    mock.expect_run(V4_PROBE, connection_refused());
    mock.expect_run(V6_PROBE, packager_running());
    mock.expect_run(V4_PROBE, connection_refused());
    mock.expect_run(V4_PROBE, probe_timed_out());
    mock.expect_run(LISTEN_READ, listening(&[(6001, &v6)]));
}

pub fn script_ios_metro_wait_and_launch(mock: &mut MockRunner, defaults: CmdOutput) {
    script_ios_metro_wait_and_launch_with(mock, defaults, script_ios_launch);
}

pub fn script_ios_launch(mock: &mut MockRunner) {
    mock.expect_run(
        "simctl launch --terminate-running-process",
        CmdOutput::success(""),
    );
}

pub fn script_ios_metro_wait_and_launch_with(
    mock: &mut MockRunner,
    defaults: CmdOutput,
    launch: impl FnOnce(&mut MockRunner),
) {
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    script_metro_bind_ready(mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    script_devmenu_defaults(mock, defaults);
    launch(mock);
}

#[derive(Default)]
pub struct IosBuildRunner {
    pub inner: MockRunner,
    pub timeouts: std::collections::VecDeque<(String, u64)>,
    pub omit_app: bool,
    pub cache_publication_fault: Option<PathBuf>,
    pub ambiguous_app: bool,
    // Xcode also leaves the project's App Clip in the products directory.
    pub app_clip: bool,
    pub workspace_mutation: Option<WorkspaceMutation>,
    pub build_log: Option<String>,
    // Written to the Metro log when the run starts Metro.
    pub metro_log: Option<String>,
    // The listen pin rewrote a listen in the dev server: its marker is written when Metro starts.
    pub listen_pin_applied: bool,
    pub build_spawn_fault: Option<BuildSpawnFault>,
    pub symlink_build_root: Option<&'static str>,
    // Answers the next app-container probe with the last installed bundle path.
    pub container_is_installed_app: bool,
    // Called before each run command, e.g. to inspect the durable record at the moment of an effect.
    pub observe: Option<Box<dyn FnMut(&qaren::exec::CmdSpec) + Send>>,
    // The child with this label really starts, through the production runner and its log helper.
    pub real_piped: Option<(String, qaren::exec::RealRunner)>,
    // (label, stand-in argv): a gated command with this label really starts the stand-in through the production
    // start gate; once it has started, every ps read runs for real so cleanup sees the real group.
    pub real_gated: Option<(String, Vec<String>)>,
    // The process group the gated stand-in ran in.
    pub gated_group: Option<i32>,
    // (log file name, runner): the start that writes this log really runs in its own group, through the production
    // runner and its log helper. From then on every ps read runs for real, and nothing listens on a port.
    pub real_group: Option<(String, qaren::exec::RealRunner)>,
    // After the gated stand-in started, the process-group inventory cannot be read.
    pub gated_inventory_fails: bool,
    // A private command with this label runs for real, such as npm reading its own configuration.
    pub real_private: Option<String>,
    // How the owned simulator answers lane reads; an answered write always succeeds.
    pub lane: Lane,
    // The lane settings a write reached, as indexes into lane_defaults(); a write that hit its limit reached none.
    lane_written: std::collections::BTreeSet<usize>,
    // Simulator.app's host keyboard is connected to the lane.
    pub hardware_keyboard: bool,
    pub hardware_keyboard_stuck: bool,
    pub hardware_keyboard_missing: bool,
    pub hardware_keyboard_read: Option<CmdOutput>,
    // The run is cancelled once this file exists, such as the final report.
    pub cancel_once_exists: Option<PathBuf>,
    // The built core answers the preflights and runs the walk, on an app its walk fixture plays.
    pub built_core: Option<BuiltCore>,
    pub no_random_source: bool,
    // The build lock the last native build ran under, checked again when Metro starts.
    build_lock_dir: Option<PathBuf>,
    // The disposable home every real manager child of this runner reads its settings from.
    manager_home: Option<TempRepo>,
    // What the run lets its children receive, passed on to every real runner here.
    pub policy: qaren::redact::ChildPolicy,
}

impl IosBuildRunner {
    fn isolated(&mut self, spec: &qaren::exec::CmdSpec) -> qaren::exec::CmdSpec {
        let home = self.manager_home.get_or_insert_with(|| temp_dir("qaren-manager-home"));
        isolated_manager(spec, home)
    }
}

// A real npm or Corepack child in a test reads no setting of the person running the tests and reaches no
// network: every inherited npm and Corepack variable is removed, its home, user and global settings and cache
// are inside `home`, which starts empty, and npm works offline without audit or funding requests while Corepack may
// neither download nor pin a release. Test apps install only local packages. A control the spec sets itself keeps
// its value, and the app's own settings files still count, as they do for a user.
pub fn isolated_manager(spec: &qaren::exec::CmdSpec, home: &Path) -> qaren::exec::CmdSpec {
    let path = |name: &str| home.join(name).to_string_lossy().into_owned();
    let mut spec = spec
        .clone()
        .env("HOME", &home.to_string_lossy())
        .env("XDG_CONFIG_HOME", &path(".config"))
        .env("npm_config_userconfig", &path(".npmrc"))
        .env("npm_config_globalconfig", &path("global-npmrc"))
        .env("npm_config_cache", &path("npm-cache"));
    for (name, value) in [
        ("npm_config_update_notifier", "false"),
        ("npm_config_offline", "true"),
        ("npm_config_audit", "false"),
        ("npm_config_fund", "false"),
        ("COREPACK_ENABLE_NETWORK", "0"),
        ("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0"),
        ("COREPACK_ENABLE_AUTO_PIN", "0"),
    ] {
        if !spec.env.iter().any(|(key, _)| key == name) {
            spec = spec.env(name, value);
        }
    }
    // A removal applies after every value the spec sets, so only inherited names the spec does not set are removed.
    for (name, _) in std::env::vars_os() {
        let name = name.to_string_lossy().into_owned();
        if tester_setting(&name) && !spec.env.iter().any(|(key, _)| *key == name) {
            spec = spec.env_remove(&name);
        }
    }
    spec
}

// A variable of the person running the tests that a manager child or Node would read: npm and Corepack
// settings, and the proxy and Node settings through which Node 24 would send a loopback request to another server,
// in any case.
pub fn tester_setting(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ["npm_config_", "corepack_"].iter().any(|prefix| lower.starts_with(prefix))
        || ["http_proxy", "https_proxy", "all_proxy", "no_proxy", "node_use_env_proxy", "node_options"].contains(&lower.as_str())
}

// The platform of the Node.js on PATH, as npm's own process reads it, with none of the tester's settings.
pub fn node_platform() -> String {
    let home = temp_dir("qaren-node-platform-home");
    let probe = qaren::package_manager::npm_platform_spec(&home);
    let output = qaren::exec::Runner::run(&mut qaren::exec::RealRunner::new(), &isolated_manager(&probe, &home));
    assert!(output.ok(), "{}", output.summary());
    output.stdout
}

// Runs one test of the current test binary again in a process that inherits the settings a tester's machine could hold
// for npm and Corepack: a home and user settings that turn npm's install modes and scripts around and name an
// unreachable registry and another cache, the same as variables in two spellings, Corepack's network turned on, a proxy
// Node is told to use, and a file Node is told to load first. A test whose results stay the same, which never touches
// that cache, sends nothing to that proxy and never loads that file, reads none of them. The test must run, not skip.
pub fn rerun_with_inherited_manager_settings(test: &str) {
    let home = temp_dir("qaren-inherited-manager-home");
    let cache = home.join("inherited-npm-cache");
    let rc = "registry=http://127.0.0.1:9/\noffline=false\nignore-scripts=true\ndry-run=true\npackage-lock-only=true\n";
    std::fs::write(home.join(".npmrc"), rc).unwrap();
    std::fs::write(home.join("inherited-npmrc"), rc).unwrap();
    std::fs::write(home.join("inherited-global-npmrc"), rc).unwrap();
    // A proxy that would receive any request a child sends through the tester's proxy settings. No loopback address
    // is excluded from it, and Node is told to use it.
    let proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    proxy.set_nonblocking(true).unwrap();
    let proxy_address = format!("http://{}", proxy.local_addr().unwrap());
    let preload = home.join("inherited-preload.cjs");
    let preloaded = home.join("inherited-preload-ran");
    std::fs::write(&preload, format!("require('fs').appendFileSync({preloaded:?}, process.argv.join(' ') + '\\n');\n")).unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture"])
        .env("HOME", &*home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("npm_config_userconfig", home.join("inherited-npmrc"))
        .env("npm_config_globalconfig", home.join("inherited-global-npmrc"))
        .env("npm_config_cache", &cache)
        .env("npm_config_registry", "http://127.0.0.1:9/")
        .env("npm_config_offline", "false")
        .env("npm_config_ignore_scripts", "true")
        .env("NPM_CONFIG_DRY_RUN", "true")
        .env("npm_config_package_lock_only", "true")
        .env("COREPACK_ENABLE_NETWORK", "1")
        .env("COREPACK_ENABLE_AUTO_PIN", "1")
        .env("HTTP_PROXY", &proxy_address)
        .env("https_proxy", &proxy_address)
        .env("ALL_PROXY", &proxy_address)
        .env("NO_PROXY", "")
        .env("NODE_USE_ENV_PROXY", "1")
        .env("NODE_OPTIONS", format!("--require={preload:?}"))
        .output()
        .unwrap();
    let mut proxied = 0;
    loop {
        match proxy.accept() {
            Ok(_) => proxied += 1,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => panic!("the stand-in proxy failed to accept: {error}"),
        }
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && stdout.contains("1 passed"), "{stdout}{}", String::from_utf8_lossy(&output.stderr));
    // A test that skips because its npm did not answer proves nothing about the settings that npm read.
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.contains("skipping:"), "{test} skipped: {stderr}");
    assert!(!cache.exists(), "a manager child used the inherited cache");
    assert_eq!(proxied, 0, "{test} sent a request through the inherited proxy");
    let loaded = std::fs::read_to_string(&preloaded).unwrap_or_default();
    assert!(loaded.is_empty(), "{test} started a Node that loaded the inherited file: {loaded}");
}

// The saved block of `✓ "Email"` and `Tap "Log in"`, as QaReN writes it.
pub const MOCK_LOGIN: &str = r#"appId: com.rndevagent.testapp
---
# id: login
# intent: login
# status: active
# appId: com.rndevagent.testapp
# plan: login
# planHash: 72a2c7e01487dd600c7dd5fe312b50d5bdc251ca2599e618fede9b319ff514dd
# platform: ios

# ✓ "Email"
- assertVisible: { text: "Email" }
# 1. Tap "Log in"
- tapOn: { id: "login-screen" }
"#;

pub struct BuiltCore {
    runner: qaren::exec::RealRunner,
    // What the played app does: a `Script` of qaren-core's mock-walk-fixture.ts, or null for a walk
    // the test scripts itself.
    script: serde_json::Value,
}

const WALK_FIXTURE: &str = "test/unit/qa/mock-walk-fixture.ts";

impl BuiltCore {
    pub fn playing(script: serde_json::Value) -> Self {
        Self {
            runner: qaren::exec::RealRunner::with_log_executable(PathBuf::from(env!(
                "CARGO_BIN_EXE_qaren"
            ))),
            script,
        }
    }

    fn spec(&self, asked: &qaren::exec::CmdSpec, entry: &str) -> qaren::exec::CmdSpec {
        let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core");
        let mut spec = asked.clone();
        spec.program = "node".into();
        for arg in &mut spec.args {
            if arg.ends_with("/qa/walk.js") {
                *arg = core.join(entry).to_string_lossy().into_owned();
            }
        }
        spec.env
            .push(("QAREN_MOCK_FIXTURE".into(), self.script.to_string()));
        spec
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
pub enum Lane {
    #[default]
    Pinned,
    // A fresh simulator: each setting is unpinned until its own write.
    Fresh,
    // Keeps reading unpinned whatever is written.
    Stuck,
}

// A `defaults export` plist for one lane domain, with every pinned value or none.
pub fn lane_export(domain: &str, pinned: bool) -> String {
    lane_export_of(domain, |_| pinned)
}

fn lane_export_of(domain: &str, pinned: impl Fn(usize) -> bool) -> String {
    let index = usize::from(domain != "-g");
    let body: String = qaren::adapters::ios::lane_defaults()
        .into_iter()
        .enumerate()
        .filter(|(entry, (domain, ..))| *domain == index && pinned(*entry))
        .map(|(_, (_, key, _, exported))| format!("\t<key>{key}</key>\n\t{exported}\n"))
        .collect();
    format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n{body}</dict>\n</plist>\n")
}

// A pinned lane on a plain MockRunner: both domain reads, nothing written.
pub fn script_pinned_lane(mock: &mut MockRunner) {
    mock.environment
        .insert("HOME".into(), "/hermetic-home".into());
    for domain in ["-g", "com.apple.Preferences"] {
        mock.expect_run(
            "defaults export",
            CmdOutput::success(&lane_export(domain, true)),
        );
    }
    mock.expect_run("PlistBuddy", CmdOutput::success("false\n"));
}

#[derive(Clone)]
pub enum WorkspaceMutation {
    Remove(PathBuf),
    Symlink(PathBuf),
}

#[derive(Clone, Copy)]
pub enum BuildSpawnFault {
    Error,
    ErrorWithSaveFailure,
    Interrupted,
}

impl IosBuildRunner {
    pub fn new() -> Self {
        let mut runner = Self::default();
        runner
            .inner
            .environment
            .insert("HOME".into(), "/hermetic-home".into());
        runner
    }
}

impl std::ops::Deref for IosBuildRunner {
    type Target = MockRunner;
    fn deref(&self) -> &MockRunner {
        &self.inner
    }
}

impl std::ops::DerefMut for IosBuildRunner {
    fn deref_mut(&mut self) -> &mut MockRunner {
        &mut self.inner
    }
}

struct BuildStart {
    stdin: Box<dyn std::io::Write + Send>,
    label: String,
    run_dir: PathBuf,
    output: Option<PathBuf>,
    xcode: bool,
    ambiguous_app: bool,
    app_clip: bool,
    workspace_mutation: Option<WorkspaceMutation>,
}

impl std::io::Write for BuildStart {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        assert_eq!(bytes, b"start\n");
        let record: RunRecord =
            serde_json::from_slice(&std::fs::read(self.run_dir.join("run.json")).unwrap()).unwrap();
        let Some(qaren::runrecord::BuildProcess::Running {
            pgid,
            identity: Some(_),
        }) = record.resources.build_process()
        else {
            panic!("the build group must be recorded before opening the gate");
        };
        if self.label == "expo-prebuild" {
            let slot = record
                .resources
                .build_slot
                .as_ref()
                .expect("prebuild must hold the machine build slot before opening the gate");
            assert!(matches!(slot.work, qaren::runrecord::BuildSlotWork::Finite));
            assert!(slot.lock.lock_dir.ends_with("native-build-slot"));
            let holder = qaren::buildplan::read_holder(&slot.lock.lock_dir)
                .expect("prebuild machine slot must be held on disk");
            assert_eq!(holder.holder, slot.lock.holder);
            assert_eq!(holder.run_id, record.run_id);
            assert_eq!(holder.group, Some(*pgid));
        }
        // Metro starts only after the build lock is released.
        assert!(record.resources.metro.is_none());
        let lock = record.resources.build_lock.unwrap();
        assert_eq!(
            qaren::buildplan::read_holder(&lock.lock_dir)
                .unwrap()
                .run_id,
            record.run_id
        );
        if record.scenario.name == "check" || record.resources.device_borrowed {
            let lease = record
                .resources
                .lease
                .as_ref()
                .expect("check owns a device lease");
            assert_eq!(
                qaren::buildplan::read_holder(&lease.lock_dir)
                    .unwrap()
                    .run_id,
                record.run_id
            );
        }
        // The borrowed arm: prebuild generates the Gradle project, Gradle writes the debug APK.
        if record.scenario.android_emulator.is_some() || record.scenario.android_device.is_some() {
            let android = record.candidate.project_root.join("android");
            match self.label.as_str() {
                "expo-prebuild" => {
                    std::fs::create_dir_all(&android).unwrap();
                    std::fs::write(android.join("gradlew"), "#!/bin/sh\n").unwrap();
                }
                "gradle-assemble" => {
                    let apk = android.join("app/build/outputs/apk/debug");
                    std::fs::create_dir_all(&apk).unwrap();
                    std::fs::write(apk.join("app-debug.apk"), "built apk").unwrap();
                }
                _ => {}
            }
        }
        if let Some(output) = &self.output {
            write_ios_app(&output.join("testapp.app"));
            if self.ambiguous_app {
                write_ios_app(&output.join("other.app"));
            }
            if self.app_clip {
                write_ios_app_of(&output.join("testappClip.app"), APP_CLIP_ID);
            }
        }
        if self.xcode {
            let derived = self
                .run_dir
                .join("ios-derived-data/Build/Intermediates.noindex");
            std::fs::create_dir_all(&derived).unwrap();
            std::fs::write(derived.join("compile.o"), "intermediate").unwrap();
            std::fs::write(self.run_dir.join("ios-build/libNative.a"), "library").unwrap();
        }
        if let Some(mutation) = &self.workspace_mutation {
            let path = match mutation {
                WorkspaceMutation::Remove(path) | WorkspaceMutation::Symlink(path) => path,
            };
            std::fs::remove_dir_all(path).unwrap();
            if matches!(mutation, WorkspaceMutation::Symlink(_)) {
                let replacement = path.with_extension("replacement");
                std::fs::create_dir(&replacement).unwrap();
                std::fs::write(replacement.join("contents.xcworkspacedata"), "<Workspace/>")
                    .unwrap();
                std::os::unix::fs::symlink(replacement, path).unwrap();
            }
        }
        self.stdin.write(bytes)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.stdin.flush()
    }
}

impl qaren::exec::Runner for IosBuildRunner {
    fn restrict_children(&mut self, policy: &qaren::redact::ChildPolicy) {
        self.policy = policy.clone();
        for (_, real) in self.real_piped.iter_mut().chain(&mut self.real_group) {
            real.restrict_children(policy);
        }
    }
    fn start_stop(&mut self, pid: i32) -> Option<qaren::pnpm_start::StartStop> {
        match self.real_group.as_mut().filter(|_| self.gated_group == Some(pid)) {
            Some((_, real)) => real.start_stop(pid),
            None => self.inner.start_stop(pid),
        }
    }
    fn private_terminal(&mut self) -> Result<(), String> {
        self.inner.private_terminal()
    }
    fn left_running(&mut self) -> Option<String> {
        self.inner.left_running()
    }
    fn random_source(&self) -> &Path {
        Path::new(if self.no_random_source {
            "/nonexistent"
        } else {
            "/dev/urandom"
        })
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.inner.env_var(name)
    }
    fn env_var_os(&self, name: &str) -> Option<std::ffi::OsString> {
        self.inner.env_var_os(name)
    }
    fn env_names(&self) -> Vec<String> {
        self.inner.env_names()
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.inner.adb_server_absent(port)
    }
    fn loopback_refuses(&self, port: u16) -> bool {
        self.inner.loopback_refuses(port)
    }
    fn child_exited(&mut self, pid: i32) -> bool {
        self.inner.child_exited(pid)
    }
    fn host_reading(&mut self) -> Option<qaren::host_capacity::HostReading> {
        self.inner.host_reading()
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.inner.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.inner.adb_server_devices(port)
    }
    fn execute(&mut self, spec: &qaren::exec::CmdSpec, interruptible: bool) -> CmdOutput {
        if let Some(observe) = self.observe.as_mut() {
            observe(spec);
        }
        // The production runner drains its log helpers with every command, so a log is whole after the next one.
        if let Some((_, real)) = self.real_piped.as_mut() {
            real.flush_logs().unwrap();
        }
        if let Some((_, real)) = self.real_group.as_mut() {
            real.flush_logs().unwrap();
            if self.gated_group.is_some() && spec.program == "lsof" {
                self.inner.calls.push(spec.clone());
                return CmdOutput::failed(1, "");
            }
        }
        if self.gated_group.is_some() && spec.program == "ps" {
            self.inner.calls.push(spec.clone());
            if self.gated_inventory_fails && spec.label == "ps-groups" {
                return CmdOutput::failed(1, "ps: operation not permitted");
            }
            return qaren::exec::RealRunner::new().execute(spec, interruptible);
        }
        if self
            .timeouts
            .front()
            .is_some_and(|(label, _)| label == &spec.label)
        {
            let (_, duration_ms) = self.timeouts.pop_front().unwrap();
            assert!(duration_ms <= spec.timeout_seconds * 1000);
            self.inner.calls.push(spec.clone());
            self.inner
                .sleep(std::time::Duration::from_millis(duration_ms));
            return CmdOutput {
                timed_out: true,
                duration_ms,
                ..Default::default()
            };
        }
        if spec.label == "mkdir-simulator-preferences" {
            self.inner.calls.push(spec.clone());
            return CmdOutput::success("");
        }
        if spec.label == "plistbuddy-hardware-keyboard-write" {
            self.inner.calls.push(spec.clone());
            if self.hardware_keyboard_missing && spec.args[1].starts_with("Set ") {
                return CmdOutput::failed(1, "entry does not exist");
            }
            if !self.hardware_keyboard_stuck {
                self.hardware_keyboard = false;
                self.hardware_keyboard_missing = false;
            }
            return CmdOutput::success("");
        }
        if spec.label == "plistbuddy-hardware-keyboard" {
            self.inner.calls.push(spec.clone());
            if self.hardware_keyboard_missing {
                return CmdOutput::failed(1, "entry does not exist");
            }
            if let Some(output) = &self.hardware_keyboard_read {
                return output.clone();
            }
            return CmdOutput::success(if self.hardware_keyboard {
                "true\n"
            } else {
                "0\n"
            });
        }
        if spec.label == "simctl-lane-defaults" {
            self.inner.calls.push(spec.clone());
            let entry = (0..qaren::adapters::ios::lane_defaults().len())
                .find(|&entry| {
                    qaren::adapters::ios::lane_write_spec(&spec.args[2], entry).args == spec.args
                })
                .expect("a lane write sets one pinned value");
            self.lane_written.insert(entry);
            return CmdOutput::success("");
        }
        if spec.label == "simctl-lane-read" {
            self.inner.calls.push(spec.clone());
            return CmdOutput::success(&lane_export_of(&spec.args[5], |entry| match self.lane {
                Lane::Pinned => true,
                Lane::Fresh => self.lane_written.contains(&entry),
                Lane::Stuck => false,
            }));
        }
        if self.container_is_installed_app && spec.label == "simctl-app-container" {
            self.container_is_installed_app = false;
            let installed = self
                .inner
                .calls
                .iter()
                .rev()
                .find(|call| call.label == "simctl-install")
                .map(|call| call.args[3].clone())
                .expect("an install precedes the container probe");
            self.inner.calls.push(spec.clone());
            return CmdOutput::success(&format!("{installed}\n"));
        }
        self.inner.execute(spec, interruptible)
    }
    fn execute_private(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        if self.real_private.as_deref() == Some(spec.label.as_str()) {
            self.inner.calls.push(spec.clone());
            let isolated = self.isolated(spec);
            let mut real = qaren::exec::RealRunner::new();
            real.restrict_children(&self.policy);
            return real.execute_private(&isolated, input, interruptible);
        }
        // Answered from the bundle the build wrote, so a check that reads the wrong one picks the wrong one.
        if spec.label == "ios-built-app-info" {
            let info = std::fs::read_to_string(spec.args.last().unwrap()).unwrap();
            self.inner.calls.push(spec.clone());
            let mut plutil = MockRunner::new();
            plutil.expect_run("plutil", CmdOutput::success(&info));
            return plutil.execute_private(spec, input, interruptible);
        }
        if spec.label == "ios-app-info" {
            if let Some(root) = self.symlink_build_root.take() {
                let app = PathBuf::from(spec.args.last().unwrap());
                let run_dir = app.parent().unwrap().parent().unwrap().parent().unwrap();
                let source = run_dir.join(root);
                let outside = run_dir.parent().unwrap().join("outside-build").join(root);
                std::fs::rename(&source, &outside).unwrap();
                std::os::unix::fs::symlink(&outside, &source).unwrap();
            }
        }
        if let Some(core) = self
            .built_core
            .as_mut()
            .filter(|_| spec.label == "plan-preflight")
        {
            self.inner.calls.push(spec.clone());
            // Only the fixture has a model to answer a plan's phrases.
            let judged = core.script.get("screens").is_some();
            let spec = core.spec(
                spec,
                if judged {
                    WALK_FIXTURE
                } else {
                    "dist/qa/walk.js"
                },
            );
            return core.runner.execute_private(&spec, input, interruptible);
        }
        self.inner.execute_private(spec, input, interruptible)
    }
    fn spawn_group_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::Spawned> {
        // iOS Metro starts only after the run has released the native-build lock.
        if spec.label == "expo-start" {
            let run_dir = log.parent().unwrap().parent().unwrap();
            let record: RunRecord =
                serde_json::from_slice(&std::fs::read(run_dir.join("run.json")).unwrap()).unwrap();
            if record.scenario.platform == qaren::scenario::Platform::Ios {
                assert!(
                    record.resources.build_lock.is_none(),
                    "Metro started while the run recorded the build lock"
                );
                if let Some(dir) = &self.build_lock_dir {
                    assert!(
                        qaren::buildplan::read_holder(dir)
                            .is_none_or(|held| held.run_id != record.run_id),
                        "Metro started while the build lock still named this run"
                    );
                }
            }
            if let Some(text) = &self.metro_log {
                std::fs::write(log, text).unwrap();
            }
            if self.listen_pin_applied {
                std::fs::write(
                    run_dir.join(qaren::metro_listen_pin::APPLIED_MARKER),
                    "6000 none\n",
                )
                .unwrap();
            }
        }
        if self.real_group.as_ref().is_some_and(|(name, _)| log.ends_with(name)) {
            if let Some(observe) = self.observe.as_mut() {
                observe(spec);
            }
            self.inner.calls.push(spec.clone());
            self.inner.spawned_logs.push(log.to_path_buf());
            let isolated = self.isolated(spec);
            let spawned = self.real_group.as_mut().unwrap().1.spawn_group_unchecked(&isolated, log)?;
            self.inner.held.push(spawned.pid);
            self.gated_group = Some(spawned.pid);
            return Ok(spawned);
        }
        self.inner.spawn_group_unchecked(spec, log)
    }
    fn run_gated(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        opened: &mut dyn FnMut(i32, Option<qaren::runrecord::PidIdentity>) -> bool,
    ) -> (CmdOutput, Option<i32>) {
        let Some((label, argv)) = self.real_gated.clone().filter(|(label, _)| *label == spec.label) else {
            return (self.run(spec), None);
        };
        if let Some(observe) = self.observe.as_mut() {
            observe(spec);
        }
        self.inner.calls.push(spec.clone());
        let args: Vec<&str> = argv[1..].iter().map(String::as_str).collect();
        let mut standin = qaren::exec::CmdSpec::new(&label, &argv[0], &args, spec.timeout_seconds);
        standin.cwd = spec.cwd.clone();
        let gated = &mut self.gated_group;
        qaren::exec::RealRunner::new().run_gated(&standin, &mut |pid, identity| {
            *gated = Some(pid);
            opened(pid, identity)
        })
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.inner.start_held(pid)?;
        let named = resources_at_start(&self.inner, pid);
        let groups = [
            named.metro.map(|r| (r.spawned.pgid, r.identity)),
            named.tunnel.map(|r| (r.spawned.pgid, r.identity)),
            named.adb_server.map(|r| (r.spawned.pgid, r.identity)),
            named.recorder.map(|r| (r.pid.unwrap(), r.birth)),
        ];
        assert!(
            groups.into_iter().flatten().any(|(pgid, identity)| {
                pgid == pid && identity.is_some_and(|identity| identity.pid == pid)
            }),
            "{pid} must be recorded before opening its gate"
        );
        match self.real_group.as_mut().filter(|_| self.gated_group == Some(pid)) {
            Some((_, real)) => real.start_held(pid),
            None => Ok(()),
        }
    }
    fn try_reap(&mut self, pid: i32) -> bool {
        match self.real_group.as_mut().filter(|_| self.gated_group == Some(pid)) {
            Some((_, real)) => real.try_reap(pid),
            None => self.inner.try_reap(pid),
        }
    }
    fn spawn_piped_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        if let Some(observe) = self.observe.as_mut() {
            observe(spec);
        }
        let played = |core: &&mut BuiltCore| spec.label == "core-walk" && !core.script.is_null();
        if let Some(core) = self.built_core.as_mut().filter(played) {
            // The scripted child holds the walk's place among the run's commands, and its process number: a real
            // one can be the number the script gave another process.
            let pid = self.inner.spawn_piped_unchecked(spec, log)?.pid;
            // The app proves itself with what its own launch command gave it, not with the walk's request.
            let launched = self.inner.calls.iter().find_map(|call| {
                let flag =
                    |arg: &String| arg.ends_with("mock-nonce") || arg.ends_with("mock.nonce");
                call.args.iter().skip_while(|arg| !flag(arg)).nth(1)
            });
            core.script["nonce"] = launched
                .expect("the launch carries a nonce")
                .as_str()
                .into();
            let spec = core.spec(spec, WALK_FIXTURE);
            let child = core.runner.spawn_piped_unchecked(&spec, log)?;
            return Ok(qaren::exec::PipedChild { pid, ..child });
        }
        if self.real_piped.as_ref().is_some_and(|(label, _)| *label == spec.label) {
            self.inner.calls.push(spec.clone());
            let isolated = self.isolated(spec);
            return self.real_piped.as_mut().unwrap().1.spawn_piped_unchecked(&isolated, log);
        }
        if let Some(fault) = self
            .build_spawn_fault
            .filter(|_| matches!(spec.label.as_str(), "expo-run-ios" | "xcodebuild-ios"))
        {
            self.inner.calls.push(spec.clone());
            let run_dir = log.parent().unwrap().parent().unwrap();
            let record: RunRecord =
                serde_json::from_slice(&std::fs::read(run_dir.join("run.json")).unwrap()).unwrap();
            assert!(matches!(
                record.resources.build_process(),
                Some(qaren::runrecord::BuildProcess::SpawnPending)
            ));
            match fault {
                BuildSpawnFault::Error => {}
                BuildSpawnFault::ErrorWithSaveFailure => {
                    std::fs::create_dir(
                        run_dir.join(format!(".run.json.tmp.{}", std::process::id())),
                    )
                    .unwrap();
                }
                BuildSpawnFault::Interrupted => panic!("interrupted during build spawn"),
            }
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "build executable unavailable",
            ));
        }
        // After the plan admitted the store root, before the build publishes into it.
        if matches!(spec.label.as_str(), "expo-run-ios" | "xcodebuild-ios") {
            if let Some(path) = self.cache_publication_fault.take() {
                std::fs::write(path, "block cache publication").unwrap();
            }
        }
        let mut child = self.inner.spawn_piped_unchecked(spec, log)?;
        if matches!(
            spec.label.as_str(),
            "expo-run-ios" | "xcodebuild-ios" | "expo-prebuild" | "gradle-assemble"
        ) {
            let run_dir = log.parent().unwrap().parent().unwrap().to_path_buf();
            let record: RunRecord =
                serde_json::from_slice(&std::fs::read(run_dir.join("run.json")).unwrap()).unwrap();
            assert!(matches!(
                record.resources.build_process(),
                Some(qaren::runrecord::BuildProcess::SpawnPending)
            ));
            self.build_lock_dir = record.resources.build_lock.map(|lock| lock.lock_dir);
            if let Some(text) = &self.build_log {
                std::fs::write(log, qaren::redact::redact_secrets(text)).unwrap();
            }
            let output = spec
                .args
                .iter()
                .position(|a| a == "--output")
                .map(|i| PathBuf::from(&spec.args[i + 1]))
                .inspect(|output| assert_eq!(output, &run_dir.join("ios-build")))
                .or_else(|| {
                    (spec.label == "xcodebuild-ios").then(|| {
                        run_dir.join("ios-derived-data/Build/Products/Debug-iphonesimulator")
                    })
                })
                .filter(|_| !self.omit_app);
            child.stdin = Box::new(BuildStart {
                stdin: child.stdin,
                label: spec.label.clone(),
                run_dir,
                output,
                xcode: spec.label == "xcodebuild-ios",
                ambiguous_app: self.ambiguous_app,
                app_clip: self.app_clip,
                workspace_mutation: (spec.label == "expo-prebuild")
                    .then(|| self.workspace_mutation.clone())
                    .flatten(),
            });
        }
        Ok(child)
    }
    fn sleep(&mut self, duration: std::time::Duration) {
        // The scripted clock moves at once; a real child needs real time to reach its exit between polls.
        if self.real_piped.is_some() || self.real_group.is_some() {
            std::thread::sleep(duration.min(std::time::Duration::from_millis(20)));
        }
        self.inner.sleep(duration);
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.inner.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        if self
            .cancel_once_exists
            .as_ref()
            .is_some_and(|path| path.exists())
        {
            return Some("received SIGTERM".into());
        }
        self.inner.cancellation()
    }
}

pub fn invalid_registry_auth_lists() -> Vec<serde_json::Value> {
    use serde_json::json;
    let mut invalid = vec![
        json!(null),
        json!("mistaken-value"),
        json!({"name": "mistaken-value"}),
        json!([12]),
        json!([true]),
        json!([{"name": "mistaken-value"}]),
        json!([null]),
    ];
    for name in [
        "",
        "space name",
        "NAME=value",
        "NAME\0TAIL",
        "${NAME}",
        "${NAME:-fallback}",
        "NAME-DASH",
        "ÜNICODE",
        "1NAME",
        "TYPESAFE_API_KEY",
        "typesafe_api_key",
        "QaReN_InPuT_SLOT",
        &"A".repeat(129),
    ] {
        invalid.push(json!([name]));
    }
    invalid.push(json!(vec!["PRIVATE_REGISTRY_TOKEN"; 65]));
    invalid
}

pub fn append_registry_config(path: &std::path::Path) {
    let raw = std::fs::read_to_string(path).unwrap();
    std::fs::write(
        path,
        format!("{raw}registryAuthEnv: [PRIVATE_REGISTRY_TOKEN]\n"),
    )
    .unwrap();
}

pub fn assert_registry_specs(calls: &[qaren::exec::CmdSpec]) {
    assert!(calls.iter().any(|spec| spec.label == "pnpm-install"));
    assert!(calls.iter().any(|spec| spec.label == "expo-prebuild"));
    for spec in calls {
        if matches!(spec.label.as_str(), "pnpm-install" | "expo-prebuild") {
            assert_eq!(
                spec.registry_auth_env,
                ["PRIVATE_REGISTRY_TOKEN"],
                "{}",
                spec.label
            );
        } else {
            assert!(spec.registry_auth_env.is_empty(), "{}", spec.label);
        }
    }
}

pub fn script_swift(mock: &mut MockRunner) {
    mock.expect_run("xcrun swift --version", CmdOutput::success("Apple Swift version 6.4 (swiftlang-fixture clang-fixture)\nTarget: arm64-apple-macosx\n"));
}

const THUMB_BYTES: usize = 60 * 130;
const FRAME_S: f64 = 1.0 / 30.0;
const EDGE_S: f64 = 0.001;

// Makes `fd` a pipe whose only reader is closed, so every write to it fails. The pipe is made inside the
// target child after fork, so no other process, such as a child another test spawns meanwhile, can inherit a
// reader and keep it open.
pub fn readerless(
    command: &mut std::process::Command,
    fd: libc::c_int,
) -> &mut std::process::Command {
    use std::os::unix::process::CommandExt;
    unsafe {
        command.pre_exec(move || {
            let mut fds = [0; 2];
            if libc::pipe(fds.as_mut_ptr()) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(fds[0]);
            if libc::dup2(fds[1], fd) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(fds[1]);
            Ok(())
        })
    }
}

pub fn checked_stdout(command: &mut std::process::Command, path: &Path) -> Vec<u8> {
    let output = command
        .output()
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    assert!(
        output.status.success(),
        "{}: {}",
        path.display(),
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

fn frame_times(path: &Path) -> Vec<f64> {
    let stdout = checked_stdout(
        std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "frame=pts_time",
                "-of",
                "csv=p=0",
            ])
            .arg(path),
        path,
    );
    let mut times: Vec<f64> = String::from_utf8_lossy(&stdout)
        .split_whitespace()
        .map(|line| line.trim_end_matches(','))
        .filter(|line| !line.is_empty())
        .map(|line| {
            line.parse()
                .unwrap_or_else(|_| panic!("{}: bad time {line}", path.display()))
        })
        .collect();
    times.sort_by(f64::total_cmp);
    times
}

/// The average colour of each decoded frame.
pub fn frame_colours(video: &Path) -> Vec<[u8; 3]> {
    checked_stdout(
        std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(video)
            .args([
                "-vf",
                "scale=1:1:flags=area",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "-",
            ]),
        video,
    )
    .chunks_exact(3)
    .map(|p| [p[0], p[1], p[2]])
    .collect()
}

fn frame_thumbs(path: &Path, count: usize) -> Vec<Vec<u8>> {
    let stdout = checked_stdout(
        std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(path)
            .args([
                "-fps_mode",
                "passthrough",
                "-vf",
                "scale=60:130:flags=area,format=gray",
                "-f",
                "rawvideo",
                "-",
            ]),
        path,
    );
    assert!(
        count >= 2 && stdout.len() == count * THUMB_BYTES,
        "{}: {count} timestamps, {} bytes of decoded frames",
        path.display(),
        stdout.len()
    );
    stdout.chunks(THUMB_BYTES).map(<[u8]>::to_vec).collect()
}

fn thumb_distance(a: &[u8], b: &[u8]) -> f64 {
    let sum: u64 = a
        .iter()
        .zip(b)
        .map(|(x, y)| u64::from(x.abs_diff(*y)))
        .sum();
    sum as f64 / a.len() as f64
}

fn last_at_or_before(times: &[f64], t: f64) -> Option<usize> {
    times.partition_point(|&x| x <= t).checked_sub(1)
}

/// Presentation time of the raw capture's first frame.
pub fn first_frame_time(raw: &Path) -> f64 {
    frame_times(raw)[0]
}

/// Compares a converted video with the raw capture it was made from. Returns one line per failure;
/// an empty list means every check passed. Panics when the two files cannot be compared.
/// `offset_s`: raw-capture time of the converted video's time 0.
/// `length_s`: the expected length of the converted video (a publication window); `None` means the
///             converted video must reach the raw capture's last frame.
/// `arrivals`: pairs (raw time of a frame that shows the new picture, raw time of a frame that shows
///             the picture before the change).
pub fn timeline_failures(
    raw: &Path,
    converted: &Path,
    offset_s: f64,
    length_s: Option<f64>,
    arrivals: &[(f64, f64)],
) -> Vec<String> {
    let rt = frame_times(raw);
    let rs = frame_thumbs(raw, rt.len());
    let ot = frame_times(converted);
    let os = frame_thumbs(converted, ot.len());
    let name = converted.display();
    assert!(
        ot[0] + offset_s >= rt[0] - FRAME_S,
        "{name}: the converted video starts before the raw capture"
    );
    let mut failures = Vec::new();

    if ot
        .windows(2)
        .any(|pair| (pair[1] - pair[0] - FRAME_S).abs() > 0.001)
    {
        failures.push(format!("{name}: span: not 30 fps"));
    }
    if ot[0] > FRAME_S + 0.001 {
        failures.push(format!("{name}: span: does not start at 0 ({:.3}s)", ot[0]));
    }
    let last = ot[ot.len() - 1];
    match length_s {
        Some(length) if (last + FRAME_S - length).abs() > FRAME_S + 0.001 => {
            failures.push(format!(
                "{name}: span: ends at {:.3}s, asked {length:.3}s",
                last + FRAME_S
            ))
        }
        None if last + offset_s < rt[rt.len() - 1] - FRAME_S => failures.push(format!(
            "{name}: span: ends at raw time {:.3}s, last raw frame {:.3}s",
            last + offset_s,
            rt[rt.len() - 1]
        )),
        _ => {}
    }

    let mut wrong: Vec<f64> = Vec::new();
    for (k, &t0) in ot.iter().enumerate() {
        let t = t0 + offset_s;
        let hi = last_at_or_before(&rt, t + FRAME_S + EDGE_S).unwrap_or(0);
        let lo = last_at_or_before(&rt, t - FRAME_S - EDGE_S).unwrap_or(0);
        let d = (lo..=hi)
            .map(|i| thumb_distance(&os[k], &rs[i]))
            .fold(f64::INFINITY, f64::min);
        if d <= 0.25 {
            continue;
        }
        if d > 1.0 {
            wrong.push(t0);
            continue;
        }
        let dj = (lo.saturating_sub(80)..lo)
            .chain(hi + 1..(hi + 81).min(rt.len()))
            .map(|j| thumb_distance(&os[k], &rs[j]))
            .fold(f64::INFINITY, f64::min);
        if dj.is_finite() && dj * 2.0 + 0.05 < d {
            wrong.push(t0);
        }
    }
    if let (Some(first), Some(last)) = (wrong.first(), wrong.last()) {
        failures.push(format!(
            "{name}: frames: {} wrong frames, {first:.3}s to {last:.3}s",
            wrong.len()
        ));
    }

    for &(new_s, old_s) in arrivals {
        let (Some(n), Some(o)) = (
            last_at_or_before(&rt, new_s + 0.0005),
            last_at_or_before(&rt, old_s + 0.0005),
        ) else {
            failures.push(format!(
                "{name}: arrival {new_s:.3}: before the raw capture"
            ));
            continue;
        };
        let closer = |thumb: &[u8]| thumb_distance(thumb, &rs[n]) < thumb_distance(thumb, &rs[o]);
        let raw_at = (o + 1..rt.len()).find(|&j| closer(&rs[j])).map(|j| rt[j]);
        let conv_at = ot
            .iter()
            .zip(&os)
            .find(|(t0, thumb)| *t0 + offset_s >= rt[o] && closer(thumb))
            .map(|(t0, _)| t0 + offset_s);
        match (raw_at, conv_at) {
            (Some(raw_at), Some(conv_at)) if (conv_at - raw_at).abs() > FRAME_S + 0.001 => failures
                .push(format!(
                    "{name}: arrival {new_s:.3}: raw {raw_at:.3}s, converted {conv_at:.3}s, error {:+.0} ms",
                    (conv_at - raw_at) * 1000.0
                )),
            (Some(_), Some(_)) => {}
            _ => failures.push(format!(
                "{name}: arrival {new_s:.3}: raw {raw_at:?}, converted {conv_at:?} (never arrives)"
            )),
        }
    }
    failures
}

// A cached debug APK whose native fingerprint matches the test app built for the scripted emulator's
// ABI, so an Android check on that emulator reuses it.
pub fn seed_cached_apk(repo: &Path, app: &Path) -> std::path::PathBuf {
    seed_cached_apk_for(repo, app, Some("x86_64"))
}

// The same, recorded as a build for one device ABI (the value a borrowed device's run mixes in).
pub fn seed_cached_apk_for(repo: &Path, app: &Path, abi: Option<&str>) -> std::path::PathBuf {
    use qaren::buildplan::{
        hash_artifact, save_json, state_path, ArtifactKind, CachedArtifact, NativeCacheState,
        CACHE_SCHEMA,
    };
    let apk = repo.join("cached").join("app-debug.apk");
    std::fs::create_dir_all(apk.parent().unwrap()).unwrap();
    std::fs::write(&apk, b"cached apk").unwrap();
    let mut fp_runner = qaren::exec::MockRunner::new();
    fp_runner.expect_run("ls-files", CmdOutput::success(""));
    let fp = qaren::fingerprint::compute(&mut fp_runner, repo, app, "android")
        .unwrap()
        .with_android_abi(abi);
    save_json(
        &state_path(repo, "android", "com.rndevagent.testapp"),
        &NativeCacheState {
            schema: CACHE_SCHEMA.to_string(),
            fingerprint_parts: fp.parts.clone(),
            platform: "android".to_string(),
            app_id: "com.rndevagent.testapp".to_string(),
            worktree_root: repo.canonicalize().unwrap(),
            fingerprint: fp.value,
            built_at: "2026-10-11T00:00:00Z".to_string(),
            candidate_sha: "b".repeat(40),
            lockfile_sha256: String::new(),
            generated_native_dirs: Vec::new(),
            artifact: Some(CachedArtifact {
                path: apk.clone(),
                sha256: hash_artifact(&apk).unwrap(),
                kind: ArtifactKind::Apk,
            }),
        },
    )
    .unwrap();
    apk
}

// A stored iOS build whose native fingerprint matches the test app, so an iOS check installs it.
pub fn seed_cached_app(repo: &Path, app: &Path) {
    let built = repo.join("cached/testapp.app");
    write_ios_app(&built);
    let mut inputs = MockRunner::new();
    inputs.expect_run("ls-files", CmdOutput::success(""));
    script_xcode(&mut inputs);
    let inputs = qaren::fingerprint::compute(&mut inputs, repo, app, "ios").unwrap();
    let kind = qaren::buildplan::ArtifactKind::AppBundle;
    let store = repo.join(".native-store");
    seed_store(&store, "ios", &inputs.value, &built, kind);
}

pub fn seed_generated_native_state(repo: &Path, platform: &str, fingerprint: &str) -> PathBuf {
    use qaren::buildplan::{save_json, state_path, NativeCacheState, CACHE_SCHEMA};
    let app_id = "com.rndevagent.testapp";
    let path = state_path(repo, platform, app_id);
    save_json(
        &path,
        &NativeCacheState {
            schema: CACHE_SCHEMA.to_string(),
            platform: platform.to_string(),
            app_id: app_id.to_string(),
            worktree_root: repo.canonicalize().unwrap(),
            fingerprint: fingerprint.to_string(),
            built_at: "2026-10-11T00:00:00Z".to_string(),
            candidate_sha: "b".repeat(40),
            lockfile_sha256: String::new(),
            generated_native_dirs: vec![platform.to_string()],
            artifact: None,
            fingerprint_parts: Default::default(),
        },
    )
    .unwrap();
    path
}

pub fn native_cache_state(path: &Path) -> qaren::buildplan::NativeCacheState {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

pub fn set_native_cache_writable(repo: &Path, writable: bool) {
    use std::os::unix::fs::PermissionsExt;
    let mode = if writable { 0o700 } else { 0o500 };
    std::fs::set_permissions(
        qaren::buildplan::cache_dir(repo),
        std::fs::Permissions::from_mode(mode),
    )
    .unwrap();
}
