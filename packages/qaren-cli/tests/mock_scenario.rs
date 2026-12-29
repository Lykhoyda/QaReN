//! What `qaren check --mock-scenario` settles before it touches a device, through the installed command
//! and the built core. The intent is the approved design of named mock runs: a request the mock cannot
//! honor ends early under its own code and mark, and a preflight reply counts only as a whole, when it
//! is one the core could have sent.
mod common;

use qaren::mock_scenario::{MockScenarioName, MockSummary};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

const CHECK: [&str; 4] = ["check", "--plan-file", "plan.md", "--json"];
const MOCKED: [&str; 2] = ["--mock-scenario", "comments-roundtrip"];
const LABEL: &str = "MOCKED · comments-roundtrip · requested (not a real-server check)";
// The only value any check here is given.
const SECRET: &str = "pw-synthetic-7741";

const PROTOCOL: &str = "MOCK_PROTOCOL_UNAVAILABLE";
const CONFLICT: &str = "MOCK_REQUEST_FAULT_CONFLICT";
const UNSUPPORTED: &str = "MOCK_SCENARIO_UNSUPPORTED";
const ANDROID: [&str; 2] = ["--platform", "android"];
// Where a check with nothing to refuse ends: once it asks the stand-in tools for a device or, for iOS off a Mac, before.
const ANDROID_LANE: &str = "PREREQ_MISSING";
#[rustfmt::skip]
const IOS_LANE: [&str; 2] = if cfg!(target_os = "macos") { ["DEVICE_UNAVAILABLE", "boot the simulator"] } else { ["PLATFORM_UNSUPPORTED", "run iOS checks on a Mac"] };

const LITERAL: &str = r#"Tap "Save""#;
const DOUBLE: &str = r#"Double tap "Save""#;
// Its target is the model's to find on screen; the verb of the next one is the model's to read too.
const PHRASE: &str = "Tap the save button";
const LOOSE: &str = "Submit the save form\n2. Tap \"Save\"";

// A plan that holds U+FFFD itself.
const UNREADABLE: &str = "Tap \"Save\u{fffd}\"";
const MISTIMED: &str = r#"misread('Fail the next request to "/x" with status 500 after a while');"#;
// Advice for a mistimed request fault with one word changed.
const SOONER: &str = "v.refused[0].nextAction = v.refused[0].nextAction.replace('10', '9');";
const SOONER_THERE: &str = r#"misread('Fail the next request to "/x" with status 500 after a while'); v.refused[0].nextAction = v.refused[0].nextAction.replace('10', '9');"#;

// The core's reply on its way to the CLI: `v` and `status` are the real core's, and an edit changes them.
const RELAY: &str = r#"
const fs = require('node:fs');
const raw = fs.readFileSync(0, 'utf8');
const request = JSON.parse(raw);
// How many times this check has asked for this phase, this time included.
const asked = __dirname + '/' + request.phase;
fs.appendFileSync(asked, '.');
const nth = fs.statSync(asked).size;
const ask = (changes) => {
  const run = require('node:child_process').spawnSync(process.execPath, [CORE, ...process.argv.slice(2)], {
    input: JSON.stringify({ ...request, ...changes }) + '\n', encoding: 'utf8',
  });
  return { v: JSON.parse(run.stdout), status: run.status };
};
let { v, status } = ask({});
let bytes = null;
const ready = { scope: 'preflight', questionIds: ['preflight'], inputTokens: 7, ms: 12, outcome: 'ok' };
// Two calls whose median the core rounds up.
const parsed = { ...ready, scope: 'parse', questionIds: ['verb_6'], ms: 11 };
const unread = { ...parsed, outcome: 'timeout', ms: 12 };
const busy = { ...ready, outcome: 'http', status: 503 };
const counted = (...calls) => {
  v.jev = { calls: calls.length, medianMs: 12, inputTokens: 7 * calls.length, callDetails: calls };
};
// What the core answers once the model has read the loose line.
const judged = (...calls) => {
  ({ v, status } = ask({ plan: request.plan.replace('Submit the save form', 'Tap "Save"') }));
  Object.assign(v.prepared.blocks[0].items[0], {
    raw: 'Submit the save form', source: 'jev', target: { phrase: 'the save form' },
  });
  v.prepared.hash = require('node:crypto').createHash('sha256').update(request.plan).digest('hex');
  v.jevRequired = true;
  counted(...calls);
};
const misread = (fault = 'Fail the next request to "/x" with status 100') => {
  ({ v, status } = ask({ plan: request.plan.replace(/Tap "Save.*"/, fault) }));
};
// One byte of this text is not UTF-8; the rest of the reply stays as it is.
const torn = (text) => {
  bytes = Buffer.from(JSON.stringify(v) + '\n');
  bytes[bytes.indexOf(text)] = 0xff;
};
const item = () => v.prepared.blocks[0].items[0];
if (request.phase === PHASE) { EDIT }
process.stdout.write(bytes ?? JSON.stringify(v) + '\n');
process.exitCode = status;
"#;

