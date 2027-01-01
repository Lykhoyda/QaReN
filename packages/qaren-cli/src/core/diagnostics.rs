use serde_json::{Map, Value};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

fn clean_target_miss(fields: &Map<String, Value>) -> Option<Value> {
    if fields.keys().any(|key| {
        !["kind", "line", "reason", "truncated", "candidates", "labelsWithheld"]
            .contains(&key.as_str())
    }) {
        return None;
    }
    let line = fields.get("line")?.as_u64()?;
    if line == 0 || line > MAX_NUMBER as u64 {
        return None;
    }
    let reason = fields.get("reason")?.as_str()?;
    if ![
        "absent",
        "only-in-aggregated-label",
        "not-scrollable",
        "present-but-unavailable",
        "evidence-incomplete",
    ]
    .contains(&reason)
    {
        return None;
    }
    let candidates = fields.get("candidates")?.as_array()?;
    if candidates.len() > 20 {
        return None;
    }
    let labels_withheld = match fields.get("labelsWithheld") {
        None => false,
        Some(Value::Bool(true)) => true,
        _ => return None,
    };
    let mut clean_candidates = Vec::new();
    for candidate in candidates {
        let candidate = candidate.as_object()?;
        if candidate
            .keys()
            .any(|key| !["identifier", "label", "match", "aggregated"].contains(&key.as_str()))
        {
            return None;
        }
        let matching = candidate.get("match")?.as_str()?;
        if !["exact", "inside-label", "near"].contains(&matching) {
            return None;
        }
        let mut clean = Map::new();
        clean.insert("match".into(), matching.into());
        clean.insert(
            "aggregated".into(),
            candidate.get("aggregated")?.as_bool()?.into(),
        );
        for key in ["identifier", "label"] {
            if let Some(value) = candidate.get(key) {
                let text = value.as_str()?;
                if text.encode_utf16().count() > 256 || (labels_withheld && text != "•••") {
                    return None;
                }
                clean.insert(
                    key.into(),
                    crate::redact::redact_inputs(&crate::redact::redact_secrets(text))
                        .chars()
                        .take(256)
                        .collect::<String>()
                        .into(),
                );
            }
        }
        clean_candidates.push(Value::Object(clean));
    }
    let mut event = serde_json::json!({
        "kind": "target-miss", "line": line, "reason": reason,
        "truncated": fields.get("truncated")?.as_bool()?, "candidates": clean_candidates,
    });
    if labels_withheld {
        event["labelsWithheld"] = true.into();
    }
    Some(event)
}

fn clean_label_provenance(fields: &Map<String, Value>) -> Option<Value> {
    let line = fields.get("line")?.as_u64()?;
    if line == 0 || line > MAX_NUMBER as u64 {
        return None;
    }
    let mut clean = Map::new();
    clean.insert("kind".into(), "label-provenance".into());
    clean.insert("line".into(), line.into());
    clean.insert(
        "requested".into(),
        fields.get("requested")?.as_bool()?.into(),
    );
    for key in ["sampleCount", "nodeIndex"] {
        let value = fields.get(key)?;
        if !value.is_null() && value.as_u64().filter(|n| *n <= MAX_NUMBER as u64).is_none() {
            return None;
        }
        clean.insert(key.into(), value.clone());
    }
    if let Some(indices) = fields.get("directLabelIndices") {
        let indices = indices.as_array()?;
        if indices.len() > 64
            || indices.iter().enumerate().any(|(offset, index)| {
                index.as_u64().filter(|n| *n <= MAX_NUMBER as u64).is_none()
                    || indices[..offset].contains(index)
            })
        {
            return None;
        }
        clean.insert("directLabelIndices".into(), indices.clone().into());
    }
    let deadline = fields.get("deadlineExpired")?;
    if !deadline.is_null() && !deadline.is_boolean() {
        return None;
    }
    clean.insert("deadlineExpired".into(), deadline.clone());
    let outcome = fields.get("outcome")?.as_str()?;
    if ![
        "available",
        "unavailable",
        "ref-unavailable",
        "process-mismatch",
        "malformed",
        "read-failed",
        "adapter-unavailable",
        "baseline-unavailable",
        "identity-mismatch",
        "source-changed",
        "observation-unavailable",
        "deadline",
        "deadline-clean",
        "not-hittable",
        "match-count-mismatch",
        "post-hit-mismatch",
        "read-unavailable",
        "ineligible",
        "enumeration-incomplete",
        "clipped",
        "keyboard-covered",
        "empty-frame",
        "ambiguous-descriptor",
    ]
    .contains(&outcome)
    {
        return None;
    }
    clean.insert("outcome".into(), outcome.into());
    if let Some(resolved_by) = fields.get("resolvedBy") {
        let valid = match resolved_by.as_str()? {
            "containment" => outcome == "deadline-clean",
            "aggregate-visibility" => {
                outcome == "unavailable" && fields.get("requested")?.as_bool()? == false
            }
            _ => false,
        };
        if !valid {
            return None;
        }
        clean.insert("resolvedBy".into(), resolved_by.clone());
    }
    let names = fields.get("differedFields")?.as_array()?;
    let allowed = [
        "type",
        "identifier",
        "label",
        "value",
        "frame",
        "enabled",
        "depth",
        "parentIndex",
        "labelSource",
        "selected",
        "secure",
        "editable",
        "visibleToUser",
        "clickable",
    ];
    if names.len() > allowed.len() {
        return None;
    }
    for (index, name) in names.iter().enumerate() {
        if !allowed.contains(&name.as_str()?) || names[..index].contains(name) {
            return None;
        }
    }
    clean.insert("differedFields".into(), names.clone().into());
    Some(clean.into())
}

