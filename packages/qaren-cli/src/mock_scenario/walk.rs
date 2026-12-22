use super::{calls, exact, LOST, UNCONFIRMED};
use crate::core::{BlockResult, CoreRequest, JevCall, JevRollup, Row, RowOrigin};
use crate::failure::{mock_walk_code, MockRemedy};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

// Row facts only the finished ledger carries; the stream sends each row without them.
const LEDGER_ONLY: [&str; 6] = ["reason", "selector", "ref", "dialog", "kept", "caseNormalized"];

#[rustfmt::skip]
const ENDED: [&str; 9] = [
    "verdict", "code", "message", "lease", "videoPublication", "jev", "admission", "playProtect",
    "pressEvidence",
];
#[rustfmt::skip]
const WALKED: [&str; 29] = [
    "verdict", "code", "message", "lease", "videoPublication", "jev", "playProtect",
    "pressEvidence", "refusedPlanLine", "refusedLineSent", "videoPolicy", "nonStrictPublication",
    "strictInputs", "privateHistory", "mediaWithheld", "admittedAtMs", "publishFromMs",
    "publicationInterrupted", "continuityEvents", "continuityEventsDropped", "path", "blocks",
    "steps", "llmTurns", "escapes", "recoveries", "declinedOptIns", "speed", "failure",
];

// What a step may announce when it starts.
struct Step {
    kind: &'static str,
    asks: Vec<String>,
}

struct Operation {
    // The start as announced, without its time: a step that starts again repeats it.
    identity: Value,
    line: u64,
    asks: Vec<String>,
    // The plan step a login or interruption step runs for; None for a plan step.
    parent: Option<u64>,
    sent: bool,
    failed: bool,
    // Started, and no final row since.
    open: bool,
}

// What the walk's result said beyond an ordinary ledger, plus what only the stream shows.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct WalkFacts {
    pub(crate) remedy: Option<MockRemedy>,
    pub(crate) lost: bool,
    // No ledger says whether the last plan step acted, and it never ended or failed after acting.
    pub(crate) unsettled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Unconfirmed {
    reason: String,
    attempts: u8,
}

// A mocked walk as the CLI saw it. The child owns the ledger; this only refuses one that differs from
// the child's own stream, before a decoder that fills gaps with defaults could hide the difference.
pub(crate) struct Walk {
    nonce: String,
    lease: String,
    android: bool,
    plan: BTreeMap<u64, Step>,
    login: Vec<Step>,
    prefix: Vec<JevCall>,
    startup: bool,
    admitted: bool,
    operations: BTreeMap<u64, Operation>,
    current: Option<u64>,
    rows: Vec<Value>,
}

impl Walk {
    pub(crate) fn new(request: &CoreRequest) -> Option<Self> {
        let scenario = request.mock_scenario.as_ref()?;
        let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let mut plan = BTreeMap::new();
        for block in list(&request.prepared["blocks"]) {
            let items = list(&block["items"]);
            for (at, item) in items.iter().enumerate() {
                let mut asks = vec!["interruption".to_string()];
                let check = item["kind"] == "check";
                if check && item["literal"] != true {
                    asks.push(format!("check_{}", item["line"]));
                    // A phrase check is decided together with the step after it.
                    asks.extend(items.get(at + 1).and_then(target_question));
                }
                asks.extend(target_question(item));
                let kind = if check { "check" } else { "step" };
                plan.insert(item["line"].as_u64()?, Step { kind, asks });
            }
        }
        // The CLI knows only the kinds of a saved login's steps, so their questions are held to shape.
        let login = (1u64..).zip(&scenario.login_steps).map(|(line, kind)| Step {
            kind: if kind == "check" { "check" } else { "step" },
            asks: ["check", "target", "visibility"]
                .iter()
                .flat_map(|ask| [line, line + 1].map(|line| format!("{ask}_{line}")))
                .collect(),
        });
        Some(Self {
            nonce: scenario.nonce.clone(),
            lease: request.lease.clone(),
            android: request.platform == "android",
            plan,
            login: login.collect(),
            prefix: request.preflight_calls.clone(),
            startup: false,
            admitted: false,
            operations: BTreeMap::new(),
            current: None,
            rows: Vec::new(),
        })
    }

