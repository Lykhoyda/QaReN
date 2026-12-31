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
    // Every surface that tells of the run: its files, its receipt and what `qaren status` prints.
    told: Vec<(String, String)>,
    receipt: Value,
    ledger: Value,
    diagnostics: Vec<Value>,
    // The command that opened the app, its nonce shown as NONCE.
    launch: String,
}

fn mocked(platform: Platform, plan: &str, walk: &Walk) -> Seen {
    let video = match walk {
        Walk::Played(script) => script["video"].as_str(),
        _ => None,
    };
    mocked_under(video, platform, plan, walk)
}

fn mocked_under(video: Option<&str>, platform: Platform, plan: &str, walk: &Walk) -> Seen {
    // A private input withholds the core log by itself, so only the plan that uses one gets it.
    let inputs = plan
        .contains("input")
        .then(|| ("QAREN_INPUT_EMAIL".into(), SECRET.into()));
    let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(inputs));
    qaren::redact::with_input_scope(inputs, || in_scope(video, platform, plan, walk))
}

fn in_scope(video: Option<&str>, platform: Platform, plan: &str, walk: &Walk) -> Seen {
    let (repo, app) = app_repo();
    std::fs::write(app.join("package.json.ts"), "").unwrap();
    let android = platform == Platform::Android;
    let script = match walk {
        Walk::Played(script) => script.clone(),
        _ => Value::Null,
    };
    // Whether an earlier run left the app's native build behind, or this one makes it.
    let stored = script["stored"].as_bool().unwrap_or(android);
    let (mut req, mut mock) = if android {
        (android_request(&repo, &app), android_mock())
    } else {
        (request(&repo, &app, 30), MockRunner::new())
    };
    match (stored, android) {
        (true, true) => drop(common::seed_cached_apk(&repo, &app)),
        (true, false) => common::seed_cached_app(&repo, &app),
        (false, _) => {}
    }
    // A plan of the app's own book, where an ordinary verdict would add or clear the broken mark.
    std::fs::create_dir_all(app.join(".qaren/plans")).unwrap();
    std::fs::create_dir_all(app.join(".qaren/actions")).unwrap();
    req.plan_file = app.join(".qaren/plans/comments.md");
    std::fs::write(&req.plan_file, plan).unwrap();
    req.hold = Some(false);
    req.pace_ms = script["pace"].as_u64();
    req.mock_scenario = Some(qaren::mock_scenario::MockScenarioName::parse(NAME).unwrap());
    let canned = script.is_null();
    if let Some(video) = video {
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(&req.config_path, format!("{config}video: {video}\n")).unwrap();
    }
    if let Some(listed) = script["listed"].as_str() {
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        let list = format!("privateOnScreen:\n  texts: [{listed}]\n");
        std::fs::write(&req.config_path, config + &list).unwrap();
    }
    if let Some(login) = script["login"].as_str() {
        std::fs::write(app.join(".qaren/actions/login.yaml"), login).unwrap();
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
        if !stored {
            mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
            script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
            script_android_gradle_build(&mut mock, GRADLE);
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
                common::script_reverse_removed(&mut mock);
            }
            _ => {
                if stored {
                    script_android_reuse_launch(&mut mock, 0);
                } else {
                    script_android_launch(&mut mock, 0);
                }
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
            script_fingerprint_recheck(&mut mock, "");
            if !stored {
                mock.expect_run("df", df_ok());
                common::script_finite_ios_build_only(&mut mock, "expo run:ios");
                script_candidate_recheck(&mut mock);
                script_fingerprint_recheck(&mut mock, "");
            }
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
    assert!(files.iter().all(|(_, text)| !text.is_empty()));
    let parsed = |text: &str| -> Value { serde_json::from_str(text).unwrap() };
    let receipt = parsed(&receipt.to_json());

    // What holds for every mocked run, however it ends.
    assert!(
        mock.no_random_source || mock.remaining() == 0,
        "{} commands left: {receipt}",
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
    let known = known.to_json();
    let named = files.iter().map(|(path, text)| {
        (
            path.file_name().unwrap().to_string_lossy().into_owned(),
            text.clone(),
        )
    });
    let told: Vec<(String, String)> = named
        .chain([
            ("receipt".into(), receipt.to_string()),
            ("status".into(), known.clone()),
        ])
        .collect();
    for (surface, text) in &told {
        let private = [
            ("the nonce", nonce.as_deref()),
            ("the input", Some(SECRET)),
            ("a link's value", Some("order-774411")),
            ("the app's text", Some("app-only-text")),
            ("the child's text", Some("FORGED")),
        ];
        for (what, words) in private {
            // The failure names the leak without repeating it.
            assert!(
                !words.is_some_and(|words| text.contains(words)),
                "{surface} holds {what}"
            );
        }
    }
    assert_eq!(walk_files(&app.join(".qaren")), corpus);
    assert_eq!(receipt["recipe"], Value::Null);
    let mark = &receipt["mock"];
    assert_eq!(mark["mocked"], true);
    assert_eq!(mark["scenario"], NAME);
    let mut ledger = Value::Null;
    if receipt["run_id"] != "none" {
        // A later check could continue from a recorded process.
        assert_eq!(
            parsed(&file("run.json").unwrap().1).get("app_process"),
            None
        );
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
        let withheld = |line: &str| {
            line == "[private output withheld]" || line.starts_with("media-withheld {")
        };
        assert!(
            log.lines().all(withheld),
            "core.log holds more than its withheld lines"
        );
    }
    let diagnostics = file("core-diagnostics.jsonl")
        .map_or("", |(_, text)| text)
        .lines()
        .map(parsed)
        .collect();
    Seen {
        told,
        receipt,
        ledger,
        diagnostics,
        launch: launches.first().map_or(String::new(), |args| {
            args.join(" ").replace(nonce.as_deref().unwrap(), "NONCE")
        }),
    }
}

impl Seen {
    // How the run ended: result, code, confirmation, the marker's fault, the failed line and its send,
    // every finished row, then what the model was asked, if anything.
    fn ended(&self) -> String {
        let failure = &self.receipt["failure"];
        let word = |value: &Value| value.as_str().map(String::from);
        let mut ended = vec![word(&self.receipt["result"]).unwrap()];
        ended.extend(word(&failure["code"]));
        let detail = failure["detail"].as_str().unwrap_or("");
        // A core's own refusal names its cause first.
        let cause = detail.split_once(": ").map_or("", |(cause, _)| cause);
        if failure["code"] != cause && cause.bytes().all(|b| b == b'_' || b.is_ascii_uppercase()) {
            ended.extend((!cause.is_empty()).then(|| cause.into()));
        }
        ended.extend(word(&self.receipt["mock"]["confirmation"]));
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
        ended.extend(common::asked(&self.ledger["jev"]));
        ended.join(", ")
    }

    // The surfaces that hold this text, by name.
    fn surfaces(&self, words: &str) -> String {
        let holding = self.told.iter().filter(|(_, text)| text.contains(words));
        let mut names: Vec<&str> = holding.map(|(name, _)| name.as_str()).collect();
        names.sort_unstable();
        names.join(" ")
    }

    // The video setting, whether strict and other rules let a video out and the kinds of media withheld.
    fn media(&self) -> String {
        let keys = ["videoPolicy", "videoPublication", "nonStrictPublication"];
        let mut media: Vec<&str> = keys
            .iter()
            .filter_map(|key| self.ledger[key].as_str())
            .collect();
        let kinds = self.ledger["mediaWithheld"].as_object();
        media.extend(kinds.into_iter().flatten().map(|(kind, _)| kind.as_str()));
        media.join(", ")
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
}

const HOME: &str = "1. Tap \"Home\"";
const BOTH: &str = "1. Tap \"Home\"\n2. Tap \"Open\"";
const FILL: &str = "1. Fill \"Email\" with input EMAIL";
const TWICE: &str = "1. Go back\n2. Go back";
const PHRASES: &str = "1. Tap the save button\n✓ the saved item is shown\n2. Tap the close button";

fn changed(at: &str, n: u8, to: &str) -> Value {
    json!({ "at": at, "n": n, "to": to })
}

// An app for HOME and BOTH, and what happens to it.
fn app(change: Value) -> Value {
    json!({ "screens": [{ "home": "Home" }, { "home": "Home", "open": "Open" }], "change": change })
}

// The saved login with its first check in words only the model can judge.
fn saved_phrase() -> String {
    let saved = "# ✓ \"Email\"\n- assertVisible: { text: \"Email\" }";
    assert!(common::MOCK_LOGIN.contains(saved));
    common::MOCK_LOGIN.replace(saved, "# ✓ the email field is shown")
}

// The saved login with these steps instead of its own.
fn login_of(steps: &str) -> String {
    let (head, _) = common::MOCK_LOGIN.split_once("# ✓").unwrap();
    format!("{head}{steps}")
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
            let mut steps: Vec<Value> = lines
                .iter()
                .filter(|line| line.1 == "row" && line.0 != "startup")
                .map(|line| line.2.clone())
                .collect();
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
                    let owner = lines[at]
                        .2
                        .pointer_mut(owner)
                        .unwrap()
                        .as_object_mut()
                        .unwrap();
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
    script["forge"] = if forge.is_array() {
        forge
    } else {
        json!([forge])
    };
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
    let on_ios = json!({ "first": "match" });
    let on_android = json!({ "first": "absent", "reloaded": "match" });
    #[rustfmt::skip]
    let cases = [true, false].into_iter().flat_map(|stored| [
        (stored, Platform::Ios, "ios", &on_ios, ios.as_str(), false),
        (stored, Platform::Android, "android", &on_android, android, true),
    ]).collect::<Vec<_>>();
    common::each(
        &cases,
        |(stored, platform, name, script, launch, reloaded)| {
            let plan = format!("<!-- qaren:broken {name} -->\n1. Go back");
            let mut script = (*script).clone();
            script["stored"] = (*stored).into();
            let seen = mocked(*platform, &plan, &Walk::Played(script));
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
        },
    );
}

// A mocked run withholds its core log, so the diagnostics file alone can say why a passed iOS Wait is marked
// unchecked: here React refuses to give this app's layout.
#[test]
fn a_mocked_ios_run_keeps_which_reading_left_its_wait_unchecked() {
    const LABEL: &str = "Save order 12";
    let script = json!({ "first": "match", "screens": [{ "save": LABEL }] });
    let plan = format!("1. Wait for \"{LABEL}\"");
    let seen = mocked(Platform::Ios, &plan, &Walk::Played(script));
    assert_eq!(seen.ended(), "pass, confirmed, plan 1 pass");
    let steps = seen.ledger["steps"].as_array().unwrap();
    let wait = steps.iter().find(|row| row["line"] == 1).unwrap();
    assert_eq!(wait["coverUnproven"], "unchecked");

    let mut readings = seen.diagnostics.clone();
    readings.retain(|row| row["kind"] == "metric");
    for reading in &mut readings {
        for measured in ["at", "ms", "observation"] {
            let value = reading.as_object_mut().unwrap().remove(measured);
            assert!(value.is_some_and(|value| value.is_u64()), "{measured}");
        }
    }
    assert_eq!(
        readings,
        [
            json!({ "kind": "metric", "stage": "cover-layout", "edge": "point",
            "outcome": "failed", "line": 1 })
        ]
    );
    // Both are in the run's other files, so the diagnostics file had them to leak.
    for private in [NAME, LABEL] {
        let holding = seen.surfaces(private);
        assert!(holding.contains("ledger.json"), "{private}: {holding}");
        assert!(
            !holding.contains("core-diagnostics"),
            "{private}: {holding}"
        );
    }
}

#[test]
fn a_mocked_check_ends_as_its_walk_ended() {
    let popup = json!([{ "offer": "Not now" }, { "home": "Home" }, { "home": "Open" }]);
    let gate = json!([{ "login-screen": "Log in", "email": "Email" }, { "home": "Home" }]);
    let login =
        |change: Value| json!({ "screens": gate, "login": common::MOCK_LOGIN, "change": change });
    let mut phrase = login(Value::Null);
    phrase["login"] = saved_phrase().into();
    let phrases = |change: Value| {
        let mut script = form();
        script["change"] = change;
        script
    };
    let mut unproven = form();
    unproven["first"] = "mismatch".into();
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
        (Ios, HOME, json!({ "screens": popup, "veto": true }),
            "pass, confirmed, support 1 pass, plan 1 retry, plan 1 pass, asked 1 for 10 in 20: interruption", ""),
        (Ios, HOME, login(Value::Null),
            "pass, confirmed, support 1 pass, support 2 pass, plan 1 retry, plan 1 pass", ""),
        (Ios, HOME, phrase, "pass, confirmed, support 1 pass, support 2 pass, plan 1 retry, plan 1 pass, \
            asked 1 for 10 in 20: check_1", ""),
        (Ios, "1. Tap \"Ho\u{fffd}me\"", json!({ "screens": [{ "home": "Ho\u{fffd}me" }] }), "pass, confirmed, plan 1 pass", ""),
        // What the model was asked counts however the walk ends. A check in words shares its question with
        // the line after it; a quoted line has none of its own.
        (Ios, PHRASES, form(), "pass, confirmed, plan 1 pass, plan 2 pass, plan 3 pass, \
            asked 3 for 31 in 20: preflight target_1 check_2+target_3", ""),
        (Android, PHRASES, form(), "pass, confirmed, plan 1 pass, plan 2 pass, plan 3 pass, \
            asked 3 for 31 in 20: preflight target_1 check_2+target_3", ""),
        (Ios, "1. Tap the save button\n✓ \"Close\"\n2. Tap the close button", form(), "pass, confirmed, \
            plan 1 pass, plan 2 pass, plan 3 pass, asked 3 for 31 in 20: preflight target_1 target_3", ""),
        (Ios, "1. Tap \"Save\"\n✓ the saved item is shown", form(),
            "pass, confirmed, plan 1 pass, plan 2 pass, asked 2 for 20 in 20: preflight check_2", ""),
        (Ios, "1. Tap the save button\n✓ \"Order lost\"", form(), "fail, PLAN_STEP_FAILED, confirmed, line 2, \
            plan 1 pass, plan 2 fail, asked 2 for 20 in 20: preflight target_1", "fix the app or the plan"),
        (Ios, PHRASES, phrases(changed("send", 2, "reloaded")), "refused, MOCK_SCENARIO_LOST, lost, line 3, sent, \
            plan 1 pass, plan 2 pass, plan 3 fail, asked 3 for 31 in 20: preflight target_1 check_2+target_3", INSPECT),
        (Ios, PHRASES, phrases(changed("send", 1, "cancelled")),
            "refused, RUN_CANCELLED, confirmed, asked 2 for 20 in 20: preflight target_1", INSPECT),
        (Ios, PHRASES, phrases(changed("send", 1, "thrown")),
            "fail, PLAN_STEP_FAILED, confirmed, line 1, asked 2 for 20 in 20: preflight target_1", INSPECT),
        (Ios, PHRASES, unproven.clone(), "refused, MOCK_SCENARIO_UNCONFIRMED, requested, mismatch, attempts=1, \
            asked 1 for 10 in 20: preflight", ENABLE_HOOK),
        // A core that ends this early may leave its account out; the CLI already has the preflight's.
        (Ios, PHRASES, forged(unproven, json!({ "type": "result", "set": { "jev": null } })),
            "refused, MOCK_SCENARIO_UNCONFIRMED, requested, mismatch, attempts=1, asked 1 for 10 in 20: preflight", ENABLE_HOOK),
    ];
    common::each(&cases, check);
}

// Intent: check --pace works with --mock-scenario, and a core that does not confirm the pace is refused.
#[test]
fn a_mocked_check_accepts_the_pace_its_core_confirms() {
    use Platform::{Android, Ios};
    let paced = |mut script: Value| {
        script["pace"] = 2000.into();
        script
    };
    let silent = json!({ "type": "result", "set": { "paceMs": null } });
    #[rustfmt::skip]
    let cases: Vec<Case> = vec![
        (Ios, BOTH, paced(app(Value::Null)), "pass, confirmed, plan 1 pass, plan 2 pass", ""),
        (Android, BOTH, paced(app(Value::Null)), "pass, confirmed, plan 1 pass, plan 2 pass", ""),
        // The app never proved the scenario, so the walk ended before its first step.
        (Ios, BOTH, paced(json!({ "first": "absent" })),
            "refused, MOCK_SCENARIO_UNCONFIRMED, requested, absent, attempts=2", ENABLE_HOOK),
        // The app reloads while the second step waits for its turn, after the first one passed.
        (Ios, BOTH, paced(app(changed("sleep", 1, "reloaded"))),
            "refused, MOCK_SCENARIO_LOST, lost, line 2, plan 1 pass, plan 2 fail", WORLD_CHANGED),
    ];
    common::each(&cases, check);
    let seen = mocked(
        Ios,
        BOTH,
        &Walk::Played(forged(paced(app(Value::Null)), silent)),
    );
    assert_eq!(seen.receipt["result"], "refused");
    let detail = seen.receipt["failure"]["detail"].as_str().unwrap();
    assert!(detail.contains("did not confirm the --pace"), "{detail}");
    let advice = seen.advice();
    assert!(advice.contains("run qaren update"), "{advice}");
}

// Source: the approved Android restart guard, which names the first line the process was not proven at. A mocked
// run instead ends at the line that met the change, as its lost scenario; its ledger keeps the guard's finding.
#[test]
fn an_android_restart_ends_a_mocked_run_as_its_lost_scenario() {
    let change = json!([
        { "at": "read", "n": 1, "to": "process unread" },
        { "at": "read", "n": 2, "to": "restarted" },
    ]);
    let plan = "✓ \"Home\"\n1. Tap \"Home\"";
    let seen = mocked(Platform::Android, plan, &Walk::Played(app(change)));
    let ended = "refused, MOCK_SCENARIO_LOST, lost, line 2, plan 1 pass, plan 2 fail";
    assert_eq!(seen.ended(), ended, "{}", seen.receipt["failure"]);
    assert!(seen.advice().contains(WORLD_CHANGED), "{}", seen.advice());
    let changed = &seen.ledger["continuityEvents"][0];
    assert_eq!(changed["signal"], "app-process-changed");
    assert_eq!(
        (&changed["line"], &changed["counted"]),
        (&json!(1), &json!(true))
    );
    // Without an admission time no part of the recording can be published; the restart is why, so the CLI keeps that too.
    assert_eq!(seen.ledger["admittedAtMs"], Value::Null);
    assert_eq!(seen.ledger["publicationInterrupted"], true);
}

// A quoted Wait right after a Tap also counts the reads that settled the Tap. No later read shows the words.
#[test]
fn a_mocked_wait_passes_on_words_seen_only_right_after_the_tap() {
    let script = json!({ "screens": [{ "save": "Save" }, { "save": "Saved" }],
        "flash": { "save": "Saved", "toast": "Reminder set" } });
    let plan = "1. Tap \"Save\"\n2. Wait for \"Reminder set\" to appear";
    common::each(&[Platform::Ios, Platform::Android], |platform| {
        let seen = mocked(*platform, plan, &Walk::Played(script.clone()));
        let failure = &seen.receipt["failure"];
        assert_eq!(
            seen.ended(),
            "pass, confirmed, plan 1 pass, plan 2 pass",
            "{failure}"
        );
        let wait = seen.ledger["steps"].as_array().unwrap().last().unwrap();
        let reason = wait["reason"].as_str().unwrap();
        assert!(
            reason.ends_with("after the Tap was sent; no longer seen when this step looked"),
            "{reason}"
        );
    });
}

#[test]
fn a_step_ends_the_run_by_what_it_really_did() {
    use Platform::{Android, Ios};
    // Declaring an input keeps QaReN from taking pictures, so a later step must prove a drawing.
    const PRIVATE: &str = "1. Tap \"Home\"\n2. Fill \"Email\" with input EMAIL";
    const DOUBLE: &str = "1. Double tap \"Home\"";
    const HIDE: &str = "1. Hide the keyboard";
    let area = |x: u16, y: u16, width: u16, height: u16| json!({ "x": x, "y": y, "width": width, "height": height });
    let inside = |label: &str, rect: Value| json!({ "label": label, "parentIndex": 1, "depth": 2, "rect": rect });
    let email = json!({ "type": "TextField", "label": "Email" });
    let pad = json!({ "type": "Other", "label": "Sign here", "rect": area(20, 335, 360, 198) });
    let wall = json!({ "login-screen": "Log in", "email": email, "pad": pad });
    let list = json!({ "a": { "type": "ScrollView", "rect": area(0, 0, 400, 800) },
        "home": inside("Home", area(0, 900, 400, 44)) });
    let row = json!({ "a": { "type": "ScrollView", "rect": area(0, 300, 400, 60) },
        "b": inside("Tea", area(20, 308, 160, 44)), "c": inside("Milk", area(200, 308, 160, 44)) });
    let mut offer = row.clone();
    offer["b"]["label"] = "Not now".into();
    let mut alert = json!({ "a": { "type": "Window", "rect": area(0, 0, 400, 800) },
        "b": inside("Saved", area(40, 324, 320, 152)), "c": inside("All done", area(70, 360, 260, 18)),
        "d": inside("OK", area(56, 412, 288, 48)), "e": { "type": "Window", "rect": area(0, 0, 400, 800) } });
    alert["b"]["type"] = "Element(7)".into();
    alert["c"]["type"] = "StaticText".into();
    for part in ["c", "d"] {
        alert[part]["parentIndex"] = 2.into();
        alert[part]["depth"] = 3.into();
    }
    // Only React knows of Home, below the end of the list that holds it.
    let form = json!({ "a": alert["a"],
        "form": { "type": "ScrollView", "parentIndex": 1, "depth": 2, "rect": area(0, 0, 400, 800) } });
    let hosts = ["form", "home"]
        .map(|id| json!({ "testID": id, "role": null, "roleSource": "none", "capabilities": {} }));
    let below = json!({ "interactive": [{ "role": "button", "testID": "home" }], "hostEvidence": { "complete": true,
        "hosts": hosts,
        "typography": { "version": 1, "complete": true, "durationMs": 5, "coordinateSpace": "window-points", "nodes": [
            { "hostIndex": 0, "parentHostIndex": null, "rootIndex": 0, "hostType": "RCTScrollView",
                "rect": area(0, 0, 400, 800), "text": { "kind": "none" } },
            { "hostIndex": 1, "parentHostIndex": 0, "rootIndex": 0, "hostType": "RCTView",
                "rect": area(0, 900, 400, 44), "text": { "kind": "none" } }] } } });
    // The app takes a signature's eight strokes, then lets the user go on.
    let next = json!({ "label": "Next", "enabled": false, "hittable": false });
    let mut signature = vec![json!({ "next": next, "pad": pad }); 8];
    signature.extend([
        json!({ "next": "Next", "pad": pad }),
        json!({ "email": email }),
    ]);

    let shows = |screens: Value| json!({ "screens": screens });
    let with = |mut script: Value, key: &str, value: Value| {
        script[key] = value;
        script
    };
    let answers = |action: &str, reply: Value| {
        with(
            shows(json!([{ "email": email, "home": "Home" }])),
            "replies",
            json!({ action: reply }),
        )
    };
    let typed = "Type \"a@b.test\" into \"Email\"\n- tapOn: { text: \"Email\" }\n- inputText: \"a@b.test\"\n";
    let signed = "Sign \"Sign here\"\n# qaren: draw sign text \"Sign here\"\n";
    let last_signs = login_of(&format!("# 1. {typed}# 2. {signed}"));
    let then_masked = login_of(&format!("# 1. {signed}# 2. {typed}"));
    let behind_login = |screens: Value, login: &str| with(shows(screens), "login", login.into());
    let on_android = |step: &str, screens: Value| {
        let login = login_of(step).replace("platform: ios", "platform: android");
        let script = json!({ "first": "match", "reloaded": "match", "screens": screens });
        with(script, "login", login.into())
    };
    let keyboard = |key: &str, value: Value| {
        with(
            json!({ "screens": [{ "home": "Home" }], "keyboard": true }),
            key,
            value,
        )
    };
    let popup = json!([{ "offer": "Not now" }, { "home": "Home" }, { "home": "Open" }]);
    let gone = json!({ "mutation": "none", "error": "NOT_READY: nothing was typed" });
    let mut cases: Vec<Case> = Vec::new();
    let mut ends =
        |platform, plan, script, ended, advice| cases.push((platform, plan, script, ended, advice));

    // A saved login's drawing that nothing after it can prove, before and after it is drawn. Its strokes
    // are the login's own: the plan's line sent only what it sent itself.
    ends(Ios, PRIVATE, behind_login(json!([wall]), &last_signs),
        "refused, CORE_REFUSED, DRAW_NOT_PROVEN, confirmed, line 1, support 1 pass, support 2 fail, plan 1 fail",
        "the drawing is in the saved login block");
    ends(Ios, PRIVATE, with(behind_login(json!([wall]), &then_masked), "replies", json!({ "fill": { "proven": false, "evidence": "masked" } })),
        "refused, CORE_REFUSED, DRAW_NOT_PROVEN, confirmed, line 1, support 1 pass, support 2 fail, plan 1 fail",
        "the drawing is in the saved login block");
    ends(Ios, PRIVATE, behind_login(json!([list, wall]), &last_signs),
        "refused, CORE_REFUSED, DRAW_NOT_PROVEN, confirmed, line 1, sent, support 1 pass, support 2 fail, plan 1 fail",
        INSPECT);
    // The plan's own drawing: last, proven by the next step, and with its runtime lost at a stroke.
    ends(
        Ios,
        "1. Fill \"Email\" with input EMAIL\n2. Sign \"Sign here\"",
        shows(json!([wall])),
        "refused, CORE_REFUSED, DRAW_NOT_PROVEN, confirmed, line 2, plan 1 pass, plan 2 fail",
        "Follow the line with a step that only works once it is drawn",
    );
    const SIGN: &str = "1. Sign \"Sign here\"\n2. Tap \"Next\"\n3. Fill \"Email\" with input EMAIL";
    ends(
        Ios,
        SIGN,
        shows(json!(signature)),
        "pass, confirmed, plan 1 pass, plan 2 pass, plan 3 pass",
        "",
    );
    ends(
        Ios,
        SIGN,
        with(
            shows(json!(signature)),
            "change",
            changed("send", 1, "reloaded"),
        ),
        "refused, MOCK_SCENARIO_LOST, lost, line 1, sent, plan 1 fail",
        INSPECT,
    );
    // The step after a drawing proves it, and a declaration is no such step.
    let drawn = with(
        shows(json!(signature)),
        "change",
        changed("send", 10, "reloaded"),
    );
    let unproven = json!({ "type": "result", "set": { "code": "DRAW_NOT_PROVEN" } });
    ends(
        Ios,
        SIGN,
        forged(drawn, unproven),
        "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass, plan 3 fail",
        INSPECT,
    );
    ends(
        Ios,
        "1. Fill \"Email\" with input EMAIL\n2. Sign \"Sign here\"\n3. Expect input EMAIL on screen\n4. Fill \"Email\" with input EMAIL",
        with(
            shows(json!([wall])),
            "replies",
            json!({ "fill": { "proven": false, "evidence": "masked" } }),
        ),
        "refused, CORE_REFUSED, DRAW_NOT_PROVEN, confirmed, line 4, sent, plan 1 pass, plan 2 pass, plan 3 declared, plan 4 fail",
        "Follow the line with a step that only works once it is drawn",
    );

    // A double tap an alert, a keyboard key or Android cannot take is never sent.
    ends(
        Ios,
        "1. Double tap \"OK\"",
        shows(json!([alert])),
        "refused, CORE_REFUSED, DOUBLE_TAP_UNSUPPORTED, confirmed, line 1, plan 1 fail",
        "An app alert's button can close the alert on the first tap, so a second tap would land on whatever it uncovers. Write Tap with the button's label instead",
    );
    let prompt = "“rn-dev-agent-test” Would Like to Send You Notifications";
    let buttons = json!([{ "deny": "Don’t Allow", "allow": "Allow" }]);
    ends(
        Ios,
        "1. Double tap \"Allow\"",
        with(shows(buttons), "prompt", prompt.into()),
        "refused, CORE_REFUSED, DOUBLE_TAP_UNSUPPORTED, confirmed, line 1, plan 1 fail",
        "A system prompt closes on the first tap, so a second tap would land on the app beneath it. Write Tap with the button's label instead",
    );
    ends(
        Ios,
        DOUBLE,
        answers(
            "press",
            json!({ "ok": false, "mutation": "none",
        "error": "DOUBLE_TAP_UNSUPPORTED: a keyboard key cannot be double-tapped; no gesture was performed." }),
        ),
        "refused, CORE_REFUSED, DOUBLE_TAP_UNSUPPORTED, confirmed, line 1, plan 1 fail",
        "Nothing was tapped. Double tap needs",
    );
    let doubled = on_android(
        "# 1. Double tap \"Log in\"\n- doubleTapOn: { text: \"Log in\" }\n",
        json!([{ "login-screen": "Log in" }]),
    );
    // Only iOS tells an alert or a system prompt from another control.
    for remedy in ["double-alert", "double-prompt"] {
        let advised = json!({ "type": "result", "set": { "remedy": remedy } });
        ends(
            Android,
            HOME,
            forged(doubled.clone(), advised),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, support 1 fail, plan 1 fail",
            MATCH_CORE,
        );
    }
    ends(
        Android,
        HOME,
        doubled,
        "refused, CORE_REFUSED, DOUBLE_TAP_UNSUPPORTED, confirmed, line 1, support 1 fail, plan 1 fail",
        "Double tap runs on iOS only",
    );
    ends(
        Android,
        HOME,
        on_android(
            "# 1. Tap \"Log in\"\n- tapOn: { text: \"Log in\" }\n",
            json!([{ "login-screen": "Log in" }, { "home": "Home" }, { "open": "Open" }]),
        ),
        "pass, confirmed, support 1 pass, plan 1 retry, plan 1 pass",
        "",
    );
    ends(
        Ios,
        DOUBLE,
        answers("press", json!({})),
        "refused, CORE_REFUSED, DOUBLE_TAP_UNCONFIRMED, confirmed, line 1, sent, plan 1 fail",
        "may have received one tap",
    );
    ends(
        Ios,
        DOUBLE,
        answers("press", json!({ "taps": 2 })),
        "pass, confirmed, plan 1 pass",
        "",
    );
    // Source: a prompt with no button QaReN can press ends the run with its own code and advice, mocked or not.
    let unreadable = json!({ "ok": false, "mutation": "none",
        "error": "SYSTEM_ALERT_UNREADABLE: a system prompt shows no button QaReN can press; no gesture was performed." });
    for (plan, action) in [
        ("1. Tap \"Home\"", "press"),
        ("1. Scroll down", "scroll"),
    ] {
        ends(
            Ios,
            plan,
            answers(action, unreadable.clone()),
            "refused, CORE_REFUSED, SYSTEM_ALERT_UNREADABLE, confirmed, line 1, plan 1 fail",
            "look at the prompt on the simulator, answer it there",
        );
    }
    // A tap whose only effect would be a selection the app does not report.
    ends(
        Ios,
        "1. Tap \"Tea\"",
        with(
            shows(json!([row])),
            "replies",
            json!({ "press": { "proven": false } }),
        ),
        "refused, PRESS_NOT_REGISTERED, confirmed, line 1, sent, plan 1 fail",
        "expose_selection_in_row_list",
    );
    // The same for the tap that declines a pop-up during a step that taps nothing itself.
    ends(
        Ios,
        "1. Wait for \"Home\"",
        with(
            shows(json!([offer])),
            "replies",
            json!({ "press": { "proven": false } }),
        ),
        "refused, PRESS_NOT_REGISTERED, confirmed, line 1, support 1 fail, plan 1 fail",
        "resolve the refusal, then re-run",
    );
    // The one scroll a wait makes for its target opens another screen.
    ends(
        Ios,
        "1. Wait for \"home\"",
        with(shows(json!([form, { "open": "Open" }])), "react", below),
        "refused, CORE_REFUSED, SCROLL_NAVIGATED, confirmed, line 1, sent, plan 1 fail",
        "resolve the refusal, then re-run",
    );

    // The model is asked nothing more once the app shows a password this run did not type.
    let filled = json!({ "type": "SecureTextField", "label": "Password", "value": "••••" });
    // Source: a Tap in words ends refused, as the README says, when a field's press capability is unknown, and a
    // password this run did not type is the reason named first.
    for platform in [Ios, Android] {
        ends(
            platform,
            "1. Tap the save button",
            shows(json!([{ "email": email, "save": "Save" }])),
            "refused, CORE_REFUSED, SCREEN_EVIDENCE_INCOMPLETE, confirmed, line 1, plan 1 fail, asked 1 for 10 in 20: preflight",
            "resolve the refusal, then re-run",
        );
        ends(
            platform,
            "1. Tap the save button",
            shows(json!([{ "password": filled, "save": "Save" }])),
            "refused, CORE_REFUSED, JEV_WITHHELD, confirmed, line 1, plan 1 fail, asked 1 for 10 in 20: preflight",
            "resolve the refusal, then re-run",
        );
    }
    // Source: the ask that such a Tap also ends refused where React items share a testID, here two rows that only
    // React knows of. Android refuses a Double tap before the walk.
    let rows = json!({ "interactive": [{ "role": "button", "testID": "row" }, { "role": "button", "testID": "row" }] });
    for (platform, plan) in [
        (Ios, "1. Tap the save button"),
        (Android, "1. Tap the save button"),
        (Ios, "1. Double tap the save button"),
    ] {
        ends(
            platform,
            plan,
            with(shows(json!([{ "save": "Save" }])), "react", rows.clone()),
            "refused, CORE_REFUSED, AMBIGUOUS_REFS, confirmed, line 1, plan 1 fail, asked 1 for 10 in 20: preflight",
            "resolve the refusal, then re-run",
        );
    }
    ends(
        Ios,
        "✓ the saved item is shown",
        shows(json!([{ "password": filled, "save": "Save" }])),
        "refused, CORE_REFUSED, JEV_WITHHELD, confirmed, line 1, plan 1 fail, asked 1 for 10 in 20: preflight",
        "resolve the refusal, then re-run",
    );

    // The runtime is lost with an action under way, or before one the device never carried out.
    ends(
        Android,
        HIDE,
        keyboard("change", Value::Null),
        "pass, confirmed, plan 1 pass",
        "",
    );
    ends(
        Android,
        HIDE,
        keyboard("change", changed("send", 1, "reloaded")),
        "refused, MOCK_SCENARIO_LOST, lost, line 1, sent, plan 1 fail",
        INSPECT,
    );
    ends(
        Android,
        HIDE,
        keyboard("replies", json!({ "hide": { "mutation": "none" } })),
        "refused, CORE_REFUSED, KEYBOARD_HIDE_UNAVAILABLE, confirmed, line 1, plan 1 fail",
        "Nothing was sent",
    );
    ends(
        Ios,
        FILL,
        with(
            answers("fill", json!({})),
            "change",
            changed("send", 1, "reloaded"),
        ),
        "refused, MOCK_SCENARIO_LOST, lost, line 1, sent, plan 1 fail",
        INSPECT,
    );
    ends(
        Ios,
        FILL,
        with(
            answers("fill", gone),
            "change",
            changed("read", 2, "reloaded"),
        ),
        "refused, MOCK_SCENARIO_LOST, lost, line 1, plan 1 fail",
        WORLD_CHANGED,
    );

    // An unexpected error settles nothing about a step it interrupts, nor about one it says nothing of.
    ends(
        Ios,
        HOME,
        app(changed("read", 1, "thrown")),
        "fail, PLAN_STEP_FAILED, confirmed, line 1",
        INSPECT,
    );
    ends(
        Ios,
        HOME,
        app(changed("send", 1, "thrown")),
        "fail, PLAN_STEP_FAILED, confirmed, line 1",
        INSPECT,
    );
    ends(
        Ios,
        BOTH,
        app(changed("read", 3, "thrown")),
        "fail, PLAN_STEP_FAILED, confirmed, line 2, plan 1 pass",
        INSPECT,
    );
    ends(
        Ios,
        HOME,
        with(shows(popup), "change", changed("read", 5, "thrown")),
        "fail, PLAN_STEP_FAILED, confirmed, line 1, support 1 pass",
        INSPECT,
    );
    // The debugger connection breaks during a step, for good or for a moment.
    ends(
        Ios,
        BOTH,
        with(app(Value::Null), "connection", json!({ "2": "lost" })),
        "refused, CORE_REFUSED, REACT_COVERAGE_LOST, confirmed, plan 1 pass, plan 2 pass",
        "resolve the refusal, then re-run",
    );
    ends(
        Ios,
        BOTH,
        with(
            app(Value::Null),
            "connection",
            json!({ "2": "lost", "3": "reconnected" }),
        ),
        "pass, confirmed, plan 1 pass, plan 2 pass",
        "",
    );
    common::each(&cases, |case| {
        for video in [Value::Null, "strict".into()] {
            let mut case = case.clone();
            case.2["video"] = video.into();
            check(&case);
        }
    });
}

// Intent: the iOS core tells of an app whose process ended while it attached and that runs again,
// whoever started it, and a mocked run must keep that account. Android has no such restart to tell of.
#[test]
fn only_an_ios_run_may_say_that_the_app_was_started_again() {
    use Platform::{Android, Ios};
    #[rustfmt::skip]
    let cases = [
        (Ios, "match", "relaunch", "pass, confirmed, plan 1 pass", Some("QaReN started the app again")),
        (Ios, "match", "outside", "pass, confirmed, plan 1 pass", Some("something other than QaReN started the app again")),
        (Ios, "absent", "session-open", "refused, MOCK_SCENARIO_UNCONFIRMED, requested, absent, attempts=2",
            Some("opening the session started the app again")),
        (Android, "match", "relaunch", "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass", None),
    ];
    common::each(&cases, |(platform, first, by, ended, who)| {
        let set = json!({ "attachRestart": { "endedAtMs": 1_770_000_002_000_u64, "by": by } });
        let script = json!({ "first": first, "forge": [{ "type": "result", "set": set }] });
        let seen = mocked(*platform, "1. Go back", &Walk::Played(script));
        let note = &seen.receipt["outcomes"]["app_restarted_at_attach"];
        let told = note.as_str().and_then(|note| note.split("; ").nth(1));
        assert_eq!((seen.ended().as_str(), told), (*ended, *who));
    });
}

#[test]
fn a_child_that_contradicts_its_own_stream_is_refused_whole() {
    // One fact of the core's own account is changed in transit.
    let lost = app(changed("send", 2, "reloaded"));
    let cancelled = json!({ "first": "match", "change": changed("send", 1, "cancelled") });
    const REFUSED: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed";
    const ONE_PASS: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass";
    const LOST: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 fail";
    const ASKED: &str =
        "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass, plan 3 pass, \
            asked 1 for 10 in 20: preflight";
    let pressed = json!({ "subreason": "selection_unverified", "heldPress": "not_tried_unsafe",
        "outsideTargetChange": true, "captures": 2 });
    let facts = json!({ "attempt": 1, "lastStarted": "attach", "lastCompleted": "none", "inner": "none",
        "relaunches": 0, "relaunchFailed": false, "liveness": "alive", "elapsedMs": 9, "remainingMs": 1,
        "budgetMs": 10 });
    // Line 1 lost its debugger connection for good, or the app went away as an error ended line 2.
    let mut uncovered = app(Value::Null);
    uncovered["connection"] = json!({ "2": "lost" });
    let died = app(json!({ "at": "read", "n": 3, "to": ["restarted", "thrown"] }));
    let mut gone_after = uncovered.clone();
    gone_after["change"] = changed("read", 4, "restarted");
    let email = json!({ "screens": [{ "email": { "type": "TextField", "label": "Email" } }] });
    let mut typing = email.clone();
    typing["change"] = changed("send", 1, "reloaded");
    let mut private = email.clone();
    private["change"] = changed("read", 1, "private");
    private["secret"] = SECRET.into();
    let unasked = json!({ "autoDecline": false, "status": "none", "promptShown": false, "shown": 0,
        "pressed": 0, "declined": 0, "leftToOperator": 0, "unresolved": 0, "outcomes": [] });
    use Platform::{Android, Ios};
    #[rustfmt::skip]
    let results = [
        // Line 2 lost its runtime as it was sent.
        (BOTH, &lost, LOST, INSPECT, vec![
            json!({ "failure.step": 99 }), json!({ "refusedPlanLine": 99 }), json!({ "refusedLineSent": null }),
            json!({ "refusedPlanLine": null, "refusedLineSent": null }),
            json!({ "steps.0.reason": "NONCE" }), json!({ "lease": "FORGED" }), json!({ "code": null }),
            json!({ "stop": "cancel" }), json!({ "lost": true }), json!({ "code": "REACT_COVERAGE_LOST" }),
            json!({ "unconfirmed": { "reason": "absent", "attempts": 1 } }), json!({ "remedy": "walk-runner-down" }),
            json!({ "playProtect": unasked }), json!({ "attachRestart": { "endedAtMs": 1, "by": "FORGED" } }), json!({ "attachRestart": { "by": "relaunch" } }),
        ]),
        // The run was stopped while a step was under way.
        ("1. Go back", &cancelled, REFUSED, INSPECT, vec![
            json!({ "stop": null }), json!({ "stop": "privacy" }), json!({ "stop": "FORGED" }),
            json!({ "code": "CORE_REFUSED" }), json!({ "admission": facts }), json!({ "lost": false }),
            json!({ "stop": null, "code": "FORGED" }), json!({ "stop": "privacy", "code": "CORE_REFUSED" }),
            json!({ "remedy": "login-draw" }), json!({ "videoPublication": "eligible" }),
        ]),
        // The app never proved the scenario.
        ("1. Go back", &json!({ "first": "absent" }), "refused, MOCK_PROTOCOL_UNAVAILABLE, requested", MATCH_CORE, vec![
            json!({ "unconfirmed": null }), json!({ "unconfirmed.reason": "FORGED" }), json!({ "lost": true }),
            json!({ "unconfirmed.attempts": 0 }), json!({ "unconfirmed.attempts": 3 }),
            json!({ "code": "RUN_CANCELLED", "unconfirmed": null, "stop": "cancel", "lost": true }),
            json!({ "code": "MOCK_SCENARIO_LOST", "unconfirmed": null }), json!({ "pressEvidence": pressed }),
            json!({ "code": "DRAW_NOT_PROVEN", "unconfirmed": null, "remedy": "login-draw" }),
            json!({ "code": "JEV_AUTH_FAILED", "unconfirmed": null }),
            json!({ "code": "RN_FAST_RUNNER_DOWN", "unconfirmed": null, "remedy": "walk-runner-down" }),
            json!({ "code": "RUN_CANCELLED", "unconfirmed": null, "stop": "cancel", "pressEvidence": pressed }),
        ]),
        ("1. Go back", &json!({ "first": "absent", "exit": 0 }), "refused, MOCK_PROTOCOL_UNAVAILABLE, requested", MATCH_CORE, vec![
            json!({ "verdict": "PASS", "code": null, "message": null, "lease": null, "unconfirmed": null }),
        ]),
        // What ended the walk is told at the line where it happened.
        (BOTH, &uncovered, "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass", MATCH_CORE, vec![
            json!({ "failure.step": 2 }), json!({ "pressEvidence": pressed }),
        ]),
        (BOTH, &died, "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass", INSPECT, vec![
            json!({ "failure.step": 1 }), json!({ "failure": null }), json!({ "failure.cause": "keyboard_hide" }),
            json!({ "code": "NATIVE_CAPTURE_UNAVAILABLE" }),
        ]),
        ("✓ \"Home\"", &app(changed("read", 1, "restarted")), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass", MATCH_CORE, vec![
            json!({ "code": "NATIVE_CAPTURE_UNAVAILABLE" }),
        ]),
        (BOTH, &gone_after, "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass", MATCH_CORE, vec![
            json!({ "failure": null }),
        ]),
        // What a press left behind is told only of a press that was refused.
        ("1. Tap \"Missing\"", &app(Value::Null), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 fail", MATCH_CORE, vec![
            json!({ "pressEvidence": pressed }),
        ]),
        (FILL, &typing, "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 fail", INSPECT, vec![
            json!({ "pressEvidence": pressed }),
        ]),
        (FILL, &private, REFUSED, INSPECT, vec![json!({ "pressEvidence": pressed })]),
        // Questions the plan never asked, or numbers that do not add up.
        (PHRASES, &form(), ASKED, MATCH_CORE, vec![
            json!({ "jev.calls": 9 }), json!({ "jev.callDetails.0.ms": 999 }), json!({ "jev.callDetails.0.questionIds": ["target_9"] }),
            json!({ "jev.callDetails.1.scope": "preflight" }), json!({ "jev.callDetails.1.questionIds": ["target_9"] }),
            json!({ "jev.callDetails.1.questionIds": [] }), json!({ "jev.callDetails.1.questionIds": ["target_1", "target_1"] }),
            json!({ "jev.callDetails.2.questionIds": ["target_3", "check_2"] }), json!({ "jev.callDetails.2.questionIds": ["target_1", "check_2"] }),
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
    let gate = json!([{ "login-screen": "Log in", "email": "Email" }, { "home": "Home" }]);
    // One more question to the model, about this id alone.
    let asked = |id: &str| json!({ "scope": "walk", "questionIds": [id], "inputTokens": 7, "ms": 20, "outcome": "ok" });
    let start = |nth: u8, asks: Value, result: Value| {
        forged(
            form(),
            json!([
                { "type": "start", "nth": nth, "set": { "asks": asks } },
                { "type": "result", "set": result },
            ]),
        )
    };
    let end = |how: &str| forged(form(), json!({ "type": "result", how: true }));
    let mut gone = form();
    gone["change"] = changed("send", 1, "reloaded");
    let mut wrong = form();
    wrong["exit"] = 1.into();
    let late = json!({ "steps.0.selector": { "id": "late" }, "steps.0.reason": "late" });
    let mut typed = json!({ "screens": gate, "login": common::MOCK_LOGIN });
    typed["screens"][1] = json!({ "name": { "type": "TextField", "label": "Name" } });
    typed["change"] = changed("send", 2, "reloaded");
    let mut behind = json!({ "screens": gate, "login": common::MOCK_LOGIN });
    behind["change"] = changed("send", 3, "reloaded");
    const DECLARED: &str = "1. Fill \"Email\" with input EMAIL\n2. Expect input EMAIL on screen";
    // The run was stopped just after line 2 failed, before its ledger was written.
    let mut stopped =
        json!({ "code": "RUN_CANCELLED", "stop": "cancel", "videoPublication": "unknown" });
    let ledger =
        "path blocks steps llmTurns escapes recoveries failure refusedPlanLine refusedLineSent \
        videoPolicy nonStrictPublication admittedAtMs publicationInterrupted continuityEvents \
        continuityEventsDropped";
    for key in ledger.split(' ') {
        stopped[key] = Value::Null;
    }
    #[rustfmt::skip]
    cases.extend([
        (Ios, BOTH, row(2, "set", json!({ "sent": false })), LOST, MATCH_CORE),
        // Nothing after the first contradiction is believed, not even a line that reads well by itself.
        (Ios, BOTH, row(1, "drop", true.into()), REFUSED, INSPECT),
        (Ios, BOTH, row(1, "repeat", true.into()), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass", INSPECT),
        (Ios, BOTH, row(1, "garble", "json".into()), REFUSED, INSPECT),
        // One byte that is not text, or a last line cut short, although the rest of it reads well.
        (Ios, HOME, forged(app(Value::Null), json!({ "type": "result", "garble": "byte" })), ONE_PASS, INSPECT),
        (Ios, HOME, forged(app(Value::Null), json!({ "type": "result", "garble": "end" })), ONE_PASS, INSPECT),
        // What only the finished ledger may add is no contradiction.
        (Ios, BOTH, forged(lost.clone(), json!({ "type": "result", "set": late })),
            "refused, MOCK_SCENARIO_LOST, lost, line 2, sent, plan 1 pass, plan 2 fail", INSPECT),
        (Ios, "1. Go back", forged(cancelled, json!({ "type": "result", "set": { "lost": true } })),
            "refused, RUN_CANCELLED, lost", INSPECT),
        // A finished walk accounts for its questions, and none of a refused account is kept.
        (Ios, PHRASES, forged(gone, json!({ "type": "result", "set": { "jev": null } })),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 fail, asked 1 for 10 in 20: preflight", INSPECT),
        (Ios, PHRASES, wrong, ASKED, MATCH_CORE),
        // Nothing may come after the result, and without one only the preflight's own question stands.
        (Ios, PHRASES, end("repeat"), ASKED, INSPECT),
        (Ios, PHRASES, end("drop"), "fail, CORE_RESULT_MISSING, confirmed, plan 1 pass, plan 2 pass, plan 3 pass, \
            asked 1 for 10 in 20: preflight", "inspect the core log"),
        // An interruption is judged alone, even on a step that may ask about one.
        (Ios, PHRASES, forged(form(), json!([
            { "type": "start", "set": { "asks": ["target_1", "interruption"] } },
            { "type": "result", "set": { "jev.callDetails.1.questionIds": ["target_1", "interruption"] } },
        ])), ASKED, MATCH_CORE),
        // A step announces exactly the questions the plan gives it, in the order it asks them.
        (Ios, PHRASES, start(1, json!(["target_3", "check_2"]), json!({})),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, asked 1 for 10 in 20: preflight", INSPECT),
        (Ios, PHRASES, start(1, json!(["check_2"]), json!({ "jev.callDetails.2.questionIds": ["check_2"] })),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, asked 1 for 10 in 20: preflight", INSPECT),
        (Ios, PHRASES, start(0, json!(["interruption", "target_1"]), json!({})),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, asked 1 for 10 in 20: preflight", INSPECT),
        // It may still ask only part of them, ask again, or ask about an interruption by itself.
        (Ios, PHRASES, forged(form(), json!({ "type": "result", "set": { "jev.callDetails.2.questionIds": ["target_3"] } })),
            "pass, confirmed, plan 1 pass, plan 2 pass, plan 3 pass, asked 3 for 31 in 20: preflight target_1 target_3", ""),
        (Ios, PHRASES, start(0, json!(["target_1", "interruption"]), json!({
            "jev.calls": 5, "jev.inputTokens": 45, "jev.callDetails.3": asked("target_1"), "jev.callDetails.4": asked("interruption"),
        })), "pass, confirmed, plan 1 pass, plan 2 pass, plan 3 pass, \
            asked 5 for 45 in 20: preflight target_1 check_2+target_3 target_1 interruption", ""),
        // A saved check that kept its text asks nothing, even where a saved phrase would.
        (Ios, HOME, forged(json!({ "screens": gate, "login": common::MOCK_LOGIN }), json!([
            { "type": "start", "nth": 1, "set": { "asks": ["check_1"] } },
            { "type": "result", "set": { "jev": { "calls": 1, "medianMs": 20, "inputTokens": 7, "callDetails": [asked("check_1")] } } },
        ])), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed", INSPECT),
        // A lost connection is told only once every line has finished, and a lost app comes before it.
        (Ios, BOTH, forged(uncovered, json!([
            { "type": "row", "nth": 2, "set": { "outcome": "retry" } },
            { "type": "result", "set": { "steps.1.outcome": "retry" } },
        ])), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 retry", INSPECT),
        (Ios, BOTH, gone_after, "refused, MOCK_SCENARIO_LOST, lost, plan 1 pass, plan 2 pass", WORLD_CHANGED),
        (Ios, BOTH, died, "refused, MOCK_SCENARIO_LOST, lost, plan 1 pass", INSPECT),
        (Ios, BOTH, forged(lost.clone(), json!({ "type": "result", "set": stopped })),
            "refused, RUN_CANCELLED, confirmed, plan 1 pass, plan 2 fail", INSPECT),
        // The login of an earlier line failed at a tap; the line that failed now only went back.
        (Ios, "1. Tap \"Home\"\n2. Go back", forged(behind, json!([
            { "type": "row", "nth": 2, "set": { "outcome": "fail" } },
            { "type": "result", "set": { "steps.1.outcome": "fail", "code": "PRESS_NOT_REGISTERED" } },
        ])), "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, support 1 pass, support 2 fail, plan 1 retry, plan 1 pass, \
            plan 2 fail", INSPECT),
        // Its login passed at a tap, and the line itself only typed.
        (Ios, "1. Type \"a\" into \"Name\"", forged(typed, json!({ "type": "result", "set": { "code": "PRESS_NOT_REGISTERED" } })),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, support 1 pass, support 2 pass, plan 1 retry, plan 1 fail", INSPECT),
        // Declaring an input is no action.
        (Ios, DECLARED, email.clone(), "pass, confirmed, plan 1 pass, plan 2 declared", ""),
        (Ios, DECLARED, forged(email.clone(), json!({ "type": "row", "nth": 2, "set": { "sent": true } })), ONE_PASS, INSPECT),
        (Ios, DECLARED, forged(email, json!({ "type": "start", "nth": 1, "set": { "asks": ["interruption"] } })), ONE_PASS, INSPECT),
        // Android does not look back at a press.
        (Android, BOTH, forged(lost.clone(), json!({ "type": "result", "set": { "pressEvidence": pressed } })), LOST, INSPECT),
    ]);
    // A refused line is one still open or failed, with the send its rows counted.
    for (outcome, sent, ended) in [
        (
            "retry",
            Value::Null,
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 retry",
        ),
        (
            "pass",
            true.into(),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass",
        ),
    ] {
        let forge = json!([
            { "type": "row", "nth": 2, "set": { "outcome": outcome } },
            { "type": "result", "set": { "steps.1.outcome": outcome, "refusedLineSent": sent } },
        ]);
        cases.push((Ios, BOTH, forged(lost.clone(), forge), ended, ""));
    }
    common::each(&cases, check);
}

// Intent: the approved design believes a child that stops for private inputs only where the run holds some.
#[test]
fn only_a_run_that_holds_private_inputs_may_stop_for_them() {
    let cancelled = json!({ "first": "match", "change": changed("send", 1, "cancelled") });
    const UNBELIEVED: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed";
    let mut cases = Vec::new();
    for stop in ["privacy", "teardown"] {
        cases.extend([
            (stop, true, false, "refused, CORE_REFUSED, confirmed"),
            (stop, false, false, UNBELIEVED),
            // Answering the app's requests hides a run's output too, but holds no private input.
            (stop, false, true, UNBELIEVED),
        ]);
    }
    common::each(&cases, |(stop, holds, answers, ended)| {
        let set = json!({ "stop": stop, "code": "CORE_REFUSED" });
        let script = forged(cancelled.clone(), json!({ "type": "result", "set": set }));
        let inputs = holds.then(|| ("QAREN_INPUT_EMAIL".into(), SECRET.into()));
        let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(inputs));
        let seen = qaren::redact::with_input_scope(inputs, || {
            if *answers {
                qaren::redact::withhold_for_request_fixtures();
            }
            in_scope(None, Platform::Ios, "1. Go back", &Walk::Played(script))
        });
        assert_eq!(seen.ended(), *ended, "{stop} {holds} {answers}");
    });
}

#[test]
fn an_account_that_breaks_one_rule_is_refused_whole() {
    // A changed row changes the result alike, so nothing but the rule it breaks can refuse it.
    let failed = |step: u8| json!({ "kind": "step", "step": step, "seen": "" });
    let unkind = json!({ "step": 2, "seen": "" });
    let fault =
        json!({ "line": 2, "action": "status", "status": 500, "scope": "next", "count": 1 });
    let mut late = fault.clone();
    late["afterMs"] = 250.into();
    let mut matched = late.clone();
    matched["matched"] = 1.into();
    let faults = json!({ "rules": [matched], "cleanup": "cleared" });
    let hidden = json!({ "kind": "step", "step": 2, "seen": "", "cause": "keyboard_hide" });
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
        json!({ "next/asks": ["target_9"] }), json!({ "popup/support": "FORGED" }),
        json!({ "popup/line": 2, "closed/line": 2 }), json!({ "popup/operationId": 9, "closed/operationId": 9 }),
        json!({ "again/asks": ["interruption"] }), json!({ "covered/outcome": "pass" }), json!({ "again": "first" }),
        json!({ "closed": null, "popup/parent": 9 }), json!({ "popup/asks": ["interruption"] }),
        json!({ "first/outcome": "fail", "result/verdict": "FAIL", "result/failure": unkind }),
        // A support step after the step it runs for has finished, or one that starts again once it has.
        json!({ "again": "popup", "closed": null, "covered/outcome": "pass", "covered/sent": true, "first": null, "popup": null }),
        json!({ "again": "popup" }),
        // A row that its start does not explain.
        json!({ "again": "next" }), json!({ "again": "closed" }), json!({ "second/taps": 2 }), json!({ "second/unverifiedDraw": true }),
        json!({ "again": "closed", "closed": null, "covered/outcome": "pass", "covered/sent": true, "first": null }),
        json!({ "closed": null, "second/operationId": 2, "second/line": 1, "second/origin": "support", "second/sent": null,
            "result/verdict": "FAIL", "result/failure": unkind }),
        json!({ "second/operationId": 1, "second/line": 1 }), json!({ "second/operationId": 9 }),
        json!({ "second/origin": "support" }), json!({ "second/line": 1 }), json!({ "second/kind": "check" }),
        json!({ "second/sent": null }), json!({ "closed/sent": true }), json!({ "covered/sent": true, "first/sent": false }),
        // A row no mocked walk streams.
        json!({ "second/block": "FORGED" }), json!({ "second/text": "FORGED" }), json!({ "second/reason": "FORGED" }),
        json!({ "second/other": "FORGED" }), json!({ "second/attempt": 0 }), json!({ "second/resolvedBy": "FORGED" }),
        json!({ "second/outcome": "FORGED" }), json!({ "second/screenshot": "screenshots/FORGED.png" }),
        json!({ "second/requestFault": fault }), json!({ "second/requestFault": late }), json!({ "second/requestFault": matched }),
        // A result that its rows do not explain.
        json!({ "first": null }), json!({ "second": null }), json!({ "result/steps": [] }), json!({ "result/steps/0/line": 99 }),
        json!({ "result/steps/0/origin": "plan" }), json!({ "result/steps/3/operationId": 9 }),
        json!({ "result/other": "FORGED" }), json!({ "result/requestFaults": faults }), json!({ "result/path": "replay" }), json!({ "result/jev/calls": 1 }),
        json!({ "result/blocks/0/source": "replayed" }), json!({ "result/blocks/0/saved": false }),
        json!({ "result/blocks/0/unsavable": "FORGED" }),
        json!({ "result/blocks/0/outcome": "fail" }), json!({ "second/outcome": "fail" }),
        json!({ "result/failure": { "step": 2, "seen": "" } }), json!({ "result/verdict": "FAIL" }),
        json!({ "closed/outcome": "fail" }), json!({ "second/outcome": "declared" }),
        json!({ "second/outcome": "fail", "result/failure": failed(2) }),
        json!({ "second": null, "result/verdict": "FAIL", "result/failure": failed(2) }),
        json!({ "second/outcome": "fail", "result/verdict": "FAIL", "result/failure": hidden }),
        json!({ "second/outcome": "fail", "result/verdict": "FAIL", "result/failure": failed(1) }),
        json!({ "result/refusedLineSent": true }),
        json!({ "second/outcome": "fail", "result/verdict": "FAIL", "result/failure": failed(2), "result/refusedPlanLine": 2, "result/refusedLineSent": true }),
        json!({ "result/code": "FORGED" }), json!({ "result/lost": true }), json!({ "result/stop": "cancel" }),
        json!({ "second/reactCoverage": "lost" }),
        json!({ "first/reactCoverage": "lost", "result/verdict": "FAIL", "result/failure": { "step": 1, "seen": "" } }),
    ];
    let requested = requested.iter().map(|edits| (edits, "requested"));
    let cases: Vec<_> = requested
        .chain(confirmed.iter().map(|edits| (edits, "confirmed")))
        .collect();
    let ended = |edits: &Value| {
        let exit = i32::from(edits["result/verdict"] == "FAIL");
        mocked(
            Platform::Ios,
            TWICE,
            &Walk::Written(account(edits), Some(exit)),
        )
        .ended()
    };
    common::each(&cases, |(edits, confirmation)| {
        let refused = format!("refused, MOCK_PROTOCOL_UNAVAILABLE, {confirmation}");
        assert!(
            ended(edits).starts_with(&refused),
            "{edits}: {}",
            ended(edits)
        );
    });
    // A core may also break off at a step still running, which may have acted; a step that failed is settled.
    let retried =
        json!({ "second/outcome": "retry", "result/verdict": "FAIL", "result/failure": unkind });
    let explained = [
        (
            json!({ "second": null, "result/verdict": "FAIL", "result/failure": unkind }),
            "",
            INSPECT,
        ),
        (retried, ", plan 2 retry", INSPECT),
        (
            json!({ "second/outcome": "fail", "result/verdict": "FAIL", "result/failure": failed(2) }),
            ", plan 2 fail",
            "fix the app or the plan",
        ),
    ];
    common::each(&explained, |(edits, last, advice)| {
        let seen = mocked(
            Platform::Ios,
            TWICE,
            &Walk::Written(account(edits), Some(1)),
        );
        let ended = format!("fail, PLAN_STEP_FAILED, confirmed, line 2, support 1 pass, plan 1 retry, plan 1 pass{last}");
        assert_eq!(seen.ended(), ended, "{edits}");
        assert!(seen.advice().contains(advice), "{edits}: {}", seen.advice());
    });
}

// Intent of the Open link step: a mocked run opens a link as any run does, and a link that could not be
// opened keeps its own code and next step.
#[test]
fn a_mocked_run_ends_an_open_link_line_as_any_run_does() {
    use Platform::{Android, Ios};
    const LINK: &str = "1. Open link \"myapp://orders/order-774411\"";
    const LINK_THEN_TAP: &str = "1. Open link \"myapp://orders/order-774411\"\n2. Tap \"Open\"";
    let failed = || {
        let mut script = app(Value::Null);
        script["linkSend"] = "failed".into();
        script
    };
    let blank = json!({ "screens": [{ "home": { "type": "Other" } }] });
    #[rustfmt::skip]
    let cases: Vec<Case> = vec![
        (Ios, LINK_THEN_TAP, app(Value::Null), "pass, confirmed, plan 1 pass, plan 2 pass", ""),
        (Android, LINK_THEN_TAP, app(Value::Null), "pass, confirmed, plan 1 pass, plan 2 pass", ""),
        (Ios, LINK, failed(),
            "refused, CORE_REFUSED, LINK_NOT_DELIVERED, confirmed, line 1, sent, plan 1 fail", "back to the plan's starting state"),
        (Android, LINK, failed(),
            "refused, CORE_REFUSED, LINK_NOT_DELIVERED, confirmed, line 1, sent, plan 1 fail", "back to the plan's starting state"),
        (Ios, LINK, blank.clone(),
            "refused, CORE_REFUSED, LINK_NOT_DELIVERED, confirmed, line 1, plan 1 fail", "before the link line"),
        (Android, LINK, blank,
            "refused, CORE_REFUSED, LINK_NOT_DELIVERED, confirmed, line 1, plan 1 fail", "before the link line"),
        (Ios, LINK, app(changed("send", 1, "reloaded")),
            "refused, MOCK_SCENARIO_LOST, lost, line 1, sent, plan 1 fail", INSPECT),
        // Another app takes the link too, and iOS asks about that one.
        (Ios, LINK, app(changed("send", 1, "other app question")),
            "refused, CORE_REFUSED, LINK_NOT_DELIVERED, confirmed, line 1, sent, plan 1 fail", "Remove that app from the simulator"),
        // iOS asks about the link only at the Tap after it, which names no button of that question.
        (Ios, "1. Open link \"myapp://orders/order-774411\"\n2. Tap \"Home\"", app(changed("read", 3, "link question")),
            "refused, CORE_REFUSED, LINK_NOT_DELIVERED, confirmed, line 2, plan 1 pass, plan 2 fail", "with a dialog step in the plan"),
        // The scripted app has no Expo packages, and no device answers which links it takes.
        (Ios, LINK, json!({ "first": "match" }),
            "refused, CORE_REFUSED, LINK_WARM_UNSUPPORTED, requested", "Expo SDK 56 or newer"),
        (Android, LINK, json!({ "first": "match", "reloaded": "match" }),
            "refused, CORE_REFUSED, LINK_SCHEME_UNREADABLE, requested", "with the app installed"),
    ];
    common::each(&cases, check);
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
        "refused, DEVICE_UNAVAILABLE, ANDROID_WALK_LAUNCHER_IN_FRONT, confirmed, line 2, plan 1 pass, plan 2 fail";
    const STUCK: &str =
        "refused, DEVICE_UNAVAILABLE, ANDROID_WALK_NOT_RESPONDING_IN_FRONT, confirmed, line 2, plan 1 pass, plan 2 fail";
    const STALE_RUNNER: &str = "update QaReN so the device gets its matching runner";
    use Platform::{Android, Ios};
    #[rustfmt::skip]
    let mut cases: Vec<Case> = vec![
        // Neither step drew or double tapped, and no saved login ran.
        (Ios, BOTH, unsent("DRAW_NOT_PROVEN", "login-draw"), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("DRAW_NOT_PROVEN", ""), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", "double-alert"), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", ""), REJECTED, MATCH_CORE),
        (Android, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", ""), REJECTED, MATCH_CORE),
        (Android, BOTH, unsent("DOUBLE_TAP_UNSUPPORTED", "double-alert"), REJECTED, MATCH_CORE),
        (Android, BOTH, unsent("ANDROID_WALK_LAUNCHER_IN_FRONT", "stale-front"), IN_FRONT, STALE_RUNNER),
        (Android, BOTH, unsent("ANDROID_WALK_LAUNCHER_IN_FRONT", ""), IN_FRONT, "Open the app under test"),
        (Android, BOTH, unsent("ANDROID_WALK_NOT_RESPONDING_IN_FRONT", ""), STUCK,
            "main thread, then run again. If it names anything else, press Wait"),
        (Android, BOTH, unsent("RUNNER_COMMANDS_STALE", ""),
            "refused, CORE_REFUSED, RUNNER_COMMANDS_STALE, confirmed, line 2, plan 1 pass, plan 2 fail", STALE_RUNNER),
        (Ios, BOTH, unsent("RN_FAST_RUNNER_DOWN", "walk-runner-down"),
            "refused, CORE_REFUSED, RN_FAST_RUNNER_DOWN, confirmed, line 2, plan 1 pass, plan 2 fail", "iOS runner was not answering"),
        (Android, BOTH, unsent("RN_ANDROID_RUNNER_DOWN", "walk-runner-down"),
            "refused, CORE_REFUSED, RN_ANDROID_RUNNER_DOWN, confirmed, line 2, plan 1 pass, plan 2 fail", "Android runner was not"),
        (Ios, BOTH, unsent("RN_ANDROID_RUNNER_DOWN", "walk-runner-down"), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("FORGED_CODE", ""), REFUSED, "resolve the refusal"),
        (Ios, BOTH, unsent("FORGED_CODE", "login-draw"), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("DRAW_NOT_PROVEN", "FORGED"), REJECTED, MATCH_CORE),
        (Ios, BOTH, told("DRAW_NOT_PROVEN", "login-draw", changed("send", 2, "reloaded")), REJECTED, INSPECT),
        // A code of another kind of run, of the time before admission, or without the remedy it always has.
        (Ios, BOTH, unsent("TARGET_NOT_FOUND", ""), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("CDP_NOT_CONNECTED", ""), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("RN_FAST_RUNNER_DOWN", ""), REJECTED, MATCH_CORE),
        // No link line passed before this step, and only iOS asks about a link.
        (Ios, BOTH, unsent("LINK_NOT_DELIVERED", "link-asked-late"), REJECTED, MATCH_CORE),
        (Android, "1. Open link \"myapp://orders/order-774411\"\n2. Tap \"Open\"",
            unsent("LINK_NOT_DELIVERED", "link-asked-late"), REJECTED, MATCH_CORE),
        (Ios, BOTH, unsent("LINK_NOT_DELIVERED", "link-other-app"), REJECTED, MATCH_CORE),
        (Android, "1. Open link \"myapp://orders/order-774411\"",
            told("LINK_NOT_DELIVERED", "link-other-app", changed("send", 1, "reloaded")),
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 fail", INSPECT),
        // Only on iOS does a wait scroll.
        (Android, "1. Tap \"Home\"\n2. Wait for \"Open\"", unsent("SCROLL_NAVIGATED", ""), REJECTED, MATCH_CORE),
    ];
    // A code that another platform, or another kind of step, can end with.
    let misplaced = [
        (Ios, "ANDROID_APP_NOT_READY"),
        (Android, "ANDROID_APP_NOT_READY"),
        (Ios, "ANDROID_WALK_LAUNCHER_IN_FRONT"),
        (Ios, "ANDROID_WALK_NOT_RESPONDING_IN_FRONT"),
        (Ios, "BLOCK_START_MISSING"),
        (Ios, "DOUBLE_TAP_UNCONFIRMED"),
        (Ios, "DRAW_SURFACE_CHANGED"),
        (Ios, "KEYBOARD_PLATFORM_UNSUPPORTED"),
        (Ios, "LINK_NOT_DELIVERED"),
        (Ios, "LINK_WARM_UNSUPPORTED"),
        (Ios, "RN_FAST_RUNNER_STALE"),
        (Ios, "RN_FAST_RUNNER_START_TIMEOUT"),
        (Ios, "RUNNER_COMMANDS_STALE"),
        (Ios, "RUNNER_LEAK"),
        (Ios, "SCROLL_NAVIGATED"),
        (Android, "ACTION_CONTEXT_CHANGED"),
        (Android, "EVIDENCE_EXPIRED"),
        (Android, "KEYBOARD_HIDE_UNAVAILABLE"),
        (Android, "PRESS_NOT_REGISTERED"),
        (Android, "RUNNER_INSTALL_BLOCKED"),
        (Android, "SYSTEM_ALERT_UNREADABLE"),
        (Android, "SYSTEM_DIALOG_INTERRUPTED"),
    ];
    cases.extend(
        misplaced.map(|(platform, code)| (platform, BOTH, unsent(code, ""), REJECTED, MATCH_CORE)),
    );
    // A code the core can end with here, but never with this advice.
    let remedies = [
        "login-draw",
        "double-alert",
        "double-prompt",
        "stale-front",
        "walk-runner-down",
        "link-not-sent",
        "link-other-app",
        "link-asked-late",
    ];
    let advised = remedies.map(|remedy| unsent("NATIVE_CAPTURE_UNAVAILABLE", remedy));
    cases.extend(advised.map(|script| (Ios, BOTH, script, REJECTED, MATCH_CORE)));
    common::each(&cases, check);
}

// Intent: a stopped check names a step that works where it ran, mocked or not. A saved login block that holds Hide the
// keyboard is not replayed. The core refuses both drawings for a pad with no room; only the keyboard as its reason is set.
#[test]
fn a_mocked_drawing_under_the_keyboard_never_tells_a_saved_login_to_hide_it() {
    const COVERS: &str = "Nothing was sent: the keyboard covers too much of the drawing area.";
    const CLOSE: &str = "If the area is ready and the order still tests the same thing, move the drawing and its check before the keyboard opens. Otherwise, before the line, tap a control QaReN can press with the keyboard open to close it, or tap plain text if that closes it in your app. Then re-run.";
    const HIDE: &str = "Add a step that hides the keyboard before the line, then re-run.";
    let steps = "# 1. Sign \"Sign here\"\n# qaren: draw sign text \"Sign here\"\n# 2. Tap \"Log in\"\n- tapOn: { text: \"Log in\" }\n";
    let login = login_of(steps).replace("platform: ios", "platform: android");
    let pad = json!({ "type": "Other", "label": "Sign here", "rect": { "x": 20, "y": 335, "width": 30, "height": 10 } });
    for (plan, front, next) in [
        (HOME, "login-screen", format!("in the saved login block: {COVERS} {CLOSE}")),
        ("1. Sign \"Sign here\"", "home", format!("{COVERS} {HIDE}")),
    ] {
        let script = json!({ "first": "match", "reloaded": "match", "login": login, "screens": [{ front: "Log in", "pad": pad }] });
        let keyboard = json!({ "type": "result", "set": { "failure.subreason": "keyboard" } });
        let seen = mocked(Platform::Android, plan, &Walk::Played(forged(script, keyboard)));
        assert_eq!(seen.receipt["failure"]["next_action"], next, "{}", seen.receipt["failure"]);
        assert_eq!(seen.receipt["next_action"], next);
    }
}

#[test]
fn a_mocked_run_names_why_its_android_runner_was_not_built() {
    use Platform::{Android, Ios};
    const BACK: &str = "1. Go back";
    const REJECTED: &str = "refused, MOCK_PROTOCOL_UNAVAILABLE, requested";
    let causes = [
        (
            "ANDROID_RUNNER_BUILD_FAILED",
            "QaReN could not build its own Android runner before attaching to the app.",
            "refused, CORE_REFUSED, ANDROID_RUNNER_BUILD_FAILED, requested",
            "Check JDK 17 (JAVA_HOME or PATH) and Android SDK (ANDROID_HOME)",
        ),
        (
            "ANDROID_RUNNER_BUILD_TIMEOUT",
            "QaReN stopped its Android runner build at the time limit before attaching to the app.",
            "refused, CORE_REFUSED, ANDROID_RUNNER_BUILD_TIMEOUT, requested",
            "increase QAREN_WALK_SECONDS",
        ),
    ];
    common::each(&causes, |(cause, message, ended, advice)| {
        let result = |set: Value| json!({ "type": "result", "set": set });
        let failed = json!({ "first": "match", "build": cause });
        // Whatever words the child gives the cause, only QaReN's own are repeated.
        let reworded = forged(failed.clone(), result(json!({ "message": "FORGED" })));
        for script in [failed, reworded] {
            let seen = mocked(Android, BACK, &Walk::Played(script));
            assert_eq!(seen.ended(), *ended);
            assert!(seen.advice().contains(advice), "{}", seen.advice());
            let detail = format!("{cause}: {message}");
            assert_eq!(seen.receipt["failure"]["detail"], detail);
            assert_eq!(seen.diagnostics, Vec::<Value>::new());
        }
        // An iPhone needs no such build, and an app that was already admitted had its runner.
        let told = result(json!({ "code": cause, "message": message, "unconfirmed": null }));
        let absent = json!({ "first": "absent" });
        check(&(
            Ios,
            BACK,
            forged(absent, told.clone()),
            REJECTED,
            MATCH_CORE,
        ));
        // Nor has a build anything to tell of how QaReN reached the app.
        let facts = json!({ "attempt": 1, "lastStarted": "attach", "lastCompleted": "none",
            "inner": "none", "relaunches": 0, "relaunchFailed": false, "liveness": "alive",
            "elapsedMs": 9, "remainingMs": 1, "budgetMs": 10 });
        let failed = json!({ "first": "match", "build": cause });
        let reached = forged(failed, result(json!({ "admission": facts })));
        check(&(Android, BACK, reached, REJECTED, MATCH_CORE));
        let lost = app(changed("read", 1, "reloaded"));
        let admitted = "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 fail";
        check(&(Android, HOME, forged(lost, told), admitted, MATCH_CORE));
    });
    let held = json!({ "first": "match", "driver": "another tool drives the device" });
    let busy = "refused, CORE_REFUSED, BUSY_FOREIGN_FLOW, requested";
    check(&(Android, BACK, held.clone(), busy, "resolve the refusal"));
    // Source: the opening waits for a slow app, and a mocked check must name that app when the wait ends.
    let slow = json!({ "type": "result", "set": { "code": "ANDROID_APP_NOT_READY" } });
    let ended = "refused, DEVICE_UNAVAILABLE, ANDROID_APP_NOT_READY, requested";
    let advice = "if the app is still starting, wait until its first screen is up";
    check(&(Android, BACK, forged(held.clone(), slow.clone()), ended, advice));
    let absent = json!({ "first": "absent" });
    check(&(Ios, BACK, forged(absent, slow), REJECTED, MATCH_CORE));
    // An app that never came back from its reload is no other tool's doing, so it gets advice of its own.
    let unready = json!({ "type": "result", "set": { "code": "CDP_NOT_CONNECTED" } });
    let ended = "refused, CORE_REFUSED, CDP_NOT_CONNECTED, requested";
    let advice = "check that it loads its bundle from Metro";
    check(&(Android, BACK, forged(held, unready), ended, advice));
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

// Source: AI-799. A project's private list works in a mocked strict run as in any other: a listed text that
// was on screen keeps the clip back, only a whole account of the list clears it, and no file of the run
// holds the text.
#[test]
fn a_mocked_strict_run_keeps_the_clip_back_for_a_listed_text() {
    let shown = |listed: &str, change: Value| {
        json!({ "video": "strict", "listed": listed, "change": change,
            "screens": [{ "home": "Home" }, { "open": "Open", "greeting": "Welcome, Robin" }] })
    };
    let robin = || shown("Robin", Value::Null);
    let seen = json!({ "texts": 1, "seen": { "source": "listed-text", "line": 1 } });
    let held = json!({ "line": 1, "reason": "listed-private", "source": "listed-text" });
    let uncounted = json!({ "type": "result", "set": { "listed": null } });
    const PASSED: &str = "pass, confirmed, plan 1 pass, plan 2 pass";
    const LOST: &str = "refused, MOCK_SCENARIO_LOST, lost, line 2, plan 1 pass, plan 2 fail";
    const FAILED: &str = "fail, PLAN_STEP_FAILED, confirmed, line 2, plan 1 pass, plan 2 fail";
    const MISSING: &str = "1. Tap \"Home\"\n2. Tap \"Missing\"";
    use Platform::{Android, Ios};
    #[rustfmt::skip]
    let cases = [
        (Ios, BOTH, robin(), PASSED, "withheld-privacy", &seen, &held),
        (Android, BOTH, robin(), PASSED, "withheld-privacy", &seen, &held),
        // The screen's labels are part of this failure's text.
        (Ios, MISSING, robin(), FAILED, "withheld-privacy", &seen, &held),
        // A lost scenario keeps what the walk saw before it.
        (Ios, BOTH, shown("Robin", changed("read", 3, "reloaded")), LOST, "withheld-privacy", &seen, &held),
        // A walk cut short by an unexpected error says nothing of its reads, so its clip has no verdict to clear it.
        (Ios, BOTH, shown("Robin", changed("read", 3, "thrown")), "fail, PLAN_STEP_FAILED, confirmed, line 2, plan 1 pass", "none",
            &Value::Null, &Value::Null),
        (Ios, BOTH, shown("Sparrow", Value::Null), PASSED, "eligible", &json!({ "texts": 1 }), &Value::Null),
        // A core that does not say it applied the list proves nothing about the clip.
        (Ios, BOTH, forged(shown("Sparrow", Value::Null), uncounted), PASSED, "unknown", &Value::Null, &Value::Null),
    ];
    common::each(
        &cases,
        |(platform, plan, script, ended, publication, listed, cause)| {
            let run = mocked(*platform, plan, &Walk::Played(script.clone()));
            let case = format!("{platform:?} {plan:?} {script}: {}", run.receipt["failure"]);
            assert_eq!(run.ended(), *ended, "{case}");
            let told = run.ledger["videoPublication"].as_str();
            assert_eq!(told.unwrap_or("none"), *publication, "{case}");
            assert_eq!(run.ledger["listed"], **listed, "{case}");
            assert_eq!(run.ledger["mediaWithheld"]["video"], **cause, "{case}");
            if script["listed"] == "Robin" {
                assert_eq!(run.surfaces("Robin"), "", "{case}");
            }
        },
    );
}

// Every way a mocked run ends, for each kind of input, under one video setting: what it leaves behind is
// exactly this. `media` is what the README's media rules ("Video publication", "Runtime inputs") come to
// for a whole walk without an input, with a test-pii one and with a secret one.
fn leaves(video: Option<&str>, policy: &str, media: [&str; 3]) {
    const LAUNCHED: &str =
        "com.rndevagent.testapp.json events.jsonl metro-listen-pin.cjs receipt report.md \
        run.json runtime-version-pin.cjs status";
    const WALKED: &str =
        "com.rndevagent.testapp.json core-diagnostics.jsonl core.lines core.log events.jsonl \
        ledger.json metro-listen-pin.cjs receipt report.md run.json runtime-version-pin.cjs status";
    const ADMITTED: &str = "overlay-settled marker-confirmed admitted";
    const SAVED: &str = "Saved order 12";
    let played = |key: &str, value: Value| {
        let email = json!({ "type": "TextField", "label": "Email" });
        let mut script = json!({ "first": "match", "screens": [{ "email": email, "hint": "Hint" },
            { "email": email, "save": "Save" }, { "saved": SAVED }] });
        script[key] = value;
        Walk::Played(script)
    };
    let whole = || played("change", Value::Null);
    let torn = |how: &str| played("forge", json!([{ "type": "result", "garble": how }]));
    let mut launch = CmdOutput::failed(1, "app-only-text");
    launch.stdout = "app-only-text".into();
    // The app, what line 3 looks for, how the run ends, its advice, the phases the core reported, and the
    // media of a run whose walk did not end whole.
    let endings = [
        (
            whole(),
            SAVED,
            "pass, confirmed, plan 1 pass, plan 2 pass, plan 3 pass",
            "",
            ADMITTED,
            None,
        ),
        (
            whole(),
            "Order lost",
            "fail, PLAN_STEP_FAILED, confirmed, line 3, plan 1 pass, plan 2 pass, plan 3 fail",
            "fix the app or the plan",
            ADMITTED,
            None,
        ),
        (
            played("change", changed("send", 2, "reloaded")),
            SAVED,
            "refused, MOCK_SCENARIO_LOST, lost, line 2, sent, plan 1 pass, plan 2 fail",
            INSPECT,
            ADMITTED,
            None,
        ),
        (
            played("first", "getter".into()),
            SAVED,
            "refused, MOCK_SCENARIO_UNCONFIRMED, requested, invalid, attempts=1",
            ENABLE_HOOK,
            "overlay-settled",
            Some("unknown"),
        ),
        (
            torn("json"),
            SAVED,
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass, plan 3 pass",
            INSPECT,
            ADMITTED,
            Some(""),
        ),
        (
            torn("end"),
            SAVED,
            "refused, MOCK_PROTOCOL_UNAVAILABLE, confirmed, plan 1 pass, plan 2 pass, plan 3 pass",
            INSPECT,
            ADMITTED,
            Some(""),
        ),
        (
            Walk::Unlaunched(launch),
            SAVED,
            "failed, BUILD_FAILED, requested",
            "qaren cleanup ",
            "",
            Some(""),
        ),
    ];
    let cells: Vec<usize> = (0..endings.len() * 3).collect();
    common::each(&cells, |cell| {
        let (walk, looked_for, ended, advice, phases, cut) = &endings[cell / 3];
        let first = [
            "Tap \"Hint\"",
            "Fill \"Email\" with input EMAIL (test-pii)",
            "Fill \"Email\" with input EMAIL",
        ][cell % 3];
        let plan = format!("1. {first}\n2. Tap \"Save\"\n✓ \"{looked_for}\"");
        let seen = mocked_under(video, Platform::Ios, &plan, walk);
        let case = format!("{video:?} {first}: {ended}");
        assert_eq!(seen.ended(), *ended, "{case}");
        assert!(seen.advice().contains(advice), "{case}");
        let walked = !phases.is_empty();
        assert_eq!(
            seen.surfaces(""),
            if walked { WALKED } else { LAUNCHED },
            "{case}"
        );
        let reported = seen
            .diagnostics
            .iter()
            .filter_map(|fact| fact["phase"].as_str());
        assert_eq!(reported.collect::<Vec<_>>().join(" "), *phases, "{case}");
        if walked {
            let media = cut.unwrap_or(media[cell % 3]);
            let media: Vec<&str> = [policy, media].into_iter().filter(|kept| !kept.is_empty()).collect();
            assert_eq!(seen.media(), media.join(", "), "{case}");
            // These runs record nothing, so whatever was withheld, the report names no withheld video.
            assert_eq!(seen.surfaces(&format!("- Video {NOT_RECORDED}\n")), "report.md", "{case}");
        }
        if *looked_for != SAVED {
            // The label the app showed instead stays readable, unless a secret input hides the screen.
            let shown = ["ledger.json receipt report.md run.json", ""][cell % 3 / 2];
            assert_eq!(seen.surfaces(SAVED), shown, "{case}");
        }
    });
}

#[test]
fn a_mocked_run_leaves_only_this_without_a_video_setting() {
    leaves(
        None,
        "default-non-strict",
        [
            "eligible, eligible",
            "withheld-fill, eligible",
            "withheld-fill, withheld-secret, screenshots, video",
        ],
    );
}

#[test]
fn a_mocked_run_leaves_only_this_when_non_strict() {
    leaves(
        Some("non-strict"),
        "non-strict",
        [
            "eligible, eligible",
            "withheld-fill, eligible",
            "withheld-fill, withheld-secret, screenshots, video",
        ],
    );
}

#[test]
fn a_mocked_run_leaves_only_this_when_strict() {
    leaves(
        Some("strict"),
        "strict",
        [
            "eligible, eligible",
            "withheld-fill, eligible, screenshots",
            "withheld-fill, withheld-secret, screenshots",
        ],
    );
}
