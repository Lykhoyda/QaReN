// `qaren check --app <apk>`: the run installs a development APK the user names instead of building one.
use super::*;
use qaren::buildplan::{BuildDecision, BuildSource};

// aapt2 answers read from real Test App APKs: a development client built with Gradle, and a release build.
const DEV_BADGING: &str = include_str!("../fixtures/aapt2-badging-dev-client.txt");
const DEV_MANIFEST: &str = include_str!("../fixtures/aapt2-manifest-dev-client.txt");
const RELEASE_BADGING: &str = include_str!("../fixtures/aapt2-badging-release.txt");
const RELEASE_MANIFEST: &str = include_str!("../fixtures/aapt2-manifest-release.txt");

const APK_BYTES: &[u8] = b"qaren supplied development apk\n";
// sha256 of APK_BYTES, from sha256sum.
const APK_SHA: &str = "bd0f17cfcf242fa59cb1c4f258eb9611d0dc9179b58482b3319547a20f7b847b";

const NATIVE_SOURCE_PROOF: &str =
    "none: you supplied this APK; its native code is not proven to match this checkout";

// The supplied file lives outside the worktree, as an APK copied from a build machine would.
fn supplied_apk(repo: &Path) -> PathBuf {
    let apk = repo.join("downloads").join("app-debug.apk");
    std::fs::create_dir_all(apk.parent().unwrap()).unwrap();
    std::fs::write(&apk, APK_BYTES).unwrap();
    apk
}

// An Android check naming `apk`, on an SDK whose newest build-tools carry aapt2.
fn app_request(repo: &Path, app: &Path, apk: &Path) -> RunRequest {
    let mut req = android_request(repo, app);
    let home = PathBuf::from(req.android_home.as_ref().unwrap());
    for version in ["34.0.0", "36.0.0"] {
        let tools = home.join("build-tools").join(version);
        std::fs::create_dir_all(&tools).unwrap();
        std::fs::write(tools.join("aapt2"), "").unwrap();
    }
    req.app_file = Some(apk.to_path_buf());
    req
}

fn script_aapt2(mock: &mut MockRunner, badging: &str, manifest: &str) {
    mock.expect_run(
        "build-tools/36.0.0/aapt2 dump badging",
        CmdOutput::success(badging),
    );
    mock.expect_run(
        "build-tools/36.0.0/aapt2 dump xmltree --file AndroidManifest.xml",
        CmdOutput::success(manifest),
    );
}

// Node, plan, the two aapt2 reads, then the borrow of an emulator with this API level and ABI.
fn script_until_borrow(
    mock: &mut MockRunner,
    repo: &Path,
    badging: &str,
    manifest: &str,
    abi: &str,
) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(mock, repo);
    script_aapt2(mock, badging, manifest);
    script_borrow_abi(mock, ONE_EMULATOR, EMULATOR, 37, abi);
}

// Through the dependency install of an admitted APK.
fn script_admitted(mock: &mut MockRunner, repo: &Path) {
    script_until_borrow(mock, repo, DEV_BADGING, DEV_MANIFEST, "x86_64");
    script_android_after_borrow(mock, repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
}

// The walk and teardown of a reuse run, without the fingerprint recheck: a supplied APK has no fingerprint of this checkout.
fn script_supplied_walk_exit(mock: &mut MockRunner, stdout: &str, exit: i32) {
    script_drift_status(mock);
    mock.expect_spawn_piped("walk.js", 9000, stdout, Some(exit));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    script_android_app_identity(mock, 4242, &hex_sha256(b"built apk"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
    script_borrowed_release(mock, false);
}

fn script_supplied_launch_walk(mock: &mut MockRunner) {
    script_android_reuse_launch(mock, 0);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
    script_supplied_walk_exit(mock, &pass_stdout(), 0);
}

fn unsuitable(receipt: &Receipt) -> &qaren::failure::Failure {
    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::AppFileUnsuitable);
    failure
}

fn installs(mock: &MockRunner) -> Vec<&CmdSpec> {
    mock.calls
        .iter()
        .filter(|c| c.label == "adb-install")
        .collect()
}

fn no_build_ran(mock: &MockRunner) {
    let labels = labels(mock);
    for build in [
        "git-ls-files",
        "expo-prebuild",
        "gradle-assemble",
        "expo-fingerprint",
        "expo-fingerprint-ci",
    ] {
        assert!(!labels.iter().any(|l| l == build), "{build}: {labels:?}");
    }
}

// Every file under `root` with its bytes, so a run that touched the native cache shows up as a difference.
fn tree(root: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else {
                out.push((path.clone(), std::fs::read(&path).unwrap()));
            }
        }
    }
    out.sort();
    out
}

