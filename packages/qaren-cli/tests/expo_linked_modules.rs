//! A check rebuilds when native code changes that Expo links without package.json naming it: a module in the app's
//! local modules folder or in a search path of Expo's autolinking, or a native file in an app folder the config watches.
//! `check` reuses a build only while the native fingerprint is complete and equal to the recorded one
//! (tests/buildplan_decision.rs), so each case edits one file and compares fingerprints.
//! Git is real here: which files belong to the app, and how a submodule or link is listed, is its answer. Expo's own
//! fingerprint answers with the same hash before and after each edit, so a case passes only when QaReN reads the file.

mod common;

use qaren::exec::{
    CmdOutput, CmdSpec, MockRunner, PipedChild, PrivateOutput, RealRunner, Runner, Spawned,
};
use qaren::fingerprint::{compute, NativeFingerprint};
use serde_json::json;
use std::path::{Path, PathBuf};

fn git(repo: &Path, args: &[&str]) {
    let output = RealRunner::new().run(&CmdSpec::new("git", "git", args, 20).cwd(repo));
    assert!(output.ok(), "{}", output.summary());
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn symlink(target: &str, link: &Path) {
    std::fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(target, link).unwrap();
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
const PLATFORMS: [&str; 2] = ["android", "ios"];

struct RealGit {
    git: RealRunner,
    other: MockRunner,
}

impl Runner for RealGit {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.program == "git" {
            return self.git.execute(spec, interruptible);
        }
        self.other.execute(spec, interruptible)
    }
    fn execute_private(&mut self, spec: &CmdSpec, input: &[u8], stop: bool) -> PrivateOutput {
        self.other.execute_private(spec, input, stop)
    }
    fn spawn_group_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<Spawned> {
        unreachable!("a fingerprint starts no background process")
    }
    fn spawn_piped_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<PipedChild> {
        unreachable!("a fingerprint starts no background process")
    }
    fn sleep(&mut self, _: std::time::Duration) {}
    fn now_epoch_ms(&self) -> u64 {
        self.other.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.other.commands_executed()
    }
}

struct App {
    temp: common::TempRepo,
    repo: PathBuf,
    root: PathBuf,
    platform: &'static str,
    // The config Expo's fingerprint reports, as JSON; None when the app's Expo cannot compute one.
    evaluated: Option<String>,
}

// An Expo app with a static app.json, whose package.json names no local module.
fn app(platform: &'static str, rel: &str, autolinking: serde_json::Value) -> App {
    let temp = common::temp_dir("qaren-local-modules");
    let repo = temp.join("repo");
    let root = repo.join(rel);
    write(&root.join("app.json"), r#"{"expo":{"name":"meter-app"}}"#);
    write(
        &root.join("package.json"),
        &json!({
            "dependencies": {"expo": "~56.0.24"},
            "expo": {"autolinking": autolinking},
        })
        .to_string(),
    );
    git(&repo, &["init", "-q"]);
    App {
        temp,
        repo,
        root,
        platform,
        evaluated: Some(json!({"name": "meter-app"}).to_string()),
    }
}

impl App {
    fn fingerprint(&self) -> NativeFingerprint {
        let mut other = MockRunner::new();
        let dynamic = self.root.join("app.config.ts").exists();
        match &self.evaluated {
            _ if self.platform == "android" && !dynamic => {}
            None => common::script_expo_fingerprint_unresolvable(&mut other),
            Some(config) => {
                let resolved = CmdOutput::success(common::EXPO_FINGERPRINT_CLI);
                other.expect_run("require.resolve", resolved);
                let output = json!({
                    "hash": "562e2ce413075778e281d21d5d710ac72e76cb12",
                    "sources": [
                        {"type": "contents", "id": "expoConfig", "contents": config},
                    ],
                })
                .to_string();
                for _ in 0..if self.platform == "android" { 2 } else { 1 } {
                    other.expect_run("fingerprint:generate", CmdOutput::success(&output));
                }
            }
        }
        if self.platform == "ios" {
            common::script_xcode(&mut other);
        }
        let mut runner = RealGit {
            git: RealRunner::new(),
            other,
        };
        let fingerprint = compute(&mut runner, &self.repo, &self.root, self.platform).unwrap();
        assert_eq!(runner.other.remaining(), 0);
        fingerprint
    }

    fn assert_rebuilds(&self, layout: &str, file: &Path, rebuilds: bool) {
        assert_eq!(
            self.rebuilds_after_edit(file),
            rebuilds,
            "{layout} on {}: {}",
            self.platform,
            file.strip_prefix(&self.repo).unwrap().display()
        );
    }

    fn rebuilds_after_edit(&self, file: &Path) -> bool {
        if !file.exists() {
            write(file, "first\n");
        }
        let before = self.fingerprint();
        assert!(before.complete, "{:?}", before.incompleteness);
        let text = std::fs::read_to_string(file).unwrap();
        write(file, &format!("{text}edited\n"));
        let after = self.fingerprint();
        assert!(after.complete, "{:?}", after.incompleteness);
        before.value != after.value
    }

    fn assert_only_native_edits_rebuild(&self, module: &Path, layout: &str) {
        for (file, android, ios) in [
            (MODULE_KT, true, false),
            (BUILD_PACKAGE_KT, true, false),
            ("ios/MeterModule.swift", false, true),
            ("cpp/meter.cpp", true, true),
            ("src/MeterView.tsx", false, false),
            ("android/build/outputs/aar/meter-debug.aar", false, false),
            ("example/ios/Pods/Headers/Public/hermes.h", false, false),
        ] {
            let rebuilds = if self.platform == "android" {
                android
            } else {
                ios
            };
            self.assert_rebuilds(layout, &module.join(file), rebuilds);
        }
    }
}

#[test]
fn a_native_edit_in_a_local_module_rebuilds() {
    for (platform, files) in [
        (
            "android",
            [
                MODULE_KT,
                "android/build.gradle",
                "android/src/main/assets/page.js",
                BUILD_PACKAGE_KT,
            ],
        ),
        (
            "ios",
            [
                "ios/MeterModule.swift",
                "ios/MeterView.mm",
                "ios/Meter.podspec",
                "ios/Assets.xcassets/meter.imageset/meter.png",
            ],
        ),
    ] {
        let mut app = app(platform, "app", json!({}));
        let module = app.root.join("modules/meter");
        write_module(&module);
        for evaluated in [app.evaluated.take(), None] {
            app.evaluated = evaluated;
            for file in files.into_iter().chain([
                "cpp/meter.cpp",
                "cpp/include/meter.h",
                "expo-module.config.json",
                // React Native's codegen turns these two into C++ and Java or Objective-C.
                "src/NativeMeter.ts",
                "src/MeterViewNativeComponent.ts",
            ]) {
                let layout = format!("Expo's config: {:?}", app.evaluated);
                app.assert_rebuilds(&layout, &module.join(file), true);
            }
        }
    }
}

#[test]
fn an_edit_that_cannot_reach_the_app_keeps_the_build() {
    for (platform, files) in [
        (
            "android",
            [
                "modules/meter/ios/MeterModule.swift",
                "modules/meter/ios/Meter.podspec",
                // Gradle writes these into the module during the build that the next check wants to reuse.
                "modules/meter/android/build/outputs/aar/meter-debug.aar",
                "modules/meter/android/.cxx/Debug/build.ninja",
            ],
        ),
        (
            "ios",
            [
                "modules/meter/android/src/main/java/expo/modules/meter/MeterModule.kt",
                "modules/meter/android/build.gradle",
                "modules/meter/ios/build/Build/Products/libMeter.a",
                "modules/meter/ios/Meter.xcodeproj/.DS_Store",
            ],
        ),
    ] {
        let app = app(platform, "app", json!({}));
        write_module(&app.root.join("modules/meter"));
        for file in files.into_iter().chain([
            "modules/meter/index.ts",
            "modules/meter/src/MeterView.tsx",
            // Not a module: many apps keep plain feature folders under modules/.
            "modules/checkout/index.tsx",
            "modules/checkout/copy.json",
        ]) {
            app.assert_rebuilds("local module", &app.root.join(file), false);
        }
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
            Some(_) => json!({}),
            None => json!({"nativeModulesDir": "plugins/native"}),
        };
        let app = app("android", "app", autolinking);
        write_module(&app.root.join(dir));
        write(
            &app.root
                .join(dir)
                .join("meter-gradle-plugin/build.gradle.kts"),
            "plugins { `java-gradle-plugin` }\n",
        );
        if let Some(target) = link {
            symlink(target, &app.root.join("modules/meter"));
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
fn a_native_edit_rebuilds_wherever_expo_looks_for_modules() {
    for (name, app_dir, autolinking, module) in [
        ("scoped", "app", json!({}), "app/modules/@acme/meter"),
        (
            "custom folder",
            "app",
            json!({"nativeModulesDir": "./native"}),
            "app/native/meter",
        ),
        (
            "the platform's own folder wins",
            "app",
            json!({
                "nativeModulesDir": "./native",
                "android": {"nativeModulesDir": "./native-own"},
                "ios": {"nativeModulesDir": "./native-own"},
            }),
            "app/native-own/meter",
        ),
        (
            "a missing folder means the default one",
            "app",
            json!({
                "nativeModulesDir": "./native",
                "android": {"nativeModulesDir": "./missing"},
                "apple": {"nativeModulesDir": "./missing"},
            }),
            "app/modules/meter",
        ),
        (
            "beside the app in a monorepo",
            "apps/mobile",
            json!({"nativeModulesDir": "../../packages/native"}),
            "packages/native/meter",
        ),
        (
            "the example app of a module repository",
            "example",
            json!({"nativeModulesDir": ".."}),
            "",
        ),
        (
            "search path in the app",
            "app",
            json!({"searchPaths": "./native"}),
            "app/native/meter",
        ),
        (
            "search path beside the app, after a missing one",
            "apps/mobile",
            json!({"searchPaths": ["./missing", "../../packages"]}),
            "packages/@acme/meter",
        ),
        (
            "search path that holds the app",
            "apps/mobile",
            json!({"searchPaths": [".."]}),
            "apps/meter",
        ),
        (
            "search path that is the module",
            "app",
            json!({"searchPaths": ["../meter"]}),
            "meter",
        ),
        (
            "the platform's own search paths win",
            "app",
            json!({
                "searchPaths": ["./native"],
                "android": {"searchPaths": ["./native-own"]},
                "ios": {"searchPaths": ["./native"]},
                "apple": {"searchPaths": ["./native-own"]},
            }),
            "app/native-own/meter",
        ),
        (
            "search path beside a folder of local modules",
            "app",
            json!({"searchPaths": ["./shared"], "nativeModulesDir": "./native"}),
            "app/native/meter",
        ),
    ] {
        for platform in PLATFORMS {
            let app = app(platform, app_dir, autolinking.clone());
            let module = app.repo.join(module);
            write_module(&module);
            write(&module.join("package.json"), r#"{"name":"meter"}"#);
            for folder in ["native", "shared"] {
                std::fs::create_dir_all(app.root.join(folder)).unwrap();
            }
            app.assert_only_native_edits_rebuild(&module, name);
            // The app's own files are not the module's.
            app.assert_rebuilds(name, &app.root.join("copy.json"), false);
        }
    }
}

// A React Native library has no Expo config; Expo links it for its native folder or podspec.
#[test]
fn a_native_edit_in_a_module_without_an_expo_config_rebuilds() {
    for (platform, file) in [
        ("android", MODULE_KT),
        ("ios", "ios/MeterModule.swift"),
        ("ios", "cpp/meter.cpp"),
    ] {
        let app = app(platform, "app", json!({}));
        let module = app.root.join("modules/meter");
        write(&module.join("package.json"), r#"{"name":"meter"}"#);
        write(
            &module.join("meter.podspec"),
            "Pod::Spec.new { |s| s.name = 'Meter' }\n",
        );
        write(&module.join(MODULE_KT), "package expo.modules.meter\n");
        app.assert_rebuilds("no Expo config", &module.join(file), true);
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
        for platform in PLATFORMS {
            let app = app(platform, "app", json!({"nativeModulesDir": dir}));
            let modules = app.repo.join("shared/modules");
            write_module(&modules.join("meter"));
            for (link, target) in &links {
                symlink(target, &app.repo.join(link));
            }
            let layout = format!("{links:?}");
            app.assert_only_native_edits_rebuild(&modules.join("meter"), &layout);
            app.assert_rebuilds(&layout, &modules.join("checkout/index.tsx"), false);
        }
    }
}

// A workspace links its own packages into node_modules. The lockfile pins what else lies there.
#[test]
fn a_search_path_in_node_modules_counts_only_the_worktrees_own_packages() {
    for link in ["node_modules/meter", "node_modules/@acme/meter"] {
        for platform in PLATFORMS {
            let app = app(
                platform,
                "apps/mobile",
                json!({"searchPaths": ["../../node_modules"]}),
            );
            write(&app.repo.join(".gitignore"), "node_modules/\n");
            let module = app.repo.join("packages/meter");
            write_module(&module);
            write(&module.join("package.json"), r#"{"name":"meter"}"#);
            let depth = "../".repeat(link.matches('/').count());
            symlink(&format!("{depth}packages/meter"), &app.repo.join(link));
            app.assert_only_native_edits_rebuild(&module, link);

            let installed = app.repo.join("node_modules/installed");
            write_module(&installed);
            write_module(
                &app.repo
                    .join("node_modules/.pnpm/stored/node_modules/stored"),
            );
            let stored = ".pnpm/stored/node_modules/stored";
            symlink(stored, &app.repo.join("node_modules/stored"));
            for file in [MODULE_KT, "ios/MeterModule.swift"] {
                app.assert_rebuilds("installed", &installed.join(file), false);
                let stored = app.repo.join("node_modules").join(stored);
                app.assert_rebuilds("stored", &stored.join(file), false);
            }
        }
    }
}

#[test]
fn a_native_edit_rebuilds_in_a_modules_folder_git_ignores() {
    // Every file under plugins/ that Git lists is an input of the app itself.
    for (dir, autolinking) in [
        ("modules", json!({})),
        (
            "plugins/native",
            json!({"nativeModulesDir": "plugins/native"}),
        ),
        ("vendor", json!({"searchPaths": ["./vendor"]})),
    ] {
        for platform in PLATFORMS {
            let app = app(platform, "app", autolinking.clone());
            let modules = app.root.join(dir);
            std::fs::create_dir_all(&modules).unwrap();
            assert!(app.fingerprint().complete, "{dir}: empty");

            write(&app.root.join(".gitignore"), &format!("/{dir}/"));
            write_module(&modules.join("meter"));
            app.assert_only_native_edits_rebuild(&modules.join("meter"), dir);
        }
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
        for platform in PLATFORMS {
            let app = app(platform, "app", json!({}));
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
            let layout = format!("{repository}, submodule: {submodule}");
            app.assert_only_native_edits_rebuild(&module, &layout);
            let plain = app.root.join("modules/checkout/index.tsx");
            app.assert_rebuilds(&layout, &plain, false);
        }
    }
}

fn watching(folder: &str) -> serde_json::Value {
    json!({"experiments": {"inlineModules": {"watchedDirectories": [folder]}}})
}

impl App {
    fn assert_only_native_files_rebuild(&self, folder: &Path, layout: &str) {
        for (file, android, ios) in [
            ("home/Meter.kt", true, false),
            ("home/Meter.swift", false, true),
            ("home/meter.cpp", false, true),
            // Xcode copies these two into the app, where native code can read them.
            ("home/meter.json", false, true),
            ("home/meter.png", false, true),
            ("home/index.tsx", false, false),
            ("home/global.css", false, false),
            ("home/.DS_Store", false, false),
            ("home/node_modules/dep/Dep.kt", false, false),
            ("home/node_modules/dep/Dep.swift", false, false),
        ] {
            let rebuilds = if self.platform == "android" {
                android
            } else {
                ios
            };
            self.assert_rebuilds(layout, &folder.join(file), rebuilds);
        }
    }
}

#[test]
fn a_native_edit_in_a_watched_app_folder_rebuilds() {
    // In a static app.json, a path that starts with a dot and names no file forbids reuse on its own.
    for (app_dir, folder, source, configs) in [
        ("app", "src", "app/src", vec!["static", "dynamic"]),
        ("app", "ignored", "app/ignored", vec!["static", "dynamic"]),
        ("app", "linked", "shared", vec!["static", "dynamic"]),
        ("app", "./src/screens", "app/src/screens", vec!["dynamic"]),
        ("apps/mobile", "../../shared", "shared", vec!["dynamic"]),
        // As `path.join(__dirname, 'src')` gives it.
        ("app", "absolute", "app/src", vec!["dynamic"]),
    ] {
        for platform in PLATFORMS {
            for kind in &configs {
                let mut app = app(platform, app_dir, json!({}));
                write(&app.root.join(".gitignore"), "/ignored/\n");
                if folder == "linked" {
                    symlink("../shared", &app.root.join(folder));
                }
                let absolute = app.root.join("src");
                let config = watching(match folder {
                    "absolute" => absolute.to_str().unwrap(),
                    _ => folder,
                });
                if *kind == "dynamic" {
                    write(&app.root.join("app.config.ts"), "export default {};\n");
                    app.evaluated = Some(config.to_string());
                } else {
                    let app_json = json!({"expo": config}).to_string();
                    write(&app.root.join("app.json"), &app_json);
                    app.evaluated = None;
                }
                let layout = format!("watched folder {folder}, {kind} config");
                app.assert_only_native_files_rebuild(&app.repo.join(source), &layout);
                let unwatched = app.root.join("other/Meter.kt");
                app.assert_rebuilds(&layout, &unwatched, false);
                let unwatched = app.root.join("other/Meter.swift");
                app.assert_rebuilds(&layout, &unwatched, false);
            }
        }
    }
}

// A committed native folder keeps the folders of its last prebuild, whatever the config says now.
#[test]
fn a_committed_native_folder_names_its_watched_app_folders() {
    for platform in PLATFORMS {
        let app = app(platform, "app", json!({}));
        write(
            &app.root.join("android/gradle.properties"),
            "newArchEnabled=true\nexpo.inlineModules.watchedDirectories=[\"src\"]\n",
        );
        write(
            &app.root.join("ios/Podfile.properties.json"),
            r#"{"expo.inlineModules.watchedDirectories":"[\"src\"]"}"#,
        );
        app.assert_only_native_files_rebuild(&app.root.join("src"), "committed native folder");

        write(&app.root.join(".gitignore"), "/android/\n/ios/\n");
        for file in ["src/home/Meter.kt", "src/home/Meter.swift"] {
            // The build writes a generated folder, so what it says cannot be an input of that build.
            app.assert_rebuilds("generated native folder", &app.root.join(file), false);
        }
    }
}

// A build planned without Expo's answer is compared by this part alone when it ends (`recheck_fingerprint`), and by
// then Expo may answer.
#[test]
fn a_late_expo_answer_does_not_change_the_native_input_part() {
    let mut app = app("android", "app", json!({}));
    write(&app.root.join("app.config.ts"), "export default {};\n");
    write(&app.root.join("src/Meter.kt"), "class Meter\n");
    app.evaluated = None;
    let planned = app.fingerprint();
    app.evaluated = Some(watching("src").to_string());
    let after = app.fingerprint();
    assert!(!planned.complete);
    assert!(after.complete, "{:?}", after.incompleteness);
    assert_eq!(planned.parts["rnfp"], after.parts["rnfp"]);
}

#[test]
fn a_watched_folder_that_cannot_be_read_apart_forbids_reuse_without_naming_it() {
    for folder in ["../../elsewhere", ".", ".."] {
        for platform in PLATFORMS {
            let mut app = app(platform, "app", json!({}));
            write(&app.root.join("app.config.ts"), "export default {};\n");
            write(&app.temp.join("elsewhere/Meter.kt"), "class Meter\n");
            app.evaluated = Some(watching(folder).to_string());
            assert_eq!(
                app.fingerprint().incompleteness,
                ["a folder that experiments.inlineModules.watchedDirectories names holds the app or is outside the worktree; its native files cannot be bound"],
                "{folder}"
            );
        }
    }
}

// The config may name watched folders, so the hash beside it does not cover everything the app is built from.
#[test]
fn an_expo_answer_whose_config_cannot_be_read_counts_as_none() {
    let mut app = app("ios", "app", json!({}));
    assert!(app.fingerprint().expo_unavailable.is_none());
    app.evaluated = Some("not JSON".to_string());
    assert!(app.fingerprint().expo_unavailable.is_some());
}

// The app's own plugins may lie behind the same link, and they are not hashed.
#[test]
fn a_modules_folder_linked_under_plugins_forbids_reuse() {
    for platform in PLATFORMS {
        let autolinking = json!({"nativeModulesDir": "plugins/native"});
        let app = app(platform, "app", autolinking);
        write_module(&app.repo.join("shared/meter"));
        symlink("../../shared", &app.root.join("plugins/native"));
        assert!(!app.fingerprint().complete);
    }
}

#[test]
fn a_module_outside_the_repository_forbids_reuse() {
    for platform in PLATFORMS {
        for autolinking in [
            json!({"nativeModulesDir": "../../elsewhere"}),
            json!({"searchPaths": ["../../missing", "../../elsewhere"]}),
        ] {
            let app = app(platform, "app", autolinking);
            write_module(&app.temp.join("elsewhere/meter"));
            assert_eq!(
                app.fingerprint().incompleteness,
                ["local Expo modules folder ../../elsewhere is outside the worktree; its native files cannot be bound"]
            );
        }

        for (autolinking, link) in [
            (json!({}), "modules/meter"),
            (
                json!({"searchPaths": ["node_modules"]}),
                "node_modules/meter",
            ),
        ] {
            let app = app(platform, "app", autolinking);
            write_module(&app.temp.join("elsewhere/meter"));
            symlink("../../../elsewhere/meter", &app.root.join(link));
            assert!(!app.fingerprint().complete, "{link}");
        }
    }
}

#[test]
fn an_app_without_expo_keeps_its_build() {
    let app = app("android", "app", json!({}));
    write(
        &app.root.join("package.json"),
        r#"{"dependencies":{"react-native":"0.85.3"}}"#,
    );
    write_module(&app.root.join("modules/meter"));
    assert!(!app.rebuilds_after_edit(&app.root.join("modules/meter").join(MODULE_KT)));
}
