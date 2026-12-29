use super::{calls, exact, failure, LoginStep, CONFLICT, PROTOCOL};
use crate::candidate::sha256_hex;
use crate::core::JevRollup;
use crate::exec::PrivateOutput;
use crate::failure::{Failure, FailureCode};
use crate::run::{
    double_tap_refusal, input_refused, inventory_names, keyboard_refusal, plan_lines_refused,
    PRIVATE_REPLY_MAX,
};
use crate::scenario::Platform;
use serde_json::Value;
use std::path::Path;

// Everything the core may say about a plan line it cannot run, each reason followed by its repair. The
// CLI repeats these words and no others; `mock_plan_repair_parity` holds them to the core's own map.
const REPAIRS: &str = r#"a Tap or Wait on a quoted link only looks for that text on screen; it does not open the link
to open the link, write Open link "<link>" on a line of its own; to tap a control that shows the link, quote its testID
QaReN has no step that opens a web link; a Tap or Wait on a quoted web link only looks for that text on screen
remove the link line and reach that screen with the taps a user makes in the app; to tap a control that shows the link, quote its testID
an app link in a step must stand in quotes
write Open link "<link>" on a line of its own, with the whole link in quotes
this text repeats the whole link of an Open link line, and QaReN prints it
quote only the part of the link that the screen shows
Open link opens only the app's own link scheme, never http or https
use a link with the app's own scheme, or reach that screen with the taps a user makes in the app
Open link does not send links that control the development build
use a link that opens a screen of the app
Open link takes a link of at most 2048 characters
shorten the link to the parts this case tests
Open link takes a link without white space, control characters or quotation marks
percent-encode the character, such as %20 for a space, %27 for a single quote or %22 for a double quote
Open link takes a link without characters that do not show
type the link again by hand; a copied link can bring a character that does not show
Open link takes nothing but the link itself between the quotes
type the link again by hand, so that its scheme follows the opening quote; a copied link can bring an angle bracket or a character that does not show; to tap a control that shows this text, quote its testID
Open link takes a link with :// after its scheme
write the link as <scheme>://<path>; to tap a control that shows this text, quote its testID
Open link must stand alone on its line, without marks or other words
write Open link "<link>" on a line of its own
this version opens a link only with the app open
use Open link "<link>" while the app is open, or test the start from a link by hand
QaReN has no optional or conditional steps; every plan line runs
remove the condition; if the control shows on every run, keep the step as a plain line, otherwise leave it out or start the app in a state where it never shows
a Wait waits for its target to appear, never for it to go away
use the check ✓ "text" is not on screen, which waits up to 15 s for the text to go, after a line in the same block that names the screen, such as Wait for "Orders"
a Wait waits for its target to appear, never for it to finish or end
wait for a text that shows once it has finished, as in Wait for "Done"; if the text leaves the screen then, use the check ✓ "text" is not on screen, after a line in the same block that names the screen
QaReN would misread or ignore the other words in this Fill
write only Fill "field" with "text" or Type "text" into "field", with nothing after the last quote; put any other action on its own numbered line
QaReN acts on one quoted target and would ignore the other words in this line
quote the one control or text, as in Tap "Save", Wait for "Welcome" to appear or starts on: "Home", and remove the other words; when several controls share the text, quote the testID of the one meant; put each further or repeated action on its own numbered line
keyboard action needs one explicit Enter or Done
use Keyboard Enter or Keyboard Done
the app restart line must read exactly Wait for the app to restart
write only Wait for the app to restart, with no time limit, quotes or other words; QaReN sets the time limit itself
Wait for the app to restart must stand directly after a Tap, a dialog step, a Wait or a ✓ check
put the line directly after the step that restarts the app: a Tap, Accept the dialog, Dismiss the dialog, a Wait, a person step or a ✓ check, in the same block or as the first line of the next one
Wait for the app to restart works only on Android
remove the line, or run the plan on Android; an app that restarts during an iOS check fails it
Wait for the app to restart cannot run with --continue-from, which keeps the running app process
run the plan as a check of its own, without --continue-from, or remove the line and the step that restarts the app
Wait for the app to restart cannot run with --mock-scenario, which keeps the app process that confirmed the scenario
run the plan without --mock-scenario, or remove the line and the step that restarts the app
another block is already named
give each block a distinct heading
distinct block titles produce the same action ID
rename one block so its action ID is distinct
this block has no steps
add a numbered step or a ✓ check to the block
starts on must come before the block's steps
move starts on: before the first step in the block
not a numbered step or a ✓ line
prefix the step with a number such as 1. or use ✓ for a check
fill needs a target and a valid input name
use Fill "field" with input NAME, where NAME matches [A-Z][A-Z0-9_]{0,31}
invalid runtime input declaration
remove the invalid annotation; declare runtime inputs with Fill "field" with input NAME, optionally followed by (test-pii) or (secret)
fill needs a target and the text in quotes
use Fill "field" with "text"
fill needs the text in quotes
put the fill text in quotes: Type "text" into "field"
fill needs a target after the quoted text
add the target after the text: Type "text" into "field"
expect input needs a declared input name and "on screen"
use Expect input NAME on screen with a name declared by a fill step
expect field needs a quoted testID and "on screen"
use Expect field "testID" on screen, quoting the control's testID
expect input names an input no fill step in this plan uses
add a Fill "field" with input NAME step for this input, or use an already declared name
conflicting runtime input declarations
use the same sensitivity annotation for every fill of this input
dialog needs one explicit accept or dismiss action without conditions or negation
use Accept the dialog or Dismiss the dialog without conditions or negation
the plan has no steps
add a numbered step such as 1. Tap "target"
the line is unsupported or the verb judgment is unsure
rewrite as one supported operation: Tap, Type, Scroll, Wait, Go back, Accept or Dismiss the dialog
no verb the grammar knows (tap, type, scroll, wait, back, accept or dismiss the dialog)
rewrite as one supported operation: Tap, Type, Scroll, Wait, Go back, Accept or Dismiss the dialog
fill fallback needs Verb "text" into/in target or target with text/value "text"; use Type "text" into target otherwise
use Type "text" into "field"
scroll fallback needs an explicit until target or a bare direction
use Scroll down, Scroll up, or Scroll down until "target"
a Wait time limit must be written as Wait for <target> within N s
end the Wait with within and a time in seconds or milliseconds, such as Wait for "Welcome" to appear within 8 s
a Wait time limit must lie between 1 s and the default allowance
state a time from 1 s to 15 s for a quoted target or to 65 s for a described target, or remove within to use the default
a person step must be written as Ask the person to "<action>" and wait for "<text>" within N s
quote both parts, such as Ask the person to "open the Orders tab" and wait for "Order history" within 90 s
a person step needs a time limit from 5 s to 120 s
state a time from 5 s to 120 s, or remove within to use 60 s
a person step needs --installed-app
run with --installed-app, or let QaReN act itself: write Tap "<control>" and then Wait for "<text>"
an absence check needs the intended screen named before it in its block
add Wait for "<testID or text of the intended screen>", starts on: or a ✓ "<text>" check before the absence check in the same block
the requires app line must be plain text with a quoted version, a quoted build or both
write requires app version "7.42.0" build "1234" on a line of its own with no number or heading mark; version or build may stand alone
the requires app line is outside the ## QA section, so it would not be checked
move the line to the top of the ## QA section, or remove or reword it
the requires app line must come before the first step and any starts on: line
move the line to the top of the ## QA section, or of the plan when it has none
the plan already has a requires app line
keep one requires app line; it can name both the version and the build
the requires app line works only with --installed-app
run qaren check --installed-app to test the release build already installed, or remove the line
this version of the qaren command does not compare the installed app with the requires app line
update qaren, or remove the line
horizontal scroll needs an until target
use Scroll right until "target" or Swipe left until "target"
request fault needs Fail the next request to "text" with status 500, Fail the next request to "text" with a network error, or Delay the next request to "text" by 3 seconds
use Fail the next request to "/path" with status 500, Fail the next request to "/path" with a network error, or Delay the next request to "/path" by 3 seconds; write the next 3 requests for a count, or every request for all of them; end a Fail line with after 10 seconds to hold the request before it fails
request fault count must be from 1 to 20
use a count from 1 to 20, or every request
request fault method must be one of GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS
name GET, POST, PUT, PATCH, DELETE, HEAD or OPTIONS, or leave the method out
request fault URL text must be 1 to 200 characters in quotes
quote a part of the request URL, such as "/api/orders"
request fault status must be from 400 to 599
use an HTTP error status from 400 to 599
request fault delay must be from 1 ms to 60 seconds
use a delay from 1 ms to 60 seconds
request fixture needs Answer the next request to "text" with fixture "name.json", optionally followed by with status 200
use Answer the next GET request to "/path" with fixture "name.json", optionally followed by with status 200; write the next 3 requests for a count, or every request for all of them
request fixture file must be a plain .json file name in quotes
name a file in .qaren/fixtures with letters, digits, _ or - and the ending .json, without a folder
request fixture status must be from 200 to 599, and not 204, 205 or 304
use a status from 200 to 599 whose response has a body, or leave it out
request fixture cannot answer HEAD, which has no body
name GET or another method, or leave the method out
this line needs the model, and a plan with an Answer step runs quoted lines only
quote the target (its testID or exact label) or make the ✓ line a quoted literal; the model gets nothing from a run whose requests are answered from files
this line needs the model, and installed-app mode runs quoted lines only
quote the target (its testID or exact label) or make the ✓ line a quoted literal; or run without --installed-app
this line needs the model, and no line is sent to it after the check this one continues saw private text
quote the target (its testID or exact label) or make the ✓ line a quoted literal; or start a new check without --continue-from
Hide the keyboard needs the debugger connection, which installed-app mode on Android never opens
tap a control in the app that closes the keyboard instead; or run without --installed-app
navigation-only mode types nothing
remove the step; navigation-only mode cannot type
navigation-only mode answers no dialog
remove the step and answer the dialog on the device by hand before the run
navigation-only mode runs no keyboard step
remove the step
navigation-only mode sends no double tap
use a single Tap on a listed navigation target, or remove the step
navigation-only mode asks no person to act
remove the step and have the person act before the run
this Tap target is not a listed navigation target
ask the app's owner whether this control only navigates; if it does, they add its testID to installedApp.navigationTargets in the config
navigation-only mode does not run this kind of step
remove the step"#;

