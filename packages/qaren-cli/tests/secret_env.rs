mod common;

use qaren::exec::{CmdSpec, RealRunner, Runner};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

const SECRETS: &[&str] = &[
    "TYPESAFE_API_KEY",
    "QAREN_INPUT_SLOT",
    "qaren_input_lower",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "OP_SERVICE_ACCOUNT_TOKEN",
    "EXPO_TOKEN",
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "YARN_NPM_AUTH_TOKEN",
    "COREPACK_NPM_TOKEN",
    "SENTRY_AUTH_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "APP_SECRET",
    "serviceAPIKEY",
    "appPASSWORDfile",
    "dbPASSWD",
    "APP_CREDENTIALS_FILE",
    "SIGN_PRIVATE_KEY_FILE",
    "simpletoken",
    // How npm and pnpm read a registry login from a variable.
    "npm_config_//r.example/:_auth",
    "PNPM_CONFIG_//R.EXAMPLE/:_AUTH",
    "typesafe_api_key",
    "APP_SECRET_OVERRIDE",
];
const REGISTRY: &[&str] = &[
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "YARN_NPM_AUTH_TOKEN",
    "COREPACK_NPM_TOKEN",
    "GITHUB_TOKEN",
    "GH_TOKEN",
];
const KEPT: &[&str] = &[
    "SSH_AUTH_SOCK",
    "ADB_VENDOR_KEYS",
    "ANDROID_HOME",
    "DEVELOPER_DIR",
    "TOOLCHAINS",
    "EXPO_USE_PRECOMPILED_MODULES",
    "RCT_USE_PREBUILT_RNCORE",
    "AUTH",
    "KEY",
    "TOKEN_PATH",
];

fn names(output: &str) -> BTreeMap<&str, &str> {
    output
        .lines()
        .filter_map(|line| line.split_once('='))
        .collect()
}