fn write(path: &Path, text: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

// An app folder with a saved login, whose device tools only note that they were asked.
fn app(step: &str, phase: &str, edit: &str) -> common::TempRepo {
    let dir = common::temp_dir("mock-cli");
    let core = concat!(env!("CARGO_MANIFEST_DIR"), "/../qaren-core/dist/qa/walk.js");
    let relay = RELAY.replace("CORE", &format!("{core:?}"));
    let relay = relay.replace("PHASE", &format!("{phase:?}"));
    write(&dir.join("core/qa/walk.js"), &relay.replace("EDIT", edit));
    let plan = format!("# T\n\n## QA\n\n### Step\n1. {step}\n");
    write(&dir.join("plan.md"), &plan);
    let config = "appId: com.rndevagent.testapp\ndevClientScheme: testapp\nvideo: strict\nloginBlock: login\nloginMarker: { id: login }\n";
    write(&dir.join(".qaren/config.yaml"), config);
    write(&dir.join(".qaren/actions/login.yaml"), common::MOCK_LOGIN);
    let asked = dir.join("asked").display().to_string();
    let tool = format!("#!/bin/sh\necho >> '{asked}'\necho '{{\"devices\":{{}}}}'\n");
    write(&dir.join("tools/xcrun"), &tool);
    write(&dir.join("tools/platform-tools/adb"), &tool);
    host_tools(&dir.join("tools"));
    dir
}

// The installed command in this app, whose tools are all the programs it can find.
fn command(app: &Path, home: &Path) -> Command {
    let dir = if app.ends_with("app") {
        app.parent().unwrap()
    } else {
        app
    };
    let tools = dir.join("tools");
    let mut command = Command::new(env!("CARGO_BIN_EXE_qaren"));
    command.current_dir(app).env_clear();
    command.env("PATH", &tools).env("ANDROID_HOME", tools);
    command.env("ANDROID_ADB_SERVER_PORT", adb_server());
    command
        .env("HOME", dir.join("home"))
        .env("QAREN_HOME", home);
    command.env("QAREN_LOCK_ROOT", dir.join("locks"));
    command.env("QAREN_RUNTIME", dir.join("core"));
    command.env("TMPDIR", std::env::temp_dir());
    command.env("QAREN_INPUT_EMAIL", SECRET);
    command
}

// Its exit code, stdout and stderr.
fn qaren(app: &Path, home: &Path, args: &[&str]) -> (Option<i32>, String, String) {
    let out = command(app, home).args(args).output().unwrap();
    let text = |bytes| String::from_utf8(bytes).unwrap();
    (out.status.code(), text(out.stdout), text(out.stderr))
}

// Ends one mocked check early and returns its receipt, held to what every such end owes.
fn ended(dir: &Path, args: &[&str], code: &str, case: &str) -> Value {
    let args = [&CHECK[..], &MOCKED, args].concat();
    let (exit, stdout, stderr) = qaren(dir, &dir.join("home"), &args);
    let receipt: Value = serde_json::from_str(&stdout).expect(&stderr);
    let case = format!("{args:?} {case}: {}", receipt["failure"]);
    assert_eq!(receipt["failure"]["code"], code, "{case}");
    let lane = ["DEVICE_UNAVAILABLE", ANDROID_LANE].contains(&code);
    assert_eq!(dir.join("asked").exists(), lane, "{case}");
    assert_eq!(exit == Some(4), code != ANDROID_LANE, "{case}");
    assert_marked(&receipt, &stderr);
    assert_eq!(receipt["run_id"], "none", "{case}");
    let kept = ["home/runs", "locks"].map(|name| dir.join(name).exists());
    assert_eq!(kept, [false, false], "{case}");
    assert!(!(stdout + &stderr).contains("FORGED"), "{case}");
    receipt
}

fn assert_marked(receipt: &Value, stderr: &str) {
    let mark = json!({ "mocked": true, "scenario": MOCKED[1], "confirmation": "requested" });
    assert_eq!(receipt["mock"], mark);
    assert!(stderr.contains(LABEL), "{stderr}");
}

#[test]
fn a_malformed_mock_request_is_a_usage_error_that_repeats_nothing() {
    let dir = app(LITERAL, "", "");
    let long = format!("a{}", "b".repeat(63));
    #[rustfmt::skip]
    let named = ["Comments", " comments", "comments_roundtrip", "1comments", "café", "secret-sentinel;id", &long];
    let mut cases: Vec<Vec<&str>> = named.map(|name| vec![MOCKED[0], name]).into();
    cases.push(vec!["--mock-scenario=secret-sentinel"]);
    cases.push(vec![MOCKED[0], "first-name", MOCKED[0], "second-name"]);
    cases.push(vec![MOCKED[0]]);
    for args in cases {
        let args = [&CHECK[..], &args[..]].concat();
        let (exit, stdout, stderr) = qaren(&dir, &dir.join("home"), &args);
        assert_eq!((exit, stdout.as_str()), (Some(2), ""), "{args:?}");
        assert!(stderr.starts_with("--mock-scenario "), "{args:?}: {stderr}");
        let mut words = args[4..].iter().flat_map(|arg| arg.split('='));
        assert!(
            words.all(|word| word == MOCKED[0] || !stderr.contains(word)),
            "{args:?}"
        );
    }
    let pr = ["pr", "123", "--plan-file", "plan.md", MOCKED[0], MOCKED[1]];
    assert_eq!(qaren(&dir, &dir.join("home"), &pr).0, Some(2));
}

#[test]
fn a_mocked_check_the_app_could_not_honor_asks_for_no_device() {
    #[rustfmt::skip]
    let cases: [(&[&str], &str, &str); 8] = [
        (&[], LITERAL, IOS_LANE[0]),
        (&ANDROID, LITERAL, ANDROID_LANE),
        (&[], PHRASE, "JEV_UNREACHABLE"),
        (&ANDROID, PHRASE, "JEV_UNREACHABLE"),
        (&["--installed-app"], LITERAL, UNSUPPORTED),
        (&["--continue-from", "check-20261215T000000Z"], LITERAL, UNSUPPORTED),
        (&["--device", "00008110-001234567890ABCD"], LITERAL, UNSUPPORTED),
        (&["--platform", "android", "--device", "R58M12345AB"], LITERAL, UNSUPPORTED),
    ];
    common::each(&cases, |(args, step, code)| {
        ended(&app(step, "", ""), args, code, step);
    });
    // A gesture the platform does not have ends the check with that platform's own advice.
    let gestures = [
        (
            "android",
            DOUBLE,
            "CORE_REFUSED",
            "Double tap runs on iOS only",
        ),
        ("ios", DOUBLE, IOS_LANE[0], IOS_LANE[1]),
        ("ios", "Hide the keyboard", "CORE_REFUSED", "Android only"),
    ];
    common::each(&gestures, |(platform, step, code, next)| {
        let receipt = ended(&app(step, "", ""), &["--platform", platform], code, step);
        let advice = receipt["failure"]["next_action"].as_str().unwrap();
        assert!(advice.contains(next), "{platform} {step}: {advice}");
    });
    let faults = [
        r#"Fail the next request to "/api/feed" with status 500"#,
        r#"Fail the next 3 requests to "/api/feed" with a network error"#,
        r#"Fail every request to "/api/feed" with status 503"#,
        r#"Delay the next request to "/api/feed" by 3 seconds"#,
        r#"Delay every POST request to "/api/feed" by 200 ms"#,
        r#"Fail the next PATCH request to "/api/feed" with status 500 after 10 seconds"#,
        r#"Fail every GET request to "/api/feed" with a network error after 250 ms"#,
    ];
    common::each(&faults, |fault| {
        // The conflict comes before the missing input and the missing model key are looked for.
        let step = format!("Fill \"note\" with input NOTE\n2. {PHRASE}\n### Cleanup\n1. {fault}");
        for platform in [&[][..], &ANDROID] {
            let receipt = ended(&app(&step, "", ""), platform, CONFLICT, fault);
            let next = receipt["failure"]["next_action"].as_str().unwrap();
            assert!(
                next.starts_with("Remove request fault lines from this mocked plan"),
                "{next}"
            );
        }
    });
    // A plan that restarts the app would leave the one process that holds the scenario.
    let step = "Fill \"note\" with input NOTE\n2. Tap \"Restart\"\n3. Wait for the app to restart";
    let restarts = [
        (&ANDROID[..], "run the plan without --mock-scenario"),
        (&[][..], "run the plan on Android"),
    ];
    common::each(&restarts, |(args, next)| {
        let receipt = ended(&app(step, "", ""), args, "PLAN_UNPARSEABLE", step);
        let advice = receipt["failure"]["next_action"].as_str().unwrap();
        assert!(
            advice.contains("at line 8") && advice.contains(next),
            "{advice}"
        );
    });
    // A check that cannot even find its own folders still says it was mocked.
    let args = [&CHECK[..], &MOCKED].concat();
    let (exit, stdout, stderr) = qaren(&app(LITERAL, "", ""), Path::new("relative"), &args);
    assert_ne!(exit, Some(0));
    assert_marked(&serde_json::from_str(&stdout).unwrap(), &stderr);
}

#[test]
fn a_preflight_reply_counts_only_when_the_core_could_have_sent_it() {
    const INPUTS: &str = "input-inventory";
    const PLAN: &str = "plan-preflight";
    // A reply the core could have sent keeps its own ending, and its verified calls.
    #[rustfmt::skip]
    let sound = [
        (PHRASE, "counted(busy, busy, { ...busy, status: 401 });", "JEV_UNREACHABLE", "asked 3 for 21 in 12: preflight preflight preflight", "set a valid TYPESAFE_API_KEY"),
        (LOOSE, "counted(ready, unread, unread);", "JEV_UNREACHABLE", "asked 3 for 21 in 12: preflight verb_6 verb_6", "set a valid TYPESAFE_API_KEY"),
        (LOOSE, "judged(ready, parsed);", ANDROID_LANE, "asked 2 for 14 in 12: preflight verb_6", "check the platform-tools under ANDROID_HOME"),
        (LITERAL, "misread();", "PLAN_UNPARSEABLE", "", "use an HTTP error status from 400 to 599"),
        (LITERAL, MISTIMED, "PLAN_UNPARSEABLE", "", "end a Fail line with after 10 seconds to hold the request before it fails"),
        (LITERAL, "misread('Fail the next request to \"/x\" with status 500 after 61 seconds');", "PLAN_UNPARSEABLE", "", "use a delay from 1 ms to 60 seconds"),
        // Text the app or the plan really holds, though it is what an unreadable byte turns into.
        (UNREADABLE, "", ANDROID_LANE, "", "check the platform-tools under ANDROID_HOME"),
        // The largest token count the core can send exactly, and the one null it may write out.
        (PHRASE, "counted({ ...busy, inputTokens: 2 ** 53 - 8 }, busy); v.jev.inputTokens = 2 ** 53 - 1;", "JEV_UNREACHABLE", "asked 2 for 9007199254740991 in 12: preflight preflight", "set a valid TYPESAFE_API_KEY"),
        (PHRASE, "counted({ ...busy, inputTokens: null, diagnostic: null }); v.jev.inputTokens = 0;", "JEV_UNREACHABLE", "asked 1 for 0 in 12: preflight", "set a valid TYPESAFE_API_KEY"),
    ];
    common::each(&sound, |(step, edit, code, asked, next)| {
        let receipt = ended(&app(step, PLAN, edit), &ANDROID, code, edit);
        let told = common::asked(&receipt["preflight_jev"]);
        assert_eq!(told.unwrap_or_default(), *asked, "{edit}");
        let advice = receipt["failure"]["next_action"].as_str().unwrap();
        assert!(advice.contains(next), "{edit}: {advice}");
    });
    // One change each, by what the reply then is.
    #[rustfmt::skip]
    let torn: &[(&str, &str, &[&str])] = &[
        // Not one whole line that agrees with its exit.
        (PLAN, LITERAL, &[
            "bytes = JSON.stringify(v);", "bytes = JSON.stringify(v) + '\\n{}\\n';",
            "bytes = JSON.stringify(v).slice(0, -1) + '\\n';", "status = 4;",
            "bytes = '{\"ok\":true,' + JSON.stringify(v).slice(1) + '\\n';",
            "torn('Tap');",
            "v.ok = false; v.code = 'FORGED'; status = 4;", "item().raw = 'x'.repeat(4 * 1024 * 1024);",
        ]),
        (PLAN, UNREADABLE, &["torn('Tap');"]),
        (INPUTS, UNREADABLE, &["torn('Email');"]),
        // Refused for what it is before the check looks for an input nobody supplied, or for the model.
        (INPUTS, "Fill \"note\" with input NOTE", &["v.pendingLines = [99];", "v.pendingLines = [6, 6];", "v.pendingLines = [7, 6];"]),
        (INPUTS, PHRASE, &["v.pendingLines = [-1];", "v.pendingLines = [6.5];", "v.pendingLines = ['6'];", "delete v.pendingLines;"]),
        // Not the saved login's steps.
        (INPUTS, LITERAL, &[
            "v.loginSteps[0] = 'check';", "v.loginSteps[0] = 'keyboard-enter';", "v.loginSteps = [];", "v.loginSteps = null;",
            "delete v.loginSteps;",
        ]),
        // Not this protocol, not this phase, or a field no core sends.
        (INPUTS, LITERAL, &[
            "delete v.mockProtocol;", "v.mockProtocol = 2;", "v.prepared = {};",
            "v.pendingLines = null;", "v.pendingLines = [0];", "v.pendingLines = [6];",
            "v.requiredInputs = ['B', 'A'];", "v.loginSnapshot.slug = 'FORGED';", "v.loginSnapshot.other = 1;", "delete v.loginSnapshot;",
        ]),
        (PLAN, LITERAL, &["v.other = 'FORGED';", "v.requiredInputs = ['OTHER'];", "delete v.jev;", "counted(ready);"]),
        // Not advice the core gives, or for a line the plan lacks.
        (INPUTS, "Tap", &["v.refused[0].nextAction = 'FORGED';"]),
        (INPUTS, "Fail the next request to \"/x\" with status 500 after a while", &[SOONER]),
        (PLAN, LITERAL, &[SOONER_THERE]),
        (PLAN, LITERAL, &[
            "misread(); v.refused[0].reason = 'FORGED';", "misread(); v.refused[0].line = 0;",
            "misread(); v.refused[0].line = 99;", "misread(); v.ok = true;",
            "misread(); v.refused[0].nextAction = v.refused[1].nextAction;",
            // Not a prepared form of this plan.
            "v.prepared.hash = v.prepared.blocks[0].planHash;", "v.prepared.other = 1;",
            "v.prepared.blocks = [];", "v.prepared.blocks[0].items = [];", "v.prepared.blocks[0].title = null;",
            "v.prepared.blocks[0].slug = 1;", "v.prepared.blocks[0].other = 1;", "item().raw = 1;",
            "item().other = 1;", "item().line = 0;", "item().line = 99;", "item().line = '6';",
            "item().source = 'jev';", "item().kind = 'request-fault';", "item().double = 'yes';",
            "item().target.other = 'FORGED';",
        ]),
        // Not calls the core could have made, or not counted as it counts them.
        (PLAN, LOOSE, &[
            "judged(ready, parsed); item().source = 'grammar';", "judged(ready, parsed); v.jevRequired = false;",
            "judged(ready);", "judged(parsed, ready);", "judged(ready, ready, parsed);", "judged(ready, unread);",
            "judged(ready, { ...parsed, questionIds: ['verb_7'] });", "judged(ready, { ...parsed, scope: 'walk' });",
            "judged({ ...ready, outcome: 'timeout' }, parsed);", "judged(ready, parsed); v.prepared.blocks[0].items.reverse();",
        ]),
        (PLAN, PHRASE, &[
            "counted(busy, busy, busy, busy);", "counted(ready, parsed);", "counted(busy); v.message = null;",
            "counted({ ...busy, status: 99 });", "counted({ ...busy, status: 600 });",
            "counted({ ...busy, scope: 'FORGED' });", "counted({ ...busy, questionIds: ['FORGED'] });",
            "counted({ ...busy, other: 'FORGED' });", "counted({ ...busy, outcome: 'FORGED' });",
            "counted(busy); delete v.jev.callDetails[0].inputTokens; v.jev.inputTokens = 0;",
            "counted(busy); v.jev.callDetails[0].ms = v.jev.medianMs = 2 ** 53;",
            "counted(busy); v.jev.callDetails[0].inputTokens = v.jev.inputTokens = 2 ** 53;",
            "counted({ ...busy, inputTokens: 2 ** 53 - 7 }, busy); v.jev.inputTokens = 2 ** 53;",
            "counted({ ...busy, status: null });",
            "counted(busy); v.jev.calls = 2;", "counted(busy); v.jev.medianMs = 13;", "counted(busy); v.jev.inputTokens = 8;",
        ]),
    ];
    let edits = |(phase, step, edits): &(&'static str, &'static str, &'static [&'static str])| {
        let (phase, step) = (*phase, *step);
        edits.iter().map(move |edit| (phase, step, *edit))
    };
    // Not what it said of the same files the first time, so only the calls counted since then stand.
    let reread = [
        (INPUTS, LITERAL, "if (nth === 2) v.loginSteps.reverse();"),
        (
            INPUTS,
            LITERAL,
            "if (nth === 2) v.loginSteps[0] = 'check-phrase';",
        ),
        (INPUTS, LITERAL, "if (nth === 2) v.pendingLines = [6];"),
    ];
    let torn: Vec<_> = torn.iter().flat_map(edits).chain(reread).collect();
    common::each(&torn, |(phase, step, edit)| {
        let receipt = ended(&app(step, phase, edit), &[], PROTOCOL, edit);
        let counted = if edit.contains("nth") {
            json!(0)
        } else {
            Value::Null
        };
        assert_eq!(receipt["preflight_jev"]["calls"], counted, "{edit}");
        let next = receipt["failure"]["next_action"].as_str().unwrap();
        assert!(
            next.starts_with("Rebuild or reinstall a matching QaReN CLI"),
            "{edit}: {next}"
        );
    });
    // A saved login that really changed during the check is the reader's to settle, not the core's fault.
    let changed = "if (nth === 2) { v.loginSnapshot.content = null; delete v.loginSteps; }";
    let receipt = ended(&app(LITERAL, INPUTS, changed), &[], "CORE_REFUSED", changed);
    let next = receipt["failure"]["next_action"].as_str().unwrap();
    assert!(next.contains("an unchanged owned plan and login"), "{next}");
}