fn repairs() -> impl Iterator<Item = (&'static str, &'static str)> {
    let mut lines = REPAIRS.lines();
    std::iter::from_fn(move || Some((lines.next()?, lines.next()?)))
}

// The reply as JSON, and whether it is a success, only when it is one whole line that agrees with the exit.
fn reply(output: &PrivateOutput) -> Option<(Value, bool)> {
    let line = output.exact_stdout()?.strip_suffix('\n')?;
    let value: Value = serde_json::from_str(line).ok()?;
    let ok = value.get("ok")?.as_bool()?;
    // A repeated key or padding would not be written back.
    let whole = line.len() < PRIVATE_REPLY_MAX && value.to_string().len() == line.len();
    (whole && output.exit_code() == Some(if ok { 0 } else { 4 })).then_some((value, ok))
}

// The fields a reply has, space separated in order; a null field is never part of one.
fn shape(value: &Value) -> Option<String> {
    let fields = value.as_object()?;
    let mut keys: Vec<&str> = fields.keys().map(String::as_str).collect();
    keys.sort_unstable();
    (!fields.values().any(Value::is_null)).then(|| keys.join(" "))
}

fn negotiated(value: &Value) -> bool {
    value["inputProtocol"] == 1 && value["mockProtocol"] == 1
}

