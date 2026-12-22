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

const PROTOCOL: &str = "MOCK_PROTOCOL_UNAVAILABLE";
const CONFLICT: &str = "MOCK_REQUEST_FAULT_CONFLICT";
const UNSUPPORTED: &str = "MOCK_SCENARIO_UNSUPPORTED";
// Where a check with nothing to refuse ends here, once it has asked the stand-in tools for a device.
const IOS_LANE: &str = "DEVICE_UNAVAILABLE";
const ANDROID_LANE: &str = "PREREQ_MISSING";

const LITERAL: &str = r#"Tap "Save""#;
// Its target is the model's to find on screen; the verb of the next one is the model's to read too.
const PHRASE: &str = "Tap the save button";
const LOOSE: &str = "Submit the save form\n2. Tap \"Save\"";

// The core's reply on its way to the CLI: `v` and `status` are the real core's, and an edit changes them.
const RELAY: &str = r#"
const raw = require('node:fs').readFileSync(0, 'utf8');
const request = JSON.parse(raw);
const ask = (changes) => {
  const run = require('node:child_process').spawnSync(process.execPath, [CORE, ...process.argv.slice(2)], {
    input: JSON.stringify({ ...request, ...changes }) + '\n', encoding: 'utf8',
  });
  return { v: JSON.parse(run.stdout), status: run.status };
};
let { v, status } = ask({});
let bytes = null;
const ready = { scope: 'preflight', questionIds: ['preflight'], inputTokens: 7, ms: 12, outcome: 'ok' };
const parsed = { ...ready, scope: 'parse', questionIds: ['verb_6'] };
const unread = { ...parsed, outcome: 'timeout' };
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
const misread = () => {
  ({ v, status } = ask({ plan: request.plan.replace('Tap "Save"', 'Fail the next request to "/x" with status 100') }));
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

// An app folder whose device tools only note that they were asked.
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
    let asked = dir.join("asked").display().to_string();
    let tool = format!("#!/bin/sh\necho >> '{asked}'\necho '{{\"devices\":{{}}}}'\n");
    write(&dir.join("tools/xcrun"), &tool);
    write(&dir.join("tools/platform-tools/adb"), &tool);
    dir
}

// The exit code, stdout and stderr of the installed command in this app.
fn qaren(dir: &Path, home: &Path, args: &[&str]) -> (Option<i32>, String, String) {
    let tools = dir.join("tools");
    let path = format!("{}:{}", tools.display(), std::env::var("PATH").unwrap());
    let mut command = Command::new(env!("CARGO_BIN_EXE_qaren"));
    command.current_dir(dir).env_remove("TYPESAFE_API_KEY");
    command.env("PATH", path).env("ANDROID_HOME", tools);
    command.env("QAREN_HOME", home);
    command.env("QAREN_LOCK_ROOT", dir.join("locks"));
    command.env("QAREN_RUNTIME", dir.join("core"));
    let out = command.args(args).output().unwrap();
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
    let lane = [IOS_LANE, ANDROID_LANE].contains(&code);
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
    const ANDROID: [&str; 2] = ["--platform", "android"];
    #[rustfmt::skip]
    let cases: [(&[&str], &str, &str); 8] = [
        (&[], LITERAL, IOS_LANE),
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
    let faults = [
        r#"Fail the next request to "/api/feed" with status 500"#,
        r#"Fail the next 3 requests to "/api/feed" with a network error"#,
        r#"Fail every request to "/api/feed" with status 503"#,
        r#"Delay the next request to "/api/feed" by 3 seconds"#,
        r#"Delay every POST request to "/api/feed" by 200 ms"#,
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
        (PHRASE, "counted(busy, busy, { ...busy, status: 401 });", "JEV_UNREACHABLE", 3, "set a valid TYPESAFE_API_KEY"),
        (LOOSE, "counted(ready, unread, unread);", "JEV_UNREACHABLE", 3, "set a valid TYPESAFE_API_KEY"),
        (LOOSE, "judged(ready, parsed);", IOS_LANE, 2, "boot the simulator"),
        (LITERAL, "misread();", "PLAN_UNPARSEABLE", 0, "use an HTTP error status from 400 to 599"),
    ];
    common::each(&sound, |(step, edit, code, calls, next)| {
        let receipt = ended(&app(step, PLAN, edit), &[], code, edit);
        let counted = receipt["preflight_jev"]["calls"].as_u64().unwrap_or(0);
        assert_eq!(counted, *calls, "{edit}");
        let advice = receipt["failure"]["next_action"].as_str().unwrap();
        assert!(advice.contains(next), "{edit}: {advice}");
    });
    // One change each, by what the reply then is.
    #[rustfmt::skip]
    let torn: [(&str, &str, &[&str]); 7] = [
        // Not one whole line that agrees with its exit.
        (PLAN, LITERAL, &[
            "bytes = JSON.stringify(v);", "bytes = JSON.stringify(v) + '\\n{}\\n';",
            "bytes = JSON.stringify(v).slice(0, -1) + '\\n';", "status = 4;",
            "bytes = '{\"ok\":true,' + JSON.stringify(v).slice(1) + '\\n';",
            "bytes = Buffer.from(JSON.stringify(v).replace('Tap', 'T\\xffp') + '\\n', 'latin1');",
            "v.ok = false; v.code = 'FORGED'; status = 4;",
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
            "counted(busy); v.jev.calls = 2;", "counted(busy); v.jev.medianMs = 13;", "counted(busy); v.jev.inputTokens = 8;",
        ]),
    ];
    let edits = |(phase, step, edits): &(&'static str, &'static str, &'static [&'static str])| {
        let (phase, step) = (*phase, *step);
        edits.iter().map(move |edit| (phase, step, *edit))
    };
    let torn: Vec<_> = torn.iter().flat_map(edits).collect();
    common::each(&torn, |(phase, step, edit)| {
        let receipt = ended(&app(step, phase, edit), &[], PROTOCOL, edit);
        assert_eq!(receipt["preflight_jev"], Value::Null, "{edit}");
        let next = receipt["failure"]["next_action"].as_str().unwrap();
        assert!(
            next.starts_with("Rebuild or reinstall a matching QaReN CLI"),
            "{edit}: {next}"
        );
    });
}

#[test]
fn a_mocked_run_is_never_continued() {
    let dir = app(LITERAL, "", "");
    let home = dir.join("home");
    let yaml = "schema: qaren/1\nname: mocked\nplatform: ios\ncandidate:\n  project_root: .\n  app_id: com.rndevagent.testapp\n  revision: HEAD\nbuild:\n  owner: qaren\nios:\n  device_type: iPhone\n  runtime: iOS\n";
    let cleaned = qaren::runrecord::Phase::Cleaned;
    let mut source = common::base_record(&dir, yaml, "check-mocked", cleaned);
    source.mock = MockScenarioName::parse(MOCKED[1])
        .ok()
        .map(MockSummary::requested);
    source.save(&home.join("runs")).unwrap();
    for more in [&[][..], &["--relaunch-if-unproven"]] {
        let args = [&CHECK[..], &["--continue-from", "check-mocked"], more].concat();
        let (exit, stdout, _) = qaren(&dir, &home, &args);
        let receipt: Value = serde_json::from_str(&stdout).unwrap();
        assert_eq!(exit, Some(4), "{receipt}");
        assert_eq!(receipt["failure"]["code"], UNSUPPORTED, "{receipt}");
        assert!(
            receipt.get("mock").is_none() && !dir.join("asked").exists(),
            "{receipt}"
        );
    }
}
