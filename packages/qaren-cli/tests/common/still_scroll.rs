use serde_json::{json, Value};

pub const REASON: &str = "SCROLL_NO_VISIBLE_CHANGE: two scrolls were dispatched and the screen did not change; this is not proof that the end of the content was reached";

fn row(operation: u64, line: u64, attempt: u64, outcome: &str) -> Value {
    json!({"block":"two-plain-scrolls-keep-the-same-tab-and-rows","origin":"plan",
        "operationId":operation,"line":line,"attempt":attempt,"kind":"step","resolvedBy":"exact",
        "t":91200,"outcome":outcome,"text":"1. Scroll down"})
}

fn still(operation: u64, line: u64) -> Value {
    let mut row = row(operation, line, 2, "pass");
    row["reason"] = REASON.into();
    row["scrollDetail"] = json!({"status":"no_visible_change","attempts":2});
    row
}

// The still Scrolls of the public Test App plan `scroll-native-tabs-short-noop`, as an iOS simulator run
// recorded them: line 21, a passing check, then line 25.
pub fn wire() -> Value {
    let mut check = row(10, 22, 1, "pass");
    check["text"] = "✓ Row 1 is visible".into();
    json!({
        "verdict":"PASS", "path":"walk", "blocks":[],
        "steps":[row(9, 21, 1, "retry"), still(9, 21), check, row(13, 25, 1, "retry"), still(13, 25)],
        "jev":{"calls":0,"medianMs":0}, "llmTurns":0, "escapes":0, "recoveries":0,
    })
}

pub fn ledger(wire: Value) -> qaren::core::Ledger {
    serde_json::from_value(wire).unwrap()
}