// The kinds of the saved login's steps in order, none without a login to replay.
pub(crate) fn login_steps(inventory: &Value) -> Option<Vec<LoginStep>> {
    inventory.get("loginSteps").map_or(Some(Vec::new()), exact)
}

pub(crate) fn inventory(
    output: &PrivateOutput,
    plan: &str,
    plan_file: &Path,
    login: Option<&str>,
    listed: usize,
) -> Result<Value, Failure> {
    if output.timed_out() {
        return Err(input_refused());
    }
    let read = || {
        let (value, ok) = reply(output)?;
        if !ok {
            return Some(Err(refused_early(&value, plan, plan_file)?));
        }
        let snapshot = value.get("loginSnapshot");
        let content = snapshot.and_then(|snapshot| snapshot["content"].as_str());
        let steps = login_steps(&value)?;
        let pending: Vec<u64> = exact(value.get("pendingLines")?)?;
        let expected = [
            Some("inputProtocol"),
            login.and(Some("loginSnapshot")),
            content.and(Some("loginSteps")),
            Some("mockProtocol"),
            value.get("nonSecretInputs").and(Some("nonSecretInputs")),
            Some("ok pendingLines"),
            (listed > 0).then_some("privateOnScreen"),
            Some("requiredInputs"),
        ];
        let snapshot_fits = snapshot.is_none_or(|snapshot| {
            snapshot.as_object().is_some_and(|fields| fields.len() == 2)
                && snapshot["slug"].as_str() == login
                && (content.is_some() || snapshot.get("content") == Some(&Value::Null))
        });
        (shape(&value)? == expected.into_iter().flatten().collect::<Vec<_>>().join(" ")
            && negotiated(&value)
            && (listed == 0 || value["privateOnScreen"].as_u64() == Some(listed as u64))
            && inventory_names(&value).is_ok()
            && snapshot_fits
            && in_plan(&pending, plan)
            && steps.is_empty() == content.is_none())
        .then_some(Ok(value))
    };
    read().unwrap_or_else(|| Err(failure("preflight", PROTOCOL)))
}