// Source: AI-799 and the approved design of named mock runs. A mocked check with a private list goes on only
// with a core that confirms the whole list, before any plan line can reach the model.
#[test]
fn a_mocked_check_with_a_private_list_needs_a_core_that_knows_the_list() {
    let list = "privateOnScreen:\n  texts: [Robin, Sparrow]\n";
    let cases = [
        (list, "", ANDROID_LANE),
        (list, "delete v.privateOnScreen;", PROTOCOL),
        (list, "v.privateOnScreen = 1;", PROTOCOL),
        ("", "v.privateOnScreen = 2;", PROTOCOL),
    ];
    common::each(&cases, |(list, edit, code)| {
        let dir = app(LITERAL, "input-inventory", edit);
        let config = dir.join(".qaren/config.yaml");
        let settings = std::fs::read_to_string(&config).unwrap();
        std::fs::write(&config, settings + list).unwrap();
        let receipt = ended(&dir, &ANDROID, code, edit);
        assert!(!receipt.to_string().contains("Robin"), "{edit}");
    });
}

// The kept record of an earlier mocked check in this app, already cleaned up.
fn mocked_before(dir: &Path) -> std::path::PathBuf {
    let yaml = "schema: qaren/1\nname: mocked\nplatform: ios\ncandidate:\n  project_root: .\n  app_id: com.rndevagent.testapp\n  revision: HEAD\nbuild:\n  owner: qaren\nios:\n  device_type: iPhone\n  runtime: iOS\n";
    let cleaned = qaren::runrecord::Phase::Cleaned;
    let mut record = common::base_record(dir, yaml, "check-mocked", cleaned);
    let name = MockScenarioName::parse(MOCKED[1]);
    record.mock = name.ok().map(MockSummary::requested);
    let runs = dir.join("home/runs");
    record.save(&runs).unwrap();
    runs.join("check-mocked/run.json")
}