fn until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "fixture child did not finish");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn every_spawn_path_scrubs_secret_names_and_preserves_only_the_ruled_exemptions() {
    let dir = common::temp_repo();
    let mut worker = Command::new(std::env::current_exe().unwrap());
    worker
        .args([
            "--exact",
            "secret_environment_fixture_worker",
            "--nocapture",
        ])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("QAREN_ENV_FIXTURE_DIR", &dir)
        .env("QAREN_LOG_ENV_RECEIPT", dir.join("helper-env"));
    for name in SECRETS.iter().chain(KEPT) {
        worker.env(
            name,
            format!("synthetic-{name}-credential-0123456789abcdef0123456789abcdef"),
        );
    }
    let result = worker.output().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn secret_environment_fixture_worker() {
    let Some(dir) = std::env::var_os("QAREN_ENV_FIXTURE_DIR") else {
        return;
    };
    let dir = Path::new(&dir);
    let wrapper = dir.join("log-helper");
    let binary = env!("CARGO_BIN_EXE_qaren").replace('\'', "'\\''");
    std::fs::write(
        &wrapper,
        format!("#!/bin/sh\n/usr/bin/env > \"$QAREN_LOG_ENV_RECEIPT\"\nexec '{binary}' \"$@\"\n"),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    for label in [
        "tool",
        "core-walk",
        "plan-preflight",
        "pnpm-install",
        "expo-prebuild",
        "gh-pr-view",
        "gh-pr-comment",
        "gh-pr-edit",
        "gh-auth-status",
        "gh-user",
        "gh-pr-comments",
        "gh-other",
        "metro",
        "app-launch",
        "xcodebuild-ios",
        "gradle",
    ] {
        for route in ["captured", "piped", "group"] {
            let _ = std::fs::remove_file(dir.join("helper-env"));
            let mut runner = RealRunner::with_log_executable(wrapper.clone());
            let spec = CmdSpec::new(label, "/usr/bin/env", &[], 5)
                .env("APP_SECRET_OVERRIDE", "synthetic-explicit-value");
            let log = dir.join("child.log");
            std::fs::write(&log, "").unwrap();
            let output = match route {
                "captured" => {
                    let output = runner.run(&spec);
                    assert!(output.ok());
                    output.stdout
                }
                "piped" => {
                    let mut child = runner.spawn_piped(&spec, &log).unwrap();
                    let mut output = String::new();
                    child.stdout.read_to_string(&mut output).unwrap();
                    until(|| child.handle.try_wait().unwrap().is_some());
                    output
                }
                _ => {
                    let child = runner.spawn_group(&spec, &log).unwrap();
                    until(|| runner.try_reap(child.pid));
                    runner.flush_logs().unwrap();
                    std::fs::read_to_string(&log).unwrap()
                }
            };
            let observed = names(&output);
            for name in SECRETS {
                let allowed = (*name == "TYPESAFE_API_KEY"
                    && matches!(label, "core-walk" | "plan-preflight"))
                    || (REGISTRY.contains(name)
                        && matches!(label, "pnpm-install" | "expo-prebuild"))
                    || (["GH_TOKEN", "GITHUB_TOKEN"].contains(name)
                        && matches!(
                            label,
                            "gh-pr-view"
                                | "gh-pr-comment"
                                | "gh-pr-edit"
                                | "gh-auth-status"
                                | "gh-user"
                                | "gh-pr-comments"
                        ));
                assert_eq!(
                    observed.contains_key(name),
                    allowed,
                    "{label} {route} {name}"
                );
                if allowed && route != "group" {
                    assert_eq!(
                        observed.get(name).copied(),
                        Some(
                            format!("synthetic-{name}-credential-0123456789abcdef0123456789abcdef")
                                .as_str()
                        ),
                        "{label} {route} {name}"
                    );
                }
            }
            for name in KEPT {
                assert_eq!(
                    observed.get(name).copied(),
                    Some(
                        format!("synthetic-{name}-credential-0123456789abcdef0123456789abcdef")
                            .as_str()
                    ),
                    "{label} {route} {name}"
                );
            }
            assert_eq!(observed.get("PATH").copied(), Some("/usr/bin:/bin"));
            if route != "captured" {
                let helper = std::fs::read_to_string(dir.join("helper-env")).unwrap();
                let helper = names(&helper);
                for name in SECRETS {
                    assert!(!helper.contains_key(name), "log helper inherited {name}");
                }
            }
        }
    }
}

fn declared_spec(label: &str, script: &str, requested: &[&str]) -> CmdSpec {
    let mut json =
        serde_json::to_value(CmdSpec::new(label, "/bin/sh", &["-c", script], 5)).unwrap();
    json["registry_auth_env"] = serde_json::json!(requested);
    serde_json::from_value(json).unwrap()
}

fn registry_worker(test: &str) {
    let dir = common::temp_repo();
    let mut worker = Command::new(std::env::current_exe().unwrap());
    worker
        .args(["--exact", test, "--nocapture"])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("QAREN_DECLARED_FIXTURE_DIR", &dir)
        .env("PRIVATE_REGISTRY_TOKEN", "synthetic-requested")
        .env("private_registry_token", "synthetic-case-variant")
        .env("EMPTY_SECRET", "")
        .env("UNREQUESTED_SECRET", "synthetic-unrequested")
        .env("REGISTRY_AUTH", "synthetic-ordinary")
        .env("RN_QAREN_FIXTURE_REGISTRY", "synthetic-fixture");
    for name in SECRETS {
        worker.env(name, "synthetic-existing");
    }
    worker.env("NPM_TOKEN", "synthetic-requested");
    let result = worker.output().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn declared_registry_auth_reaches_only_dependency_children() {
    registry_worker("declared_registry_fixture_worker");
}

fn run_registry_fixture(dir: &Path, spec: &CmdSpec, route: &str) -> String {
    run_registry_fixture_keeping(dir, spec, route, &[])
}

// `kept` is what a run tells its runner once it knows that the app uses npm.
fn run_registry_fixture_keeping(dir: &Path, spec: &CmdSpec, route: &str, kept: &[&str]) -> String {
    let policy = qaren::redact::ChildPolicy {
        kept: kept.iter().map(|name| name.to_string()).collect(),
        pnpm: None,
    };
    run_registry_fixture_under(dir, spec, route, &policy)
}

fn run_registry_fixture_under(
    dir: &Path,
    spec: &CmdSpec,
    route: &str,
    policy: &qaren::redact::ChildPolicy,
) -> String {
    let _ = std::fs::remove_file(dir.join("observed"));
    let log = dir.join("child.log");
    let wrapper = dir.join("registry-log-helper");
    let helper_receipt = dir.join("registry-helper-presence");
    let binary = env!("CARGO_BIN_EXE_qaren").replace('\'', "'\\''");
    std::fs::write(&wrapper, format!("#!/bin/sh\nif [ -n \"$PRIVATE_REGISTRY_TOKEN$UNREQUESTED_SECRET$TYPESAFE_API_KEY$QAREN_INPUT_SLOT\" ]; then echo present; else echo absent; fi > '{}'\nexec '{binary}' \"$@\"\n", helper_receipt.display())).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut runner = RealRunner::with_log_executable(wrapper);
    runner.restrict_children(policy);
    match route {
        "captured" => {
            assert!(runner.run(spec).ok());
        }
        "piped" => {
            let mut child = runner.spawn_piped(spec, &log).unwrap();
            let mut output = String::new();
            child.stdout.read_to_string(&mut output).unwrap();
            let mut status = None;
            until(|| {
                status = child.handle.try_wait().unwrap();
                status.is_some()
            });
            assert_eq!(status, Some(0));
        }
        _ => {
            let child = runner.spawn_group(spec, &log).unwrap();
            until(|| runner.try_reap(child.pid));
            runner.flush_logs().unwrap();
        }
    }
    if route != "captured" {
        assert_eq!(std::fs::read_to_string(helper_receipt).unwrap(), "absent\n");
    }
    std::fs::read_to_string(dir.join("observed")).unwrap()
}

const PRESENCE: &str = r#"
{
    test -n "$PRIVATE_REGISTRY_TOKEN" && echo requested
    test -n "$PRIVATE_REGISTRY_TOKEN" && test "$PRIVATE_REGISTRY_TOKEN" = "$NPM_TOKEN" && echo matches
    test -n "$private_registry_token" && echo variant
    test -n "$UNREQUESTED_SECRET" && echo unrequested
    test -n "$APP_SECRET_OVERRIDE" && echo explicit
    test -n "$TYPESAFE_API_KEY" && echo model
    test -n "$QAREN_INPUT_SLOT" && echo input
    test -n "$qaren_input_lower" && echo input_lower
    test -n "$REGISTRY_AUTH" && echo ordinary
    test "${EMPTY_SECRET+x}" = x && test -z "$EMPTY_SECRET" && echo empty
    test "${ABSENT_SECRET+x}" = x && echo absent
    test -n "$NPM_TOKEN" && echo conventional
    :
} > observed
"#;

#[test]
fn declared_registry_fixture_worker() {
    let Some(dir) = std::env::var_os("QAREN_DECLARED_FIXTURE_DIR") else {
        return;
    };
    let dir = Path::new(&dir);
    for label in [
        "pnpm-install",
        "expo-prebuild",
        "tool",
        "core-walk",
        "plan-preflight",
        "pnpm-fetch",
        "expo-run-ios",
        "gradle",
        "xcodebuild-ios",
        "metro",
        "git",
    ] {
        for route in ["captured", "piped", "group"] {
            let spec = declared_spec(
                label,
                PRESENCE,
                &[
                    "PRIVATE_REGISTRY_TOKEN",
                    "EMPTY_SECRET",
                    "ABSENT_SECRET",
                    "REGISTRY_AUTH",
                ],
            )
            .cwd(dir)
            .env("APP_SECRET_OVERRIDE", "synthetic-explicit");
            let observed = run_registry_fixture(dir, &spec, route);
            let has = |name| observed.lines().any(|line| line == name);
            let eligible = matches!(label, "pnpm-install" | "expo-prebuild");
            assert_eq!(has("requested"), eligible, "{label} {route}");
            assert_eq!(has("matches"), eligible, "{label} {route}");
            assert_eq!(has("empty"), eligible, "{label} {route}");
            assert_eq!(has("conventional"), eligible);
            assert_eq!(
                has("model"),
                matches!(label, "core-walk" | "plan-preflight")
            );
            assert!(has("ordinary"));
            for name in [
                "variant",
                "unrequested",
                "explicit",
                "input",
                "input_lower",
                "absent",
            ] {
                assert!(!has(name), "{label} {route} {name}");
            }
        }
    }
    for names in [
        vec![],
        vec!["PRIVATE_REGISTRY_TOKEN", "TYPESAFE_API_KEY"],
        vec!["PRIVATE_REGISTRY_TOKEN", "qaren_input_lower"],
        vec!["PRIVATE_REGISTRY_TOKEN", "BAD=NAME"],
    ] {
        for label in ["pnpm-install", "expo-prebuild"] {
            let spec = declared_spec(label, PRESENCE, &names).cwd(dir);
            let observed = run_registry_fixture(dir, &spec, "captured");
            for name in ["requested", "input", "input_lower", "model"] {
                assert!(!observed.lines().any(|line| line == name));
            }
        }
    }
    let spec = declared_spec("pnpm-install", PRESENCE, &["PRIVATE_REGISTRY_TOKEN"])
        .cwd(dir)
        .env_remove("PRIVATE_REGISTRY_TOKEN");
    assert!(!run_registry_fixture(dir, &spec, "captured")
        .lines()
        .any(|line| line == "requested"));
    let spec = declared_spec("pnpm-install", PRESENCE, &["private_registry_token"]).cwd(dir);
    let observed = run_registry_fixture(dir, &spec, "captured");
    assert!(observed.lines().any(|line| line == "variant"));
    assert!(!observed.lines().any(|line| line == "requested"));
}

#[test]
fn prebuild_descendant_inherits_declared_registry_auth() {
    registry_worker("prebuild_descendant_fixture_worker");
}

#[test]
fn prebuild_descendant_fixture_worker() {
    let Some(dir) = std::env::var_os("QAREN_DECLARED_FIXTURE_DIR") else {
        return;
    };
    let dir = Path::new(&dir);
    std::fs::write(dir.join("grandchild.sh"), PRESENCE).unwrap();
    for requested in [vec![], vec!["PRIVATE_REGISTRY_TOKEN"]] {
        let spec = declared_spec("expo-prebuild", "/bin/sh grandchild.sh", &requested).cwd(dir);
        let observed = run_registry_fixture(dir, &spec, "captured");
        assert_eq!(
            observed.lines().any(|line| line == "requested"),
            !requested.is_empty()
        );
        assert_eq!(
            observed.lines().any(|line| line == "matches"),
            !requested.is_empty()
        );
        assert!(!observed.lines().any(|line| line == "unrequested"));
    }
}

// Intent: a pnpm app's own settings stay readable where a registry variable is hidden, because pnpm 9 and 10 ignore a
// whole .npmrc that reads a missing variable, and newer ones stop at such a pnpm-workspace.yaml.
#[test]
fn a_hidden_registry_variable_leaves_a_pnpm_apps_settings_readable_on_every_spawn_path() {
    registry_worker("pnpm_stand_in_fixture_worker");
}

#[test]
fn pnpm_stand_in_fixture_worker() {
    let Some(dir) = std::env::var_os("QAREN_DECLARED_FIXTURE_DIR") else {
        return;
    };
    let dir = Path::new(&dir);
    std::fs::write(dir.join("package.json"), "{}").unwrap();
    std::fs::write(
        dir.join(".npmrc"),
        "//r.example/:_authToken=${PRIVATE_REGISTRY_TOKEN}\n//r.example/:_auth=${REGISTRY_AUTH}\n//s.example/:_auth=${EMPTY_AUTH}\n//t.example/:_auth=${ABSENT_AUTH}\n# ${COMMENTED_AUTH}\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("pnpm-workspace.yaml"),
        "registries:\n  default: https://${WORKSPACE_AUTH}.example\n",
    )
    .unwrap();
    const LISTED: &[&str] = &[
        "PRIVATE_REGISTRY_TOKEN",
        "REGISTRY_AUTH",
        "EMPTY_AUTH",
        "ABSENT_AUTH",
        "COMMENTED_AUTH",
        "WORKSPACE_AUTH",
    ];
    let listed: Vec<String> = LISTED.iter().map(|name| name.to_string()).collect();
    let real = |name: &str| match name {
        "EMPTY_AUTH" => Some(""),
        "ABSENT_AUTH" => None,
        _ => Some("synthetic-value"),
    };
    // What a child gets in place of the value, when the name is hidden from it.
    let in_a_build = |name: &str| match name {
        "REGISTRY_AUTH" | "EMPTY_AUTH" => Some(""),
        "WORKSPACE_AUTH" => Some("withheld-by-qaren"),
        // Its looks have always hidden the first; no settings file reads the other.
        "PRIVATE_REGISTRY_TOKEN" | "COMMENTED_AUTH" => None,
        _ => real(name),
    };
    let outside_install = |name: &str| match name {
        "PRIVATE_REGISTRY_TOKEN" => Some(""),
        _ => in_a_build(name),
    };
    type Seen<'a> = &'a dyn Fn(&str) -> Option<&'static str>;
    let children: [(&str, bool, Seen); 6] = [
        ("pnpm-install", false, &real),
        ("expo-prebuild", false, &real),
        ("expo-run-ios", false, &in_a_build),
        ("pnpm-node-options", false, &in_a_build),
        ("pnpm-install", true, &outside_install),
        ("expo-run-ios", true, &in_a_build),
    ];
    for (label, outside, expected) in children {
        for route in ["captured", "piped", "group"] {
            let mut spec = declared_spec(label, "/usr/bin/env > observed", LISTED).cwd(dir);
            for name in LISTED {
                spec = match real(name) {
                    Some(value) => spec.env(name, value),
                    None => spec,
                };
            }
            let policy = qaren::package_manager::child_policy(
                &RealRunner::new(),
                dir,
                qaren::package_manager::Manager::Pnpm,
                &listed,
                outside,
            );
            let observed = run_registry_fixture_under(dir, &spec, route, &policy);
            let observed = names(&observed);
            for name in LISTED {
                assert_eq!(
                    observed.get(name).copied(),
                    expected(name),
                    "{label} {route}, outside code: {outside}: {name}"
                );
            }
        }
    }
}

// npm registry grants, under the `listed` policy: the three npm app command labels receive only the valid names `registryAuthEnv` lists, never pnpm's six automatic names, and their output
// is withheld only while a granted name is present in the child's environment.
const APP_REGISTRY_LABELS: &[&str] = &[
    "npm-install",
    "npm-config",
    "expo-prebuild-app",
];

#[test]
fn npm_app_children_receive_only_listed_registry_names() {
    registry_worker("listed_registry_fixture_worker");
}

#[test]
fn listed_registry_fixture_worker() {
    let Some(dir) = std::env::var_os("QAREN_DECLARED_FIXTURE_DIR") else {
        return;
    };
    let dir = Path::new(&dir);
    let observe = |label: &str, names: &[&str], route: &str| {
        let spec = declared_spec(label, PRESENCE, names)
            .cwd(dir)
            .env("APP_SECRET_OVERRIDE", "synthetic-explicit");
        run_registry_fixture_keeping(dir, &spec, route, names)
    };
    let has = |observed: &str, name: &str| observed.lines().any(|line| line == name);
    let listed = [
        "PRIVATE_REGISTRY_TOKEN",
        "EMPTY_SECRET",
        "ABSENT_SECRET",
        "REGISTRY_AUTH",
    ];
    for label in APP_REGISTRY_LABELS {
        for route in ["captured", "piped", "group"] {
            let observed = observe(label, &listed, route);
            assert!(has(&observed, "requested"), "{label} {route}");
            assert!(has(&observed, "empty"), "{label} {route}");
            assert!(has(&observed, "ordinary"), "{label} {route}");
            // NPM_TOKEN is one of pnpm's automatic names; under `listed` it reaches no npm app child.
            for name in [
                "conventional",
                "matches",
                "variant",
                "unrequested",
                "explicit",
                "model",
                "input",
                "input_lower",
                "absent",
            ] {
                assert!(!has(&observed, name), "{label} {route} {name}");
            }
        }
        // An empty list grants nothing, not even the automatic names.
        let observed = observe(label, &[], "captured");
        assert!(!has(&observed, "requested") && !has(&observed, "conventional"), "{label}");
        // An automatic name reaches the child only when it is listed.
        let observed = observe(label, &["NPM_TOKEN"], "captured");
        assert!(has(&observed, "conventional"), "{label}");
        assert!(!has(&observed, "requested"), "{label}");
        // Forbidden and malformed names never widen a grant.
        for names in [
            vec!["TYPESAFE_API_KEY"],
            vec!["qaren_input_lower"],
            vec!["QAREN_INPUT_SLOT"],
            vec!["BAD=NAME"],
        ] {
            let observed = observe(label, &names, "captured");
            for name in ["model", "input", "input_lower", "requested", "conventional"] {
                assert!(!has(&observed, name), "{label} {names:?} {name}");
            }
        }
        // A listed name missing from the environment is not invented.
        let spec = declared_spec(label, PRESENCE, &["PRIVATE_REGISTRY_TOKEN"])
            .cwd(dir)
            .env_remove("PRIVATE_REGISTRY_TOKEN");
        assert!(!has(&run_registry_fixture(dir, &spec, "captured"), "requested"));
    }
    // Metro, the native builds and the screen child never receive a listed name, whether or not it looks secret:
    // REGISTRY_AUTH (`ordinary`) does not.
    for label in [
        "expo-start",
        "expo-run-ios",
        "expo-run-android",
        "gradle-assemble",
        "xcodebuild-ios",
        "core-walk",
    ] {
        for route in ["captured", "piped", "group"] {
            let observed = observe(label, &listed, route);
            for name in ["requested", "empty", "ordinary", "conventional"] {
                assert!(!has(&observed, name), "{label} {route} {name}");
            }
        }
    }
    // pnpm's own labels keep their automatic names.
    let observed = observe("pnpm-install", &[], "captured");
    assert!(has(&observed, "conventional"));
}

const LEAK: &str = "echo synthetic-registry-reply; echo synthetic-registry-error >&2; exit 1";

#[test]
fn npm_app_output_is_withheld_exactly_while_a_granted_name_is_present() {
    registry_worker("withheld_output_fixture_worker");
}

#[test]
fn withheld_output_fixture_worker() {
    let Some(dir) = std::env::var_os("QAREN_DECLARED_FIXTURE_DIR") else {
        return;
    };
    let dir = Path::new(&dir);
    let summary = |spec: CmdSpec| {
        let out = RealRunner::new().run(&spec.cwd(dir));
        assert!(!out.ok());
        out.summary()
    };
    let withheld = |text: &str| {
        !text.contains("synthetic-registry-reply")
            && !text.contains("synthetic-registry-error")
            && text.contains("[private output withheld]")
    };
    for label in APP_REGISTRY_LABELS {
        let present = summary(declared_spec(label, LEAK, &["PRIVATE_REGISTRY_TOKEN"]));
        assert!(withheld(&present), "{label}: {present}");
        // Present but empty still counts: presence, not truthiness.
        let empty = summary(declared_spec(label, LEAK, &["EMPTY_SECRET"]));
        assert!(withheld(&empty), "{label}: {empty}");
        let absent = summary(declared_spec(label, LEAK, &["ABSENT_SECRET"]));
        assert!(absent.contains("synthetic-registry-error"), "{label}: {absent}");
        let removed = summary(
            declared_spec(label, LEAK, &["PRIVATE_REGISTRY_TOKEN"]).env_remove("PRIVATE_REGISTRY_TOKEN"),
        );
        assert!(removed.contains("synthetic-registry-error"), "{label}: {removed}");
        let none = summary(declared_spec(label, LEAK, &[]));
        assert!(none.contains("synthetic-registry-error"), "{label}: {none}");
        // A forbidden name is never granted, so it never withholds either.
        let forbidden = summary(declared_spec(label, LEAK, &["TYPESAFE_API_KEY"]));
        assert!(forbidden.contains("synthetic-registry-error"), "{label}: {forbidden}");
    }
    // pnpm's install keeps today's rule: a nonempty list withholds even when the name is absent.
    let legacy = summary(declared_spec("pnpm-install", LEAK, &["ABSENT_SECRET"]));
    assert!(withheld(&legacy), "{legacy}");
    // A listed fixture name is always removed before a child starts, so it grants nothing and withholds nothing.
    for label in APP_REGISTRY_LABELS {
        let fixture = summary(declared_spec(label, LEAK, &["RN_QAREN_FIXTURE_REGISTRY"]));
        assert!(fixture.contains("synthetic-registry-error"), "{label}: {fixture}");
    }
    // npm's private settings read gets its own answer while a granted name is present, and its output still never
    // reaches a printed summary.
    const ANSWER: &str = "echo ignore-scripts=false; echo synthetic-registry-error >&2";
    for names in [&["PRIVATE_REGISTRY_TOKEN"][..], &["EMPTY_SECRET"][..], &[][..]] {
        let private = RealRunner::new().run_private(&declared_spec("npm-config", ANSWER, names).cwd(dir), &[]);
        assert_eq!(private.exit_code(), Some(0), "{names:?}");
        assert_eq!(private.stdout().trim(), "ignore-scripts=false", "{names:?}");
        assert!(!private.summary().contains("synthetic"), "{names:?}");
    }
    let public = RealRunner::new().run(&declared_spec("npm-config", ANSWER, &["PRIVATE_REGISTRY_TOKEN"]).cwd(dir));
    assert!(withheld(&public.summary()) && !public.stdout.contains("ignore-scripts"));
    install_route_writes_no_registry_output(dir);
}

// Intent: an install that receives a login or a client's key from a variable can print it, so its output is
// held back without a list too, and only then.
#[test]
fn a_pnpm_install_that_receives_a_login_from_a_variable_withholds_its_output_without_a_list() {
    for (name, value, withheld) in [
        ("npm_config__auth", "synthetic-login", true),
        ("PNPM_CONFIG_KEY", "synthetic-key", true),
        ("pnpm_config_//r.example/:key", "synthetic-key", true),
        ("npm_config___r_example__key", "synthetic-key", true),
        ("npm_config__auth", "", false),
        ("npm_config_//r.example/:username", "synthetic-user", false),
        ("npm_config_registry", "https://r.example/", false),
        // Hidden from every child, so there is nothing to print.
        ("npm_config_//r.example/:_auth", "synthetic-login", false),
    ] {
        let dir = common::temp_repo();
        let result = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "received_login_fixture_worker", "--nocapture"])
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("QAREN_RECEIVED_LOGIN_DIR", &dir)
            .env("QAREN_RECEIVED_LOGIN_WITHHELD", withheld.to_string())
            .env(name, value)
            .output()
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert!(result.status.success(), "{name}={value}: {}", String::from_utf8_lossy(&result.stderr));
    }
}

#[test]
fn received_login_fixture_worker() {
    let Some(dir) = std::env::var_os("QAREN_RECEIVED_LOGIN_DIR") else {
        return;
    };
    let dir = Path::new(&dir);
    let withheld = std::env::var("QAREN_RECEIVED_LOGIN_WITHHELD").unwrap() == "true";
    for (label, outside, holds_back) in [
        ("pnpm-install", false, withheld),
        ("pnpm-install", true, false),
        ("expo-run-ios", false, false),
    ] {
        let mut runner = RealRunner::new();
        let policy = qaren::package_manager::child_policy(&runner, dir, qaren::package_manager::Manager::Pnpm, &[], outside);
        runner.restrict_children(&policy);
        let told = runner.run(&CmdSpec::new(label, "/bin/sh", &["-c", LEAK], 5).cwd(dir)).summary();
        assert_eq!(told.contains("[private output withheld]"), holds_back, "{label} outside: {outside}: {told}");
        assert_eq!(told.contains("synthetic-registry-error"), !holds_back, "{label} outside: {outside}: {told}");
    }
}

// The install route as a run takes it: the start gate of every build, on its private terminal, spawned piped with the
// real log helper into the run's logs folder. Markers on both streams and the granted value
// itself reach no file the run writes while a granted name is present; without one the markers are logged, which
// shows the scan reads the log the route writes.
fn install_route_writes_no_registry_output(dir: &Path) {
    use std::io::Write;
    const PRINTS: &str = "echo synthetic-registry-reply; echo synthetic-registry-error >&2; echo \"value:$PRIVATE_REGISTRY_TOKEN\" >&2; exit 1";
    let binary = Path::new(env!("CARGO_BIN_EXE_qaren"));
    let label = "npm-install";
    for (names, withheld) in [(&["PRIVATE_REGISTRY_TOKEN"][..], true), (&[][..], false)] {
        let run = dir.join(format!("run-{label}-{withheld}"));
        let log = run.join("logs").join(format!("{label}.log"));
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        let names: Vec<String> = names.iter().map(|name| name.to_string()).collect();
        let install = CmdSpec::new(label, "/bin/sh", &["-c", PRINTS], 5).registry_auth_env(&names);
        let spec = qaren::commands::prepare::gated_build(&install.cwd(&run), false);
        let mut runner = RealRunner::with_log_executable(binary.to_path_buf());
        let mut child = runner.spawn_piped(&spec, &log).unwrap();
        child.stdin.write_all(b"start\n").unwrap();
        let mut stdout = String::new();
        child.stdout.read_to_string(&mut stdout).unwrap();
        let mut status = None;
        until(|| {
            status = child.handle.try_wait().unwrap();
            status.is_some()
        });
        assert_eq!(status, Some(1), "{label} {withheld}");
        runner.flush_logs().unwrap();
        let mut written = stdout;
        let mut folders = vec![run.clone()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    written.push_str(&std::fs::read_to_string(&path).unwrap());
                }
            }
        }
        assert!(!written.contains("synthetic-requested"), "{label} {withheld}: {written}");
        if withheld {
            assert!(!written.contains("synthetic-registry-reply"), "{label}: {written}");
            assert!(!written.contains("synthetic-registry-error"), "{label}: {written}");
            assert!(written.contains("[private output withheld]"), "{label}: {written}");
        } else {
            assert!(written.contains("synthetic-registry-reply"), "{label}: {written}");
            assert!(written.contains("synthetic-registry-error"), "{label}: {written}");
        }
    }
}