    // Whether a line keeps the mocked wire's rules. What passes is left in the ordinary wire's shape.
    pub(crate) fn accepts(&mut self, kind: &str, line: &mut Value) -> bool {
        if line.to_string().contains(&self.nonce) {
            return false;
        }
        let payload = &mut line["payload"];
        match kind {
            // The ordinary wire refuses a second admission.
            "admitted" => {
                self.admitted = true;
                self.startup && std::mem::replace(payload, json!({})) == json!({ "mockProtocol": 1 })
            }
            "start" => self.start(payload).is_some(),
            "row" => self.row(payload).is_some(),
            _ => true,
        }
    }

    fn start(&mut self, payload: &mut Value) -> Option<()> {
        let mut identity = payload.clone();
        identity.as_object_mut()?.remove("t")?;
        let fields = payload.as_object_mut()?;
        let id = fields.get("operationId")?.as_u64()?;
        let line = fields.get("line")?.as_u64()?;
        let origin = fields.remove("origin")?;
        let role = fields.remove("support");
        let parent = fields.remove("parent");
        let asks: Vec<String> = exact(&fields.remove("asks")?)?;
        let dismissal = Step { kind: "step", asks: Vec::new() };
        let step = match (origin.as_str()?, &role, &parent) {
            ("plan", None, None) => self.plan.get(&line)?,
            ("support", Some(role), Some(parent)) if parent.as_u64() == self.current => {
                match role.as_str()? {
                    "login" => self.login.get(usize::try_from(line).ok()?.checked_sub(1)?)?,
                    "interruption" if line == self.running()?.line => &dismissal,
                    _ => return None,
                }
            }
            _ => return None,
        };
        if !self.admitted
            || fields.get("kind")? != step.kind
            || !asks.iter().all(|ask| step.asks.contains(ask))
        {
            return None;
        }
        let parent = parent.and(self.current);
        let last = self.operations.last_key_value().map_or(0, |(id, _)| *id);
        if id > last {
            let operation = Operation {
                identity,
                line,
                asks,
                parent,
                sent: false,
                failed: false,
                open: true,
            };
            self.operations.insert(id, operation);
        } else {
            let again = self.operations.get(&id)?;
            if !again.open || again.identity != identity {
                return None;
            }
        }
        if parent.is_none() {
            self.current = Some(id);
        }
        Some(())
    }

    fn row(&mut self, payload: &mut Value) -> Option<()> {
        if !self.admitted {
            let startup = json!({ "block": "", "line": 0, "text": "startup", "attempt": 1,
                "kind": "step", "resolvedBy": "exact", "t": 0, "outcome": "pass" });
            let first = !std::mem::replace(&mut self.startup, true);
            return (first && *payload == startup).then_some(());
        }
        let sent = payload.as_object_mut()?.remove("sent");
        let row = exact_row(payload)?;
        let operation = self.operations.get_mut(&row.operation_id)?;
        let (origin, sent) = match (operation.parent, sent) {
            (None, Some(Value::Bool(sent))) => (RowOrigin::Plan, sent),
            (Some(_), None) => (RowOrigin::Support, false),
            _ => return None,
        };
        if operation.parent.or(Some(row.operation_id)) != self.current
            || row.origin != Some(origin)
            || row.line != operation.line
            || operation.identity["kind"] != row.kind.as_str()
            || (operation.sent && !sent)
            || payload["block"] != ""
            || payload["text"] != ""
            || LEDGER_ONLY.iter().any(|key| payload.get(key).is_some())
        {
            return None;
        }
        operation.sent = sent;
        operation.failed |= row.outcome == "fail";
        operation.open = row.outcome == "retry";
        self.rows.push(payload.clone());
        Some(())
    }

