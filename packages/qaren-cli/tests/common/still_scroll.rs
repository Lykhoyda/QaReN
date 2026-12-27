use serde_json::{json, Value};

const REASON: &str = "SCROLL_NO_VISIBLE_CHANGE: two scrolls were dispatched and the screen did not change; this is not proof that the end of the content was reached";

fn row(operation: u64, line: u64, attempt: u64, outcome: &str, t: u64, text: &str) -> Value {
    json!({"block":"two-plain-scrolls-keep-the-same-tab-and-rows","origin":"plan",
        "operationId":operation,"line":line,"attempt":attempt,"kind":"step","resolvedBy":"exact",
        "t":t,"outcome":outcome,"text":text})
}

fn retried(operation: u64, line: u64, t: u64, text: &str) -> Value {
    let mut row = row(operation, line, 1, "retry", t, text);
    row["reason"] = "the screen did not change; retrying once".into();
    row
}

fn still(operation: u64, line: u64, t: u64, text: &str) -> Value {
    let mut row = row(operation, line, 2, "pass", t, text);
    row["reason"] = REASON.into();
    row["scrollDetail"] = json!({"status":"no_visible_change","attempts":2});
    row
}

// Five rows of the public Test App plan `scroll-native-tabs-short-noop` with the values an iOS simulator run
// recorded, without their screenshots, timings and scroll bands: line 21, a passing check, then line 25.
pub fn wire() -> Value {
    let mut check = row(10, 22, 1, "pass", 51544, "✓ \"Active A\"");
    check["kind"] = "check".into();
    json!({
        "verdict":"PASS", "path":"walk", "blocks":[],
        "steps":[
            retried(9, 21, 44873, "1. Scroll down"),
            still(9, 21, 50893, "1. Scroll down"),
            check,
            retried(13, 25, 58764, "2. Scroll down"),
            still(13, 25, 64862, "2. Scroll down"),
        ],
        "jev":{"calls":0,"medianMs":0}, "llmTurns":0, "escapes":0, "recoveries":0,
    })
}

pub fn ledger(wire: Value) -> qaren::core::Ledger {
    serde_json::from_value(wire).unwrap()
}