#[test]
fn a_mocked_run_is_never_continued() {
    for video in ["", "video: strict\n"] {
        let dir = app(LITERAL, "", "");
        let config = dir.join(".qaren/config.yaml");
        let strict = std::fs::read_to_string(&config).unwrap();
        write(&config, &strict.replace("video: strict\n", video));
        mocked_before(&dir);
        for more in [&[][..], &["--relaunch-if-unproven"]] {
            let args = [&CHECK[..], &["--continue-from", "check-mocked"], more].concat();
            let (exit, stdout, _) = qaren(&dir, &dir.join("home"), &args);
            let receipt: Value = serde_json::from_str(&stdout).unwrap();
            assert_eq!(exit, Some(4), "{receipt}");
            assert_eq!(receipt["failure"]["code"], UNSUPPORTED, "{receipt}");
            assert!(
                receipt.get("mock").is_none() && !dir.join("asked").exists(),
                "{receipt}"
            );
        }
    }
}

#[test]
fn a_receipt_never_loses_its_mark_and_a_record_whose_mark_is_unreadable_gives_no_verdict() {
    use std::os::unix::ffi::OsStringExt;
    let name = MockScenarioName::parse(MOCKED[1]);
    let pass = qaren::receipt::ReceiptResult::Pass;
    let receipt = qaren::receipt::Receipt::new(
        "check",
        "check-mocked",
        pass,
        "cleaned",
        "2026-12-15T00:00:00Z".into(),
    );
    let mut receipt = receipt.with_mock(name.ok().map(MockSummary::requested));
    // A path JSON cannot hold, so the receipt itself cannot be written out.
    let path = std::ffi::OsString::from_vec(vec![0xff]);
    receipt.artifacts.insert("report".into(), path.into());
    let written: Value = serde_json::from_str(&receipt.to_json()).unwrap();
    assert_eq!(written["result"], "unknown");
    let mark = json!({ "mocked": true, "scenario": MOCKED[1], "confirmation": "requested" });
    assert_eq!(written["mock"], mark);

    let dir = app(LITERAL, "", "");
    let record = mocked_before(&dir);
    let kept = std::fs::read_to_string(&record).unwrap();
    let kept: Value = serde_json::from_str(&kept).unwrap();
    let status = |mark: &Value| {
        let mut kept = kept.clone();
        kept["mock"] = mark.clone();
        std::fs::write(&record, kept.to_string()).unwrap();
        qaren(&dir, &dir.join("home"), &["status", "check-mocked"])
    };
    let (_, stdout, stderr) = status(&mark);
    assert!(stderr.contains(&format!("cleaned · {LABEL}")), "{stderr}");
    assert!(stdout.contains("\"cleaned\""));
    for (key, value) in [
        ("scenario", json!("Comments")),
        ("confirmation", json!("sure")),
        ("mocked", json!("yes")),
        ("mocked", Value::Null),
    ] {
        let mut mark = mark.clone();
        mark[key] = value;
        let (exit, stdout, stderr) = status(&mark);
        let known: Value = serde_json::from_str(&stdout).unwrap();
        assert_eq!(known["result"], "unknown", "{mark}: {stderr}");
        assert_ne!(exit, Some(0), "{mark}");
        assert!(!(stdout + &stderr).contains("cleaned"), "{mark}: {stderr}");
    }
}