const MAX_NUMBER: f64 = 9_007_199_254_740_991.0;
const STAGES: &[&str] = &[
    "walk",
    "pace",
    "capture",
    "native-total",
    "native-reread",
    "native-production",
    "native-initial-eligibility",
    "native-preparation",
    "native-enumeration",
    "native-observation",
    "native-final-eligibility",
    "native-revalidation",
    "native-readiness",
    "native-transport",
    "native-decode",
    "native-presence-v2",
    "native-read-only-v1",
    "react-private",
    "join-private",
    "privacy-history",
    "decision",
    "jev-attempt",
    "jev-validation",
    "jev-backoff",
    "screenshot",
    "cover-layout",
    "cover-reading",
    "cache-reuse",
    "mutation",
    "authorization",
    "refresh",
    "reask",
    "replay",
    "expiry",
    "readback",
    "settle-readback",
    "type-call",
    "type-readback",
    "relayout-retap",
    "settle",
    "keyboard",
    "relaunch",
    "admission",
    "manifest-probe",
    "dev-client-relaunch",
    "runner-post-mortem",
    "dispatch-bind",
    "dispatch-native",
    "dispatch-settle",
    "dispatch-health",
    "dispatch-readback",
    "overflow",
];
const CODES: &[&str] = &[
    "ACCEPTED",
    "COMPLETED",
    "EVIDENCE_EXPIRED",
    "ITEM_DEADLINE_EXCEEDED",
    "ACTION_INTERRUPTED",
    "ACTION_CONTEXT_CHANGED",
    "RUN_CANCELLED",
    "ACTION_OUTCOME_UNCERTAIN",
    "TARGET_MOVED_BEFORE_DISPATCH",
    "CENTRE_COVERED",
    "SCREEN_EVIDENCE_INCOMPLETE",
    "MOCK_SCENARIO_LOST",
];
const NATIVE_CODES: &[&str] = &[
    "ACTION_CONTEXT_CHANGED",
    "KEYBOARD_TARGET_STALE",
    "STALE_REF",
    "NO_TEXT_INPUT_TARGET",
    "TEXT_TARGET_FOCUS_FAILED",
    "OUTSIDE_APP_WINDOW",
    "RUNNER_OWNERSHIP_MISMATCH",
    "INTERACTION_NOT_ACTUATED",
    "KEYBOARD_RELAYOUT_REQUIRED",
    "RUNNER_TIMEOUT",
    "RUNNER_PROTOCOL_MISMATCH",
];
const NATIVE_READINESS_REASONS: &[&str] = &[
    "alive",
    "dead",
    "health",
    "authority-mismatch",
    "legacy",
    "protocol-older",
    "protocol-newer",
    "version-skew",
    "missing-commands",
    "missing-features",
    "unknown",
];
const HEALTH_DETAILS: &[&str] = &[
    "refused",
    "reset",
    "abort",
    "http-4xx",
    "http-5xx",
    "body-not-ok",
    "wedged",
    "transport-timeout",
    "http-protocol",
    "other",
];
const RUNNER_SIGNALS: &[&str] = &[
    "SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGQUIT", "SIGABRT", "SIGTRAP", "SIGSEGV", "SIGBUS",
    "SIGPIPE", "other",
];
const POST_MORTEM_FIELDS: &[&str] = &[
    "hostChild",
    "exitCode",
    "exitSignal",
    "appProcess",
    "markerReady",
    "markerWaiting",
    "markerWaitResult",
    "markerListenerFailed",
    "markerSendFailed",
    "markerIssueContained",
    "markerTestIssue",
    "markerTestFailed",
];

