//! Named mock runs through the real run owner and the built core child, on a scripted app. The intent is
//! the approved design of `check --mock-scenario`: the named app is launched once and proven before any
//! action, every output says the run was mocked, and a child's result counts only where it agrees with
//! what the child streamed.
use super::*;
use qaren::commands::status::status;
use serde_json::{json, Value};

const NAME: &str = "comments-roundtrip";
const SECRET: &str = "pw-synthetic-7741";

const ENABLE_HOOK: &str = "Enable the requested development mock launch hook in the app";
const WORLD_CHANGED: &str = "The mocked app process or JavaScript runtime changed";
const MATCH_CORE: &str = "Rebuild or reinstall a matching QaReN CLI and core runtime";
const INSPECT: &str = "review any available evidence without repeating the action";

// The saved block of `✓ "Email"` and `Tap "Log in"`, as QaReN writes it.
const LOGIN: &str = r#"appId: com.rndevagent.testapp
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

enum Walk {
    // The built core plays this `Script` of qaren-core's mock-walk-fixture.ts.
    Played(Value),
    // A child that writes this and exits with this code; None never exits on its own.
    Written(String, Option<i32>),
    // The app's launch command ends this way.
    Unlaunched(CmdOutput),
    NoRandomSource,
}

struct Seen {
    receipt: Value,
    ledger: Value,
    diagnostics: Vec<Value>,
    // The command that opened the app, its nonce shown as NONCE.
    launch: String,
}

fn mocked(platform: Platform, plan: &str, walk: &Walk) -> Seen {
    // A private input withholds the core log by itself, so only the plan that uses one gets it.
    let inputs = plan.contains("input").then(|| ("QAREN_INPUT_EMAIL".into(), SECRET.into()));
    let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(inputs));
    qaren::redact::with_input_scope(inputs, || in_scope(platform, plan, walk))
}