// Every tool a whole Android check runs that is not the host's own. Each answers under its own name; a
// request it does not know is written down and fails. Metro prints what the app logs.
const TOOL: &str = r#"#!/bin/sh
cd 'HERE'
said() { /bin/cat "FIXTURES/$1"; }
case "${0##*/} $*" in
"aapt2 dump badging "*) said aapt2-badging-dev-client.txt ;;
"aapt2 dump xmltree "*) said aapt2-manifest-dev-client.txt ;;
"adb version") echo 'Android Debug Bridge version 1.0.41' ;;
"adb devices") printf 'List of devices attached\nemulator-5554\tdevice\n\n' ;;
"adb -s emulator-5554 shell getprop sys.boot_completed") echo 1 ;;
"adb -s emulator-5554 shell getprop ro.build.version.sdk") echo 37 ;;
"adb -s emulator-5554 shell getprop ro.product.cpu.abi") echo x86_64 ;;
"adb -s emulator-5554 emu avd name") printf 'Pixel_9_API_37\r\nOK\r\n' ;;
"adb -s emulator-5554 shell dumpsys power") said android-dumpsys-power.txt ;;
"adb -s emulator-5554 shell dumpsys window policy") said android-window-policy.txt ;;
"adb -s emulator-5554 shell dumpsys -t 20 activity processes "*) said android-runner-processes-stopped.txt ;;
"adb -s emulator-5554 install -r -d "*) : > installed; echo Success ;;
"adb -s emulator-5554 shell pm path com.rndevagent.testapp") [ -e installed ] && echo package:/data/app/base.apk ;;
"adb -s emulator-5554 shell pidof com.rndevagent.testapp") [ -e launched ] && echo 4242 ;;
"adb -s emulator-5554 shell cat /proc/net/tcp /proc/net/tcp6") said android-tcp-tables.txt ;;
"adb -s emulator-5554 shell am get-current-user") echo 0 ;;
"adb -s emulator-5554 shell run-as com.rndevagent.testapp "*) echo '<map><boolean name="showFab" value="false" /></map>' ;;
"adb -s emulator-5554 shell am start "*)
  echo "$*" >> launched
  [ FAULT != launch ] || { echo app-only-text; echo app-only-text >&2; exit 1; } ;;