    fn running(&self) -> Option<&Operation> {
        self.operations.get(&self.current?)
    }

    pub(crate) fn unsettled(&self) -> bool {
        self.running()
            .is_some_and(|operation| operation.open || (operation.failed && operation.sent))
    }

    // The accounting the CLI verified before the walk, for an ending that brings none of its own.
    pub(crate) fn preflight_calls(&self) -> JevRollup {
        calls::totals(&self.prefix).unwrap_or_default()
    }

    // Holds a result to the stream and leaves in it only what an ordinary ledger has, in the CLI's own
    // words. None refuses all of it.
    pub(crate) fn result(&self, result: &mut Value) -> Option<WalkFacts> {
        let fields = result.as_object_mut()?;
        let remedy: Option<MockRemedy> = taken(fields, "remedy")?;
        let unconfirmed: Option<Unconfirmed> = taken(fields, "unconfirmed")?;
        let stop: Option<String> = taken(fields, "stop")?;
        let lost: Option<bool> = taken(fields, "lost")?;
        let refused = fields.get("verdict")? == "REFUSED";
        if ["code", "message", "lease"]
            .iter()
            .any(|key| fields.get(*key).is_some_and(Value::is_string) != refused)
            || (refused && fields["lease"] != self.lease.as_str())
        {
            return None;
        }
        let code = fields.get("code").and_then(Value::as_str).unwrap_or("").to_string();
        let asked = match fields.get("jev") {
            Some(raw) => calls::rollup(raw)?,
            None => self.preflight_calls(),
        };
        let allowed = self.operations.values().map(|operation| operation.asks.as_slice());
        let ledger = fields.contains_key("steps");
        let known: &[&str] = if ledger { &WALKED } else { &ENDED };
        if !calls::walk(&asked.call_details, &self.prefix, allowed)
            || fields.keys().any(|key| !known.contains(&key.as_str()))
            || lost.is_some_and(|lost| !lost || !self.admitted)
            || unconfirmed.is_some() != (code == UNCONFIRMED)
            || remedy.is_some_and(|remedy| {
                !remedy.fits(&code, self.android)
                    || !(self.admitted || remedy == MockRemedy::StaleFront)
            })
            || (super::refusal(&code).is_some() && (code == LOST) != (self.admitted && ledger))
        {
            return None;
        }
        let agrees = if ledger {
            self.admitted && stop.is_none() && lost.is_none() && self.walked(fields)?
        } else {
            let ending = match stop.as_deref() {
                None => !self.admitted,
                Some("cancel") => code == "RUN_CANCELLED",
                Some("privacy" | "teardown") => code == "CORE_REFUSED",
                _ => false,
            };
            refused
                && ending
                && (self.admitted || !fields.contains_key("pressEvidence"))
        };
        if !agrees {
            return None;
        }
        fields.insert("jev".into(), serde_json::to_value(asked).ok()?);
        if refused && stop.is_none() {
            let (code, message) = shown(&code, unconfirmed)?;
            fields.insert("code".into(), code.into());
            if let Some(message) = message {
                fields.insert("message".into(), message.into());
            }
        }
        Some(WalkFacts {
            remedy,
            lost: lost == Some(true) || code == LOST,
            unsettled: !ledger && self.unsettled(),
        })
    }