fn in_scope(platform: Platform, plan: &str, walk: &Walk) -> Seen {
    let (repo, app) = app_repo();
    std::fs::write(app.join("package.json.ts"), "").unwrap();
    let android = platform == Platform::Android;
    let (mut req, mut mock) = if android {
        common::seed_cached_apk(&repo, &app);
        (android_request(&repo, &app), android_mock())
    } else {
        (request(&repo, &app, 30), MockRunner::new())
    };
    // A plan of the app's own book, where an ordinary verdict would add or clear the broken mark.
    std::fs::create_dir_all(app.join(".qaren/plans")).unwrap();
    std::fs::create_dir_all(app.join(".qaren/actions")).unwrap();
    req.plan_file = app.join(".qaren/plans/comments.md");
    std::fs::write(&req.plan_file, plan).unwrap();
    req.hold = Some(false);
    req.mock_scenario = Some(qaren::mock_scenario::MockScenarioName::parse(NAME).unwrap());
    let script = match walk {
        Walk::Played(script) => script.clone(),
        _ => Value::Null,
    };
    let canned = script.is_null();
    if script["login"].is_string() {
        std::fs::write(app.join(".qaren/actions/login.yaml"), LOGIN).unwrap();
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        let login = "loginBlock: login\nloginMarker: { id: login-screen }\n";
        std::fs::write(&req.config_path, config + login).unwrap();
    }
    if canned {
        req.budgets = qaren::core::Budgets {
            walk_seconds: 1,
            step_seconds: 1,
        };
    } else {
        // The child holds its deadlines to the real clock, so the scripted one starts there.
        let now = qaren::timefmt::epoch_ms();
        mock.sleep(std::time::Duration::from_millis(now - mock.now_epoch_ms()));
    }
    mock.built_core = Some(common::BuiltCore::playing(script));
    mock.no_random_source = matches!(walk, Walk::NoRandomSource);
    let (stdout, exit) = match walk {
        Walk::Written(stdout, exit) => (stdout.as_str(), *exit),
        _ => ("", Some(0)),
    };
    if android {
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        if !mock.no_random_source {
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
            mock.expect_run("ls-files", CmdOutput::success(""));
        }
        match walk {
            Walk::NoRandomSource => {}
            Walk::Unlaunched(launch) => {
                script_lock_read(&mut mock, POWER, WINDOW_POLICY);
                script_android_app_not_installed(&mut mock);
                mock.expect_run("install -r -d", CmdOutput::success("Success\n"));
                let metro = AndroidMetro {
                    launch: launch.clone(),
                    ..AndroidMetro::default()
                };
                let probe = Some(CmdOutput::success(""));
                script_android_after_install_metro(&mut mock, 0, probe, metro.dev_button, metro);
                script_metro_teardown(&mut mock, EMULATOR, None);
                mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
                mock.expect_run("reverse --remove tcp:8791", CmdOutput::success(""));
                mock.expect_run("reverse --list", CmdOutput::success(""));
            }
            _ => {
                script_android_reuse_launch(&mut mock, 0);
                script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
                script_android_walk_exit(&mut mock, stdout, exit);
                script_borrowed_release(&mut mock, false);
            }
        }
    } else {
        // The core tells the platform from the name the debugger gives the device.
        let booted = booted_json().replace("qa-company-app", "iPhone 17");
        script_preflight_inventory(&mut mock, &repo, "simctl list devices -j", &booted);
        if !mock.no_random_source {
            common::script_ios_deps(&mut mock);
            script_non_dev_probe(&mut mock);
            mock.expect_run("ls-files", CmdOutput::success(""));
            script_clean_build_plan(&mut mock);
            common::script_finite_ios_build_only(&mut mock, "expo run:ios");
            script_candidate_recheck(&mut mock);
            script_fingerprint_recheck(&mut mock, "");
            script_check_until_launch(&mut mock);
        }
        match walk {
            Walk::NoRandomSource => {}
            Walk::Unlaunched(launch) => {
                mock.expect_run("simctl launch", launch.clone());
                if launch.timed_out {
                    mock.expect_run("launchctl list", hosts_absent());
                }
                script_metro_teardown(&mut mock, UDID, None);
            }
            _ => {
                common::script_ios_launch(&mut mock);
                script_ready_recheck(&mut mock, "");
                script_drift_status(&mut mock);
                script_host_probe(&mut mock, UDID, hosts_absent());
                mock.expect_spawn_piped("walk.js", 9000, stdout, exit);
                script_core_identity(&mut mock);
                script_drift_status(&mut mock);
                script_final_verification(&mut mock);
                script_teardown_resources_unrecorded(
                    &mut mock,
                    CmdOutput::success("1 1 S\n6000 6000 S\n"),
                    false,
                    UDID,
                    Some(hosts_absent()),
                );
            }
        }
    }
    let corpus = walk_files(&app.join(".qaren"));
    qaren::events::init();
    let receipt = run(&mut mock, &req);
    qaren::events::end(&receipt, 0);
    qaren::events::finish();
    let known = status(
        &mut qaren::exec::MockRunner::new(),
        &req.runs_root,
        &receipt.run_id,
    );
    let files: Vec<(PathBuf, String)> = walk_files(&req.runs_root)
        .into_iter()
        .map(|(path, bytes)| (path, String::from_utf8_lossy(&bytes).into_owned()))
        .collect();
    let file = |name: &str| files.iter().find(|(path, _)| path.ends_with(name));
    let parsed = |text: &str| -> Value { serde_json::from_str(text).unwrap() };
    let receipt = parsed(&receipt.to_json());

    // What holds for every mocked run, however it ends.
    assert!(
        mock.no_random_source || mock.remaining() == 0,
        "{}",
        mock.remaining()
    );
    let opened = |spec: &&qaren::exec::CmdSpec| {
        matches!(spec.label.as_str(), "simctl-launch" | "adb-am-start")
    };
    let launches: Vec<Vec<String>> = mock
        .calls
        .iter()
        .filter(opened)
        .map(|spec| spec.args.clone())
        .collect();
    assert_eq!(launches.len(), usize::from(!mock.no_random_source));
    let nonce = launches.first().map(|args| {
        let flag = args
            .iter()
            .position(|arg| arg.ends_with("mock-nonce") || arg.ends_with("mock.nonce"));
        args[flag.expect("the launch carries a nonce") + 1].clone()
    });
    if let Some(nonce) = &nonce {
        assert!(nonce.len() == 32 && nonce.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }
    let receipt_text = receipt.to_string();
    let known = known.to_json();
    let told = files
        .iter()
        .map(|(_, text)| text)
        .chain([&receipt_text, &known]);
    for text in told {
        for secret in [
            nonce.as_deref().unwrap_or(SECRET),
            SECRET,
            "app-only-text",
            "FORGED",
        ] {
            assert!(!text.contains(secret), "{secret} in {text}");
        }
    }
    assert_eq!(walk_files(&app.join(".qaren")), corpus);
    assert_eq!(receipt["recipe"], Value::Null);
    let mark = &receipt["mock"];
    assert_eq!(mark["mocked"], true);
    assert_eq!(mark["scenario"], NAME);
    let mut ledger = Value::Null;
    if receipt["run_id"] != "none" {
        assert_eq!(parsed(&known)["mock"], *mark);
        let events = &file("events.jsonl").unwrap().1;
        let end = parsed(events.lines().last().unwrap());
        assert_eq!(
            (&end["event"], &end["payload"]["mock"]),
            (&json!("end"), mark)
        );
    }
    if let Some((_, text)) = file("ledger.json") {
        ledger = parsed(text);
        assert_eq!(ledger["mock"], *mark);
        let label = format!(
            "MOCKED · {NAME} · {}",
            mark["confirmation"].as_str().unwrap()
        );
        assert_eq!(file("report.md").unwrap().1.matches(&label).count(), 2);
        let log = file("core.log").map_or("", |(_, text)| text);
        assert_eq!(log.is_empty(), canned);
        assert!(
            log.lines().all(|line| line == "[private output withheld]"),
            "{log}"
        );
    }
    Seen {
        receipt,
        ledger,
        diagnostics: file("core-diagnostics.jsonl")
            .map_or("", |(_, text)| text)
            .lines()
            .map(parsed)
            .collect(),
        launch: launches.first().map_or(String::new(), |args| {
            args.join(" ").replace(nonce.as_deref().unwrap(), "NONCE")
        }),
    }
}

impl Seen {
    // How the run ended: result, code, confirmation, the marker's fault, the failed line and its send,
    // then every finished row.
    fn ended(&self) -> String {
        let failure = &self.receipt["failure"];
        let word = |value: &Value| value.as_str().map(String::from);
        let mut ended = vec![word(&self.receipt["result"]).unwrap()];
        ended.extend(word(&failure["code"]));
        ended.extend(word(&self.receipt["mock"]["confirmation"]));
        let detail = failure["detail"].as_str().unwrap_or("");
        ended.extend(
            detail
                .split_once("(reason=")
                .map(|(_, fault)| fault.trim_end_matches(')').into()),
        );
        ended.extend(failure["step"].as_u64().map(|line| format!("line {line}")));
        if failure["progress"]["refused_line_sent"] == true {
            ended.push("sent".into());
        }
        for row in self.ledger["steps"].as_array().into_iter().flatten() {
            if row["line"] != 0 {
                let [origin, outcome] = ["origin", "outcome"].map(|key| row[key].as_str().unwrap());
                ended.push(format!("{origin} {} {outcome}", row["line"]));
            }
        }
        ended.join(", ")
    }

    fn advice(&self) -> &str {
        self.receipt["failure"]["next_action"]
            .as_str()
            .unwrap_or("")
    }
}

// The app and the child's stream, the plan, how the run ended and its advice.
type Case = (Platform, &'static str, Value, &'static str, &'static str);

fn check((platform, plan, script, ended, advice): &Case) {
    let seen = mocked(*platform, plan, &Walk::Played(script.clone()));
    let case = format!(
        "{platform:?} {plan:?} {script}: {}",
        seen.receipt["failure"]
    );
    assert_eq!(seen.ended(), *ended, "{case}");
    assert!(seen.advice().contains(advice), "{case}");
    // The questions asked before the walk stay counted, however it ends.
    assert_eq!(seen.ledger["jev"]["calls"] != 0, *plan == PHRASES, "{case}");
}

const HOME: &str = "1. Tap \"Home\"";
const BOTH: &str = "1. Tap \"Home\"\n2. Tap \"Open\"";
const TWICE: &str = "1. Go back\n2. Go back";
const PHRASES: &str = "1. Tap the save button\n✓ the saved item is shown\n2. Tap the close button";

fn changed(at: &str, n: u8, to: &str) -> Value {
    json!({ "at": at, "n": n, "to": to })
}

// An app for HOME and BOTH, and what happens to it.
fn app(change: Value) -> Value {
    json!({ "screens": [{ "home": "Home" }, { "home": "Home", "open": "Open" }], "change": change })
}

// An app for PHRASES.
fn form() -> Value {
    json!({ "screens": [{ "save": "Save" }, { "close": "Close" }, { "done": "Done" }] })
}

// A core's whole account of two steps, the first done once a pop-up was closed: name, type, payload.
const ACCOUNT: &str = r#"[
["startup","row",{"block":"","line":0,"text":"startup","attempt":1,"kind":"step","resolvedBy":"exact","t":0,"outcome":"pass"}],
["settled","diagnostic",{"kind":"mock-phase","phase":"overlay-settled","reloaded":false}],
["marker","diagnostic",{"kind":"mock-phase","phase":"marker-confirmed"}],
["admitted","admitted",{"mockProtocol":1}],
["phase","diagnostic",{"kind":"mock-phase","phase":"admitted"}],
["start","start",{"operationId":1,"line":1,"kind":"step","t":100,"origin":"plan","asks":[]}],
["popup","start",{"operationId":2,"line":1,"kind":"step","t":110,"origin":"support","support":"interruption","parent":1,"asks":[]}],
["closed","row",{"block":"","origin":"support","operationId":2,"line":1,"text":"","attempt":1,"kind":"step","resolvedBy":"exact","t":120,"outcome":"pass"}],
["covered","row",{"block":"","origin":"plan","operationId":1,"line":1,"text":"","attempt":1,"kind":"step","resolvedBy":"exact","t":130,"outcome":"retry","sent":false}],
["again","start",{"operationId":1,"line":1,"kind":"step","t":140,"origin":"plan","asks":[]}],
["first","row",{"block":"","origin":"plan","operationId":1,"line":1,"text":"","attempt":2,"kind":"step","resolvedBy":"exact","t":150,"outcome":"pass","sent":true}],
["next","start",{"operationId":3,"line":2,"kind":"step","t":160,"origin":"plan","asks":[]}],
["second","row",{"block":"","origin":"plan","operationId":3,"line":2,"text":"","attempt":1,"kind":"step","resolvedBy":"exact","t":170,"outcome":"pass","sent":true}],
["result","result",{"verdict":"PASS","path":"walk","blocks":[{"key":"plan","outcome":"pass","source":"discovered"}],
"jev":{"calls":0,"medianMs":0,"inputTokens":0,"callDetails":[]},"llmTurns":0,"escapes":0,"recoveries":0}]
]"#;

// ACCOUNT with each edit made: "line/field" to its new value or null for none, "line" to null or to the
// line it becomes, and "until" the last line sent. An edited row reaches the result's steps as well.
fn account(edits: &Value) -> String {
    let mut lines: Vec<(String, String, Value)> = serde_json::from_str(ACCOUNT).unwrap();
    for result in [false, true] {
        if result {
            let mut steps: Vec<Value> = lines.iter().filter(|line| line.1 == "row" && line.0 != "startup").map(|line| line.2.clone()).collect();
            for step in &mut steps {
                step.as_object_mut().unwrap().remove("sent");
                step["block"] = "plan".into();
                step["text"] = "Go back".into();
            }
            if let Some(last) = lines.iter_mut().find(|line| line.0 == "result") {
                last.2["steps"] = steps.into();
            }
        }
        let edits = edits.as_object().unwrap().iter();
        for (path, to) in edits.filter(|(path, _)| path.starts_with("result") == result) {
            let (name, field) = path.split_once('/').unwrap_or((path, ""));
            let named = |name: &str| lines.iter().position(|line| line.0 == name);
            let at = named(name);
            match (at, to.as_str()) {
                (None, _) => lines.truncate(named(to.as_str().unwrap()).unwrap() + 1),
                (Some(at), _) if !field.is_empty() => {
                    let (owner, key) = path[name.len()..].rsplit_once('/').unwrap();
                    let owner = lines[at].2.pointer_mut(owner).unwrap().as_object_mut().unwrap();
                    owner.insert(key.into(), to.clone());
                    owner.retain(|_, value| !value.is_null());
                }
                (Some(at), Some(other)) => lines[at] = lines[named(other).unwrap()].clone(),
                (Some(at), None) => drop(lines.remove(at)),
            }
        }
    }
    let line = |(seq, (_, kind, payload)): (u64, &(String, String, Value))| {
        envelope(seq, kind, &payload.to_string()) + "\n"
    };
    (2..).zip(&lines).map(line).collect()
}

fn forged(mut script: Value, forge: Value) -> Value {
    script["forge"] = if forge.is_array() { forge } else { json!([forge]) };
    script
}

#[test]
fn a_saved_broken_plan_passes_mocked_after_the_app_proves_the_scenario() {
    let ios = format!(
        "simctl launch --terminate-running-process {UDID} com.rndevagent.testapp \
         --initialUrl http://127.0.0.1:8791/?disableOnboarding=1 \
         --qaren-mock-scenario comments-roundtrip --qaren-mock-nonce NONCE"
    );
    let android = "-s emulator-5554 shell am start -a android.intent.action.VIEW \
        --ez EXDevMenuDisableAutoLaunch true -d 'rndatest://expo-development-client/\
        ?url=http%3A%2F%2F127.0.0.1%3A8791%2F%3FdisableOnboarding%3D1&disableFab=1\
        &__expo_disable_fab=1&__expo_disable_auto_launch=1' \
        --es qaren.mock.scenario comments-roundtrip --es qaren.mock.nonce NONCE \
        com.rndevagent.testapp";
    // Only Android restarts the app's JavaScript when Fast Refresh goes off, so its first marker is void.
    #[rustfmt::skip]
    let cases = [
        (Platform::Ios, "ios", json!({ "first": "match" }), ios.as_str(), false),
        (Platform::Android, "android", json!({ "first": "absent", "reloaded": "match" }), android, true),
    ];
    common::each(&cases, |(platform, name, script, launch, reloaded)| {
        let plan = format!("<!-- qaren:broken {name} -->\n1. Go back");
        let seen = mocked(*platform, &plan, &Walk::Played(script.clone()));
        assert_eq!(seen.ended(), "pass, confirmed, plan 2 pass");
        assert_eq!(seen.launch, *launch);
        assert_eq!(
            seen.diagnostics,
            [
                json!({ "kind": "mock-phase", "phase": "overlay-settled", "reloaded": reloaded }),
                json!({ "kind": "mock-phase", "phase": "marker-confirmed" }),
                json!({ "kind": "mock-phase", "phase": "admitted" }),
            ]
        );
    });
}

#[test]
fn a_mocked_check_ends_as_its_walk_ended() {
    let popup = json!([{ "offer": "Not now" }, { "home": "Home" }, { "home": "Open" }]);
    let gate = json!([{ "login-screen": "Log in", "email": "Email" }, { "home": "Home" }]);
    let login = |change: Value| json!({ "screens": gate, "login": "✓ \"Email\"\n1. Tap \"Log in\"", "change": change });
    let private = json!({ "screens": [{ "email": "Email" }], "secret": SECRET,
        "change": changed("read", 1, "private") });
    use Platform::{Android, Ios};
    #[rustfmt::skip]
    let cases: Vec<Case> = vec![
        // The app never proved the scenario, so nothing was sent to it.
        (Ios, "1. Go back", json!({ "first": "absent" }),
            "refused, MOCK_SCENARIO_UNCONFIRMED, requested, absent, attempts=2", ENABLE_HOOK),
        (Android, "1. Go back", json!({ "first": "match", "reloaded": "mismatch" }),
            "refused, MOCK_SCENARIO_UNCONFIRMED, requested, mismatch, attempts=1", ENABLE_HOOK),
        (Ios, "1. Go back", json!({ "first": "getter" }),
            "refused, MOCK_SCENARIO_UNCONFIRMED, requested, invalid, attempts=1", ENABLE_HOOK),
        // The proven runtime went away: only a line that sent its own action asks for an inspection.
        (Ios, HOME, app(changed("read", 1, "reloaded")),
            "refused, MOCK_SCENARIO_LOST, lost, line 1, plan 1 fail", WORLD_CHANGED),
        (Android, HOME, app(changed("send", 1, "reloaded")),
            "refused, MOCK_SCENARIO_LOST, lost, line 1, sent, plan 1 fail", INSPECT),
        (Ios, BOTH, app(changed("send", 2, "reloaded")),
            "refused, MOCK_SCENARIO_LOST, lost, line 2, sent, plan 1 pass, plan 2 fail", INSPECT),
        (Ios, BOTH, app(changed("read", 3, "reloaded")),
            "refused, MOCK_SCENARIO_LOST, lost, line 2, plan 1 pass, plan 2 fail", WORLD_CHANGED),
        (Ios, "✓ \"Home\"", app(changed("read", 1, "restarted")),
            "refused, MOCK_SCENARIO_LOST, lost, plan 1 pass", WORLD_CHANGED),
        (Ios, HOME, json!({ "screens": popup, "change": changed("read", 5, "reloaded") }),
            "refused, MOCK_SCENARIO_LOST, lost, line 1, support 1 pass, plan 1 fail", WORLD_CHANGED),
        (Ios, HOME, login(changed("read", 4, "reloaded")),
            "refused, MOCK_SCENARIO_LOST, lost, line 1, support 1 pass, plan 1 fail", WORLD_CHANGED),
        (Ios, HOME, login(changed("send", 1, "reloaded")),
            "refused, MOCK_SCENARIO_LOST, lost, line 1, support 1 pass, plan 1 fail", WORLD_CHANGED),
        // The run was stopped while a step was under way.
        (Ios, "1. Go back", json!({ "first": "match", "change": changed("send", 1, "cancelled") }),
            "refused, RUN_CANCELLED, confirmed", INSPECT),
        (Ios, "1. Fill \"email\" with input EMAIL", private,
            "refused, CORE_REFUSED, confirmed", INSPECT),
        // The app answered the plan.
        (Ios, "✓ \"Saved\"", app(Value::Null),
            "fail, PLAN_STEP_FAILED, confirmed, line 1, plan 1 fail", "fix the app or the plan"),
        (Ios, HOME, json!({ "screens": popup }),
            "pass, confirmed, support 1 pass, plan 1 retry, plan 1 pass", ""),
        (Ios, HOME, login(Value::Null),
            "pass, confirmed, support 1 pass, support 2 pass, plan 1 retry, plan 1 pass", ""),
        (Ios, PHRASES, form(), "pass, confirmed, plan 1 pass, plan 2 pass, plan 3 pass", ""),
    ];
    common::each(&cases, check);
}

#[test]
fn a_child_that_contradicts_its_own_stream_is_refused_whole() {
    // One fact of the core's own account is changed in transit.
    let lost = app(changed("send", 2, "reloaded"));
    let cancelled = json!({ "first": "match", "change": changed("send", 1, "cancelled") });
    const REFUSED: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed";
    const LOST: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 fail";
    const ASKED: &str =
        "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass, plan 3 pass";
    let pressed = json!({ "subreason": "selection_unverified", "heldPress": "not_tried_unsafe",
        "outsideTargetChange": true, "captures": 2 });
    use Platform::Ios;
    #[rustfmt::skip]
    let results = [
        // Line 2 lost its runtime as it was sent.
        (BOTH, &lost, LOST, INSPECT, vec![
            json!({ "failure.step": 99 }), json!({ "refusedPlanLine": 99 }), json!({ "refusedLineSent": null }),
            json!({ "steps.0.reason": "NONCE" }), json!({ "lease": "FORGED" }), json!({ "code": null }),
            json!({ "stop": "cancel" }), json!({ "lost": true }),
            json!({ "unconfirmed": { "reason": "absent", "attempts": 1 } }),
        ]),
        // The run was stopped while a step was under way.
        ("1. Go back", &cancelled, REFUSED, INSPECT, vec![
            json!({ "stop": null }), json!({ "stop": "privacy" }), json!({ "stop": "FORGED" }),
            json!({ "code": "CORE_REFUSED" }),
        ]),
        // The app never proved the scenario.
        ("1. Go back", &json!({ "first": "absent" }), "refused, MOCK_PROTOCOL_UNAVAILABLE, requested", MATCH_CORE, vec![
            json!({ "unconfirmed": null }), json!({ "unconfirmed.reason": "FORGED" }), json!({ "lost": true }),
            json!({ "code": "MOCK_SCENARIO_LOST", "unconfirmed": null }), json!({ "pressEvidence": pressed }),
            json!({ "code": "DRAW_NOT_PROVEN", "unconfirmed": null, "remedy": "login-draw" }),
        ]),
        // Questions the plan never asked, or numbers that do not add up.
        (PHRASES, &form(), ASKED, MATCH_CORE, vec![
            json!({ "jev.calls": 9 }), json!({ "jev.callDetails.0.ms": 999 }), json!({ "jev.callDetails.0.questionIds": ["target_9"] }),
            json!({ "jev.callDetails.1.scope": "preflight" }), json!({ "jev.callDetails.1.questionIds": ["target_9"] }),
        ]),
    ];
    let mut cases: Vec<Case> = Vec::new();
    for (plan, script, ended, advice, sets) in results {
        for set in sets {
            let script = forged(script.clone(), json!({ "type": "result", "set": set }));
            cases.push((Ios, plan, script, ended, advice));
        }
    }
    let row = |nth: u8, how: &str, to: Value| {
        forged(lost.clone(), json!({ "type": "row", "nth": nth, how: to }))
    };
    let mut gone = form();
    gone["change"] = changed("send", 1, "reloaded");
    let late = json!({ "steps.0.selector": { "id": "late" }, "steps.0.reason": "late" });
    #[rustfmt::skip]
    cases.extend([
        (Ios, BOTH, row(2, "set", json!({ "sent": false })), LOST, MATCH_CORE),
        (Ios, BOTH, row(1, "drop", true.into()), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 2 fail", INSPECT),
        (Ios, BOTH, row(1, "repeat", true.into()),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 1 pass, plan 2 fail", INSPECT),
        (Ios, BOTH, row(1, "garble", true.into()), REFUSED, INSPECT),
        // What only the finished ledger may add is no contradiction.
        (Ios, BOTH, forged(lost.clone(), json!({ "type": "result", "set": late })),
            "refused, MOCK_SCENARIO_LOST, lost, line 2, sent, plan 1 pass, plan 2 fail", INSPECT),
        (Ios, "1. Go back", forged(cancelled, json!({ "type": "result", "set": { "lost": true } })),
            "refused, RUN_CANCELLED, lost", INSPECT),
        (Ios, PHRASES, forged(gone, json!({ "type": "result", "set": { "jev": null } })),
            "refused, MOCK_SCENARIO_LOST, lost, line 1, sent, plan 1 fail", INSPECT),
        // An interruption is judged alone, even on a step that may ask about one.
        (Ios, PHRASES, forged(form(), json!([
            { "type": "start", "set": { "asks": ["target_1", "interruption"] } },
            { "type": "result", "set": { "jev.callDetails.1.questionIds": ["target_1", "interruption"] } },
        ])), ASKED, MATCH_CORE),
    ]);
    // A refused line is one still open or failed, with the send its rows counted.
    for (outcome, sent, ended) in [
        ("retry", Value::Null, "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 retry"),
        ("pass", true.into(), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass"),
    ] {
        let forge = json!([
            { "type": "row", "nth": 2, "set": { "outcome": outcome } },
            { "type": "result", "set": { "steps.1.outcome": outcome, "refusedLineSent": sent } },
        ]);
        cases.push((Ios, BOTH, forged(lost.clone(), forge), ended, ""));
    }
    common::each(&cases, check);
}

#[test]
fn an_account_that_breaks_one_rule_is_refused_whole() {
    // A changed row changes the result alike, so nothing but the rule it breaks can refuse it.
    let failed = |step: u8| json!({ "kind": "step", "step": step, "seen": "" });
    let fault = json!({ "line": 2, "action": "status", "status": 500, "scope": "next", "count": 1 });
    #[rustfmt::skip]
    let requested = [
        // Nothing was admitted: one exact startup row comes first, then this protocol's admission.
        json!({ "startup": null }), json!({ "startup/text": "FORGED" }), json!({ "settled": "startup" }),
        json!({ "admitted/mockProtocol": 2 }), json!({ "admitted": null, "until": "start" }),
        json!({ "marker": "result", "until": "result" }),
    ];
    #[rustfmt::skip]
    let confirmed = [
        json!({ "phase": "admitted" }),
        // A start that the plan, or the step it runs for, does not explain.
        json!({ "next/line": 99, "second/line": 99 }), json!({ "next/kind": "check", "second/kind": "check" }),
        json!({ "next/asks": ["target_9"] }), json!({ "popup/parent": 9 }), json!({ "popup/support": "FORGED" }),
        json!({ "popup/line": 2, "closed/line": 2 }),
        json!({ "again/asks": ["interruption"] }), json!({ "covered/outcome": "pass" }),
        // A row that its start does not explain.
        json!({ "again": "next" }),
        json!({ "second/operationId": 1, "second/line": 1 }), json!({ "second/operationId": 9 }),
        json!({ "second/origin": "support" }), json!({ "second/line": 1 }), json!({ "second/kind": "check" }),
        json!({ "second/sent": null }), json!({ "closed/sent": true }), json!({ "covered/sent": true, "first/sent": false }),
        // A row no mocked walk streams.
        json!({ "second/block": "FORGED" }), json!({ "second/text": "FORGED" }), json!({ "second/reason": "FORGED" }),
        json!({ "second/other": "FORGED" }), json!({ "second/attempt": 0 }), json!({ "second/resolvedBy": "FORGED" }),
        json!({ "second/outcome": "FORGED" }), json!({ "second/screenshot": "screenshots/FORGED.png" }),
        json!({ "second/requestFault": fault }),
        // A result that its rows do not explain.
        json!({ "first": null }), json!({ "second": null }), json!({ "result/steps": [] }), json!({ "result/steps/0/line": 99 }),
        json!({ "result/steps/0/origin": "plan" }), json!({ "result/steps/3/operationId": 9 }),
        json!({ "result/other": "FORGED" }), json!({ "result/path": "replay" }), json!({ "result/jev/calls": 1 }),
        json!({ "result/blocks/0/source": "replayed" }), json!({ "result/blocks/0/saved": false }),
        json!({ "result/blocks/0/unsavable": "FORGED" }),
        json!({ "result/blocks/0/outcome": "fail" }), json!({ "second/outcome": "fail" }),
        json!({ "result/failure": { "step": 2, "seen": "" } }), json!({ "result/verdict": "FAIL" }),
        json!({ "closed/outcome": "fail", "result/verdict": "FAIL", "result/failure": failed(1) }),
        json!({ "second/outcome": "fail", "result/verdict": "FAIL", "result/failure": failed(1) }),
        json!({ "result/refusedLineSent": true }),
        json!({ "second/outcome": "fail", "result/verdict": "FAIL", "result/failure": failed(2), "result/refusedPlanLine": 2, "result/refusedLineSent": true }),
        json!({ "result/code": "FORGED" }), json!({ "result/lost": true }), json!({ "result/stop": "cancel" }),
    ];
    let requested = requested.iter().map(|edits| (edits, "requested"));
    let cases: Vec<_> = requested.chain(confirmed.iter().map(|edits| (edits, "confirmed"))).collect();
    let ended = |edits: &Value| {
        let exit = i32::from(edits["result/verdict"] == "FAIL");
        mocked(Platform::Ios, TWICE, &Walk::Written(account(edits), Some(exit))).ended()
    };
    common::each(&cases, |(edits, confirmation)| {
        let refused = format!("refused, MOCK_PROTOCOL_UNAVAILABLE, {confirmation}");
        assert!(ended(edits).starts_with(&refused), "{edits}: {}", ended(edits));
    });
    // A core may also fail the step still running, or one whose coverage was lost.
    let unkind = |step: u8| json!({ "step": step, "seen": "" });
    let explained = [
        (2, json!({ "second": null, "result/verdict": "FAIL", "result/failure": unkind(2) })),
        (1, json!({ "first/reactCoverage": "lost", "result/verdict": "FAIL", "result/failure": unkind(1) })),
    ];
    common::each(&explained, |(line, edits)| {
        let failed = format!("fail, PLAN_STEP_FAILED, confirmed, line {line}, ");
        assert!(ended(edits).starts_with(&failed), "{edits}: {}", ended(edits));
    });
}

#[test]
fn a_mocked_refusal_takes_its_advice_from_a_closed_cause() {
    // Line 2 loses its runtime, and the child reports another cause for it.
    let told = |code: &str, remedy: &str, at: Value| {
        let mut set = json!({ "code": code });
        // Only a code QaReN knows brings its own words along.
        if code == "FORGED_CODE" {
            set["message"] = "FORGED text".into();
        }
        if !remedy.is_empty() {
            set["remedy"] = remedy.into();
        }
        forged(app(at), json!({ "type": "result", "set": set }))
    };
    let unsent = |code: &str, remedy: &str| told(code, remedy, changed("read", 3, "reloaded"));
    const REFUSED: &str = "refused, CORE_REFUSED, confirmed, line 2, plan 1 pass, plan 2 fail";
    const REJECTED: &str =
        "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 fail";
    const IN_FRONT: &str =
        "refused, DEVICE_UNAVAILABLE, confirmed, line 2, plan 1 pass, plan 2 fail";
    const STALE_RUNNER: &str = "update QaReN so the device gets its matching runner";
    use qaren::failure::{
        DOUBLE_TAP_ANDROID_NEXT, DOUBLE_TAP_APP_ALERT_NEXT, LOGIN_DRAW_NOT_PROVEN_NEXT,
    };
    use Platform::{Android, Ios};
    #[rustfmt::skip]
    let cases: Vec<Case> = vec![
        (Ios, BOTH, unsent("DRAW_NOT_PROVEN", "login-draw"), REFUSED, LOGIN_DRAW_NOT_PROVEN_NEXT),
        (Ios, BOTH, unsent("DRAW_NOT_PROVEN", ""), REFUSED, "the drawing needs a later step to prove it"),
        (Ios, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", "double-alert"), REFUSED, DOUBLE_TAP_APP_ALERT_NEXT),
        (Ios, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", ""), REFUSED, "Point the line at the app's own control"),
        (Android, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", ""), REFUSED, DOUBLE_TAP_ANDROID_NEXT),
        (Android, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", "double-alert"), REJECTED, MATCH_CORE),
        (Android, BOTH, unsent("ANDROID_WALK_LAUNCHER_IN_FRONT", "stale-front"), IN_FRONT, STALE_RUNNER),
        (Android, BOTH, unsent("ANDROID_WALK_LAUNCHER_IN_FRONT", ""), IN_FRONT, "Open the app under test"),
        (Android, BOTH, unsent("RUNNER_COMMANDS_STALE", ""), REFUSED, STALE_RUNNER),
        (Ios, BOTH, unsent("RN_FAST_RUNNER_DOWN", "walk-runner-down"), REFUSED, "iOS runner was not answering"),
        (Android, BOTH, unsent("RN_ANDROID_RUNNER_DOWN", "walk-runner-down"), REFUSED, "Android runner was not"),
        (Ios, BOTH, unsent("RN_ANDROID_RUNNER_DOWN", "walk-runner-down"), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("FORGED_CODE", ""), REFUSED, "resolve the refusal"),
        (Ios, BOTH, unsent("FORGED_CODE", "login-draw"), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("DRAW_NOT_PROVEN", "FORGED"), REJECTED, MATCH_CORE),
        // Every one of these remedies says that nothing was sent; an action that was sent outranks it.
        (Ios, BOTH, told("DRAW_NOT_PROVEN", "login-draw", changed("send", 2, "reloaded")),
            "refused, CORE_REFUSED, confirmed, line 2, sent, plan 1 pass, plan 2 fail", INSPECT),
    ];
    common::each(&cases, check);
}

#[test]
fn a_child_that_ends_badly_leaves_no_advice_to_repeat_a_step_it_started() {
    const PASSED: &str = "pass, confirmed, support 1 pass, plan 1 retry, plan 1 pass, plan 2 pass";
    const REFUSED: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, \
        support 1 pass, plan 1 retry, plan 1 pass, plan 2 pass";
    let until = |line: &str| json!({ "until": line });
    #[rustfmt::skip]
    let cases = [
        (json!({}), Some(0), PASSED, ""),
        // QaReN's own kill of a child that overstays its result does not cost it the result.
        (json!({}), None, PASSED, ""),
        (json!({}), Some(1), REFUSED, MATCH_CORE),
        (json!({ "result/steps/0/line": 99 }), None, REFUSED, MATCH_CORE),
        (until("start"), None, "fail, WALK_DEADLINE_EXCEEDED, confirmed", INSPECT),
        (until("start"), Some(0), "fail, CORE_RESULT_MISSING, confirmed", INSPECT),
        (until("start"), Some(1), "fail, CORE_RESULT_MISSING, confirmed", INSPECT),
        (until("phase"), Some(1), "fail, CORE_RESULT_MISSING, confirmed", "then re-run"),
    ];
    common::each(&cases, |(edits, exit, ended, advice)| {
        for platform in [Platform::Ios, Platform::Android] {
            let walk = Walk::Written(account(edits), *exit);
            let seen = mocked(platform, TWICE, &walk);
            assert_eq!(seen.ended(), *ended, "{platform:?} {edits} {exit:?}");
            assert!(seen.advice().contains(advice), "{}", seen.advice());
        }
    });
}

#[test]
fn a_named_scenario_is_launched_at_most_once() {
    common::each(&[Platform::Ios, Platform::Android], |platform| {
        // `mocked` counts the launches: one for a launch that may have worked, none without a nonce.
        let slow = CmdOutput {
            timed_out: true,
            duration_ms: 60_000,
            ..CmdOutput::default()
        };
        let slow = mocked(*platform, "1. Go back", &Walk::Unlaunched(slow));
        assert_eq!(slow.ended(), "refused, CORE_REFUSED, requested");
        let failed = CmdOutput::failed(1, "app-only-text");
        let failed = mocked(*platform, "1. Go back", &Walk::Unlaunched(failed));
        assert_eq!(failed.ended(), "failed, BUILD_FAILED, requested");
        let blind = mocked(*platform, "1. Go back", &Walk::NoRandomSource);
        assert_eq!(
            blind.ended(),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, requested"
        );
        assert_eq!(
            blind.advice(),
            "Restore access to the operating system random source, then start a new check."
        );
    });
}