const ADMISSION_BOUNDARIES: &[&str] = crate::failure::admission::BOUNDARIES;
const ADMISSION_COMPLETED: &[&str] = &[
    "attach",
    "bundle_ready",
    "foreign_driver",
    "open",
    "prove",
    "relaunch",
    "retry_wait",
    "none",
];
const ADMISSION_INNER: &[&str] = crate::failure::admission::INNER;
const ADMISSION_KEYS: &[&str] = &[
    "admission",
    "attempt",
    "lastStarted",
    "lastCompleted",
    "attachStage",
    "inner",
    "relaunches",
    "relaunchFailed",
    "relaunchBlocked",
    "liveness",
    "bundleRequest",
    "bundleBuilt",
    "elapsedMs",
    "attachBudgetMs",
    "walkBudgetMs",
    "targetsTotal",
    "devTrue",
    "devFalse",
    "devUndefined",
    "devUnknown",
    "foreignPages",
    "sameNameDevices",
    "remainingMs",
];

fn clean_press_retry(fields: &Map<String, Value>) -> Option<Value> {
    if fields.len() != 15
        || !(1..=MAX_NUMBER as u64).contains(&fields.get("line")?.as_u64()?)
        || !(1..=MAX_NUMBER as u64).contains(&fields.get("operationId")?.as_u64()?)
    {
        return None;
    }
    let started = fields.get("readsStarted")?.as_u64()?;
    let admitted = fields.get("readsAdmitted")?.as_u64()?;
    let proof = fields.get("proofReads")?.as_u64()?;
    let outcome = fields.get("outcome")?.as_str()?;
    let confirming = fields.get("confirmingRead")?.as_bool()?;
    if started > 8 + u64::from(confirming) || admitted > started || proof > admitted || proof > 2
        || (outcome == "passed-late" && proof != 2)
        || !matches!(outcome, "passed-late" | "dialog-interrupted" | "capture-refused" | "process-ended" | "render-error"
            | "press-retry-screen-changed" | "press-retry-target-changed"
            | "press-retry-no-effect" | "press-retry-keyboard-closed" | "press-retry-evidence-unavailable")
        || !matches!(fields.get("firstDisposition")?.as_str()?, "none" | "possible" | "observed" | "unknown")
        || fields.get("networkIdle")?.as_str()? != "unknown"
    {
        return None;
    }
    for key in ["screenChanged", "targetChanged", "initialUnchanged", "initialDialog", "readOverran"] {
        fields.get(key)?.as_bool()?;
    }
    Some(Value::Object(fields.clone()))
}

fn clean_mock_phase(fields: &Map<String, Value>) -> Option<Value> {
    let whole = match fields.get("phase")?.as_str()? {
        "overlay-settled" => fields.get("reloaded")?.is_boolean() && fields.len() == 3,
        "marker-confirmed" | "admitted" => fields.len() == 2,
        _ => false,
    };
    whole.then(|| Value::Object(fields.clone()))
}

#[cfg(test)]
fn clean(value: &Value) -> Option<Value> {
    clean_for_run(value, false)
}