    // A finished walk's ledger: exactly the rows the stream showed, and an outcome they can explain.
    fn walked(&self, fields: &Map<String, Value>) -> Option<bool> {
        let steps = fields.get("steps")?.as_array()?;
        let blocks: Vec<BlockResult> = exact(fields.get("blocks")?)?;
        let failure = fields.get("failure");
        let failed = blocks.iter().any(|block| block.outcome == "fail")
            || self.rows.iter().any(|row| row["outcome"] == "fail");
        let unfinished = self.operations.values().any(|step| step.parent.is_none() && step.open);
        Some(
            steps.len() == self.rows.len()
                && steps
                    .iter()
                    .zip(&self.rows)
                    .all(|(step, seen)| streamed(step).as_ref() == Some(seen))
                // A mocked walk replays and saves nothing, so its blocks were all just walked.
                && blocks.iter().all(|block| {
                    block.source == "discovered" && block.saved.is_none() && block.unsavable.is_none()
                })
                && match fields["verdict"].as_str()? {
                    "PASS" => !failed && failure.is_none() && !unfinished,
                    "FAIL" => failure.is_some(),
                    _ => true,
                }
                && fields.get("path")? == "walk"
                && failure.is_none_or(|failure| self.observed(failure))
                && self.refused_line(fields),
        )
    }

    // A failure names a line that was seen to fail or to lose its coverage, or the step still running.
    fn observed(&self, failure: &Value) -> bool {
        let line = &failure["step"];
        let failed = |row: &&Value| row["line"] == *line && row["outcome"] == "fail";
        match failure.get("kind") {
            Some(kind) => {
                kind == "step" && self.rows.iter().filter(failed).any(|row| row["origin"] == "plan")
            }
            None => {
                self.running().map_or(0, |operation| operation.line) == *line
                    || self.rows.iter().any(|row| {
                        failed(&row) || (row["line"] == *line && row["reactCoverage"] == "lost")
                    })
            }
        }
    }

    // A refused line is the running plan step's, and its send is the one the stream counted.
    fn refused_line(&self, fields: &Map<String, Value>) -> bool {
        let sent = match fields.get("refusedLineSent") {
            None => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return false,
        };
        let Some(line) = fields.get("refusedPlanLine") else {
            return !sent;
        };
        fields["verdict"] == "REFUSED"
            && self.running().is_some_and(|step| {
                step.line == *line
                    && if step.open {
                        sent || !step.sent
                    } else {
                        step.failed && sent == step.sent
                    }
            })
    }
}

// A finished row as its stream carried it.
fn streamed(step: &Value) -> Option<Value> {
    exact_row(step)?;
    let mut seen = step.clone();
    let row = seen.as_object_mut()?;
    row.retain(|key, _| !LEDGER_ONLY.contains(&key.as_str()));
    for key in ["block", "text"] {
        row.insert(key.into(), "".into())?;
    }
    Some(seen)
}

// The question a step with an unquoted target asks; a check has no target of its own.
fn target_question(item: &Value) -> Option<String> {
    let kind = item["kind"].as_str()?;
    let target = item.get(if kind == "scroll" { "until" } else { "target" })?;
    let question = if matches!(kind, "wait" | "scroll") { "visibility" } else { "target" };
    target
        .get("quoted")
        .is_none()
        .then(|| format!("{question}_{}", item["line"]))
}

// A row every typed field of which the CLI can read back unchanged.
fn exact_row(raw: &Value) -> Option<Row> {
    let mut told = raw.clone();
    let fields = told.as_object_mut()?;
    // The child lists connections beside any coverage gap, even none; the CLI leaves an empty list out.
    if fields.get("reactConnections") == Some(&json!([])) {
        fields.remove("reactConnections");
    }
    let row: Row = exact(&told)?;
    let image = |name: &String| {
        name.strip_prefix("screenshots/")
            .and_then(|name| name.strip_suffix(&format!("-line{}.png", row.line)))
            .is_some_and(|at| at.len() >= 2 && at.bytes().all(|byte| byte.is_ascii_digit()))
    };
    (row.attempt > 0
        && matches!(row.resolved_by.as_str(), "exact" | "jev")
        && matches!(row.outcome.as_str(), "pass" | "fail" | "retry" | "declared")
        && row.request_fault.is_none()
        && row.screenshot.as_ref().is_none_or(image))
    .then_some(row)
}