"adb -s emulator-5554 reverse --remove "*) [ FAULT != release ] || { echo app-only-text >&2; exit 1; } ;;
"adb -s emulator-5554 reverse "* | "adb forward --list") echo ;;
"pnpm --silent exec /bin/sh -c "* | "pnpm --config.node-options="*" exec /bin/sh -c "*) shift 2; exec "$@" ;;
"pnpm install --frozen-lockfile") ;;
"pnpm config get node-options --json") echo undefined ;;
"expo start --port PORT")
  echo app-only-text
  exec node -e "require('node:http').createServer((request, reply) =>
    reply.end(request.url === '/status' ? 'packager-status:running' : '{}')).listen(PORT, '127.0.0.1')" expo start ;;
*) echo "${0##*/} $*" >> unexpected; exit 97 ;;
esac
"#;

// An app whose whole mocked check runs on the tools above and, for its screen, on this `Script` of
// qaren-core's mock-walk-fixture.ts.
fn lane(fault: &str, script: &Value, plan: &str) -> (common::TempRepo, u16) {
    let dir = common::temp_dir("mock-whole");
    let at = |path: &str| dir.join(path);
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = free.local_addr().unwrap().port();
    let tool = TOOL.replace("HERE", &dir.display().to_string());
    let tool = tool.replace(
        "FIXTURES",
        concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures"),
    );
    let tool = tool
        .replace("PORT", &port.to_string())
        .replace("FAULT", &format!("'{fault}'"));
    for name in [
        "platform-tools/adb",
        "build-tools/36.0.0/aapt2",
        "pnpm",
        "java",
    ] {
        write(&at("tools").join(name), &tool);
    }
    write(&at("app/node_modules/.bin/expo"), &tool);
    host_tools(&at("tools"));
    let fixture = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../qaren-core/test/unit/qa/mock-walk-fixture.ts"
    );
    let core = format!(
        "process.env.QAREN_MOCK_FIXTURE = {:?};\nimport({fixture:?});\n",
        script.to_string()
    );
    write(&at("core/qa/walk.js"), &core);
    let config =
        format!("appId: com.rndevagent.testapp\nmetroPort: {port}\ndevClientScheme: rndatest\n");
    for (name, text) in [
        ("plan.md", plan),
        ("package.json", "{}"),
        ("package.json.ts", ""),
        ("pnpm-lock.yaml", "lockfileVersion: 9\n"),
        ("app-debug.apk", "a development client"),
        (".qaren/config.yaml", &config),
    ] {
        write(&at("app").join(name), text);
    }
    for args in [
        &["init", "-q"][..],
        &["add", "."],
        &[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "commit",
            "-qm",
            "app",
        ],
    ] {
        assert!(Command::new("git")
            .args(args)
            .current_dir(at("app"))
            .status()
            .unwrap()
            .success());
    }
    (dir, port)
}