fn clean_for_run(value: &Value, allow_mock_phase: bool) -> Option<Value> {
    let fields = value.as_object()?;
    let raw_kind = fields.get("kind")?.as_str()?;
    if raw_kind == "mock-phase" {
        return allow_mock_phase
            .then(|| clean_mock_phase(fields))
            .flatten();
    }
    if raw_kind == "press-retry" {
        return clean_press_retry(fields);
    }
    if raw_kind == "fill-privacy" {
        if fields
            .keys()
            .any(|key| !["kind", "line", "cause", "privateValue"].contains(&key.as_str()))
        {
            return None;
        }
        let line = fields.get("line")?.as_u64()?;
        let cause = fields.get("cause")?.as_str()?;
        if line == 0
            || line > MAX_NUMBER as u64
            || ![
                "secure-field",
                "unreadable-check-subject",
                "label-may-be-value",
            ]
            .contains(&cause)
        {
            return None;
        }
        return Some(serde_json::json!({
            "kind": raw_kind, "line": line, "cause": cause,
            "privateValue": fields.get("privateValue")?.as_bool()?,
        }));
    }
    if raw_kind == "media-withheld" {
        let scope = fields.get("scope")?.as_str()?;
        if !["screenshots", "video"].contains(&scope) {
            return None;
        }
        let line = fields.get("line")?.as_u64()?;
        if line > MAX_NUMBER as u64 {
            return None;
        }
        let cause = fields.get("cause")?.as_object()?;
        let reason: super::WithholdCause =
            serde_json::from_value(cause.get("reason")?.clone()).ok()?;
        let mut clean_cause = serde_json::json!({"reason": reason});
        if let Some(kind) = cause.get("kind") {
            if reason != super::WithholdCause::GenericValue {
                return None;
            }
            let kind: super::MediaKind = serde_json::from_value(kind.clone()).ok()?;
            clean_cause["kind"] = serde_json::to_value(kind).ok()?;
        }
        if let Some(source) = cause.get("source") {
            if reason != super::WithholdCause::Echo {
                return None;
            }
            let source: super::MediaSource = serde_json::from_value(source.clone()).ok()?;
            clean_cause["source"] = serde_json::to_value(source).ok()?;
        }
        return Some(
            serde_json::json!({"kind": raw_kind, "scope": scope, "cause": clean_cause, "line": line}),
        );
    }
    let carrier_kind = [
        "input", "other", "text", "button", "cell", "image", "switch", "link",
    ]
    .contains(&raw_kind);
    if carrier_kind
        && (fields.get("stage")?.as_str()? != "screenshot"
            || fields.get("outcome")?.as_str()? != "withheld")
    {
        return None;
    }
    let kind = if carrier_kind { "metric" } else { raw_kind };
    if kind == "label-provenance" {
        return clean_label_provenance(fields);
    }
    if kind == "target-miss" {
        return clean_target_miss(fields);
    }
    let (required, optional): (&[&str], &[&str]) = match kind {
        "metric" => (
            &["stage", "edge", "outcome", "at"],
            &[
                "line",
                "observation",
                "ms",
                "useMs",
                "ageMs",
                "count",
                "resets",
                "nextLine",
                "presence",
                "budgetMs",
                "appliedBudgetMs",
                "moved",
                "maxDelta",
                "method",
                "settled",
                "hierarchyChanged",
                "event",
                "proof",
                "keyboard",
                "relaunch",
                "reapDisposition",
                "readinessReason",
                "withheld",
                "source",
                "admission",
                "attempt",
                "lastStarted",
                "lastCompleted",
                "attachStage",
                "inner",
                "relaunches",
                "relaunchFailed",
                "relaunchBlocked",
                "liveness",
                "bundleRequest",
                "bundleBuilt",
                "elapsedMs",
                "attachBudgetMs",
                "walkBudgetMs",
                "targetsTotal",
                "devTrue",
                "devFalse",
                "devUndefined",
                "devUnknown",
                "foreignPages",
                "sameNameDevices",
                "remainingMs",
                "healthDetail",
                "hostChild",
                "exitCode",
                "exitSignal",
                "appProcess",
                "markerReady",
                "markerWaiting",
                "markerWaitResult",
                "markerListenerFailed",
                "markerSendFailed",
                "markerIssueContained",
                "markerTestIssue",
                "markerTestFailed",
            ],
        ),
        "timing" => (
            &[
                "stage",
                "code",
                "line",
                "at",
                "acquisitionMs",
                "observationAgeMs",
            ],
            &[
                "authorizations",
                "observation",
                "nativeCode",
                "nativeMutation",
                "refusalStage",
                "mutating",
                "action",
                "ok",
                "resultCode",
                "branch",
                "keyboardVisible",
                "centreInsideKeyboard",
                "viewportOutside",
            ],
        ),
        "block-outcome" => (&["line", "outcome"], &[]),
        "interruption-rejected" => (&["line", "veto", "exactDeclineCount"], &["targetIndex"]),
        "login-outcome" => (&["outcome"], &[]),
        _ => return None,
    };
    if required.iter().any(|key| !fields.contains_key(*key)) {
        return None;
    }
    let centre_fields = ["branch", "keyboardVisible", "centreInsideKeyboard", "viewportOutside"];
    if centre_fields.iter().any(|key| fields.contains_key(*key))
        && (kind != "timing"
            || fields.get("code")?.as_str()? != "CENTRE_COVERED"
            || fields.get("stage")?.as_str()? != "decision"
            || !centre_fields.iter().all(|key| fields.contains_key(*key)))
    {
        return None;
    }
    let mut clean = Map::new();
    clean.insert("kind".into(), raw_kind.into());
    for (key, value) in fields {
        if key == "kind" {
            continue;
        }
        if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            return None;
        }
        if ["withheld", "source"].contains(&key.as_str())
            && (kind != "metric"
                || fields.get("stage")?.as_str()? != "screenshot"
                || fields.get("outcome")?.as_str()? != "withheld")
        {
            return None;
        }
        if key == "resets" && fields.get("stage")?.as_str()? != "native-preparation" {
            return None;
        }
        if key == "readinessReason"
            && (fields.get("stage")?.as_str()? != "native-readiness"
                || fields.get("edge")?.as_str()? != "end")
        {
            return None;
        }
        if key == "healthDetail"
            && (fields.get("stage")?.as_str()? != "native-readiness"
                || fields.get("edge")?.as_str()? != "end"
                || fields.get("readinessReason")?.as_str()? != "health")
        {
            return None;
        }
        if POST_MORTEM_FIELDS.contains(&key.as_str())
            && fields.get("stage")?.as_str()? != "runner-post-mortem"
        {
            return None;
        }
        if ADMISSION_KEYS.contains(&key.as_str())
            && (fields.get("stage")?.as_str()? != "admission"
                || fields.get("edge")?.as_str()? != "point")
        {
            return None;
        }
        if key == "relaunchFailed" {
            clean.insert(key.clone(), value.as_bool()?.into());
            continue;
        }
        if ["keyboardVisible", "centreInsideKeyboard", "viewportOutside"].contains(&key.as_str()) {
            if !value.is_null() && !value.is_boolean() {
                return None;
            }
            clean.insert(key.clone(), value.clone());
            continue;
        }
        let words: Option<&[&str]> = match key.as_str() {
            "branch" => Some(&["none", "viewport", "keyboard", "overlay"]),
            "stage" if kind == "metric" => Some(STAGES),
            "stage" => Some(&["decision", "dispatch"]),
            "relaunch" if kind == "metric" => Some(&["attempted", "ready", "failed", "timeout"]),
            "reapDisposition" if kind == "metric" => {
                Some(&["reaped", "already-absent", "replacement-preserved"])
            }
            "edge" => Some(&["start", "end", "point"]),
            "veto" => Some(&[
                "front",
                "coverage",
                "current-target",
                "uncovered-target",
                "later-target",
                "previous-plan-press",
                "no-candidate",
            ]),
            "outcome" if kind == "metric" => {
                Some(&["ok", "failed", "unknown", "withheld", "unavailable"])
            }
            "outcome" => Some(&["pass", "fail", "refused"]),
            "action" => Some(&[
                "press",
                "fill",
                "type",
                "scroll",
                "back",
                "dialog",
                "dismiss-keyboard",
                "blur",
                "keyboard-hide",
                "draw",
                "open-link",
            ]),
            "resultCode" => Some(&[
                "KEYBOARD_DISMISS_FAILED",
                "FOCUS_TARGET_OCCLUDED",
                "OUTSIDE_APP_WINDOW",
                "NO_TEXT_INPUT_TARGET",
                "TEXT_ENTRY_UNVERIFIED",
                "RUN_CANCELLED",
                "SYSTEM_ALERT_INTERRUPTION",
                "SYSTEM_ALERT_UNREADABLE",
                "OTHER",
            ]),
            "code" => Some(CODES),
            "nativeCode" => Some(NATIVE_CODES),
            "refusalStage" => Some(&["dispatch-error", "native-response", "settle"]),
            "method" => Some(&[
                "window-gate",
                "screen-static",
                "snapshot-eq",
                "timeout",
                "unknown",
            ]),
            "event" => Some(&["shown", "hidden", "relayout"]),
            "proof" => Some(&["focused", "not-proven"]),
            "settled" | "hierarchyChanged" if !value.is_boolean() => Some(&["unknown"]),
            "nativeMutation" => Some(&["none", "observed", "possible"]),
            "withheld" => Some(&[
                "runtime-input",
                "concealed-fill",
                "secure-field",
                "input-value",
                "generic-value",
                "code-row",
                "echo",
                "continued-private",
                "unread-secure",
                "run-policy",
                "physical-device",
                "request-fixture",
                "listed-private",
                "listed-unread",
            ]),
            "source" => Some(&[
                "typed",
                "observed",
                "concealed",
                "secret",
                "code",
                "input",
                "listed-text",
            ]),
            "readinessReason" => Some(NATIVE_READINESS_REASONS),
            "admission" => Some(&["retry", "cancelled", "refused"]),
            "lastStarted" => Some(ADMISSION_BOUNDARIES),
            "lastCompleted" => Some(ADMISSION_COMPLETED),
            "attachStage" => Some(&["wait_targets", "connect_exact"]),
            "inner" => Some(ADMISSION_INNER),
            "liveness" => Some(&["not_probed", "alive", "dead", "probe_failed"]),
            "bundleRequest" => Some(&["received", "not_received", "unknown", "probe_failed"]),
            "bundleBuilt" => Some(crate::failure::admission::BUNDLE_BUILT),
            "relaunchBlocked" => Some(crate::failure::admission::RELAUNCH_BLOCKED),
            "healthDetail" => Some(HEALTH_DETAILS),
            "hostChild" => Some(&["alive", "exited", "unknown"]),
            "exitSignal" => Some(RUNNER_SIGNALS),
            "appProcess" => Some(&["same", "changed", "absent", "unknown"]),
            _ => None,
        };
        if let Some(words) = words {
            let word = words.iter().find(|&&word| value.as_str() == Some(word))?;
            clean.insert(key.clone(), (*word).into());
        } else if ["settled", "hierarchyChanged", "keyboard", "mutating", "ok"]
            .contains(&key.as_str())
        {
            clean.insert(key.clone(), value.as_bool()?.into());
        } else {
            let number = value.as_f64()?;
            if !number.is_finite()
                || !(0.0..=MAX_NUMBER).contains(&number)
                || (["block-outcome", "interruption-rejected"].contains(&kind)
                    && key == "line"
                    && number == 0.0)
                || ((kind == "interruption-rejected"
                    || key == "resets"
                    || ADMISSION_KEYS.contains(&key.as_str()))
                    && number.fract() != 0.0)
            {
                return None;
            }
            clean.insert(key.clone(), value.clone());
        }
    }
    Some(clean.into())
}