// C-R1: a development APK runs with no prebuild, Gradle or build fingerprint, and the receipt holds its hash.
#[test]
fn a_supplied_development_apk_is_installed_and_walked_without_a_build() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_admitted(&mut mock, &repo);
    script_supplied_launch_walk(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    no_build_ran(&mock);
    let build = receipt.build.as_ref().unwrap();
    assert_eq!(build.decision, BuildDecision::Reuse);
    assert_eq!(build.source, Some(BuildSource::Supplied));
    assert_eq!(build.fingerprint, format!("supplied:{APK_SHA}"));
    assert_eq!(build.supplied_path.as_deref(), Some(apk.as_path()));
    assert_eq!(
        build.native_source_proof.as_deref(),
        Some(NATIVE_SOURCE_PROOF)
    );
    let artifact = build.artifact.as_ref().unwrap();
    assert_eq!(artifact.sha256, APK_SHA);
    let run_dir = req.runs_root.join(&receipt.run_id);
    assert_eq!(artifact.path, run_dir.join("supplied-app.apk"));
    // The installed copy is removed when the run ends; the receipt keeps its digest.
    assert!(!artifact.path.exists());
    let installed = installs(&mock);
    assert_eq!(installed.len(), 1);
    assert_eq!(
        installed[0].args.last().unwrap(),
        &artifact.path.display().to_string()
    );
    assert!(receipt.runtime_version.is_some());
    assert_eq!(std::fs::read(&apk).unwrap(), APK_BYTES);
    let report = std::fs::read_to_string(run_dir.join("report.md")).unwrap();
    assert!(report.contains(APK_SHA), "{report}");
    assert!(report.contains("native source proof: none"), "{report}");
    assert!(!req.lock_root.join("native-build-android").exists());
}

// C-R2: an APK of another app is refused before any install.
#[test]
fn an_apk_of_another_package_is_refused_before_the_device_changes() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    let other = DEV_BADGING.replace(
        "package: name='com.rndevagent.testapp'",
        "package: name='com.example.other'",
    );
    script_until_borrow(&mut mock, &repo, &other, DEV_MANIFEST, "x86_64");

    let receipt = run(&mut mock, &req);

    let failure = unsuitable(&receipt);
    assert_eq!(failure.subreason.as_deref(), Some("package"));
    assert_eq!(
        failure.detail.to_string(),
        format!(
            "{} is an APK of com.example.other, not of com.rndevagent.testapp, the appId this check tests",
            apk.display()
        )
    );
    assert_eq!(mock.remaining(), 0);
    assert!(installs(&mock).is_empty());
    assert!(!req.lock_root.exists());
}

// C-R3: a release build is not a development client: refused, and an API 37 emulator's next step names --installed-app.
#[test]
fn a_release_apk_is_refused_and_pointed_to_installed_app_mode_on_an_emulator() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_until_borrow(
        &mut mock,
        &repo,
        RELEASE_BADGING,
        RELEASE_MANIFEST,
        "x86_64",
    );

    let receipt = run(&mut mock, &req);

    let failure = unsuitable(&receipt);
    assert_eq!(failure.subreason.as_deref(), Some("not-development"));
    assert_eq!(
        failure.detail.to_string(),
        format!(
            "{} is not a development build: it is not debuggable",
            apk.display()
        )
    );
    assert!(
        failure.next_action.as_str().contains("--installed-app"),
        "{}",
        failure.next_action
    );
    assert_eq!(mock.remaining(), 0);
    assert!(installs(&mock).is_empty());
}