// The host's own tools that a check runs, by their full paths, so that nothing else on this machine is found.
fn host_tools(tools: &Path) {
    for name in ["git", "node", "ps", "lsof", "curl", "df", "sed", "cat"] {
        let mut which = Command::new("/usr/bin/which");
        if name != "node" {
            which.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        }
        let found = String::from_utf8(which.arg(name).output().unwrap().stdout).unwrap();
        write(
            &tools.join(name),
            &format!("#!/bin/sh\nexec '{}' \"$@\"\n", found.trim()),
        );
    }
}

// The port of an adb server that knows only its own version.
fn adb_server() -> String {
    use std::io::{Read, Write};
    static PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();
    let port = PORT.get_or_init(|| {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut client in server.incoming().flatten() {
                let mut request = [0; 16];
                if client.read_exact(&mut request).is_ok() && &request == b"000chost:version" {
                    let _ = client.write_all(b"OKAY00040029");
                }
            }
        });
        port
    });
    port.to_string()
}

#[test]
fn every_output_of_a_whole_mocked_check_says_so_and_holds_nothing_private() {
    const SAVED: &str = "Saved order 12";
    const INSPECT: &str = "review any available evidence without repeating the action";
    let played = |key: &str, value: Value| {
        let email = json!({ "type": "TextField", "label": "Email" });
        let mut script = json!({ "first": "absent", "reloaded": "match",
            "screens": [{ "email": email, "hint": "Hint" }, { "save": "Save" }, { "saved": SAVED }] });
        script[key] = value;
        script
    };
    let whole = || played("change", Value::Null);
    let torn = |how: &str| played("forge", json!([{ "type": "result", "garble": how }]));
    let replaced = json!({ "at": "send", "n": 2, "to": "reloaded" });
    // The tool that fails, the app, what line 3 looks for, the exit code, how the run ends and its advice.
    let cases = [
        ("", whole(), SAVED, 0, "pass  confirmed", ""),
        (
            "",
            whole(),
            "Order lost",
            1,
            "fail PLAN_STEP_FAILED confirmed",
            "read the report, fix the app or the plan",
        ),
        (
            "",
            played("change", replaced),
            SAVED,
            4,
            "refused MOCK_SCENARIO_LOST lost",
            INSPECT,
        ),
        (
            "",
            played("reloaded", "getter".into()),
            SAVED,
            4,
            "refused MOCK_SCENARIO_UNCONFIRMED requested",
            "Enable the requested development mock launch hook",
        ),
        (
            "",
            torn("json"),
            SAVED,
            4,
            "refused MOCK_PROTOCOL_UNAVAILABLE confirmed",
            INSPECT,
        ),
        (
            "",
            torn("end"),
            SAVED,
            4,
            "refused MOCK_PROTOCOL_UNAVAILABLE confirmed",
            INSPECT,
        ),
        (
            "launch",
            whole(),
            SAVED,
            1,
            "failed BUILD_FAILED requested",
            "run qaren cleanup",
        ),
        ("release", whole(), SAVED, 0, "pass  confirmed", ""),
    ];
    common::each(
        &cases,
        |(fault, script, looked_for, code, ended, advice)| {
            // An input this one declares would hide the screen it has to tell of.
            let first = if *code == 1 {
                "Tap \"Hint\""
            } else {
                "Fill \"Email\" with input EMAIL"
            };
            let plan = format!("1. {first}\n2. Tap \"Save\"\n✓ \"{looked_for}\"\n");
            let (dir, port) = lane(fault, script, &plan);
            let (app, home) = (dir.join("app"), dir.join("home"));
            let app_file = ["--platform", "android", "--app", "app-debug.apk"];
            // Whether the receipt was asked for or not, it is all that standard output holds.
            let check = &CHECK[..if fault.is_empty() { 3 } else { 4 }];
            let (exit, stdout, stderr) = qaren(&app, &home, &[check, &app_file, &MOCKED].concat());
            let case = format!("{fault} {script} {looked_for}: {ended}");
            let unexpected = std::fs::read_to_string(dir.join("unexpected"));
            assert_eq!(unexpected.unwrap_or_default(), "", "{case}");
            let receipt: Value = serde_json::from_str(&stdout).expect(&case);
            let failure = &receipt["failure"];
            let word = |value: &Value| value.as_str().unwrap_or("").to_owned();
            let mark = &receipt["mock"];
            let confirmation = word(&mark["confirmation"]);
            let result = word(&receipt["result"]);
            assert_eq!(
                format!("{result} {} {confirmation}", word(&failure["code"])),
                *ended,
                "{case}"
            );
            assert_eq!(exit, Some(*code), "{case}");
            let name = MOCKED[1];
            assert_eq!(
                *mark,
                json!({ "mocked": true, "scenario": name, "confirmation": confirmation })
            );
            let label = format!("MOCKED · {name} · {confirmation} (not a real-server check)");
            assert!(
                stderr.contains(&format!("qaren check: {result} · {label}")),
                "{case}"
            );
            assert!(word(&failure["next_action"]).starts_with(advice), "{case}");
            assert!(
                advice.is_empty() || stderr.contains(&format!(" — next: {advice}")),
                "{case}"
            );
            // What the app showed instead of the line is there to read.
            assert!(
                *looked_for == SAVED || stdout.contains(SAVED) && stderr.contains(SAVED),
                "{case}"
            );
            // The run is over, except for what could not be given back.
            let held = std::fs::read_dir(dir.join("locks")).unwrap().flatten();
            let held = held
                .filter(|entry| entry.path().join("holder.json").exists())
                .count();
            assert_eq!(held, usize::from(*fault == "release"), "{case}");
            assert!(
                std::net::TcpStream::connect(("127.0.0.1", port)).is_err(),
                "{case}: Metro runs"
            );

            let id = word(&receipt["run_id"]);
            let (_, known, status) = qaren(&app, &home, &["status", &id]);
            assert_eq!(
                serde_json::from_str::<Value>(&known).unwrap()["mock"],
                *mark,
                "{case}"
            );
            assert!(status.contains(&label), "{case}");
            let (_, watched, _) = qaren(&app, &home, &["watch", &id, "--json"]);
            assert_eq!(
                serde_json::from_str::<Value>(&watched).unwrap()["end"]["mock"],
                *mark,
                "{case}"
            );
            let (_, plain, _) = qaren(&app, &home, &["watch", &id, "--plain"]);
            let verdict = format!("VERDICT {}", result.to_uppercase());
            assert!(
                plain.contains(&format!("{label}\n{verdict}")),
                "{case}: {plain}"
            );
            assert_eq!(plain.matches("VERDICT").count(), 1, "{case}: {plain}");
            let mut viewer = command(&app, &home);
            viewer.args(["watch", &id]);
            let drawn = common::shown(viewer, 32, 24);
            let (_, narrow) = drawn.split_once("\x1b[H\x1b[2J").unwrap();
            assert!(
                narrow.lines().all(|line| line.chars().count() < 32),
                "{case}: {narrow}"
            );
            assert!(
                narrow
                    .replace(['\r', '\n'], "")
                    .contains(&format!("{label}{verdict}")),
                "{case}: {narrow}"
            );

            // The same run, had it died before its final event: what it wrote until then says so too.
            let events = home.join("runs").join(&id).join("logs/events.jsonl");
            let all = std::fs::read_to_string(&events).unwrap();
            let (before, last) = all.trim_end().rsplit_once('\n').unwrap();
            assert!(last.contains("\"event\":\"end\""), "{case}: {last}");
            std::fs::write(&events, format!("{before}\n")).unwrap();
            let last_known = if confirmation == "lost" {
                "confirmed"
            } else {
                &confirmation
            };
            let (_, cut, _) = qaren(&app, &home, &["watch", &id, "--json"]);
            let cut: Value = serde_json::from_str(&cut).unwrap();
            assert_eq!(cut["state"], "incomplete", "{case}");
            assert_eq!(
                cut["mock"],
                json!({ "mocked": true, "scenario": name, "confirmation": last_known }),
                "{case}"
            );

            let launches = std::fs::read_to_string(dir.join("launched")).unwrap();
            assert_eq!(launches.lines().count(), 1, "{case}");
            let (_, nonce) = launches.split_once("qaren.mock.nonce ").unwrap();
            let outputs = [stdout, stderr, known, status, watched, plain, drawn];
            for (what, words) in [
                ("nonce", &nonce[..32]),
                ("input", SECRET),
                ("app's text", "app-only-text"),
            ] {
                // The failure names the leak without repeating it.
                let told: Vec<bool> = outputs
                    .iter()
                    .map(|output| output.contains(words))
                    .collect();
                assert!(!told.contains(&true), "{case}: the {what} in {told:?}");
                let mut kept = Command::new("grep");
                let kept = kept
                    .args(["-rlF", words, "home", "locks"])
                    .current_dir(&dir)
                    .output()
                    .unwrap();
                assert_eq!(
                    String::from_utf8(kept.stdout).unwrap(),
                    "",
                    "{case}: the {what}"
                );
            }
        },
    );
}