pub(super) struct Sink {
    file: Option<File>,
    path: PathBuf,
    log: PathBuf,
    events: usize,
    outcomes: usize,
    allow_mock_phase: bool,
}

impl Sink {
    #[cfg(test)]
    pub(super) fn new(log: &Path) -> Self {
        Self::new_for_run(log, false)
    }

    pub(super) fn new_for_run(log: &Path, allow_mock_phase: bool) -> Self {
        let path = log.with_file_name("core-diagnostics.jsonl");
        Self {
            file: crate::redact::withholds_command_output()
                .then(|| private_file(&path))
                .flatten(),
            path,
            log: log.to_path_buf(),
            events: 0,
            outcomes: 0,
            allow_mock_phase,
        }
    }

    pub(super) fn accept(&mut self, payload: &Value) {
        let Some(event) = clean_for_run(payload, self.allow_mock_phase) else {
            return;
        };
        if self.file.is_none()
            && (matches!(
                event["kind"].as_str(),
                Some(
                    "target-miss"
                        | "media-withheld"
                        | "label-provenance"
                        | "interruption-rejected"
                        | "press-retry"
                        | "mock-phase"
                )
            ) || (event["kind"] == "timing"
                && event["code"] == "CENTRE_COVERED"
                && event.get("branch").is_some())
                || (event["kind"] == "metric"
                && matches!(
                    event["stage"].as_str(),
                    Some("native-reread" | "manifest-probe" | "dev-client-relaunch")
                )))
        {
            self.file = private_file(&self.path);
        }
        let Some(file) = &mut self.file else {
            return;
        };
        let outcome = matches!(
            payload["kind"].as_str(),
            Some("block-outcome" | "login-outcome")
        );
        let (count, limit) = if outcome {
            (&mut self.outcomes, 10_000)
        } else {
            (&mut self.events, 20_000)
        };
        if *count >= limit {
            return;
        }
        *count += 1;
        if let Ok(line) = serde_json::to_string(&event) {
            let _ = writeln!(file, "{line}");
            if event["kind"] == "media-withheld" {
                let mut record = event["cause"].clone();
                record["v"] = 1.into();
                record["scope"] = event["scope"].clone();
                record["line"] = event["line"].clone();
                if let Some(mut log) = private_file(&self.log) {
                    // The reader's log step appends to this file from a process of its own, so a second write, even one
                    // for the line end alone, can come after one of its lines.
                    let _ = log.write_all(format!("media-withheld {record}\n").as_bytes());
                }
            }
        }
    }
}

