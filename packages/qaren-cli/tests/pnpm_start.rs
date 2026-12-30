// How a pnpm app's own `expo` and `node` start. The computer, its pnpm and the app's packages are stand-ins that say whose
// they are; the start files, lockfiles and records are those that pnpm 9.15.9, 10.34.10, 11.29.1 and 12.31.0 wrote.
mod common;

use common::{temp_repo, TempRepo};
use qaren::exec::{CmdSpec, RealRunner, Runner};
use qaren::failure::FailureCode;
use qaren::node_pin::{read, NodePin};
use qaren::package_manager::{app_cli_spec, planned_app_cli_spec, Manager};
use qaren::pnpm_start::StartStop;
use qaren::redact::{ChildPolicy, PnpmChildren};
use std::path::PathBuf;

const START_FILES: [(&str, &str); 4] = [
    ("9.15.9", include_str!("fixtures/pnpm/start-file-9.15.9.sh")),
    ("10.34.10", include_str!("fixtures/pnpm/start-file-10.34.10.sh")),
    ("11.29.1", include_str!("fixtures/pnpm/start-file-11.29.1.sh")),
    ("12.31.0", include_str!("fixtures/pnpm/start-file-12.31.0.sh")),
];

// What `pnpm exec` does to the search path: package folders go first.
const PNPM: &str = r#"#!/bin/sh
while case "$1" in --config.*) true;; *) false;; esac; do shift; done
[ "$1" = exec ] || exit 9; shift
PATH="$PWD/node_modules/.bin:$PATH"; export PATH
exec "$@"
"#;

// A `node` that says whose it is, and whose git and package tool a program would find from it.
fn node_of(owner: &str) -> String {
    format!(
        "#!/bin/sh\necho started >> \"$APP_RAN\"\n[ -z \"$SAY\" ] || {{ printf '%s\\n' \"$SAY\"; exit \"$END\"; }}\nfor arg in \"$@\"; do case \"$arg\" in */expo/bin/cli) given=\"$given expo\";; *) given=\"$given [$arg]\";; esac; done\necho \"node: {owner}; git: $(git); tool: $(own-tool); given:$given; left: ${{QAREN_HOSTS-nothing}}\"\n"
    )
}

struct App {
    dir: TempRepo,
}

impl App {
    fn new() -> Self {
        let app = App { dir: temp_repo() };
        app.program("computer/pnpm", PNPM);
        app.program("computer/node", &node_of("computer"));
        app.program("computer/git", "#!/bin/sh\necho computer\n");
        // One installed package offers these three.
        app.program("app/node_modules/.bin/node", &node_of("package"));
        app.program("app/node_modules/.bin/git", "#!/bin/sh\necho package\n");
        app.program("app/node_modules/.bin/own-tool", "#!/bin/sh\necho package\n");
        app.program("app/node_modules/expo/bin/cli", "#!/usr/bin/env node\n");
        app.write("app/package.json", "{}");
        app.start_file(START_FILES[0].1);
        app
    }

    fn root(&self) -> PathBuf {
        self.dir.canonicalize().unwrap().join("app")
    }

    fn write(&self, path: &str, text: &str) -> PathBuf {
        let path = self.dir.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    }