// The code and, where the child's own text must not be repeated, the message the CLI shows instead.
fn shown(code: &str, unconfirmed: Option<Unconfirmed>) -> Option<(&str, Option<String>)> {
    if let Some((_, detail, _)) = super::refusal(code) {
        let Some(Unconfirmed { reason, attempts }) = unconfirmed else {
            return Some((code, Some(detail.to_string())));
        };
        return matches!(
            reason.as_str(),
            "absent" | "invalid" | "mismatch" | "disconnected" | "timeout" | "world-changed"
        )
        .then(|| (code, Some(format!("{detail} (reason={reason}, attempts={attempts})"))));
    }
    if code != "CORE_REFUSED" && mock_walk_code(code).is_some() {
        return Some((code, None));
    }
    Some(("CORE_REFUSED", Some("the core child refused the mocked run".to_string())))
}

// Removes a private field: Some(None) when it is absent, None when it cannot be read.
fn taken<T: DeserializeOwned>(fields: &mut Map<String, Value>, key: &str) -> Option<Option<T>> {
    match fields.remove(key) {
        None => Some(None),
        Some(raw) => serde_json::from_value(raw).ok().map(Some),
    }
}

#[cfg(test)]
mod tests {
    // The approved design's row table: a finished row and its streamed form differ only where the core
    // strips one, so both sides must strip alike. Needs the built core; a missing one is a failure.
    #[test]
    fn a_finished_row_strips_to_what_the_core_streamed() {
        let rect = r#"{"x":1,"y":2.5,"width":3,"height":4}"#;
        let row = r#"{"block":"plan","origin":"plan","operationId":3,"line":7,"text":"Tap","attempt":1,
            "kind":"step","resolvedBy":"jev","ref":"@e1","screenshot":"screenshots/01-line7.png",
            "screenshotWithheld":"run-policy","t":120,"outcome":"fail","reason":"late","unverifiedPress":true,
            "unverifiedDraw":true,"reactCoverage":"lost","reactConnections":["lost"],"timing":{"captureMs":1,
            "nativeMs":1,"reactMs":0,"resolveMs":0,"jevMs":0,"actMs":2,"postCaptureMs":1,"otherMs":0,"total":4},
            "selector":{"id":"save"},"kept":{"typed":2,"observed":[1]},"caseNormalized":{"chars":1},
            "entryMismatch":{"len":1,"exp":2,"prefix":1,"suffix":0,"caseEq":false},
            "dialog":{"label":"OK","rect":RECT},"method":"keyboard","keyboardCleared":"js",
            "retryCause":"DEV_REDBOX","devError":{"variant":"redbox","dismissal":1},
            "scrollDetail":{"status":"no_visible_change","attempts":2},"scrollBand":{"status":"clear"},
            "groundProof":{"status":"no-witness"},"implicitWaitMs":9,
            "interruption":{"considered":true,"outcome":"vetoed"},"overlayChecks":[],
            "collapsed":[{"ref":"@e1","kind":"text","into":"@e2"}],"taps":2,
            "candidateExclusions":[{"ref":"@e3","kind":"button","reason":"static-text"}],
            "coveredBy":{"ref":"@e4","kind":"image","frame":RECT},"inconclusivePresses":{"absent":1},
            "pressOutcomeUnknown":1}"#
            .replace("RECT", rect);
        let row: serde_json::Value = serde_json::from_str(&row).unwrap();
        // Every key of the core's ledger row but `requestFault`, which no mocked row may carry.
        assert_eq!(row.as_object().unwrap().len(), 40);
        let core = concat!(env!("CARGO_MANIFEST_DIR"), "/../qaren-core/dist/qa/walker.js");
        let output = std::process::Command::new("node")
            .args(["--input-type=module", "-e"])
            .arg("const { valueFree } = await import(process.argv[1]); process.stdout.write(JSON.stringify(valueFree(JSON.parse(process.argv[2]))));")
            .args([core, &row.to_string()])
            .output()
            .expect("node runs");
        let told: serde_json::Value = serde_json::from_slice(&output.stdout).expect("the core strips it");
        assert_eq!(super::streamed(&row), Some(told));
    }
}