// C-R3: a debuggable APK without the devClientScheme intent is no development client either.
#[test]
fn a_debuggable_apk_without_the_dev_client_scheme_is_refused() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    let manifest = DEV_MANIFEST.replace(
        "=\"rndatest\" (Raw: \"rndatest\")",
        "=\"other\" (Raw: \"other\")",
    );
    script_until_borrow(&mut mock, &repo, DEV_BADGING, &manifest, "x86_64");

    let receipt = run(&mut mock, &req);

    let failure = unsuitable(&receipt);
    assert_eq!(failure.subreason.as_deref(), Some("not-development"));
    assert_eq!(
        failure.detail.to_string(),
        format!(
            "{} is not a development build: no intent filter takes the devClientScheme rndatest",
            apk.display()
        )
    );
    assert_eq!(mock.remaining(), 0);
}

// C-R4: native code for another processor type is refused before any install.
#[test]
fn an_apk_without_native_code_for_the_device_abi_is_refused() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_until_borrow(&mut mock, &repo, DEV_BADGING, DEV_MANIFEST, "arm64-v8a");

    let receipt = run(&mut mock, &req);

    let failure = unsuitable(&receipt);
    assert_eq!(failure.subreason.as_deref(), Some("abi"));
    assert_eq!(
        failure.detail.to_string(),
        format!(
            "{} carries native code for x86_64 only; {EMULATOR} runs arm64-v8a",
            apk.display()
        )
    );
    assert_eq!(mock.remaining(), 0);
    assert!(installs(&mock).is_empty());
}

// C-R5: with no aapt2 in the SDK the file cannot be read, and nothing reaches a device.
#[test]
fn a_missing_aapt2_refuses_naming_the_build_tools_package_before_any_device_command() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    std::fs::remove_dir_all(Path::new(req.android_home.as_ref().unwrap()).join("build-tools"))
        .unwrap();
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(&mut mock, &repo);

    let receipt = run(&mut mock, &req);

    let failure = unsuitable(&receipt);
    assert_eq!(failure.subreason.as_deref(), Some("aapt2-missing"));
    assert!(
        failure
            .next_action
            .as_str()
            .contains("sdkmanager \"build-tools;"),
        "{}",
        failure.next_action
    );
    assert_eq!(mock.remaining(), 0);
    assert!(adb_calls(&mock).is_empty(), "{:?}", adb_calls(&mock));
}

// C-R6: the same APK already installed is not installed again, which is how an installed build is used.
#[test]
fn an_identical_installed_apk_is_not_reinstalled() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_admitted(&mut mock, &repo);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_installed_app_hash(&mut mock, APK_SHA);
    mock.expect_run(REUSE_USER_COMMAND, CmdOutput::success("0\n"));
    mock.expect_run(REUSE_STOP_COMMAND, CmdOutput::success(""));
    mock.expect_run(REUSE_PID_COMMAND, CmdOutput::failed(1, ""));
    script_android_after_install(
        &mut mock,
        0,
        Some(CmdOutput::success("")),
        script_android_dev_button_hidden,
    );
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_supplied_walk_exit(&mut mock, &pass_stdout(), 0);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(receipt.outcomes["install_reuse"], "sha256-match");
    assert!(installs(&mock).is_empty());
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(
        record.resources.app_install.unwrap().via,
        "installed-identical"
    );
    assert_eq!(mock.remaining(), 0);
}