fn private_file(path: &Path) -> Option<File> {
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).ok()
}

#[cfg(test)]
mod tests {
    use super::clean;
    use serde_json::json;

    #[test]
    fn ai795_mask_marker_and_candidate_names_stay_value_free() {
        let event = json!({
            "kind": "target-miss", "line": 2, "reason": "present-but-unavailable",
            "truncated": false, "labelsWithheld": true,
            "candidates": [{ "label": "•••", "identifier": "•••", "match": "exact", "aggregated": false }],
        });
        assert_eq!(clean(&event), Some(event.clone()));
        let dir = crate::test_tmp::TestDir::new("qaren-ai795-mask");
        let mut sink = super::Sink::new(&dir.join("core.log"));
        sink.accept(&event);
        let text = std::fs::read_to_string(dir.join("core-diagnostics.jsonl")).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(text.trim()).unwrap(), event);
        for value in [json!(false), json!("private-test-value")] {
            let mut forged = event.clone();
            forged["labelsWithheld"] = value;
            assert!(clean(&forged).is_none());
        }
        for key in ["identifier", "label"] {
            let mut forged = event.clone();
            forged["candidates"][0][key] = json!("private-test-value");
            assert!(clean(&forged).is_none());
        }
    }

    // Source: a saved Android run whose core.log had a reader line between "media-withheld" and its JSON. The log step
    // appends to the same file meanwhile, so a note that takes more than one write is split sooner or later.
    #[test]
    fn a_withheld_note_reaches_a_busy_core_log_in_one_write() {
        use std::sync::atomic::{AtomicBool, Ordering};
        const READER: &str = r#"qaren-core: metric {"stage":"join-private","edge":"end","outcome":"ok","at":76603,"line":8,"observation":4,"ms":10,"v":1,"seq":46}"#;
        const NOTE: &str =
            r#"media-withheld {"line":8,"reason":"input-value","scope":"screenshots","v":1}"#;
        const NOTES: usize = 2_000;
        let event = json!({
            "kind": "media-withheld", "scope": "screenshots",
            "cause": { "reason": "input-value" }, "line": 8,
        });
        let dir = crate::test_tmp::TestDir::new("qaren-whole-notes");
        let path = dir.join("core.log");
        let mut reader = crate::exec::log::CommandLog::create(&path).unwrap();
        let mut sink = super::Sink::new(&path);
        let both_ready = std::sync::Barrier::new(2);
        let noted = AtomicBool::new(false);
        let read = std::thread::scope(|scope| {
            let reader = scope.spawn(|| {
                both_ready.wait();
                let mut lines = 0;
                while !noted.load(Ordering::Relaxed) {
                    reader.write(format!("{READER}\n").as_bytes()).unwrap();
                    lines += 1;
                }
                lines
            });
            both_ready.wait();
            for _ in 0..NOTES {
                sink.accept(&event);
            }
            noted.store(true, Ordering::Relaxed);
            reader.join().unwrap()
        });
        let log = std::fs::read_to_string(&path).unwrap();
        let broken: Vec<&str> = log.lines().filter(|line| ![READER, NOTE].contains(line)).collect();
        assert!(broken.is_empty(), "{} broken, first: {:?}", broken.len(), broken.first());
        let count = |whole: &str| log.lines().filter(|line| *line == whole).count();
        assert_eq!((count(NOTE), count(READER)), (NOTES, read));
    }

    // The approved design of named mock runs: three fixed startup facts, told only by a mocked run.
    #[test]
    fn mock_phases_are_closed_and_reach_only_a_mocked_run() {
        let whole = [
            json!({ "kind": "mock-phase", "phase": "overlay-settled", "reloaded": true }),
            json!({ "kind": "mock-phase", "phase": "marker-confirmed" }),
            json!({ "kind": "mock-phase", "phase": "admitted" }),
        ];
        for event in &whole {
            assert_eq!(super::clean_for_run(event, true).as_ref(), Some(event));
            assert_eq!(clean(event), None);
            for (key, value) in [("phase", "private"), ("reloaded", "private"), ("name", "private")] {
                let mut forged = event.clone();
                forged[key] = value.into();
                assert_eq!(super::clean_for_run(&forged, true), None, "{forged}");
            }
        }
    }

    #[test]
    fn press_retry_is_closed_and_reaches_the_no_input_sink() {
        let event = json!({
            "kind": "press-retry", "line": 1, "operationId": 1, "outcome": "passed-late",
            "readsStarted": 3, "readsAdmitted": 2, "proofReads": 2, "screenChanged": true,
            "targetChanged": false, "initialUnchanged": true, "initialDialog": false,
            "readOverran": false, "confirmingRead": false, "firstDisposition": "possible",
            "networkIdle": "unknown"
        });
        assert_eq!(clean(&event), Some(event.clone()));
        let mut interrupted = event.clone();
        interrupted["outcome"] = json!("dialog-interrupted");
        interrupted["proofReads"] = json!(0);
        assert_eq!(clean(&interrupted), Some(interrupted.clone()));
        let mut keyboard_only = interrupted.clone();
        keyboard_only["outcome"] = json!("press-retry-keyboard-closed");
        assert_eq!(clean(&keyboard_only), Some(keyboard_only.clone()));
        let mut confirmed = event.clone();
        confirmed["confirmingRead"] = json!(true);
        confirmed["readsStarted"] = json!(9);
        confirmed["readsAdmitted"] = json!(9);
        assert_eq!(clean(&confirmed), Some(confirmed.clone()));
        let mut over = confirmed.clone();
        over["readsStarted"] = json!(10);
        assert_eq!(clean(&over), None);
        let mut legacy = event.clone();
        legacy.as_object_mut().unwrap().remove("confirmingRead");
        assert_eq!(clean(&legacy), None);
        for (key, value) in [
            ("line", json!(0)), ("operationId", json!(0)), ("readsStarted", json!(1.5)),
            ("readsStarted", json!(9)), ("readsAdmitted", json!(4)), ("proofReads", json!(1)),
            ("initialDialog", json!("false")), ("outcome", json!("retry")), ("extra", json!("data")),
            ("confirmingRead", json!("true")),
        ] {
            let mut invalid = event.clone();
            invalid[key] = value;
            assert_eq!(clean(&invalid), None);
        }
        let dir = std::env::temp_dir().join(format!("qaren-press-retry-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut sink = super::Sink::new(&dir.join("core.log"));
        sink.accept(&event);
        let text = std::fs::read_to_string(dir.join("core-diagnostics.jsonl")).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(text.trim()).unwrap(), event);
        std::fs::remove_dir_all(dir).unwrap();
    }

    // Intent: a check --pace wait stays visible in the diagnostics of a run with runtime inputs.
    #[test]
    fn a_pace_wait_is_kept() {
        let event = json!({
            "kind": "metric", "stage": "pace", "edge": "end", "outcome": "ok",
            "at": 9000, "ms": 3900, "line": 4
        });
        assert_eq!(clean(&event), Some(event.clone()));
    }

    #[test]
    fn admission_metric_keeps_only_the_closed_blocked_words() {
        let mut event = json!({
            "kind": "metric", "stage": "admission", "edge": "point", "outcome": "failed", "at": 121500,
            "admission": "refused", "attempt": 4, "lastStarted": "relaunch", "lastCompleted": "retry_wait",
            "inner": "target_readiness_timeout", "relaunches": 0, "relaunchFailed": false,
            "relaunchBlocked": "driver_busy", "liveness": "alive", "bundleRequest": "not_received",
            "elapsedMs": 121500, "remainingMs": 1078500
        });
        assert_eq!(clean(&event), Some(event.clone()));
        event["relaunchBlocked"] = "device_unreadable".into();
        assert_eq!(clean(&event), Some(event.clone()));
        event["relaunchBlocked"] = "busy".into();
        assert_eq!(clean(&event), None);
        let mut elsewhere =
            json!({"kind": "metric", "stage": "settle", "edge": "end", "outcome": "ok", "at": 1});
        elsewhere["relaunchBlocked"] = "driver_busy".into();
        assert_eq!(clean(&elsewhere), None);
    }

    #[test]
    fn ai796_centre_covered_facts_are_value_free_and_decision_scoped() {
        let event = json!({
            "kind": "timing", "stage": "decision", "code": "CENTRE_COVERED",
            "line": 2, "at": 20, "acquisitionMs": 1, "observationAgeMs": 3,
            "branch": "viewport", "viewportOutside": true,
            "keyboardVisible": null, "centreInsideKeyboard": null
        });
        assert_eq!(clean(&event), Some(event.clone()));
        for (key, wrong) in [
            ("branch", json!("private-test-value")),
            ("viewportOutside", json!("true")),
            ("keyboardVisible", json!(0)),
            ("centreInsideKeyboard", json!({"value": "private-test-value"})),
            ("code", json!("ACCEPTED")),
            ("stage", json!("dispatch")),
            ("text", json!("private-test-value")),
        ] {
            let mut forged = event.clone();
            forged[key] = wrong;
            assert_eq!(clean(&forged), None, "accepted invalid {key}");
        }
        let dir = crate::test_tmp::TestDir::new("qaren-ai796-cover");
        let mut sink = super::Sink::new(&dir.join("core.log"));
        assert!(!dir.join("core-diagnostics.jsonl").exists());
        sink.accept(&event);
        let text = std::fs::read_to_string(dir.join("core-diagnostics.jsonl")).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(text.trim()).unwrap(), event);
        let mut partial = event;
        partial.as_object_mut().unwrap().remove("branch");
        assert_eq!(clean(&partial), None);
    }

    #[test]
    fn t6_dispatch_trace_keeps_only_closed_words_and_boolean_ok() {
        let event = json!({
            "kind": "timing", "stage": "dispatch", "code": "COMPLETED",
            "line": 1, "at": 10, "acquisitionMs": 2, "observationAgeMs": 8,
            "action": "press", "ok": false, "nativeMutation": "none",
            "resultCode": "KEYBOARD_DISMISS_FAILED"
        });
        assert_eq!(clean(&event), Some(event.clone()));
        for action in [
            "press",
            "fill",
            "type",
            "scroll",
            "back",
            "dialog",
            "dismiss-keyboard",
            "blur",
            "keyboard-hide",
            "draw",
        ] {
            let mut valid = event.clone();
            valid["action"] = action.into();
            assert_eq!(clean(&valid), Some(valid.clone()));
        }
        for code in [
            "KEYBOARD_DISMISS_FAILED",
            "FOCUS_TARGET_OCCLUDED",
            "OUTSIDE_APP_WINDOW",
            "NO_TEXT_INPUT_TARGET",
            "TEXT_ENTRY_UNVERIFIED",
            "RUN_CANCELLED",
            "SYSTEM_ALERT_INTERRUPTION",
            "SYSTEM_ALERT_UNREADABLE",
            "OTHER",
        ] {
            let mut valid = event.clone();
            valid["resultCode"] = code.into();
            assert_eq!(clean(&valid), Some(valid.clone()));
        }
        for (key, value) in [
            ("action", json!("private-action")),
            ("resultCode", json!("private-code")),
            ("ok", json!("false")),
        ] {
            let mut invalid = event.clone();
            invalid[key] = value;
            assert_eq!(clean(&invalid), None);
        }
    }
}
