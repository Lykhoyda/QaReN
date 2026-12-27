mod common;

use qaren::candidate::{
    resolve, resolve_for_app, verify_unchanged_with, worktree_fingerprint, CandidateCheck,
};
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
            assert_eq!(
                baseline.worktree_fingerprint,
                Some(worktree_fingerprint(&repo, "").unwrap())
            );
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
        let receipt = prewarm(&mut runner, &PrewarmArgs { scenario_path });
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
            r#"cleanliness changed: "clone/"; "#,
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