// C-R7: --fresh-install with an unsuitable file refuses before anything is uninstalled.
#[test]
fn fresh_install_with_an_unsuitable_apk_leaves_the_installed_app_alone() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let mut req = app_request(&repo, &app, &apk);
    req.fresh_install = true;
    let mut mock = android_mock();
    script_until_borrow(
        &mut mock,
        &repo,
        RELEASE_BADGING,
        RELEASE_MANIFEST,
        "x86_64",
    );

    let receipt = run(&mut mock, &req);

    unsuitable(&receipt);
    assert_eq!(mock.remaining(), 0);
    assert!(
        !adb_calls(&mock).iter().any(|c| c.contains("uninstall")),
        "{:?}",
        adb_calls(&mock)
    );
}

// C-R8: the package manager rejects the file itself: the failure names the supplied file, which stays where it is.
#[test]
fn a_supplied_apk_the_package_manager_rejects_is_named_and_kept() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_admitted(&mut mock, &repo);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(&mut mock);
    mock.expect_run(
        "install -r -d",
        CmdOutput::failed(
            1,
            "Performing Streamed Install\nadb: failed to install app.apk: Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES: Failed to collect certificates]\n",
        ),
    );

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(
        failure.detail.as_str().contains(&apk.display().to_string()),
        "{}",
        failure.detail
    );
    assert!(
        failure
            .detail
            .as_str()
            .contains("INSTALL_PARSE_FAILED_NO_CERTIFICATES"),
        "{}",
        failure.detail
    );
    assert!(
        !failure.next_action.as_str().contains("native cache"),
        "{}",
        failure.next_action
    );
    assert_eq!(std::fs::read(&apk).unwrap(), APK_BYTES);
    assert_eq!(mock.remaining(), 0);
}

// C-G1: a run with a supplied APK neither reads nor writes the native cache.
#[test]
fn a_supplied_apk_leaves_the_native_cache_byte_identical() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let cache = qaren::buildplan::cache_dir(&repo);
    let before = tree(&cache);
    assert!(!before.is_empty());
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_admitted(&mut mock, &repo);
    script_supplied_launch_walk(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(tree(&cache), before);
    assert!(tree(&req.native_cache_root).is_empty());
    assert!(!installs(&mock)[0]
        .args
        .last()
        .unwrap()
        .contains("native-cache"));
}

// C-G2: a supplied file replaced during the run does not change what is installed: the verified copy is.
#[test]
fn a_supplied_apk_replaced_during_the_run_installs_the_verified_copy() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_admitted(&mut mock, &repo);
    script_supplied_launch_walk(&mut mock);
    let replaced = apk.clone();
    let installed = std::sync::Arc::new(std::sync::Mutex::new(None));
    let seen = installed.clone();
    mock.observe = Some(Box::new(move |spec: &CmdSpec| {
        if spec.label == "pnpm-install" {
            std::fs::write(&replaced, b"a newer build\n").unwrap();
        }
        if spec.label == "adb-install" {
            *seen.lock().unwrap() = std::fs::read(spec.args.last().unwrap()).ok();
        }
    }));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(installed.lock().unwrap().as_deref(), Some(APK_BYTES));
    let artifact = receipt.build.as_ref().unwrap().artifact.clone().unwrap();
    assert_eq!(artifact.sha256, APK_SHA);
    assert_eq!(
        installs(&mock)[0].args.last().unwrap(),
        &artifact.path.display().to_string()
    );
    assert_eq!(std::fs::read(&apk).unwrap(), b"a newer build\n");
}

// A file replaced between QaReN's read and its copy is refused rather than installed unread.
#[test]
fn a_supplied_apk_replaced_before_it_is_copied_is_refused() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_until_borrow(&mut mock, &repo, DEV_BADGING, DEV_MANIFEST, "x86_64");
    script_android_after_borrow(&mut mock, &repo);
    let replaced = apk.clone();
    mock.observe = Some(Box::new(move |spec: &CmdSpec| {
        if spec.label == "adb-version" {
            std::fs::write(&replaced, b"a newer build\n").unwrap();
        }
    }));

    let receipt = run(&mut mock, &req);

    let failure = unsuitable(&receipt);
    assert_eq!(failure.subreason.as_deref(), Some("changed"));
    assert_eq!(mock.remaining(), 0);
    assert!(installs(&mock).is_empty());
    assert_eq!(receipt.cleanup["device_lease"], "removed");
}