// `accounting` is set only from a reply that passed every check.
pub(crate) fn plan(
    output: &PrivateOutput,
    plan: &str,
    plan_file: &Path,
    platform: Platform,
    inventory: &Value,
    accounting: &mut Option<JevRollup>,
    unavailable: impl Fn() -> Failure,
) -> Result<Value, Failure> {
    if output.timed_out() {
        return Err(unavailable());
    }
    let read = || {
        let (value, ok) = reply(output)?;
        let Some(jev) = value.get("jev") else {
            return Some((None, Err(refused_early(&value, plan, plan_file)?)));
        };
        let jev = calls::rollup(jev)?;
        let pending: Vec<u64> = exact(&inventory["pendingLines"])?;
        let asked = match jev.call_details.as_slice() {
            [] => None,
            calls => Some(calls::preflight(calls, &pending)?),
        };
        let shape = shape(&value)?.replace(" nonSecretInputs", "");
        let echoed = || {
            negotiated(&value)
                && value.get("requiredInputs") == inventory.get("requiredInputs")
                && value.get("nonSecretInputs") == inventory.get("nonSecretInputs")
        };
        let judged = match asked {
            None => pending.is_empty(),
            Some(answered) => answered,
        };
        if ok {
            let needed = value["jevRequired"].as_bool()?;
            let prepared = value.get("prepared")?;
            return (shape
                == "inputProtocol jev jevRequired mockProtocol ok prepared requiredInputs"
                && echoed()
                && judged
                && needed == asked.is_some()
                && prepared_fits(prepared, plan, platform, inventory, &pending)?)
            .then(|| (Some(jev), Ok(prepared.clone())));
        }
        let failure = match (value["code"].as_str()?, shape.as_str()) {
            (
                "PLAN_UNPARSEABLE",
                "code inputProtocol jev message mockProtocol ok refused requiredInputs",
            ) if echoed() && asked != Some(false) => plan_lines(&value, plan, plan_file)?,
            (
                "JEV_UNREACHABLE",
                "code inputProtocol jev message mockProtocol ok requiredInputs",
            ) if echoed() => unavailable(),
            (CONFLICT, "code jev message ok") if judged => failure("preflight", CONFLICT),
            (_, "code jev message ok") if judged => keyboard_refusal(&value, platform)
                .or_else(|| double_tap_refusal(&value, platform))?,
            _ => return None,
        };
        Some((Some(jev), Err(failure)))
    };
    let (jev, answer) = read().unwrap_or_else(|| (None, Err(failure("preflight", PROTOCOL))));
    *accounting = jev;
    answer
}

