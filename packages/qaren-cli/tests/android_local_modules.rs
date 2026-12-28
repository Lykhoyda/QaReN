//! An Android check rebuilds when native code in an Expo app's local modules folder changes.
//! `check` reuses an APK only while the native fingerprint is complete and equal to the recorded one
//! (tests/buildplan_decision.rs), so each case edits one file and compares fingerprints.
//! Git is real here: which files belong to the app, and how a submodule or link is listed, is its answer.

mod common;

use qaren::exec::{CmdSpec, RealRunner, Runner};
use qaren::fingerprint::{compute, NativeFingerprint};
use std::path::{Path, PathBuf};

fn git(repo: &Path, args: &[&str]) {
    let output = RealRunner::new().run(&CmdSpec::new("git", "git", args, 20).cwd(repo));
    assert!(output.ok(), "{}", output.summary());
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

// The files `create-expo-module --local` writes for a module named Meter.
fn write_module(dir: &Path) {
    for (file, text) in [
        (
            "expo-module.config.json",
            r#"{"platforms":["apple","android"],"android":{"modules":["expo.modules.meter.MeterModule"]}}"#,
        ),
        ("index.ts", "export { default } from './src/MeterModule';\n"),
        (
            "src/MeterModule.ts",
            "import { requireNativeModule } from 'expo';\nexport default requireNativeModule('Meter');\n",
        ),
        (
            "src/MeterView.tsx",
            "export default function MeterView() { return null; }\n",
        ),
        (
            "android/build.gradle",
            "plugins { id 'com.android.library' }\n",
        ),
        ("android/src/main/AndroidManifest.xml", "<manifest/>\n"),
        (MODULE_KT, "package expo.modules.meter\n"),
        ("ios/Meter.podspec", "Pod::Spec.new { |s| s.name = 'Meter' }\n"),
        ("ios/MeterModule.swift", "import ExpoModulesCore\n"),
    ] {
        write(&dir.join(file), text);
    }
}

const MODULE_KT: &str = "android/src/main/java/expo/modules/meter/MeterModule.kt";
const BUILD_PACKAGE_KT: &str = "android/src/main/java/expo/modules/meter/build/Info.kt";

struct App {
    temp: common::TempRepo,
    repo: PathBuf,
    root: PathBuf,
}

// An Expo app with a static app.json, whose package.json names no local module.
fn app(rel: &str, autolinking: serde_json::Value) -> App {
    let temp = common::temp_dir("qaren-local-modules");
    let repo = temp.join("repo");
    let root = repo.join(rel);
    write(&root.join("app.json"), r#"{"expo":{"name":"meter-app"}}"#);
    write(
        &root.join("package.json"),
        &serde_json::json!({
            "dependencies": {"expo": "~56.0.24"},
            "expo": {"autolinking": autolinking},
        })
        .to_string(),
    );
    git(&repo, &["init", "-q"]);
    App { temp, repo, root }
}

impl App {
    fn fingerprint(&self) -> NativeFingerprint {
        compute(&mut RealRunner::new(), &self.repo, &self.root, "android").unwrap()
    }

    fn rebuilds_after_edit(&self, file: &Path) -> bool {
        let before = self.fingerprint();
        assert!(before.complete, "{:?}", before.incompleteness);
        let text = std::fs::read_to_string(file).unwrap_or_default();
        write(file, &format!("{text}edited\n"));
        let after = self.fingerprint();
        assert!(after.complete, "{:?}", after.incompleteness);
        before.value != after.value
    }

    fn assert_only_native_edits_rebuild(&self, module: &Path, layout: &str) {
        for (file, rebuilds) in [
            (MODULE_KT, true),
            (BUILD_PACKAGE_KT, true),
            ("src/MeterView.tsx", false),
            ("android/build/outputs/aar/meter-debug.aar", false),
            ("example/ios/Pods/Headers/Public/hermes.h", false),
        ] {
            assert_eq!(
                self.rebuilds_after_edit(&module.join(file)),
                rebuilds,
                "{layout}: {file}"
            );
        }
    }
}

#[test]
fn a_native_edit_in_a_local_module_rebuilds() {
    let app = app("app", serde_json::json!({}));
    let module = app.root.join("modules/meter");
    write_module(&module);
    for file in [
        MODULE_KT,
        "android/build.gradle",
        "android/src/main/assets/page.js",
        BUILD_PACKAGE_KT,
        "cpp/meter.cpp",
        "expo-module.config.json",
        // React Native's codegen turns these two into C++ and Java.
        "src/NativeMeter.ts",
        "src/MeterViewNativeComponent.ts",
    ] {
        assert!(app.rebuilds_after_edit(&module.join(file)), "{file}");
    }
}

#[test]
fn an_edit_that_cannot_reach_the_apk_keeps_the_build() {
    let app = app("app", serde_json::json!({}));
    write_module(&app.root.join("modules/meter"));
    for file in [
        "modules/meter/index.ts",
        "modules/meter/src/MeterView.tsx",
        "modules/meter/ios/MeterModule.swift",
        "modules/meter/ios/Meter.podspec",
        // Gradle writes these into the module during the build that the next check wants to reuse.
        "modules/meter/android/build/outputs/aar/meter-debug.aar",
        "modules/meter/android/.cxx/Debug/build.ninja",
        // Not a module: many apps keep plain feature folders under modules/.
        "modules/checkout/index.tsx",
        "modules/checkout/copy.json",
    ] {
        assert!(!app.rebuilds_after_edit(&app.root.join(file)), "{file}");
    }
}

// Intent: a check that builds an app with a local Expo module gives the app's verdict when Git does not ignore the
// module's build output, wherever the module lies. Every file Git lists under plugins/ or in a committed android/ is an
// input of the app itself, so there only the rule for Gradle's output keeps the build from changing its own inputs.
#[test]
fn building_the_app_changes_none_of_its_native_inputs() {
    for (dir, link) in [
        ("plugins/meter", Some("../plugins/meter")),
        ("plugins/native/meter", None),
    ] {
        let autolinking = match link {
            Some(_) => serde_json::json!({}),
            None => serde_json::json!({"nativeModulesDir": "plugins/native"}),
        };
        let app = app("app", autolinking);
        write_module(&app.root.join(dir));
        write(
            &app.root
                .join(dir)
                .join("meter-gradle-plugin/build.gradle.kts"),
            "plugins { `java-gradle-plugin` }\n",
        );
        if let Some(target) = link {
            std::fs::create_dir_all(app.root.join("modules")).unwrap();
            std::os::unix::fs::symlink(target, app.root.join("modules/meter")).unwrap();
        }
        write(&app.root.join("android/app/build.gradle"), "// the app\n");
        for (file, rebuilds) in [
            (
                format!("{dir}/android/build/outputs/aar/meter-debug.aar"),
                false,
            ),
            (format!("{dir}/android/.cxx/Debug/build.ninja"), false),
            ("android/app/.cxx/Debug/build.ninja".to_string(), false),
            (
                format!("{dir}/meter-gradle-plugin/.gradle/9.3.1/fileHashes/fileHashes.lock"),
                false,
            ),
            (
                format!("{dir}/meter-gradle-plugin/.kotlin/errors/errors-1766812345678.log"),
                false,
            ),
            (
                format!(
                    "{dir}/meter-gradle-plugin/src/main/kotlin/expo/modules/meter/MeterPlugin.kt"
                ),
                true,
            ),
            (format!("{dir}/.gradle/notes.md"), true),
            (format!("{dir}/{MODULE_KT}"), true),
            (format!("{dir}/{BUILD_PACKAGE_KT}"), true),
            (format!("{dir}/build/withMeter.js"), true),
        ] {
            assert_eq!(
                app.rebuilds_after_edit(&app.root.join(&file)),
                rebuilds,
                "{file}"
            );
        }
    }
}

#[test]
fn a_native_edit_rebuilds_wherever_expo_looks_for_local_modules() {
    for (name, app_dir, autolinking, module) in [
        (
            "scoped",
            "app",
            serde_json::json!({}),
            "app/modules/@acme/meter",
        ),
        (
            "custom folder",
            "app",
            serde_json::json!({"nativeModulesDir": "./native"}),
            "app/native/meter",
        ),
        (
            "Android's own folder wins",
            "app",
            serde_json::json!({
                "nativeModulesDir": "./native",
                "android": {"nativeModulesDir": "./native-android"},
            }),
            "app/native-android/meter",
        ),
        (
            "a missing folder means the default one",
            "app",
            serde_json::json!({
                "nativeModulesDir": "./native",
                "android": {"nativeModulesDir": "./missing"},
            }),
            "app/modules/meter",
        ),
        (
            "beside the app in a monorepo",
            "apps/mobile",
            serde_json::json!({"nativeModulesDir": "../../packages/native"}),
            "packages/native/meter",
        ),
        (
            "the example app of a module repository",
            "example",
            serde_json::json!({"nativeModulesDir": ".."}),
            "",
        ),
    ] {
        let app = app(app_dir, autolinking);
        let module = app.repo.join(module);
        write_module(&module);
        write(&module.join("package.json"), r#"{"name":"meter"}"#);
        std::fs::create_dir_all(app.root.join("native")).unwrap();
        app.assert_only_native_edits_rebuild(&module, name);
        assert!(
            !app.rebuilds_after_edit(&app.root.join("copy.json")),
            "{name}: the app's own files are not the module's"
        );
    }
}

#[test]
fn a_native_edit_rebuilds_behind_a_link() {
    let module = ("app/modules/meter", "../../shared/modules/meter");
    let scope = ("app/modules/@acme", "../../shared/modules");
    let folder = ("app/modules", "../shared/modules");
    let parent = ("app/shared", "../shared");
    let folder_of_links = ("app/modules", "../shared/links");
    let module_in_it = ("shared/links/meter", "../modules/meter");
    let scope_in_it = ("shared/links/@acme", "../modules");
    for (links, dir) in [
        (vec![module], "./modules"),
        (vec![scope], "./modules"),
        (vec![folder], "./modules"),
        (vec![parent], "./shared/modules"),
        (vec![folder_of_links, module_in_it], "./modules"),
        (vec![folder_of_links, scope_in_it], "./modules"),
    ] {
        let app = app("app", serde_json::json!({"nativeModulesDir": dir}));
        let modules = app.repo.join("shared/modules");
        write_module(&modules.join("meter"));
        for (link, target) in &links {
            let link = app.repo.join(link);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(target, link).unwrap();
        }
        app.assert_only_native_edits_rebuild(&modules.join("meter"), &format!("{links:?}"));
        assert!(!app.rebuilds_after_edit(&modules.join("checkout/index.tsx")));
    }
}

#[test]
fn a_native_edit_rebuilds_in_a_modules_folder_git_ignores() {
    // Every file under plugins/ that Git lists is an input of the app itself.
    for dir in ["modules", "plugins/native"] {
        let app = app("app", serde_json::json!({"nativeModulesDir": dir}));
        let modules = app.root.join(dir);
        std::fs::create_dir_all(&modules).unwrap();
        assert!(app.fingerprint().complete, "{dir}: empty");

        write(&app.root.join(".gitignore"), &format!("/{dir}/"));
        write_module(&modules.join("meter"));
        app.assert_only_native_edits_rebuild(&modules.join("meter"), dir);
    }
}

#[test]
fn a_native_edit_rebuilds_in_a_module_with_its_own_repository() {
    for (repository, submodule) in [
        ("app/modules/meter", true),
        ("app/modules/meter", false),
        ("app/modules", true),
        ("app/modules", false),
    ] {
        let app = app("app", serde_json::json!({}));
        let module = app.root.join("modules/meter");
        write_module(&module);
        let own = app.repo.join(repository);
        git(&own, &["init", "-q"]);
        git(&own, &["add", "."]);
        git(
            &own,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-qm",
                "module",
            ],
        );
        if submodule {
            git(
                &app.repo,
                &["-c", "advice.addEmbeddedRepo=false", "add", "."],
            );
        }
        app.assert_only_native_edits_rebuild(
            &module,
            &format!("{repository}, submodule: {submodule}"),
        );
        assert!(!app.rebuilds_after_edit(&app.root.join("modules/checkout/index.tsx")));
    }
}

// The app's own plugins may lie behind the same link, and they are not hashed.
#[test]
fn a_modules_folder_linked_under_plugins_forbids_reuse() {
    let app = app(
        "app",
        serde_json::json!({"nativeModulesDir": "plugins/native"}),
    );
    write_module(&app.repo.join("shared/meter"));
    std::fs::create_dir_all(app.root.join("plugins")).unwrap();
    std::os::unix::fs::symlink("../../shared", app.root.join("plugins/native")).unwrap();
    assert!(!app.fingerprint().complete);
}

#[test]
fn a_module_outside_the_repository_forbids_reuse() {
    let app = app(
        "app",
        serde_json::json!({"nativeModulesDir": "../../elsewhere"}),
    );
    write_module(&app.temp.join("elsewhere/meter"));
    assert_eq!(
        app.fingerprint().incompleteness,
        ["local Expo modules folder ../../elsewhere is outside the worktree; its native files cannot be bound"]
    );

    let app = self::app("app", serde_json::json!({}));
    write_module(&app.temp.join("elsewhere/meter"));
    std::fs::create_dir_all(app.root.join("modules")).unwrap();
    std::os::unix::fs::symlink("../../../elsewhere/meter", app.root.join("modules/meter")).unwrap();
    assert!(!app.fingerprint().complete);
}

#[test]
fn an_app_without_expo_keeps_its_build() {
    let app = app("app", serde_json::json!({}));
    write(
        &app.root.join("package.json"),
        r#"{"dependencies":{"react-native":"0.85.3"}}"#,
    );
    write_module(&app.root.join("modules/meter"));
    assert!(!app.rebuilds_after_edit(&app.root.join("modules/meter").join(MODULE_KT)));
}