// A walk that fails on a supplied APK says that the APK, not only the app, can be the cause.
#[test]
fn a_failed_walk_on_a_supplied_apk_names_the_apk_as_a_possible_cause() {
    let (repo, app) = app_repo();
    let apk = supplied_apk(&repo);
    let req = app_request(&repo, &app, &apk);
    let mut mock = android_mock();
    script_admitted(&mut mock, &repo);
    script_android_reuse_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    let fail = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", HELD_FAIL)
    );
    script_supplied_walk_exit(&mut mock, &fail, 1);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Fail, "{}", receipt.to_json());
    let expected = format!(
        "this run installed the APK named with --app ({}, sha256 {APK_SHA}), whose native code is not proven to match this checkout: an APK built from older or other native code than this JavaScript can cause this failure",
        apk.display()
    );
    assert!(
        receipt.next_action.contains(&expected),
        "{}",
        receipt.next_action
    );
    let report =
        std::fs::read_to_string(req.runs_root.join(&receipt.run_id).join("report.md")).unwrap();
    assert!(
        report.contains("whose native code is not proven to match this checkout: an APK built from older or other native code than this JavaScript can cause this failure"),
        "{report}"
    );
    assert_eq!(mock.remaining(), 0);
}

// The older-APK sentence names the APK only where the app's own code can
// end the run; a Jev outage or a cancellation is not the app's doing.
#[test]
fn only_an_app_side_walk_refusal_names_the_supplied_apk() {
    let words =
        "an APK built from older or other native code than this JavaScript can cause this failure";
    let device = FailureCode::DeviceUnavailable;
    for (code, message, expected, named) in [
        (
            "PRESS_NOT_REGISTERED",
            "walk refused",
            FailureCode::PressNotRegistered,
            true,
        ),
        (
            "TARGET_NOT_FOUND_AFTER_LAUNCH",
            "walk refused",
            FailureCode::CoreRefused,
            true,
        ),
        (
            "JEV_UNREACHABLE",
            "walk refused",
            FailureCode::JevUnreachable,
            false,
        ),
        (
            "RUN_CANCELLED",
            "walk refused",
            FailureCode::RunCancelled,
            false,
        ),
        // The app never got ready, ended behind the launcher, or its own process hangs.
        (
            "ANDROID_APP_NOT_READY",
            "the app was opened, but QaReN could not read its screen; front: app; waited 60 s",
            device,
            true,
        ),
        (
            "ANDROID_WALK_LAUNCHER_IN_FRONT",
            "front: launcher; app: not running; waited 11 s",
            device,
            true,
        ),
        (
            "ANDROID_WALK_NOT_RESPONDING_IN_FRONT",
            "front: system-dialog; reason: not-responding; process: app-under-test",
            device,
            true,
        ),
        // These say nothing about the app under test.
        (
            "ANDROID_WALK_LAUNCHER_IN_FRONT",
            "front: launcher",
            device,
            false,
        ),
        (
            "ANDROID_WALK_NOT_RESPONDING_IN_FRONT",
            "front: system-dialog; reason: not-responding; process: system-ui",
            device,
            false,
        ),
        (
            "ANDROID_WALK_OTHER_APP_IN_FRONT",
            "front: other-app",
            device,
            false,
        ),
        (
            "ANDROID_WALK_PLAY_PROTECT_IN_FRONT",
            "front: system-dialog (com.android.vending); reason: play-protect-prompt",
            device,
            false,
        ),
    ] {
        let (repo, app) = app_repo();
        let apk = supplied_apk(&repo);
        let req = app_request(&repo, &app, &apk);
        let mut mock = android_mock();
        script_admitted(&mut mock, &repo);
        script_android_reuse_launch(&mut mock, 0);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        let refusal = serde_json::json!({
            "verdict": "REFUSED", "code": code, "message": message
        });
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "admitted", "{}"),
            envelope(3, "result", &refusal.to_string())
        );
        script_supplied_walk_exit(&mut mock, &stdout, 4);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}: {message}");
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            expected,
            "{code}: {message}"
        );
        assert_eq!(
            receipt.next_action.contains(words),
            named,
            "{code}: {message}: {}",
            receipt.next_action
        );
        let report =
            std::fs::read_to_string(req.runs_root.join(&receipt.run_id).join("report.md")).unwrap();
        assert!(report.contains(APK_SHA), "{code}: {message}: {report}");
        assert_eq!(report.contains(words), named, "{code}: {message}: {report}");
        assert_eq!(mock.remaining(), 0, "{code}: {message}");
    }
}