// The refusals the core reaches before it can count model calls, the same in both phases.
fn refused_early(value: &Value, plan: &str, plan_file: &Path) -> Option<Failure> {
    let core_refused = |detail: &str, next: &str| {
        Failure::new("preflight", FailureCode::CoreRefused, detail, next)
    };
    Some(match (value["code"].as_str()?, shape(value)?.as_str()) {
        ("PLAN_UNPARSEABLE", "code ok refused") => plan_lines(value, plan, plan_file)?,
        (code @ (CONFLICT | PROTOCOL), "code message ok") => failure("preflight", code),
        ("CORE_REFUSED", "cause code message ok") => match value["cause"].as_str()? {
            "privacy" => core_refused(
                "runtime input privacy refused: a value appears in the plan, the login block or the app id",
                "remove the value from the plan and the login block, or use a value the app id does not contain, then re-run",
            ),
            "input" => core_refused(
                "runtime inputs are invalid",
                "supply bounded owner-resolved runtime inputs",
            ),
            _ => return None,
        },
        _ => return None,
    })
}

fn plan_lines(value: &Value, plan: &str, plan_file: &Path) -> Option<Failure> {
    let known = |entry: &Value| {
        let pair = (entry["reason"].as_str()?, entry["nextAction"].as_str()?);
        let fits = shape(entry)? == "line nextAction reason"
            && in_plan(&[entry["line"].as_u64()?], plan)
            && repairs().any(|repair| repair == pair);
        fits.then_some(())
    };
    value["refused"].as_array()?.iter().try_for_each(known)?;
    plan_lines_refused(FailureCode::PlanUnparseable, value, plan_file)
}

// Line numbers of this plan, each after the one before.
fn in_plan(lines: &[u64], plan: &str) -> bool {
    lines.windows(2).all(|pair| pair[0] < pair[1])
        && lines.first().is_none_or(|first| *first > 0)
        && lines
            .last()
            .is_none_or(|last| *last <= plan.split('\n').count() as u64)
}

// The prepared plan's structure. What its steps mean stays the core's to decide and to check again.
fn prepared_fits(
    prepared: &Value,
    plan: &str,
    platform: Platform,
    inventory: &Value,
    pending: &[u64],
) -> Option<bool> {
    let blocks = prepared["blocks"].as_array()?;
    let mut lines = Vec::new();
    let mut judged = Vec::new();
    for block in blocks {
        let items = block["items"].as_array()?;
        let named = ["slug", "title", "planHash"]
            .iter()
            .all(|key| block[*key].is_string());
        if shape(block)? != "items planHash slug title" || !named || items.is_empty() {
            return Some(false);
        }
        for item in items {
            let line = item["line"].as_u64()?;
            lines.push(line);
            match item["source"].as_str()? {
                "grammar" => {}
                "jev" => judged.push(line),
                _ => return Some(false),
            }
            if !item["raw"].is_string() || !item_fits(item, platform, inventory)? {
                return Some(false);
            }
        }
    }
    Some(
        shape(prepared)? == "blocks hash"
            && prepared["hash"] == sha256_hex(plan.as_bytes())
            && !blocks.is_empty()
            && in_plan(&lines, plan)
            && judged == pending,
    )
}