    fn program(&self, path: &str, text: &str) {
        use std::os::unix::fs::PermissionsExt;
        let path = self.write(path, text);
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn start_file(&self, text: &str) {
        let text = text.replace("@ROOT@", &self.root().to_string_lossy());
        self.program("app/node_modules/.bin/expo", &text);
    }

    // As pnpm leaves an app that asks for a Node: its lockfile, its own record of the install, and the linked Node.
    fn pin(&self, lock: &str) {
        self.write("app/pnpm-lock.yaml", lock);
        self.write("app/node_modules/.pnpm/lock.yaml", lock);
        self.write("app/package.json", ASKS);
        self.linked("app/node_modules/node", VERSION);
    }

    fn linked(&self, at: &str, version: &str) {
        self.write(&format!("{at}/package.json"), &format!(r#"{{"name":"node","version":"{version}"}}"#));
        self.program(&format!("{at}/bin/node"), &node_of("pinned"));
    }

    // The search path of a QaReN that was itself started from a package script.
    fn command(&self, tool: &str) -> CmdSpec {
        let path = format!("{}/node_modules/.bin:{}:/usr/bin:/bin", self.root().display(), self.dir.join("computer").display());
        CmdSpec::new("expo-run-ios", "pnpm", &["exec", tool, "run:ios", "two words", "--flag=$HOME"], 30)
            .cwd(&self.root())
            .env("PATH", &path)
            .env("APP_RAN", &self.dir.join("ran").to_string_lossy())
    }

    fn started(&self, tool: &str) -> CmdSpec {
        app_cli_spec(self.command(tool), Manager::Pnpm, &self.root()).unwrap()
    }

    fn ran(&self) -> bool {
        self.dir.join("ran").exists()
    }
}

const VERSION: &str = "22.12.0-rc.1";
const ASKS: &str = r#"{"devEngines":{"runtime":{"name":"node","version":"22.12.0-rc.1","onFail":"download"}}}"#;
const PINNED_10: &str = include_str!("fixtures/pnpm/pinned-10.34.10.yaml");
const TWO_DOCUMENTS_11: &str = include_str!("fixtures/pnpm/two-documents-11.29.1.yaml");
const SECOND_FORMAT_12: &str = include_str!("fixtures/pnpm/second-format-12.31.0.yaml");
const ROOT_PIN_12: &str = include_str!("fixtures/pnpm/root-pin-12.31.0.yaml");

fn printed(spec: &CmdSpec) -> String {
    let output = RealRunner::new().run(spec);
    assert!(output.ok(), "{}", output.summary());
    output.stdout
}

// Intent: an installed package's own `node` or `git` never runs in place of the computer's, while a tool that only the
// package has is still found.
#[test]
fn a_pnpm_apps_expo_and_node_run_on_the_computers_programs() {
    let given = "run:ios] [two words] [--flag=$HOME]; left: nothing\n";
    for (version, start_file) in START_FILES {
        let app = App::new();
        app.start_file(start_file);
        // The plain command, to show that this app can tell the two apart.
        let today = printed(&app.command("expo"));
        assert!(today.starts_with("node: package; git: package;"), "pnpm {version}: {today}");
        assert_eq!(
            printed(&app.started("expo")),
            format!("node: computer; git: computer; tool: package; given: expo [{given}"),
            "pnpm {version}"
        );
        assert_eq!(
            printed(&app.started("node")),
            format!("node: computer; git: computer; tool: package; given: [{given}"),
            "pnpm {version}"
        );
    }
    // The hoisted layout links Expo's own program there.
    let app = App::new();
    let link = app.root().join("node_modules/.bin/expo");
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink("../expo/bin/cli", &link).unwrap();
    assert!(printed(&app.command("expo")).starts_with("node: package; git: package;"));
    let through_a_link = printed(&app.started("expo"));
    assert!(through_a_link.starts_with("node: computer; git: computer; tool: package;"), "{through_a_link}");
}

// Intent: the Node that an app pins runs its tools, and no other program of a package takes the computer's place with it.
#[test]
fn a_pinned_node_runs_the_apps_tools_beside_the_computers_git() {
    for tool in ["expo", "node"] {
        let app = App::new();
        app.pin(PINNED_10);
        let seen = printed(&app.started(tool));
        assert!(seen.starts_with("node: pinned; git: computer; tool: package;"), "{tool}: {seen}");
    }
}

// Intent: every stop names its own cause, and nothing of the app has run by then.
#[test]
fn a_start_that_cannot_be_made_safely_stops_with_its_own_reason() {
    let clears = PNPM.replace("exec \"$@\"", "exec /usr/bin/env -u QAREN_HOSTS \"$@\"");
    assert_ne!(clears, PNPM);
    let unknown = START_FILES[0].1.replace("\"$basedir/node\"", "\"${basedir}/node\"");
    assert_ne!(unknown, START_FILES[0].1);
    let prepare = |app: &App, stop: StartStop| match stop {
        StartStop::SearchPathLost => app.program("computer/pnpm", &clears),
        StartStop::StartFileMissing => std::fs::remove_file(app.root().join("node_modules/.bin/expo")).unwrap(),
        StartStop::StartFileUnknown => app.start_file(&unknown),
        StartStop::NodePinMixed => {
            app.pin(PINNED_10);
            app.program("app/node_modules/node/bin/git", "#!/bin/sh\necho pinned folder\n");
        }
    };
    for (stop, tools) in [
        (StartStop::SearchPathLost, &["expo", "node"][..]),
        (StartStop::StartFileMissing, &["expo"]),
        (StartStop::StartFileUnknown, &["expo"]),
        (StartStop::NodePinMixed, &["expo", "node"]),
    ] {
        for tool in tools {
            let app = App::new();
            prepare(&app, stop);
            let output = RealRunner::new().run_private(&app.started(tool), &[]);
            assert_eq!(output.start_stop(), Some(stop), "{tool}: {output:?}");
            assert!(!app.ran(), "{tool}: a program of the app ran before {stop:?}");
        }
    }
    // A start file of an unknown kind runs as it is when no `node` lies beside it to take over.
    let app = App::new();
    app.start_file(&unknown);
    std::fs::remove_file(app.root().join("node_modules/.bin/node")).unwrap();
    assert!(printed(&app.started("expo")).starts_with("node: computer; git: computer;"));
}

// Intent: only a stop that QaReN's own start made is one. A program of the app can print the same words, and its failure
// stays its own.
#[test]
fn a_program_that_only_looks_like_a_stop_keeps_its_own_failure() {
    const LINE: &str = "qaren-stop node_pin_mixed: the Node folder of this app also holds git";
    for (said, end, tool, stop) in [
        (LINE, "78", "node", Some(StartStop::NodePinMixed)),
        (LINE, "1", "node", None),
        (LINE, "0", "node", None),
        ("nothing of the kind", "78", "node", None),
        ("qaren-stop some_new_word: a cause", "78", "node", None),
        ("qaren-stop node_pin_mixed", "78", "node", None),
        ("qaren-stop node_pin_mixed: ", "78", "node", None),
        ("error: qaren-stop node_pin_mixed: a cause", "78", "node", None),
        // A start of `node` has no start file that could be missing.
        ("qaren-stop start_file_missing: a cause", "78", "node", None),
        ("qaren-stop start_file_missing: a cause", "78", "expo", Some(StartStop::StartFileMissing)),
    ] {
        let app = App::new();
        let spec = app.started(tool).env("SAY", said).env("END", end);
        let output = RealRunner::new().run_private(&spec, &[]);
        assert!(app.ran());
        assert_eq!(output.start_stop(), stop, "{tool} said {said:?} and ended with {end}");
    }
}

// Intent: the same order for every program of a pnpm run, such as git, Gradle and Xcode, which no pnpm starts.
#[test]
fn every_child_of_a_pnpm_run_finds_package_folders_last() {
    let app = App::new();
    let path = "/one/node_modules/.bin:/usr/bin::/two/node_modules/.bin/:/bin";
    let spec = CmdSpec::new("gradle-assemble", "/bin/sh", &["-c", "printf %s \"$PATH\""], 10)
        .cwd(&app.root())
        .env("PATH", path);
    let mut runner = RealRunner::new();
    assert_eq!(runner.run(&spec).stdout, path, "a command that belongs to no pnpm app keeps its search path");
    runner.restrict_children(&ChildPolicy {
        kept: vec![],
        pnpm: Some(PnpmChildren { outside: false, stand_ins: vec![] }),
    });
    assert_eq!(runner.run(&spec).stdout, "/usr/bin:/bin:/one/node_modules/.bin:/two/node_modules/.bin/");
}

// Intent: a start is changed once and stays readable: a dry run and every log show the plain pnpm command.
#[test]
fn a_start_is_changed_once_and_still_reads_as_the_plain_command() {
    let app = App::new();
    let once = app.started("expo");
    let twice = app_cli_spec(once.clone(), Manager::Pnpm, &app.root()).unwrap();
    for spec in [&once, &twice] {
        assert_eq!(spec.rendered(), app.command("expo").rendered());
        assert_eq!(spec.started().args.iter().filter(|arg| *arg == "/bin/sh").count(), 1);
        assert_eq!(spec.started().started().args, spec.started().args);
    }
    // Android's build starts pnpm through `nice`, which stays in front.
    let niced = CmdSpec::new("expo-run-android", "nice", &["-n", "10", "pnpm", "exec", "expo", "run:android"], 10);
    let started = app_cli_spec(niced, Manager::Pnpm, &app.root()).unwrap().started();
    assert_eq!(started.program, "nice");
    assert_eq!(started.args[..5], ["-n", "10", "pnpm", "exec", "/bin/sh"]);
    assert_eq!(started.args.last().unwrap(), "run:android");
    for args in [&["install"][..], &["exec", "tsc"]] {
        let other = CmdSpec::new("other", "pnpm", args, 10);
        assert_eq!(app_cli_spec(other, Manager::Pnpm, &app.root()).unwrap().started().args, args);
    }
}

// Intent: a Git command is given its setting once, and a dry run and every log show the command without it.
#[test]
fn a_git_command_is_told_to_read_checkouts_only_once_and_still_reads_as_written() {
    let spec = CmdSpec::new("git-head", "git", &["rev-parse", "HEAD"], 10);
    let started = spec.started();
    assert_eq!(started.args, ["-c", "safe.bareRepository=explicit", "rev-parse", "HEAD"]);
    assert_eq!(started.started().args, started.args);
    assert_eq!(spec.rendered(), "git rev-parse HEAD");
}

fn unusable(app: &App, why: &str, case: &str) {
    match read(&app.root()) {
        NodePin::Unusable(said) => assert_eq!(said, why, "{case}"),
        other => panic!("{case}: {other:?}"),
    }
    // Before the install, and in a dry run, a missing pin proves nothing yet; after it, it stops the run by its name.
    let planned = planned_app_cli_spec(app.command("node"), Manager::Pnpm, &app.root());
    assert!(printed(&planned).starts_with("node: computer;"), "{case}");
    let failure = app_cli_spec(app.command("node"), Manager::Pnpm, &app.root()).unwrap_err();
    assert_eq!(failure.code, FailureCode::PnpmNodePinUnusable, "{case}");
    assert_eq!(failure.subreason.as_deref(), Some("node_pin_not_installed"), "{case}");
    assert!(failure.detail.contains(why), "{case}: {}", failure.detail);
}

// Intent: the Node that an app asks for either runs its tools or stops the run. The computer's never takes its place
// without a word, and only what pnpm really installed counts.
#[test]
fn a_node_pin_counts_only_when_pnpm_installed_exactly_that_node() {
    // Where each real lockfile, record and link lies.
    let folder = |app: &App, case: &str| match read(&app.root()) {
        NodePin::Folder(folder) => folder,
        other => panic!("{case}: {other:?}"),
    };
    for (case, lock) in [
        ("pnpm 10", PINNED_10),
        ("pnpm 11 with two documents in one lockfile", TWO_DOCUMENTS_11),
        ("pnpm 12 with its second format", SECOND_FORMAT_12),
    ] {
        let app = App::new();
        app.pin(lock);
        assert_eq!(folder(&app, case), app.root().join("node_modules/node/bin"), "{case}");
    }
    let app = App::new();
    app.pin(SECOND_FORMAT_12);
    app.linked("app/node_modules/.pnpm-tools/node", VERSION);
    assert_eq!(folder(&app, "pnpm 12's own place"), app.root().join("node_modules/.pnpm-tools/node/bin"));
    // pnpm 12 keeps its record elsewhere when the app moves the package store.
    let app = App::new();
    app.pin(PINNED_10);
    std::fs::rename(app.root().join("node_modules/.pnpm"), app.root().join(".packages")).unwrap();
    app.write("app/node_modules/.modules.yaml", r#"{"nodeLinker": "isolated", "virtualStoreDir": "../.packages"}"#);
    assert_eq!(folder(&app, "a moved store"), app.root().join("node_modules/node/bin"));
    // pnpm 11 can work without a lockfile, so its record is the only list.
    let app = App::new();
    app.pin(PINNED_10);
    std::fs::remove_file(app.root().join("pnpm-lock.yaml")).unwrap();
    assert_eq!(folder(&app, "no lockfile"), app.root().join("node_modules/node/bin"));
    // The workspace root's pin holds for the app below it.
    let app = App::new();
    app.write("app/pnpm-workspace.yaml", "packages: [apps/*]\n");
    app.pin(ROOT_PIN_12);
    let mobile = app.write("app/apps/mobile/package.json", "{}");
    assert_eq!(read(mobile.parent().unwrap()), NodePin::Folder(app.root().join("node_modules/node/bin")));

    // Each way the three can disagree.
    let shown = "runtime:22.12.0-rc.1";
    let cannot_start = format!("the lockfile's {shown} is not what node_modules holds, or it cannot be started");
    let unreadable = format!("{shown} is wanted, and pnpm-lock.yaml or pnpm's record of the last install cannot be read");
    type Change = fn(&App);
    let cases: [(&str, Change, &str); 9] = [
        ("the lockfile wants another Node", |app| {
            app.write("app/pnpm-lock.yaml", &PINNED_10.replace(VERSION, "22.11.0"));
        }, "runtime:22.11.0 is wanted and runtime:22.12.0-rc.1 is installed"),
        ("the last install left it out", |app| {
            std::fs::remove_dir_all(app.root().join("node_modules/.pnpm")).unwrap();
        }, "runtime:22.12.0-rc.1 is wanted and no runtime is installed"),
        ("the record is cut off", |app| {
            app.write("app/node_modules/.pnpm/lock.yaml", "cut off");
        }, &unreadable),
        ("the lockfile is cut off", |app| {
            app.write("app/pnpm-lock.yaml", "cut off");
        }, &unreadable),
        ("only the lockfile still asks, and the record is cut off", |app| {
            app.write("app/package.json", "{}");
            app.write("app/node_modules/.pnpm/lock.yaml", "cut off");
        }, &unreadable),
        ("package.json is cut off", |app| {
            app.write("app/package.json", "{");
        }, "package.json cannot be read, so it is not known whether it asks for a Node"),
        ("the link holds another Node", |app| app.linked("app/node_modules/node", "22.11.0"), &cannot_start),
        ("the link is gone", |app| {
            std::fs::remove_dir_all(app.root().join("node_modules/node")).unwrap();
        }, &cannot_start),
        ("its node may not be started", |app| {
            use std::os::unix::fs::PermissionsExt;
            let node = app.root().join("node_modules/node/bin/node");
            std::fs::set_permissions(node, std::fs::Permissions::from_mode(0o644)).unwrap();
        }, &cannot_start),
    ];
    for (case, change, why) in cases {
        let app = App::new();
        app.pin(PINNED_10);
        change(&app);
        unusable(&app, why, case);
    }
}

// Intent: the same, for each way to ask: a request that the lockfile does not know yet is a missing pin, and what is no
// request leaves the computer's Node without a word.
#[test]
fn every_way_to_ask_for_a_node_is_read_and_nothing_else_is() {
    // What pnpm 10.34.10 wrote for this app before anybody asked for a Node.
    let plain = PINNED_10.replace(
        "    devDependencies:\n      node:\n        specifier: runtime:22.12.0-rc.1\n        version: runtime:22.12.0-rc.1\n",
        "",
    );
    assert_ne!(plain, PINNED_10);
    let runtime = r#"{"name":"node","version":"^22","onFail":"download"}"#;
    let missing = "package.json asks for runtime:^22, and pnpm-lock.yaml does not name it";
    for (package, settings, why) in [
        (format!(r#"{{"devEngines":{{"runtime":{runtime}}}}}"#), "", Some(missing)),
        (format!(r#"{{"engines":{{"runtime":{runtime}}}}}"#), "", Some(missing)),
        (format!(r#"{{"devEngines":{{"runtime":[{{"name":"bun","version":"1","onFail":"download"}},{runtime}]}}}}"#), "", Some(missing)),
        (r#"{"devDependencies":{"node":"runtime:^22"}}"#.into(), "", Some(missing)),
        (r#"{"dependencies":{"node":"runtime:^22"}}"#.into(), "", Some(missing)),
        (format!(r#"{{"devEngines":{{"runtime":{runtime}}}}}"#), "runtimeOnFail: download\n", Some(missing)),
        (format!(r#"{{"devEngines":{{"runtime":{runtime}}}}}"#), "runtimeOnFail: ignore\n", None),
        (r#"{"devEngines":{"runtime":{"name":"node","version":"^22","onFail":"error"}}}"#.into(), "", None),
        (r#"{"devEngines":{"runtime":{"name":"bun","version":"1","onFail":"download"}}}"#.into(), "", None),
        // An npm package that is called node is no request, whatever command it offers.
        (r#"{"dependencies":{"node":"22.12.0"}}"#.into(), "", None),
        (r#"{"engines":{"node":">=22"}}"#.into(), "", None),
    ] {
        let app = App::new();
        app.write("app/package.json", &package);
        app.write("app/pnpm-workspace.yaml", &format!("packages: [.]\n{settings}"));
        app.write("app/pnpm-lock.yaml", &plain);
        app.write("app/node_modules/.pnpm/lock.yaml", &plain);
        let case = format!("{package} {settings}");
        match why {
            Some(why) => unusable(&app, why, &case),
            None => {
                assert_eq!(read(&app.root()), NodePin::None, "{case}");
                assert!(printed(&app.started("node")).starts_with("node: computer;"), "{case}");
            }
        }
    }
    // What a package.json says reaches the receipt only when it reads as a version.
    let app = App::new();
    app.write("app/package.json", "{\"devDependencies\":{\"node\":\"runtime:1 $(id) `x`\"}}");
    unusable(&app, "package.json asks for a Node, and pnpm-lock.yaml does not name it", "an unusual version");
}
