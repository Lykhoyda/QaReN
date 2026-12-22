use super::exact;
use crate::core::{JevCall, JevRollup};
use serde_json::Value;

// The largest integer the child can send without rounding it.
const EXACT_INTEGER: u64 = (1 << 53) - 1;

// The accounting of these calls, by the child's own arithmetic. None when the token sum overflows.
pub(super) fn totals(calls: &[JevCall]) -> Option<JevRollup> {
    let mut ms: Vec<u64> = calls.iter().map(|call| call.ms).collect();
    ms.sort_unstable();
    let mid = ms.len() / 2;
    Some(JevRollup {
        calls: calls.len() as u64,
        median_ms: match ms.len() {
            0 => 0,
            count if count % 2 == 1 => ms[mid],
            _ => (ms[mid - 1] + ms[mid]).div_ceil(2),
        },
        input_tokens: calls
            .iter()
            .try_fold(0u64, |sum, call| sum.checked_add(call.input_tokens.unwrap_or(0)))?,
        call_details: calls.to_vec(),
    })
}

// Reads accounting only when every call is well formed and the totals are theirs.
pub(super) fn rollup(raw: &Value) -> Option<JevRollup> {
    let read: JevRollup = exact(raw)?;
    let sound = |call: &JevCall| {
        let mut ids = call.question_ids.clone();
        ids.sort_unstable();
        ids.dedup();
        !ids.is_empty()
            && ids.len() == call.question_ids.len()
            && ids.iter().all(|id| !id.is_empty())
            && matches!(call.scope.as_str(), "preflight" | "parse" | "walk")
            && matches!(
                call.outcome.as_str(),
                "ok" | "timeout" | "deadline" | "network" | "http" | "invalid"
            )
            && call.ms <= EXACT_INTEGER
            && call.input_tokens.unwrap_or(0) <= EXACT_INTEGER
            && call.status.is_none_or(|status| (100..=599).contains(&status))
    };
    (read.call_details.iter().all(sound) && totals(&read.call_details)? == read).then_some(read)
}

// One question to the model and its retries: whether the last answer was usable, or None when no
// child would have made these attempts.
fn ask(attempts: &[JevCall], scope: &str, ids: &[String]) -> Option<bool> {
    let retried = |call: &JevCall| match call.outcome.as_str() {
        "timeout" | "network" => true,
        "http" => call
            .status
            .is_some_and(|status| status == 408 || status == 429 || status >= 500),
        _ => false,
    };
    let (last, earlier) = attempts.split_last()?;
    (attempts.len() <= 3
        && attempts
            .iter()
            .all(|call| call.scope == scope && call.question_ids == ids)
        && earlier.iter().all(retried))
    .then_some(last.outcome == "ok")
}

// The readiness question, then one question naming exactly the lines the plan leaves to the model.
// Some(true) when all of them were asked and answered; None when the calls are not a preflight's.
pub(super) fn preflight(calls: &[JevCall], pending: &[u64]) -> Option<bool> {
    let probes = calls.iter().take_while(|call| call.scope == "preflight").count();
    let (probe, parse) = calls.split_at(probes);
    let ready = ask(probe, "preflight", &["preflight".to_string()])?;
    if parse.is_empty() {
        return Some(ready && pending.is_empty());
    }
    let ids: Vec<String> = pending.iter().map(|line| format!("verb_{line}")).collect();
    let judged = ask(parse, "parse", &ids)?;
    ready.then_some(judged)
}

// The verified preflight once, then only questions that one started step was allowed to ask together.
pub(super) fn walk<'a>(
    calls: &[JevCall],
    prefix: &[JevCall],
    allowed: impl Iterator<Item = &'a [String]> + Clone,
) -> bool {
    calls.strip_prefix(prefix).is_some_and(|walked| {
        walked.iter().all(|call| {
            let ids = &call.question_ids;
            call.scope == "walk"
                && (ids.len() == 1 || !ids.iter().any(|id| id == "interruption"))
                && allowed
                    .clone()
                    .any(|asks| ids.iter().all(|id| asks.contains(id)))
        })
    })
}