fn item_fits(item: &Value, platform: Platform, inventory: &Value) -> Option<bool> {
    let has = |key: &str| item.get(key).is_some();
    let android = platform == Platform::Android;
    // Each kind's own fields; "?" marks one that may be left out.
    let (fields, combined) = match item["kind"].as_str()? {
        "press" => ("double? target", !(android && has("double"))),
        "fill" => (
            "alwaysRetype? anyMethod? input? sensitivity? target text?",
            has("text") != has("input") && (has("input") || !has("sensitivity")),
        ),
        "scroll" => (
            "direction until?",
            has("until") || matches!(item["direction"].as_str()?, "up" | "down"),
        ),
        "wait" => ("precondition? target timeoutMs?", true),
        "back" => ("", true),
        "keyboard-hide" => ("", android),
        "dialog" => ("action", true),
        "echo" => ("input", true),
        "draw" => ("style target", true),
        "field" => ("target", true),
        "link" => ("url", true),
        "check" => (
            "absent? literal text",
            !has("absent") || item["literal"] == true,
        ),
        _ => return Some(false),
    };
    let mut seen = 4;
    for field in fields.split_whitespace() {
        let name = field.trim_end_matches('?');
        let Some(value) = item.get(name) else {
            if field == name {
                return Some(false);
            }
            continue;
        };
        seen += 1;
        let word = value.as_str().unwrap_or("");
        let fits = match name {
            "target" | "until" => target_fits(value),
            "input" => inventory["requiredInputs"].as_array()?.contains(value),
            "text" => value.is_string(),
            "url" => word.contains("://"),
            "literal" => value.is_boolean(),
            "sensitivity" => word == "non-secret",
            "direction" => matches!(word, "up" | "down" | "left" | "right"),
            "action" => matches!(word, "accept" | "dismiss"),
            "style" => matches!(word, "sign" | "line"),
            "timeoutMs" => (1_000..=65_000).contains(&value.as_u64()?),
            _ => *value == true,
        };
        if !fits {
            return Some(false);
        }
    }
    Some(combined && item.as_object()?.len() == seen)
}

fn target_fits(target: &Value) -> bool {
    target.as_object().is_some_and(|fields| {
        fields.contains_key("phrase")
            && fields.iter().all(|(key, value)| match key.as_str() {
                "phrase" | "quoted" => value.is_string(),
                "exact" => value == "id" || value == "text",
                _ => false,
            })
    })
}

#[cfg(test)]
mod tests {
    use super::repairs;
    use std::collections::BTreeMap;

    // The plan's parity gate: the CLI shows only advice it holds itself, so a new or changed repair in
    // the core must fail here until this table has it. Needs the built core; a missing one is a failure.
    #[test]
    fn mock_plan_repair_parity() {
        let core = concat!(env!("CARGO_MANIFEST_DIR"), "/../qaren-core/dist/qa/plan.js");
        let output = std::process::Command::new("node")
            .args(["--input-type=module", "-e"])
            .arg("const { PLAN_REPAIRS } = await import(process.argv[1]); process.stdout.write(JSON.stringify(PLAN_REPAIRS));")
            .arg(core)
            .output()
            .expect("node runs");
        let built: BTreeMap<String, String> =
            serde_json::from_slice(&output.stdout).expect("the built core lists its repairs");
        let held: Vec<(String, String)> = repairs()
            .map(|(reason, repair)| (reason.to_string(), repair.to_string()))
            .collect();
        assert!(!built.is_empty());
        assert_eq!(held.len(), built.len(), "a reason is missing or repeated");
        assert_eq!(held.into_iter().collect::<BTreeMap<_, _>>(), built);
    }
}
