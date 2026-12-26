use super::{calls, exact, LoginStep, LOST, UNCONFIRMED};
use crate::core::{AttachRestart, BlockResult, CoreRequest, JevCall, JevRollup, Row, RowOrigin};
use crate::failure::{mock_build_refusal, MockEnding, MockRemedy};
use crate::redact::capture_input_scope;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

const COVERAGE_LOST: &str = "REACT_COVERAGE_LOST";

// Row facts only the finished ledger carries; the stream sends each row without them.
const LEDGER_ONLY: [&str; 6] = [
    "reason",
    "selector",
    "ref",
    "dialog",
    "kept",
    "caseNormalized",
];

#[rustfmt::skip]
const ENDED: [&str; 11] = [
    "verdict", "code", "message", "lease", "videoPublication", "jev", "admission", "attachRestart",
    "playProtect", "pressEvidence", "paceMs",
];
#[rustfmt::skip]
const WALKED: [&str; 32] = [
    "verdict", "code", "message", "lease", "videoPublication", "jev", "attachRestart", "playProtect",
    "pressEvidence", "refusedPlanLine", "refusedLineSent", "videoPolicy", "nonStrictPublication",
    "strictInputs", "privateHistory", "mediaWithheld", "listed", "admittedAtMs", "publishFromMs",
    "publicationInterrupted", "continuityEvents", "continuityEventsDropped", "path", "blocks",
    "steps", "llmTurns", "escapes", "recoveries", "declinedOptIns", "speed", "drawnText", "failure",
    "paceMs",
];

// What a step must announce when it starts.
struct Step {
    // What it does, in the core's word for it.
    act: String,
    kind: &'static str,
    // The questions it asks about its own screen, in order.
    asks: Vec<String>,
    // It may also ask whether something else covers the app.
    veto: bool,
}

impl Step {
    fn announces(&self, asks: &[String]) -> bool {
        let screen = match asks.split_last() {
            Some((last, screen)) if self.veto && last == "interruption" => screen,
            _ => asks,
        };
        screen == self.asks
    }
}

struct Operation {
    // The start as announced, without its time: a step that starts again repeats it.
    identity: Value,
    line: u64,
    act: String,
    asks: Vec<String>,
    // The plan step a login or interruption step runs for; None for a plan step.
    parent: Option<u64>,
    sent: bool,
    failed: bool,
    // Started, and no final row since.
    open: bool,
    // A drawing that ended without its own proof.
    unproven: bool,
}

// What the walk's result said beyond an ordinary ledger, plus what only the stream shows.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct WalkFacts {
    pub(crate) remedy: Option<MockRemedy>,
    pub(crate) lost: bool,
    // The last plan step may have acted, and nothing the CLI believes says how it ended.
    pub(crate) unsettled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Unconfirmed {
    reason: String,
    attempts: u8,
}

// What ended a walk from outside, ahead of whatever the walk itself came to.
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Stop {
    Cancel,
    Privacy,
    Teardown,
}