// A link to a real APK is read through, and the run installs a copy of its target.
#[cfg(unix)]
#[test]
fn a_symlinked_apk_path_is_read_through_the_link() {
    let (repo, app) = app_repo();
    let target = supplied_apk(&repo);
    let link = repo.join("downloads").join("latest.apk");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let req = app_request(&repo, &app, &link);
    let mut mock = android_mock();
    script_admitted(&mut mock, &repo);
    script_supplied_launch_walk(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    let build = receipt.build.as_ref().unwrap();
    assert_eq!(build.artifact.as_ref().unwrap().sha256, APK_SHA);
    assert_eq!(build.supplied_path.as_deref(), Some(link.as_path()));
    assert_eq!(installs(&mock).len(), 1);
    assert!(std::fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(std::fs::read(&target).unwrap(), APK_BYTES);
    assert_eq!(mock.remaining(), 0);
}

// An APK without a native module the JavaScript needs shows an error screen at startup, so the attach ends
// with no debugger target; that refusal names the supplied APK. A dev client that never asks Metro for the
// bundle points at the device's reach to Metro, not at the APK. Facts as an emulator run recorded them.
#[test]
fn an_attach_refusal_names_the_supplied_apk_only_when_the_app_can_cause_it() {
    let words =
        "an APK built from older or other native code than this JavaScript can cause this failure";
    for (liveness, bundle_request, cause, named) in [
        ("not_probed", "received", "no_attachable_target", true),
        ("dead", "received", "app_process_dead", true),
        ("alive", "not_received", "bundle_not_requested", false),
    ] {
        let (repo, app) = app_repo();
        let apk = supplied_apk(&repo);
        let req = app_request(&repo, &app, &apk);
        let mut mock = android_mock();
        script_admitted(&mut mock, &repo);
        script_android_reuse_launch(&mut mock, 0);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        let facts = serde_json::json!({
            "attempt": 40, "lastStarted": "attach", "lastCompleted": "retry_wait",
            "inner": "target_readiness_timeout", "liveness": liveness,
            "bundleRequest": bundle_request, "bundleBuilt": "completed",
            "relaunches": 0, "relaunchFailed": false,
            "elapsedMs": 1198641, "remainingMs": 0, "budgetMs": 1198641
        });
        let refusal = serde_json::json!({
            "verdict": "REFUSED", "code": "CDP_NOT_CONNECTED",
            "message": "cannot attach to the dev client through Metro 8791: CDP attach deadline exceeded",
            "admission": facts
        });
        let stdout = envelope(2, "result", &refusal.to_string()) + "\n";
        script_supplied_walk_exit(&mut mock, &stdout, 4);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{cause}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused, "{cause}");
        assert_eq!(failure.phase, "attach", "{cause}");
        let serialized = serde_json::to_value(&receipt).unwrap();
        assert_eq!(serialized["failure"]["recovery"]["cause"], cause);
        assert_eq!(
            receipt.next_action.contains(words),
            named,
            "{cause}: {}",
            receipt.next_action
        );
        let report =
            std::fs::read_to_string(req.runs_root.join(&receipt.run_id).join("report.md")).unwrap();
        assert!(report.contains(APK_SHA), "{cause}: {report}");
        assert_eq!(report.contains(words), named, "{cause}: {report}");
        assert_eq!(mock.remaining(), 0, "{cause}");
    }
}