impl Stop {
    fn told(self) -> (&'static str, &'static str) {
        match self {
            Self::Cancel => ("RUN_CANCELLED", "the run was cancelled"),
            Self::Privacy => ("CORE_REFUSED", "runtime input privacy refused"),
            Self::Teardown => ("CORE_REFUSED", "private run teardown refused"),
        }
    }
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
                let act = match item["kind"].as_str()? {
                    "press" if item["double"] == true => "press-double",
                    act => act,
                };
                let check = act == "check";
                let mut asks = Vec::new();
                if check && item["literal"] != true {
                    asks.push(format!("check_{}", item["line"]));
                    // A phrase check is decided together with the step after it.
                    asks.extend(items.get(at + 1).and_then(target_question));
                }
                asks.extend(target_question(item));
                let step = Step {
                    act: act.to_string(),
                    kind: if check { "check" } else { "step" },
                    asks,
                    veto: act != "echo",
                };
                plan.insert(item["line"].as_u64()?, step);
            }
        }
        // A saved step targets the control it found when it was saved, so only a phrase check still asks.
        let mut login = Vec::new();
        for (line, step) in (1..).zip(&scenario.login_steps) {
            let (kind, asks) = match step {
                LoginStep::CheckPhrase => ("check", vec![format!("check_{line}")]),
                LoginStep::CheckLiteral => ("check", Vec::new()),
                _ => ("step", Vec::new()),
            };
            let act = json!(step).as_str()?.to_string();
            login.push(Step {
                act,
                kind,
                asks,
                veto: false,
            });
        }
        Some(Self {
            nonce: scenario.nonce.clone(),
            lease: request.lease.clone(),
            android: request.platform == "android",
            plan,
            login,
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
            "admitted" => {
                let ready = self.startup && *payload == json!({ "mockProtocol": 1 });
                self.admitted |= ready;
                *payload = json!({});
                ready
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
        let running = self.running();
        let dismissal = Step {
            act: "dismissal".to_string(),
            kind: "step",
            asks: Vec::new(),
            veto: false,
        };
        let (step, parent) = match (origin.as_str()?, role, parent) {
            ("plan", None, None) => (self.plan.get(&line)?, None),
            // A support step runs only for a plan step that is still under way.
            ("support", Some(role), Some(parent)) => {
                let parent = parent.as_u64().filter(|id| self.current == Some(*id))?;
                let under = running.filter(|step| step.open)?;
                let step = match role.as_str()? {
                    "login" => self
                        .login
                        .get(usize::try_from(line).ok()?.checked_sub(1)?)?,
                    "interruption" if line == under.line => &dismissal,
                    _ => return None,
                };
                (step, Some(parent))
            }
            _ => return None,
        };
        if !self.admitted || fields.get("kind")? != step.kind || !step.announces(&asks) {
            return None;
        }
        if let Some(again) = self.operations.get(&id) {
            return (again.open && again.identity == identity).then_some(());
        }
        let last = self.operations.last_key_value().map_or(0, |(id, _)| *id);
        // A plan step begins once the one before it has finished without failing.
        let follows = parent.is_some() || running.is_none_or(|step| !step.open && !step.failed);
        if id <= last || !follows {
            return None;
        }
        let operation = Operation {
            identity,
            line,
            act: step.act.clone(),
            asks,
            parent,
            sent: false,
            failed: false,
            open: true,
            unproven: false,
        };
        self.operations.insert(id, operation);
        if parent.is_none() {
            self.current = Some(id);
        }
        Some(())
    }

    fn row(&mut self, payload: &mut Value) -> Option<()> {
        if !self.admitted {
            let startup = json!({ "block": "", "line": 0, "text": "startup", "attempt": 1,
                "kind": "step", "resolvedBy": "exact", "t": 0, "outcome": "pass" });
            let first = !self.startup && *payload == startup;
            self.startup |= first;
            return first.then_some(());
        }
        let sent = payload.as_object_mut()?.remove("sent");
        let row = exact_row(payload)?;
        let under_way = self.running()?.open;
        let operation = self.operations.get_mut(&row.operation_id)?;
        let (origin, sent) = match (operation.parent, sent) {
            (None, Some(Value::Bool(sent))) => (RowOrigin::Plan, sent),
            (Some(_), None) => (RowOrigin::Support, false),
            _ => return None,
        };
        let act = operation.act.as_str();
        if !under_way
            || !operation.open
            || operation.parent.or(Some(row.operation_id)) != self.current
            || row.origin != Some(origin)
            || row.line != operation.line
            || operation.identity["kind"] != row.kind.as_str()
            || (operation.sent && !sent)
            // Only a declaration declares, and it never acts.
            || (act == "echo") != (row.outcome == "declared")
            || (act == "echo" && sent)
            || (act != "press-double" && row.taps.is_some())
            || (act != "draw" && row.unverified_draw)
            || payload["block"] != ""
            || payload["text"] != ""
            || LEDGER_ONLY.iter().any(|key| payload.get(key).is_some())
        {
            return None;
        }
        operation.sent = sent;
        operation.failed = row.outcome == "fail";
        operation.open = row.outcome == "retry";
        operation.unproven = act == "draw" && (operation.failed || row.unverified_draw);
        self.rows.push(payload.clone());
        Some(())
    }

    fn running(&self) -> Option<&Operation> {
        self.operations.get(&self.current?)
    }

    // What the stream alone shows when no result is believed. After a broken line it shows too little to
    // tell whether a step acted.
    pub(crate) fn unexplained(&self, broken: bool) -> WalkFacts {
        let acted = |step: &Operation| step.open || (step.failed && step.sent);
        WalkFacts {
            unsettled: (broken && self.admitted) || self.running().is_some_and(acted),
            ..WalkFacts::default()
        }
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
        let stop: Option<Stop> = taken(fields, "stop")?;
        let lost: Option<bool> = taken(fields, "lost")?;
        let refused = fields.get("verdict")? == "REFUSED";
        let text = |key: &str| fields.get(key).and_then(Value::as_str);
        let code = text("code").unwrap_or("").to_string();
        let ledger = fields.contains_key("steps");
        // A finished walk always accounts for its questions, even when it asked none.
        let asked = match fields.get("jev") {
            Some(raw) => calls::rollup(raw)?,
            None if ledger => return None,
            None => self.preflight_calls(),
        };
        let allowed = self
            .operations
            .values()
            .map(|operation| operation.asks.as_slice());
        let known: &[&str] = if ledger { &WALKED } else { &ENDED };
        let restart: Option<Option<AttachRestart>> = fields.get("attachRestart").map(exact);
        let press = match stop {
            None => {
                let pressed = |step: &Operation| step.failed && step.act.starts_with("press");
                refused && self.running().is_some_and(pressed)
            }
            Some(stop) => self.admitted && stop == Stop::Cancel,
        };
        if !calls::walk(&asked.call_details, &self.prefix, allowed)
            || fields.keys().any(|key| !known.contains(&key.as_str()))
            || ["code", "message", "lease"].iter().any(|key| text(key).is_some() != refused)
            || (refused && fields["lease"] != self.lease.as_str())
            // Only a finished walk knows more of its video than that nobody checked it.
            || (!ledger && text("videoPublication") != Some("unknown"))
            || (fields.contains_key("pressEvidence") && (self.android || !press))
            || (fields.contains_key("playProtect") && !self.android)
            || restart.is_some_and(|told| self.android || told.is_none())
            || (fields.contains_key("admission") && stop.is_some())
            || lost.is_some_and(|lost| !lost || !self.admitted || stop.is_none())
            || (stop.is_some() && (ledger || remedy.is_some()))
            || unconfirmed.is_some() != (code == UNCONFIRMED)
        {
            return None;
        }
        let agrees = match stop {
            Some(Stop::Cancel) => true,
            // Narrower than withholds_command_output: a mocked run never answers requests, so only
            // private inputs give it a privacy to protect and a teardown of its own.
            Some(_) => capture_input_scope().is_some_and(|scope| scope.has_namespace()),
            None if ledger => self.admitted && self.walked(fields, &code)?,
            None => !self.admitted,
        };
        if !agrees {
            return None;
        }
        fields.insert("jev".into(), serde_json::to_value(asked).ok()?);
        if refused {
            let (code, message) = match stop.map(Stop::told) {
                Some((told, message)) => {
                    (code == told).then(|| (told, Some(message.to_string())))?
                }
                None => self.shown(&code, remedy, unconfirmed)?,
            };
            if mock_build_refusal(code).is_some() && fields.contains_key("admission") {
                return None;
            }
            fields.insert("code".into(), code.into());
            if let Some(message) = message {
                fields.insert("message".into(), message.into());
            }
        }
        Some(WalkFacts {
            remedy,
            lost: lost == Some(true) || code == LOST,
            unsettled: self
                .running()
                .is_some_and(|step| step.open || (!ledger && step.failed && step.sent)),
        })
    }

    // A finished walk's ledger: exactly the rows the stream showed, and an outcome they explain.
    fn walked(&self, fields: &Map<String, Value>, code: &str) -> Option<bool> {
        let steps = fields.get("steps")?.as_array()?;
        let blocks: Vec<BlockResult> = exact(fields.get("blocks")?)?;
        Some(
            steps.len() == self.rows.len()
                && steps
                    .iter()
                    .zip(&self.rows)
                    .all(|(step, seen)| streamed(step).as_ref() == Some(seen))
                // A mocked walk replays and saves nothing, so its blocks were all just walked.
                && blocks.iter().all(|block| {
                    block.source == "discovered"
                        && block.saved.is_none()
                        && block.unsavable.is_none()
                        && (fields["verdict"] != "PASS" || block.outcome != "fail")
                })
                && fields.get("path")? == "walk"
                && self.explained(fields, code)?,
        )
    }

    // Whether the rows show what the ledger says ended the walk, and at which line.
    fn explained(&self, fields: &Map<String, Value>, code: &str) -> Option<bool> {
        let verdict = fields["verdict"].as_str()?;
        let failure = fields.get("failure");
        let line = match failure {
            Some(failure) => Some(failure.get("step")?.as_u64()?),
            None => None,
        };
        let named = [fields.get("refusedPlanLine"), fields.get("refusedLineSent")];
        let hidden = failure.is_some_and(|failure| failure["cause"] == "keyboard_hide");
        let running = self.running();
        // The plan step that failed is the one the outcome names, with the send its rows counted.
        if let Some(step) = running.filter(|step| step.failed) {
            let (at, sent) = (json!(step.line), json!(true));
            return Some(
                line == Some(step.line)
                    && (!hidden || step.act == "keyboard-hide")
                    && match verdict {
                        "FAIL" => named == [None, None],
                        "REFUSED" => {
                            code != COVERAGE_LOST
                                && named == [Some(&at), step.sent.then_some(&sent)]
                        }
                        _ => false,
                    },
            );
        }
        // No plan step failed: the walk passed, lost its React coverage or its app, or broke off.
        let settled = running.is_none_or(|step| !step.open);
        let broke_off = running.map_or(0, |step| step.line);
        let gap = self.coverage_gap();
        let passed = settled && self.rows.iter().all(|row| row["outcome"] != "fail");
        Some(
            named == [None, None]
                && failure.is_none_or(|failure| !hidden && failure.get("kind").is_none())
                && match (verdict, line) {
                    ("PASS", None) => passed && gap.is_none(),
                    ("REFUSED", None) => code == LOST && passed && gap.is_none(),
                    ("REFUSED", Some(_)) if code == COVERAGE_LOST => passed && line == gap,
                    ("REFUSED", Some(at)) => code == LOST && (at == broke_off || line == gap),
                    ("FAIL", Some(at)) => at == broke_off,
                    _ => false,
                },
        )
    }

    // The first line whose React coverage was lost, when the walk never got it back.
    fn coverage_gap(&self) -> Option<u64> {
        let last = self
            .rows
            .iter()
            .rev()
            .find_map(|row| row.get("reactConnections")?.as_array()?.last());
        let lost = |row: &&Value| row["reactCoverage"] == "lost";
        let first = self.rows.iter().find(lost)?;
        last.is_none_or(|event| event != "reconnected")
            .then(|| first["line"].as_u64())?
    }

    // The code and, where the child's own text must not be repeated, the message the CLI shows instead.
    // None when the core cannot refuse this way at this point of the walk.
    fn shown<'a>(
        &self,
        code: &'a str,
        remedy: Option<MockRemedy>,
        unconfirmed: Option<Unconfirmed>,
    ) -> Option<(&'a str, Option<String>)> {
        if let Some((_, detail, _)) = super::refusal(code) {
            if remedy.is_some() || (code == LOST) != self.admitted {
                return None;
            }
            let Some(Unconfirmed { reason, attempts }) = unconfirmed else {
                return Some((code, Some(detail.to_string())));
            };
            let counted = match reason.as_str() {
                "absent" | "invalid" | "mismatch" => 1..=2,
                "disconnected" | "timeout" | "world-changed" => 0..=2,
                _ => return None,
            };
            return counted.contains(&attempts).then(|| {
                (
                    code,
                    Some(format!("{detail} (reason={reason}, attempts={attempts})")),
                )
            });
        }
        match self.ending().reaches(code, remedy) {
            Some(true) => {
                let fixed = mock_build_refusal(code).map(|(detail, _)| detail.to_string());
                Some((code, fixed))
            }
            None if remedy.is_none() => {
                let message = "the core child refused the mocked run";
                Some(("CORE_REFUSED", Some(message.to_string())))
            }
            _ => None,
        }
    }

    fn ending(&self) -> MockEnding<'_> {
        let steps = |support: bool| {
            self.operations.values().rev().filter(move |step| {
                step.parent.is_some() == support && (!support || step.parent == self.current)
            })
        };
        // The last drawing, unless a later step got past it and so proved it; a declaration proves nothing.
        let undrawn = |support: bool| {
            steps(support)
                .find(|step| step.act == "draw" || !(step.failed || step.act == "echo"))
                .is_some_and(|step| step.unproven)
        };
        let nested = steps(true).next().filter(|step| step.failed);
        let acts = self.running().into_iter().chain(nested);
        MockEnding {
            android: self.android,
            acts: self
                .admitted
                .then(|| acts.map(|step| step.act.as_str()).collect()),
            plan_undrawn: undrawn(false),
            login_undrawn: undrawn(true),
            link_passed: steps(false)
                .any(|step| step.act == "link" && !step.open && !step.failed),
        }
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
    let question = if matches!(kind, "wait" | "scroll") {
        "visibility"
    } else {
        "target"
    };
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
            "firstTouchTaken":true,"retryCause":"DEV_REDBOX","devError":{"variant":"redbox","dismissal":1},
            "scrollDetail":{"status":"no_visible_change","attempts":2},"scrollBand":{"status":"clear"},
            "groundProof":{"status":"no-witness"},"implicitWaitMs":9,
            "interruption":{"considered":true,"outcome":"vetoed"},"overlayChecks":[],
            "collapsed":[{"ref":"@e1","kind":"text","into":"@e2"}],"taps":2,
            "candidateExclusions":[{"ref":"@e3","kind":"button","reason":"static-text"}],
            "coveredBy":{"ref":"@e4","kind":"image","frame":RECT},"inconclusivePresses":{"absent":1},
            "pressOutcomeUnknown":1,"link":{"start":"open","prompt":"none"},"drawnText":"unread","drawnCause":"not-a-cut","coverUnproven":"suspect"}"#
            .replace("RECT", rect);
        let row: serde_json::Value = serde_json::from_str(&row).unwrap();
        // Every key of the core's ledger row but `requestFault`, which no mocked row may carry.
        assert_eq!(row.as_object().unwrap().len(), 45);
        let core = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../qaren-core/dist/qa/walker.js"
        );
        let output = std::process::Command::new("node")
            .args(["--input-type=module", "-e"])
            .arg("const { valueFree } = await import(process.argv[1]); process.stdout.write(JSON.stringify(valueFree(JSON.parse(process.argv[2]))));")
            .args([core, &row.to_string()])
            .output()
            .expect("node runs");
        let told: serde_json::Value =
            serde_json::from_slice(&output.stdout).expect("the core strips it");
        assert_eq!(super::streamed(&row), Some(told));
    }
}
