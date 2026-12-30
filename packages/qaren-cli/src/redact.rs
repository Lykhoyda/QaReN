static REDACTION_KEY: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

pub(crate) fn set_redaction_key(key: Option<String>) {
    let _ = REDACTION_KEY.set(key);
}

std::thread_local!(static DRY_RUN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });

// Held for a `check --dry-run`, where a blank key counts as none: masking it would rewrite every space of the answer.
pub struct DryRunScope(bool);

impl DryRunScope {
    pub fn enter() -> Self {
        Self(DRY_RUN.replace(true))
    }
}

impl Drop for DryRunScope {
    fn drop(&mut self) {
        DRY_RUN.set(self.0);
    }
}

fn api_key() -> Option<String> {
    let key = match REDACTION_KEY.get() {
        Some(key) => key.clone(),
        None => std::env::var("TYPESAFE_API_KEY").ok(),
    };
    key.filter(|key| !(DRY_RUN.get() && is_blank_key(key)))
}

pub fn redact_api_key(raw: &str) -> String {
    redact_known_key(raw, api_key().as_deref())
}

pub(crate) fn redact_receipt_api_key(json: String) -> String {
    redact_receipt_key(json, api_key().as_deref())
}

// Value by value: over the serialized receipt a short key such as "0" also rewrites numbers and JSON syntax. The
// fields kept here hold QaReN's own constants and clock; the maps listed here take member names from data, such as a
// lock folder's, and every other member name is a fixed field name.
fn redact_receipt_key(json: String, key: Option<&str>) -> String {
    const KEPT: [&str; 7] = [
        "/schema",
        "/verb",
        "/result",
        "/phase",
        "/emitted_at",
        "/failure/phase",
        "/failure/code",
    ];
    const NAMED_BY_DATA: [&str; 6] = [
        "/outcomes",
        "/cleanup",
        "/artifacts",
        "/timings_ms",
        "/build/fingerprint_parts",
        "/continuation/verifiers",
    ];
    fn mask(value: &mut serde_json::Value, path: &str, key: &str) {
        match value {
            serde_json::Value::String(text)
                if !KEPT.contains(&path) && !crate::run::is_dry_run_fact(path, text) =>
            {
                *text = redact_known_key(text, Some(key));
            }
            serde_json::Value::Array(items) => {
                for (index, item) in items.iter_mut().enumerate() {
                    mask(item, &format!("{path}/{index}"), key);
                }
            }
            serde_json::Value::Object(map) => {
                *map = std::mem::take(map)
                    .into_iter()
                    .map(|(name, mut item)| {
                        let child = format!("{path}/{name}");
                        mask(&mut item, &child, key);
                        let fact = item
                            .as_str()
                            .is_some_and(|text| crate::run::is_dry_run_fact(&child, text));
                        if NAMED_BY_DATA.contains(&path) && !fact {
                            (redact_known_key(&name, Some(key)), item)
                        } else {
                            (name, item)
                        }
                    })
                    .collect();
            }
            _ => {}
        }
    }
    let Some(key) = key.filter(|key| !is_blank_key(key)) else {
        return json;
    };
    // A text that cannot be read back is masked whole rather than printed with the key.
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&json) else {
        return redact_known_key(&json, Some(key));
    };
    mask(&mut value, "", key);
    serde_json::to_string_pretty(&value).unwrap_or_else(|_| redact_known_key(&json, Some(key)))
}

// JavaScript's trim set, which is what the core's Jev client calls a blank key: unlike Rust's, it takes U+FEFF and
// leaves U+0085.
pub(crate) fn is_blank_key(key: &str) -> bool {
    key.chars()
        .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

pub fn redact_known_key(raw: &str, key: Option<&str>) -> String {
    let Some(key) = key.filter(|k| !k.is_empty()) else {
        return raw.to_string();
    };
    let encoded = serde_json::to_string(key).unwrap_or_default();
    raw.replace(&encoded[1..encoded.len() - 1], "[REDACTED_SECRET]")
        .replace(key, "[REDACTED_SECRET]")
}

pub(crate) fn github_auth_values() -> Vec<String> {
    let mut values: Vec<_> = ["GH_TOKEN", "GITHUB_TOKEN"]
        .iter()
        .filter_map(|name| std::env::var(name).ok())
        .filter(|value| !value.is_empty())
        .collect();
    values.sort_by_key(|value| std::cmp::Reverse(value.len()));
    values
}

pub(crate) fn redact_github_tokens(raw: &str) -> String {
    github_auth_values()
        .iter()
        .fold(raw.to_string(), |text, value| {
            redact_known_key(&text, Some(value))
        })
}

// Contains the phrase itself, so withholding is a fixed point for every later check.
pub const PRIVATE_KEY_WITHHELD: &str = "[output withheld: contained private key material]";

pub fn names_private_key(text: &str) -> bool {
    text.as_bytes()
        .windows(11)
        .any(|w| w.eq_ignore_ascii_case(b"private key"))
}

#[derive(Debug, Clone, Eq, serde::Serialize)]
#[serde(transparent)]
pub struct OutputText(String);

impl OutputText {
    pub fn from_output(raw: &str) -> Self {
        Self(redact_secrets(raw))
    }

    // For words and numbers QaReN wrote itself, with nothing read from the project or the machine.
    pub(crate) fn from_generated(text: String) -> Self {
        Self(text)
    }

    pub(crate) fn from_admission(summary: &crate::core::AdmissionSummary) -> Self {
        // Preserve closed probe facts when an input matches an enum word.
        Self(summary.note())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> serde::Deserialize<'de> for OutputText {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = <String as serde::Deserialize>::deserialize(deserializer)?;
        Ok(Self::from_output(&raw))
    }
}

impl std::ops::Deref for OutputText {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for OutputText {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl<T: AsRef<str> + ?Sized> PartialEq<T> for OutputText {
    fn eq(&self, other: &T) -> bool {
        self.0 == other.as_ref()
    }
}

impl std::fmt::Display for OutputText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub fn redact_secrets(raw: &str) -> String {
    if names_private_key(raw) {
        return PRIVATE_KEY_WITHHELD.to_string();
    }
    redact_plain(raw)
}

// Where a ledger or receipt holds checked numbers and fixed words about a still Scroll or a failed step.
// A run input that spells one of them would otherwise turn an unproven step back into a plain pass when the
// file is read again. Tokens are still masked there.
fn closed_facts(root: &serde_json::Value) -> Vec<String> {
    use crate::core::{Row, RowOrigin};
    let line = |pointer: &str| {
        root.pointer(pointer)
            .and_then(serde_json::Value::as_u64)
            .filter(|line| *line > 0)
    };
    let text = |pointer: &str| root.pointer(pointer).and_then(serde_json::Value::as_str);
    let mut facts = Vec::new();
    let rows = root.get("steps").and_then(serde_json::Value::as_array);
    for (index, raw) in rows.into_iter().flatten().enumerate() {
        // The typed read drops a scroll detail with any other field or word, so such a row is not a fact.
        let Some(row) = serde_json::from_value::<Row>(raw.clone())
            .ok()
            .filter(|row| row.still_scroll().is_some())
        else {
            continue;
        };
        facts.push(format!("/steps/{index}/scrollDetail"));
        if row.origin.is_some() {
            facts.push(format!("/steps/{index}/origin"));
        }
        if row.outcome == "fail"
            && row.origin != Some(RowOrigin::Support)
            && line("/failure/step") == Some(row.line)
            && text("/failure/kind") == Some("step")
        {
            facts.extend(["/failure/step".into(), "/failure/kind".into()]);
        }
    }
    let mut scrolls = false;
    for list in [
        "/ledger/no_visible_change_scrolls",
        "/ledger/list_did_not_move_scrolls",
    ] {
        let lines = root.pointer(list).and_then(serde_json::Value::as_array);
        if lines.is_some_and(|lines| {
            !lines.is_empty()
                && lines
                    .iter()
                    .all(|line| line.as_u64().is_some_and(|n| n > 0))
        }) {
            scrolls = true;
            facts.push(list.into());
        }
    }
    let failed = text("/failure/code") == Some("PLAN_STEP_FAILED")
        && line("/failure/step").is_some()
        && line("/failure/step") == line("/ledger/failed_step");
    if failed {
        facts.extend(["/ledger/failed_step", "/failure/step", "/failure/code"].map(str::to_string));
    }
    if (scrolls || failed) && root.pointer("/ledger/steps").is_some_and(|n| n.is_u64()) {
        facts.push("/ledger/steps".into());
    }
    facts
}

// Ledger and receipt evidence only; operational records must preserve exact identities.
pub fn durable_json<T: serde::Serialize>(value: &T) -> serde_json::Result<String> {
    durable_receipt_json(value, false)
}

// A dry run's own words are exempt from input masking. The command decides that, never a text's wording.
pub(crate) fn durable_receipt_json<T: serde::Serialize>(
    value: &T,
    dry_run: bool,
) -> serde_json::Result<String> {
    let mut projected = serde_json::to_value(value)?;
    let mut media = Vec::new();
    // Closed evidence contains no input even when a phase or status happens to spell one.
    if let Some(value) = projected.get("play_protect") {
        if serde_json::from_value::<crate::runrecord::PlayProtectSummary>(value.clone())
            .is_ok_and(|summary| summary.validate().is_ok())
        {
            media.push(("/play_protect".into(), value.clone()));
        }
    }
    if let Some(value) = projected.get("playProtect") {
        if crate::core::parse_play_protect(value).is_some() {
            media.push(("/playProtect".into(), value.clone()));
        }
    }
    if let Some(value) = projected.get("host") {
        if let Ok(host) = serde_json::from_value::<crate::host_capacity::RunSamples>(value.clone())
        {
            media.push(("/host".into(), serde_json::to_value(host)?));
        }
    }
    if let Some(value) = projected.get("device_helpers") {
        if let Ok(notes) = serde_json::from_value::<Vec<crate::device_helpers::Note>>(value.clone())
        {
            media.push(("/device_helpers".into(), serde_json::to_value(notes)?));
        }
    }
    if let Some(value) = projected.get("mediaWithheld") {
        if let Ok(value) = serde_json::from_value::<crate::core::MediaWithheld>(value.clone()) {
            media.push(("/mediaWithheld".to_string(), serde_json::to_value(value)?));
        }
    }
    if let Some(value) = projected.get("listed") {
        if let Ok(value) = serde_json::from_value::<crate::core::ListedReads>(value.clone()) {
            media.push(("/listed".to_string(), serde_json::to_value(value)?));
        }
    }
    if let Some(value) = projected.get("drawnText") {
        if let Ok(value) = serde_json::from_value::<crate::core::DrawnTextSummary>(value.clone()) {
            media.push(("/drawnText".to_string(), serde_json::to_value(value)?));
        }
    }
    if let Some(note) = projected
        .pointer("/outcomes/video_policy")
        .and_then(serde_json::Value::as_str)
    {
        if ["strict", "non-strict", "default-non-strict", "undeclared"].contains(&note) {
            media.push(("/outcomes/video_policy".into(), note.into()));
        }
    }
    for pointer in [
        "/videoReason",
        "/publicationVideoReason",
        "/outcomes/videoReason",
        "/outcomes/publicationVideoReason",
    ] {
        if let Some(value) = projected.pointer(pointer) {
            if let Ok(code) = serde_json::from_value::<crate::record::VideoReason>(value.clone()) {
                media.push((pointer.into(), serde_json::to_value(code)?));
            }
        }
    }
    if let Some(steps) = projected.get("steps").and_then(serde_json::Value::as_array) {
        for (index, row) in steps.iter().enumerate() {
            if let Some(value) = row.get("screenshotWithheld") {
                if let Ok(cause) =
                    serde_json::from_value::<crate::core::WithholdCause>(value.clone())
                {
                    media.push((
                        format!("/steps/{index}/screenshotWithheld"),
                        serde_json::to_value(cause)?,
                    ));
                }
            }
            if let Some(value) = row.get("drawnText") {
                if let Ok(drawn) = serde_json::from_value::<crate::core::DrawnText>(value.clone()) {
                    media.push((
                        format!("/steps/{index}/drawnText"),
                        serde_json::to_value(drawn)?,
                    ));
                }
            }
            if let Some(value) = row.get("drawnCause") {
                if let Ok(cause) = serde_json::from_value::<crate::core::DrawnCause>(value.clone())
                {
                    media.push((
                        format!("/steps/{index}/drawnCause"),
                        serde_json::to_value(cause)?,
                    ));
                }
            }
            if let Some(value) = row.get("coverUnproven") {
                if let Ok(cover) =
                    serde_json::from_value::<crate::core::CoverUnproven>(value.clone())
                {
                    media.push((
                        format!("/steps/{index}/coverUnproven"),
                        serde_json::to_value(cover)?,
                    ));
                }
            }
        }
    }
    if let Some(note) = projected
        .pointer("/outcomes/media_withheld")
        .and_then(serde_json::Value::as_str)
    {
        if let Some(cause) = crate::core::MediaLatch::from_receipt_note(note) {
            media.push((
                "/outcomes/media_withheld".to_string(),
                cause.receipt_note().into(),
            ));
        }
    }
    for key in ["admission_before_deps", "admission_before_mutation"] {
        let pointer = format!("/outcomes/{key}");
        if let Some(summary) = projected
            .pointer(&pointer)
            .and_then(serde_json::Value::as_str)
            .and_then(crate::core::AdmissionSummary::from_note)
        {
            media.push((pointer, summary.note().into()));
        }
    }
    for pointer in ["/failure/evidence", "/evidence"] {
        if let Some(items) = projected
            .pointer(pointer)
            .and_then(serde_json::Value::as_array)
        {
            for (index, item) in items.iter().enumerate() {
                if let Some(summary) = item
                    .as_str()
                    .and_then(crate::core::AdmissionSummary::from_note)
                {
                    media.push((format!("{pointer}/{index}"), summary.note().into()));
                }
            }
        }
    }
    for pointer in [
        "/outcomes/not_checked",
        "/outcomes/needs_model",
        "/failure/detail",
    ]
    .into_iter()
    .filter(|_| dry_run)
    {
        if let Some(text) = projected
            .pointer(pointer)
            .and_then(serde_json::Value::as_str)
        {
            if crate::run::is_dry_run_fact(pointer, text) {
                media.push((pointer.into(), text.into()));
            }
        }
    }
    let facts = closed_facts(&projected);
    // A ledger row's identity and press evidence, exempt from input redaction but not token masking.
    fn step_member_apart(key: &str, value: &serde_json::Value) -> bool {
        match key {
            "operationId" | "line" => value.is_u64(),
            "pressOutcomeUnknown" => value
                .as_u64()
                .is_some_and(|count| (1..=u64::from(u32::MAX)).contains(&count)),
            "inconclusivePresses" => crate::core::inconclusive_counts(value.clone()).is_some(),
            _ => false,
        }
    }
    // The receipt summary's press evidence lists, handled the same way.
    fn summary_member_apart(key: &str, value: &serde_json::Value) -> bool {
        match key {
            "inconclusive_presses" => {
                serde_json::from_value::<Vec<crate::report::InconclusivePresses>>(value.clone())
                    .is_ok()
            }
            "press_outcome_unknown" => {
                serde_json::from_value::<Vec<crate::report::PressOutcomeUnknown>>(value.clone())
                    .is_ok()
            }
            _ => false,
        }
    }
    fn root_name_kept(key: &str, value: &serde_json::Value) -> bool {
        match key {
            "steps" => value.as_array().is_some_and(|rows| {
                rows.iter().any(|row| {
                    row.as_object().is_some_and(|row| {
                        row.iter().any(|(key, value)| step_member_apart(key, value))
                    })
                })
            }),
            "ledger" => value.as_object().is_some_and(|summary| {
                summary
                    .iter()
                    .any(|(key, value)| summary_member_apart(key, value))
            }),
            _ => false,
        }
    }
    // `token_only` marks a validated evidence subtree: token masking without input redaction.
    fn inputs(
        value: &mut serde_json::Value,
        path: &str,
        media: &[(String, serde_json::Value)],
        facts: &[String],
        token_only: bool,
    ) {
        if let Some((_, closed)) = media.iter().find(|(pointer, _)| pointer == path) {
            *value = closed.clone();
            return;
        }
        match value {
            serde_json::Value::String(s) if token_only => *s = redact_github_tokens(s),
            serde_json::Value::String(s) => *s = redact_github_tokens(&redact_inputs(s)),
            serde_json::Value::Array(items) => {
                for (index, item) in items.iter_mut().enumerate() {
                    inputs(item, &format!("{path}/{index}"), media, facts, token_only);
                }
            }
            serde_json::Value::Object(map) => {
                let row = path.strip_prefix("/steps/").is_some_and(|index| {
                    !index.is_empty() && index.bytes().all(|b| b.is_ascii_digit())
                });
                let summary = path == "/ledger";
                *map = std::mem::take(map)
                    .into_iter()
                    .map(|(key, mut value)| {
                        let child = format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
                        if token_only
                            || (row && step_member_apart(&key, &value))
                            || (summary && summary_member_apart(&key, &value))
                            || facts.contains(&child)
                        {
                            inputs(&mut value, &child, media, facts, true);
                            return (redact_github_tokens(&key), value);
                        }
                        let kept = path.is_empty()
                            && (root_name_kept(&key, &value)
                                || facts
                                    .iter()
                                    .any(|fact| fact.starts_with(&format!("{child}/"))));
                        let closed = media.iter().any(|(pointer, _)| {
                            pointer == &child || pointer.starts_with(&format!("{child}/"))
                        });
                        if !value.is_string()
                            || ![
                                "verdict",
                                "result",
                                "code",
                                "schema",
                                "phase",
                                "kind",
                                "source",
                                "path",
                                "resolvedBy",
                                "outcome",
                                "videoPublication",
                                "videoPolicy",
                                "nonStrictPublication",
                                "method",
                            ]
                            .contains(&key.as_str())
                        {
                            inputs(&mut value, &child, media, facts, false);
                        }
                        (
                            if closed {
                                key
                            } else if kept {
                                redact_github_tokens(&key)
                            } else {
                                redact_github_tokens(&redact_inputs(&key))
                            },
                            value,
                        )
                    })
                    .collect();
            }
            _ => {}
        }
    }
    inputs(&mut projected, "", &media, &facts, false);
    let value = &projected;
    let text = serde_json::to_string_pretty(value)?;
    if !names_private_key(&text) {
        return Ok(text);
    }
    fn withhold(value: &mut serde_json::Value) {
        match value {
            serde_json::Value::String(s) if names_private_key(s) => {
                *s = PRIVATE_KEY_WITHHELD.to_string();
            }
            serde_json::Value::Array(items) => items.iter_mut().for_each(withhold),
            serde_json::Value::Object(map) => {
                *map = std::mem::take(map)
                    .into_iter()
                    .map(|(key, mut item)| {
                        withhold(&mut item);
                        let key = if names_private_key(&key) {
                            PRIVATE_KEY_WITHHELD.to_string()
                        } else {
                            key
                        };
                        (key, item)
                    })
                    .collect();
            }
            _ => {}
        }
    }
    let mut value = serde_json::to_value(value)?;
    withhold(&mut value);
    serde_json::to_string_pretty(&value)
}

pub fn redact_plain(raw: &str) -> String {
    redact_credentials(&redact_github_tokens(&redact_inputs(&redact_api_key(raw))))
}

/// `redact_plain` for what a command printed, with the project's listed texts hidden too. Both kinds of text are found
/// before either is masked: a mask over "Robin" would leave "Hood" of a listed "Robin Hood" readable. Not part of
/// `redact_plain`, which also writes QaReN's own paths and commands: a listed name in a folder would break them.
pub fn redact_output(raw: &str) -> String {
    let listed = listed_texts();
    if listed.is_empty() {
        return redact_plain(raw);
    }
    // Known keys go first, so that no listed text can split one and leave its parts.
    let safe = redact_github_tokens(&redact_api_key(raw));
    let spans = crate::listed::listed_spans(&safe, &listed);
    mask_output(&safe, spans)
}

fn mask_output(safe: &str, mut spans: Vec<(usize, usize)>) -> String {
    spans.extend(capture_input_scope().map_or_else(Vec::new, |scope| scope.matches(safe)));
    redact_credentials(&crate::listed::mask_spans(safe, spans))
}

/// `redact_output` for one line of a log that is written as it comes. A program can break a listed text over lines, and
/// a written line is never taken back or held up, so the first words of a listed text at a line's end are masked at
/// once, whether or not the rest follows. `open` keeps those words for the stream's next line.
pub fn redact_output_line(raw: &str, open: &mut String) -> String {
    let listed = listed_texts();
    if listed.is_empty() {
        return redact_plain(raw);
    }
    let safe = redact_github_tokens(&redact_api_key(raw));
    let before = open.len();
    let text = std::mem::take(open) + &safe;
    let mut spans = crate::listed::listed_spans(&text, &listed);
    if let Some(start) = crate::listed::open_start(&text, &listed) {
        let words =
            text.trim_end_matches(|c: char| c.is_whitespace() || crate::listed::is_invisible(c));
        spans.push((start, words.len()));
        // One space stands for the break, so blank lines do not add up.
        *open = format!("{} ", &words[start..]);
    }
    let in_line = |(from, to): (usize, usize)| {
        let to = to.checked_sub(before)?;
        let from = from.saturating_sub(before);
        // A mask that began on an earlier line keeps this line's break and indent.
        let from = to - safe[from..to].trim_start().len();
        (from < to).then_some((from, to))
    };
    mask_output(&safe, spans.into_iter().filter_map(in_line).collect())
}

fn redact_credentials(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(idx) = rest.find("://") {
        let (head, tail) = rest.split_at(idx + 3);
        out.push_str(head);
        if let Some(at) = tail.find('@') {
            let userinfo = &tail[..at];
            if !userinfo.contains('/') && !userinfo.contains(' ') {
                out.push_str("<redacted>@");
                rest = &tail[at + 1..];
                continue;
            }
        }
        rest = tail;
    }
    out.push_str(rest);
    let token_like = |t: &str| {
        (t.starts_with("npm_") && t.len() > 20)
            || t.starts_with("ghp_")
            || t.starts_with("gho_")
            || t.starts_with("ghs_")
            || t.starts_with("github_pat_")
    };
    let mut redacted = String::with_capacity(out.len());
    let mut redact_next = false;
    // Quotes and brackets around a token are kept but never hide it.
    let wrap = |c: char| {
        matches!(
            c,
            '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';'
        )
    };
    for token in out.split_inclusive(char::is_whitespace) {
        let trimmed = token.trim_end();
        let ws = &token[trimmed.len()..];
        let core = trimmed.trim_start_matches(wrap);
        let pre = &trimmed[..trimmed.len() - core.len()];
        // Unopened trailing quotes stay part of the value, as in `password="x"`.
        let core = if pre.is_empty() {
            core
        } else {
            core.trim_end_matches(wrap)
        };
        let suf = &trimmed[pre.len() + core.len()..];
        // npmrc-style assignments carry the value inline or as the next token.
        let assignment = core.split_once('=').filter(|(key, _)| {
            let key = key.to_ascii_lowercase();
            key.ends_with("authtoken")
                || key.ends_with("_auth")
                || key.ends_with("password")
                || key.ends_with("token")
                || key.ends_with("api_key")
        });
        if redact_next && !core.is_empty() {
            redacted.push_str(pre);
            redacted.push_str("<redacted>");
            redacted.push_str(suf);
            redacted.push_str(ws);
            redact_next = false;
        } else if let Some((key, value)) = assignment {
            redacted.push_str(pre);
            redacted.push_str(key);
            redacted.push('=');
            redacted.push_str(if value.is_empty() { "" } else { "<redacted>" });
            redacted.push_str(suf);
            redact_next = value.is_empty();
            redacted.push_str(ws);
        } else if token_like(core) {
            redacted.push_str(pre);
            redacted.push_str("<redacted>");
            redacted.push_str(suf);
            redacted.push_str(ws);
        } else if matches!(core.to_ascii_lowercase().as_str(), "bearer" | "basic") {
            redacted.push_str(trimmed);
            redacted.push_str(ws);
            redact_next = true;
        } else {
            redacted.push_str(token);
        }
    }
    redacted
}

// Public text leaves the machine: hostname, home, absolute paths, UUIDs and LAN addresses go.
#[derive(Debug, Clone, Default)]
pub struct MachineIdentity {
    pub hostname: Option<String>,
    pub home: Option<String>,
    pub username: Option<String>,
    // The run's own device ids, serials and ports, recorded by `qaren pr`.
    pub values: Vec<String>,
}

impl MachineIdentity {
    pub fn current() -> Self {
        MachineIdentity {
            hostname: hostname(),
            home: std::env::var("HOME").ok().filter(|h| h.len() > 1),
            username: username(),
            values: Vec::new(),
        }
    }

    pub fn with_values(&self, values: &[String]) -> Self {
        let mut machine = self.clone();
        machine.values.extend(values.iter().cloned());
        machine
    }

    // Whether a name is this computer's host name, with or without its domain, or its user name.
    pub fn is_named(&self, name: &str) -> bool {
        let host = self.hostname.as_deref();
        [
            host,
            host.and_then(|h| h.split('.').next()),
            self.username.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|own| own.eq_ignore_ascii_case(name))
    }
}

fn username() -> Option<String> {
    // SAFETY: getpwuid returns a pointer into static storage or null; the name is copied at once.
    unsafe {
        let entry = libc::getpwuid(libc::getuid());
        if entry.is_null() || (*entry).pw_name.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr((*entry).pw_name)
            .to_str()
            .ok()
            .filter(|name| !name.is_empty())
            .map(str::to_string)
    }
}

fn hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is valid for its length; gethostname NUL-terminates within it.
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return None;
    }
    let end = buf.iter().position(|b| *b == 0)?;
    String::from_utf8(buf[..end].to_vec())
        .ok()
        .filter(|h| !h.is_empty())
}

pub fn redact_machine(raw: &str, machine: &MachineIdentity) -> String {
    let mut text = redact_secrets(raw);
    if let Some(home) = &machine.home {
        text = text.replace(home.trim_end_matches('/'), "~");
    }
    text = redact_absolute_paths(&text);
    // Known values are replaced as whole words only; shorter than 3 characters is not masked.
    for value in &machine.values {
        if value.len() >= 3 {
            let label = if value.bytes().all(|b| b.is_ascii_digit()) {
                "<port>"
            } else {
                "<device>"
            };
            text = replace_ignore_ascii_case(&text, value, label);
        }
    }
    if let Some(user) = machine.username.as_ref().filter(|u| u.len() >= 3) {
        text = replace_ignore_ascii_case(&text, user, "<user>");
    }
    if let Some(host) = &machine.hostname {
        let short = host.split('.').next().unwrap_or(host);
        for name in [host.as_str(), short] {
            if name.len() >= 3 {
                text = replace_ignore_ascii_case(&text, name, "<host>");
            }
        }
    }
    redact_lan_ipv4(&redact_uuids(&text))
}

// Whole-name matches only, so a short hostname cannot eat part of an ordinary word.
fn replace_ignore_ascii_case(text: &str, needle: &str, with: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let needle = needle.to_ascii_lowercase();
    let word = |b: Option<&u8>| b.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'-');
    let bytes = lower.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut at, mut from) = (0, 0);
    while let Some(i) = lower[from..].find(&needle) {
        let start = from + i;
        let end = start + needle.len();
        from = start + lower[start..].chars().next().unwrap().len_utf8();
        if word(start.checked_sub(1).and_then(|p| bytes.get(p))) || word(bytes.get(end)) {
            continue;
        }
        out.push_str(&text[at..start]);
        out.push_str(with);
        at = end;
        from = end;
    }
    out.push_str(&text[at..]);
    out
}

fn is_path_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '~' | '/' | '@' | '+')
}

// A path starts at a '/' that opens a token and spans at least two segments.
fn redact_absolute_paths(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let opens = i == 0
            || matches!(
                chars[i - 1],
                ' ' | '\t' | '\n' | '(' | '"' | '\'' | '`' | '[' | '=' | ','
            );
        if chars[i] == '/'
            && opens
            && chars
                .get(i + 1)
                .is_some_and(|c| is_path_char(*c) && *c != '/')
        {
            let mut j = i + 1;
            while j < chars.len() && is_path_char(chars[j]) {
                j += 1;
            }
            if chars[i + 1..j].contains(&'/') {
                out.push_str("<path>");
                i = j;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn redact_uuids(text: &str) -> String {
    const GROUPS: [usize; 5] = [8, 4, 4, 4, 12];
    let bytes = text.as_bytes();
    let is_uuid_at = |start: usize| {
        let mut at = start;
        for (n, len) in GROUPS.iter().enumerate() {
            if at + len > bytes.len() || !bytes[at..at + len].iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            at += len;
            if n < 4 {
                if bytes.get(at) != Some(&b'-') {
                    return None;
                }
                at += 1;
            }
        }
        let bounded = |b: Option<&u8>| !b.is_some_and(|b| b.is_ascii_alphanumeric());
        (bounded(start.checked_sub(1).and_then(|p| bytes.get(p))) && bounded(bytes.get(at)))
            .then_some(at)
    };
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if let Some(end) = is_uuid_at(i) {
            out.push_str("<id>");
            i = end;
        } else {
            let c = text[i..].chars().next().unwrap_or_default();
            out.push(c);
            i += c.len_utf8().max(1);
        }
    }
    out
}

fn is_lan(octets: [u8; 4]) -> bool {
    matches!(octets, [10, ..] | [192, 168, ..] | [169, 254, ..])
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
}

fn redact_lan_ipv4(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let starts = bytes[i].is_ascii_digit()
            && !(i > 0 && (bytes[i - 1].is_ascii_digit() || bytes[i - 1] == b'.'));
        if starts {
            let end = i + bytes[i..]
                .iter()
                .take_while(|b| b.is_ascii_digit() || **b == b'.')
                .count();
            let candidate = text[i..end].trim_end_matches('.');
            let octets: Vec<Option<u8>> = candidate.split('.').map(|p| p.parse().ok()).collect();
            if octets.len() == 4 && octets.iter().all(Option::is_some) {
                let o: Vec<u8> = octets.into_iter().flatten().collect();
                if is_lan([o[0], o[1], o[2], o[3]]) {
                    out.push_str("<lan>");
                    i += candidate.len();
                    continue;
                }
            }
            out.push_str(&text[i..end]);
            i = end;
            continue;
        }
        let c = text[i..].chars().next().unwrap_or_default();
        out.push(c);
        i += c.len_utf8().max(1);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{
        durable_json, redact_known_key, redact_machine, redact_secrets, MachineIdentity,
        PRIVATE_KEY_WITHHELD,
    };

    #[test]
    fn typesafe_key_is_redacted_without_a_prefix_and_in_json() {
        let key = "opaque-\"key\\value";
        let raw = format!(
            "plain {key} encoded {}",
            serde_json::to_string(key).unwrap()
        );
        let safe = redact_known_key(&raw, Some(key));
        assert!(!safe.contains("opaque"), "{safe}");
        assert_eq!(
            redact_secrets("TYPESAFE_API_KEY=secret"),
            "TYPESAFE_API_KEY=<redacted>"
        );
    }

    #[test]
    fn a_short_key_is_masked_in_variable_receipt_data_and_leaves_its_numbers_and_fixed_words() {
        let mut receipt = crate::receipt::Receipt::new(
            "status",
            "demo-key-1",
            crate::receipt::ReceiptResult::Unknown,
            "status",
            "2026-12-29T20:09:00Z".into(),
        );
        receipt.commands_executed = 10;
        receipt.next_action = "check demo-key-1".into();
        receipt
            .cleanup
            .insert("lock:ios-demo-key".into(), "removed".into());
        let safe = super::redact_receipt_key(durable_json(&receipt).unwrap(), Some("demo-key"));
        let read: serde_json::Value = serde_json::from_str(&safe).unwrap();
        assert_eq!(read["run_id"], "[REDACTED_SECRET]-1");
        assert_eq!(read["next_action"], "check [REDACTED_SECRET]-1");
        assert_eq!(read["cleanup"]["lock:ios-[REDACTED_SECRET]"], "removed");
        // "0" and "s" are in the numbers, the field names and the fixed words.
        for key in ["0", "s"] {
            let safe = super::redact_receipt_key(durable_json(&receipt).unwrap(), Some(key));
            let read: serde_json::Value = serde_json::from_str(&safe).unwrap();
            assert_eq!(read["commands_executed"], 10, "{key}");
            assert_eq!(read["emitted_at"], "2026-12-29T20:09:00Z", "{key}");
            assert_eq!(read["schema"], "qaren/1", "{key}");
            assert_eq!(read["result"], "unknown", "{key}");
        }
    }

    #[test]
    fn quoted_tokens_are_redacted_and_keep_their_quotes() {
        let raw = r#"type: "ghp_abcdefghijklmnopqrstuvwxyz0123" ('token=hunter2') [github_pat_x1]"#;
        assert_eq!(
            redact_secrets(raw),
            r#"type: "<redacted>" ('token=<redacted>') [<redacted>]"#
        );
    }

    #[test]
    fn redacts_url_userinfo_and_npm_tokens() {
        let raw = "fetch https://user:hunter2@registry.example.com/pkg failed npm_abcdefghijklmnopqrstuvwx123456789012 end";
        let clean = redact_secrets(raw);
        assert!(!clean.contains("hunter2"), "{clean}");
        assert!(
            !clean.contains("npm_abcdefghijklmnopqrstuvwx123456789012"),
            "{clean}"
        );
        assert!(clean.contains("registry.example.com"), "{clean}");
    }

    #[test]
    fn any_mention_of_a_private_key_withholds_the_whole_string() {
        for raw in [
            "-----BEGIN PRIVATE KEY-----\nFAKEKEYBODY\n-----END PRIVATE KEY-----\n",
            "FAKEKEYBODY\n-----END OPENSSH PRIVATE KEY----- tail",
            "FAKEKEYBODY\n<redacted private key>\n",
            "warning: this Private Key is ignored\nFAKEKEYBODY",
            PRIVATE_KEY_WITHHELD,
        ] {
            assert_eq!(redact_secrets(raw), PRIVATE_KEY_WITHHELD);
        }
    }

    #[test]
    fn durable_json_withholds_nested_strings_and_keys_only_when_named() {
        let plain = serde_json::json!({"b": 1, "a": ["x"]});
        assert_eq!(
            durable_json(&plain).unwrap(),
            serde_json::to_string_pretty(&plain).unwrap()
        );
        let leaky = serde_json::json!({
            "evidence": ["ok", "FAKEKEYBODY -----END private key-----"],
            "nested": {"PRIVATE KEY FAKEKEYBODY": "v", "keep": "plain"},
        });
        let text = durable_json(&leaky).unwrap();
        assert!(!text.contains("FAKEKEYBODY"), "{text}");
        assert!(text.contains("\"plain\""), "{text}");
    }

    #[test]
    fn only_valid_typed_host_facts_bypass_input_masking() {
        let inputs = std::sync::Arc::new(super::InputValues::from_values(vec![
            "normal".into(),
            "private-host-canary".into(),
        ]));
        super::with_input_scope(inputs, || {
            let payload = serde_json::json!({
                "host": {
                    "start": { "pressure": "normal", "untrusted": "private-host-canary" },
                    "end": { "pressure": "critical" }
                },
                "pressure": "normal"
            });
            let text = durable_json(&payload).unwrap();
            let json: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(json["host"]["start"]["pressure"], "normal");
            assert_eq!(json["host"]["end"]["pressure"], "critical");
            assert_ne!(json["pressure"], "normal");
            assert!(!text.contains("private-host-canary"));
            let mut invalid = payload;
            invalid["host"]["start"]["pressure"] = "private-host-canary".into();
            assert!(!durable_json(&invalid)
                .unwrap()
                .contains("private-host-canary"));
        });
    }

    #[test]
    fn only_valid_typed_device_helper_notes_bypass_input_masking() {
        let inputs = std::sync::Arc::new(super::InputValues::from_values(vec![
            "netsimd".into(),
            "private-helper-canary".into(),
            "4242".into(),
            "orphan".into(),
            "stopped-term".into(),
            "TERM".into(),
        ]));
        super::with_input_scope(inputs, || {
            let payload = serde_json::json!({
                "device_helpers": [{ "name": "netsimd", "pid": 4242, "cpu": 960, "class": "orphan", "outcome": "stopped-term", "signals": ["TERM"], "extra": "private-helper-canary" }],
                "name": "netsimd"
            });
            let json: serde_json::Value =
                serde_json::from_str(&durable_json(&payload).unwrap()).unwrap();
            assert_eq!(json["device_helpers"][0]["name"], "netsimd");
            assert_eq!(json["device_helpers"][0]["pid"], 4242);
            assert_eq!(json["device_helpers"][0]["cpu"], 960);
            assert_eq!(json["device_helpers"][0]["class"], "orphan");
            assert_eq!(json["device_helpers"][0]["outcome"], "stopped-term");
            assert_eq!(
                json["device_helpers"][0]["signals"],
                serde_json::json!(["TERM"])
            );
            assert!(json["device_helpers"][0].get("extra").is_none());
            assert_ne!(json["name"], "netsimd");
            let invalid = serde_json::json!({
                "device_helpers": [{ "name": "private-helper-canary", "pid": 4242 }]
            });
            assert!(!durable_json(&invalid)
                .unwrap()
                .contains("private-helper-canary"));
        });
    }

    #[test]
    fn i3_unknown_helper_class_outcome_and_signal_do_not_bypass_masking() {
        let inputs = std::sync::Arc::new(super::InputValues::from_values(vec!["netsimd".into()]));
        super::with_input_scope(inputs, || {
            for (key, bad) in [
                ("class", serde_json::json!("unknown-class")),
                ("outcome", serde_json::json!("unknown-outcome")),
                ("signals", serde_json::json!(["QUIT"])),
                ("cpu", serde_json::json!(-1)),
            ] {
                let mut payload =
                    serde_json::json!({"device_helpers": [{"name":"netsimd","pid":4242}]});
                payload["device_helpers"][0][key] = bad;
                let json: serde_json::Value =
                    serde_json::from_str(&durable_json(&payload).unwrap()).unwrap();
                assert_ne!(json["device_helpers"][0]["name"], "netsimd", "{key}");
            }
        });
    }

    #[test]
    fn non_key_text_passes_byte_identical() {
        for plain in [
            "commit 0123456789abcdef0123456789abcdef01234567 built\n",
            "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----\n",
            "BUILD SUCCEEDED\r\n[1/3] Compiling\n",
        ] {
            assert_eq!(redact_secrets(plain), plain);
        }
    }

    #[test]
    fn plain_urls_survive_redaction() {
        let raw = "GET https://registry.npmjs.org/react 200";
        assert_eq!(redact_secrets(raw), raw);
    }

    #[test]
    fn rejected_multibyte_names_preserve_boundaries_and_later_matches() {
        let machine = MachineIdentity {
            values: vec!["Антон".into(), "设备".into()],
            username: Some("用户".into()),
            hostname: Some("主机.local".into()),
            ..Default::default()
        };
        assert_eq!(
            redact_machine(
                "Антон-ios Антон; 设备-ios 设备; 用户-ios 用户; 主机.local-ios 主机.local 主机-ios 主机",
                &machine,
            ),
            "Антон-ios <device>; 设备-ios <device>; 用户-ios <user>; <host>.local-ios <host> 主机-ios <host>"
        );
    }

    #[test]
    fn identity_matching_keeps_ascii_case_and_word_boundaries() {
        let machine = MachineIdentity {
            values: vec!["Device".into()],
            username: Some("Alice".into()),
            hostname: Some("Mac.local".into()),
            ..Default::default()
        };
        assert_eq!(
            redact_machine(
                "Device-ios DEVICE xDevice Alice-ios ALICE Mac-ios MAC.local macOS MAC",
                &machine
            ),
            "Device-ios <device> xDevice Alice-ios <user> Mac-ios <host> macOS <host>"
        );
    }

    #[test]
    fn machine_identity_is_removed_from_public_text() {
        let machine = MachineIdentity {
            hostname: Some("Work-MacBook-Pro.local".into()),
            home: Some("/Users/alice".into()),
            ..Default::default()
        };
        let raw = "on work-macbook-pro at /Users/alice/app/plan.md and /private/var/x.log, sim 1DC408C4-51DA-4C4F-ACA1-39881C916FDD via 192.168.1.20:8081, 10.0.0.7, 172.20.1.1 and 169.254.3.4; keep 8.8.8.8, 172.32.0.1, https://github.com/o/r/pull/12, ./media/video.mp4 and 1.2.3.4.5";
        let clean = redact_machine(raw, &machine);
        for leak in [
            "macbook", "alice", "/Users", "/private", "1DC408C4", "192.168", "10.0.0.7", "172.20",
            "169.254",
        ] {
            assert!(
                !clean
                    .to_ascii_lowercase()
                    .contains(&leak.to_ascii_lowercase()),
                "{leak}: {clean}"
            );
        }
        for kept in [
            "8.8.8.8",
            "172.32.0.1",
            "https://github.com/o/r/pull/12",
            "./media/video.mp4",
        ] {
            assert!(clean.contains(kept), "{kept}: {clean}");
        }
        assert_eq!(redact_machine(&clean, &machine), clean);
        let short = MachineIdentity {
            hostname: Some("mac.local".into()),
            home: None,
            ..Default::default()
        };
        assert_eq!(
            redact_machine("macOS on mac, MAC.local", &short),
            "macOS on <host>, <host>"
        );
    }

    #[test]
    fn a_padded_declared_input_is_redacted_in_its_trimmed_form() {
        let inputs = super::InputValues::from_values(vec![" Alice Example ".to_string()]);
        let clean = inputs.redact("Signed in as Alice Example");
        assert_eq!(clean, "Signed in as [REDACTED_INPUT]");
    }

    #[test]
    fn declared_inputs_are_redacted_in_any_letter_case_without_touching_the_marker() {
        let inputs = super::InputValues::from_values(vec![
            "QATESTER@EXAMPLE.TEST".to_string(),
            "Input".to_string(),
        ]);
        let clean = inputs
            .redact("signed in as qatester@example.test; Qatester at Example.Test; INPUT set");
        for leaked in [
            "qatester@example.test",
            "Qatester",
            "Example.Test",
            "INPUT set",
        ] {
            assert!(!clean.contains(leaked), "{leaked}: {clean}");
        }
        assert_eq!(clean.matches("[REDACTED_INPUT]").count(), 4, "{clean}");
        assert!(
            clean.starts_with("signed in as [REDACTED_INPUT]; "),
            "{clean}"
        );
    }

    // Intent: a declared input is hidden in the CLI's logs in any letter case, over the exact characters the line
    // holds. The core hides the same rows (input-tiers.test.ts).
    #[test]
    fn the_shared_letter_case_table_redacts_original_spans() {
        #[derive(serde::Deserialize)]
        struct Row {
            typed: String,
            text: String,
            masked: String,
        }
        let rows: Vec<Row> = serde_json::from_str(include_str!(
            "../../qaren-core/test/fixtures/letter-case.json"
        ))
        .unwrap();
        assert!(!rows.is_empty());
        for Row {
            typed,
            text,
            masked,
        } in rows
        {
            let inputs = super::InputValues::from_values(vec![typed.clone()]);
            assert_eq!(
                inputs.redact(&text),
                masked.replace("•••", "[REDACTED_INPUT]"),
                "typed {typed}"
            );
        }
    }

    #[test]
    fn a_continued_run_carries_the_source_runs_inputs_as_masked_only() {
        let entry = |name: &str, value: &str| (format!("QAREN_INPUT_{name}").into(), value.into());
        let inputs = super::InputValues::from_entries([
            entry("EMAIL", "first@example.com"),
            entry("PASSWORD", "hunter-two"),
        ]);
        let mut resolved = inputs.admit(&["EMAIL".into()]).unwrap();
        resolved
            .inherit(&["EMAIL".into(), "PASSWORD".into(), "lower".into()], true)
            .unwrap();
        assert_eq!(resolved.names(), ["EMAIL"]);
        assert_eq!(
            resolved.inherited(),
            ["PASSWORD"],
            "plan names and invalid names stay out"
        );
        assert!(resolved.inherited_strict());

        resolved.declare_test_pii(&["EMAIL".into()]);
        assert!(
            !inputs
                .test_pii_only
                .load(std::sync::atomic::Ordering::SeqCst),
            "a secret the source run typed keeps this run's output private"
        );

        let mut line = Vec::new();
        resolved
            .write_private(&mut line, &serde_json::json!({"plan": "p"}), None)
            .unwrap();
        let request: serde_json::Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(
            request["inputs"],
            serde_json::json!({"EMAIL": "first@example.com"})
        );
        assert_eq!(
            request["inheritedInputs"],
            serde_json::json!([
                {"name": "PASSWORD", "value": "hunter-two", "sensitivity": "secret"},
                {"name": "EMAIL", "value": "first@example.com", "sensitivity": "secret"}
            ]),
            "a name this plan fills keeps the source run's secret tier"
        );
    }

    // Every source name is one this plan fills as TEST-PII: nothing is inherited, but the tier is.
    #[test]
    fn a_secret_tier_survives_when_this_plan_fills_every_inherited_name() {
        let inputs = super::InputValues::from_entries([(
            "QAREN_INPUT_EMAIL".into(),
            "first@example.com".into(),
        )]);
        let mut resolved = inputs.admit(&["EMAIL".into()]).unwrap();
        resolved.inherit(&["EMAIL".into()], true).unwrap();
        assert!(resolved.inherited().is_empty());
        assert!(resolved.inherited_strict());
        resolved.declare_test_pii(&["EMAIL".into()]);
        assert!(!inputs
            .test_pii_only
            .load(std::sync::atomic::Ordering::SeqCst));
        let mut line = Vec::new();
        resolved
            .write_private(&mut line, &serde_json::json!({"plan": "p"}), None)
            .unwrap();
        let request: serde_json::Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(
            request["inheritedInputs"],
            serde_json::json!([{"name": "EMAIL", "value": "first@example.com", "sensitivity": "secret"}])
        );

        let mut relaxed = inputs.admit(&["EMAIL".into()]).unwrap();
        relaxed.inherit(&["EMAIL".into()], false).unwrap();
        assert!(!relaxed.inherited_strict());
        let mut line = Vec::new();
        relaxed
            .write_private(&mut line, &serde_json::json!({"plan": "p"}), None)
            .unwrap();
        let request: serde_json::Value = serde_json::from_slice(&line).unwrap();
        assert!(request.get("inheritedInputs").is_none());
    }

    #[test]
    fn inherited_values_meet_the_same_bounds_as_plan_inputs() {
        let inputs = super::InputValues::from_entries([(
            std::ffi::OsString::from("QAREN_INPUT_TOKEN"),
            std::ffi::OsString::from("x"),
        )]);
        let mut resolved = inputs.admit(&[]).unwrap();
        let refused = resolved.inherit(&["TOKEN".into()], false).unwrap_err();
        assert_eq!(refused.code, crate::failure::FailureCode::CoreRefused);
        assert!(resolved.inherited().is_empty());
    }

    fn pnpm_policy(listed: &[&str], outside: bool) -> super::ChildPolicy {
        super::ChildPolicy {
            kept: listed.iter().map(|name| name.to_string()).collect(),
            pnpm: Some(super::PnpmChildren { outside, stand_ins: vec![] }),
        }
    }

    // Intent: a pnpm app's build, its Metro and code from outside its repository never see a registry variable, while
    // the install of one's own code keeps the ones it needs. Each row is one line of the README's table.
    #[test]
    fn a_pnpm_app_hands_its_registry_variables_to_its_own_install_and_to_no_build() {
        const INSTALL: usize = 0;
        const FETCH: usize = 1;
        const OWN: usize = 2;
        const REST: usize = 3;
        let children: [&[&str]; 4] = [
            &["pnpm-install"],
            &["pnpm-fetch"],
            &["expo-prebuild", "deps-cache-pnpm", "deps-cache-config"],
            &[
                "expo-ios-build-help",
                "expo-fingerprint-resolve",
                "expo-fingerprint",
                "expo-fingerprint-ci",
                "expo-run-ios",
                "expo-run-android",
                "expo-start",
                "xcodebuild-ios",
                "gradle-assemble",
                "pnpm-node-options",
                "node-version",
                "git-ls-files",
            ],
        ];
        let all = [true; 4];
        let none = [false; 4];
        let login = [true, true, false, false];
        let listed = ["REGISTRY_AUTH", "PRIVATE_REGISTRY_TOKEN", "npm_config__auth", "npm_config_//r.example/:_auth"];
        // Which children get the name in one's own code, and whether outside code gets it.
        for (name, own, outside) in [
            ("HOME", all, true),
            ("PATH", all, true),
            ("LANG", all, true),
            ("npm_config_registry", all, true),
            ("TYPESAFE_API_KEY", none, false),
            ("QAREN_INPUT_PASSWORD", none, false),
            ("RN_QAREN_FIXTURE_REGISTRY", none, false),
            ("UNLISTED_TOKEN", none, false),
            // A login in a name with the registry's address, however it is spelled, and listed too.
            ("npm_config_//r.example/:_auth", none, false),
            ("pnpm_config_//r.example/:_auth", none, false),
            ("NPM_CONFIG_//R.EXAMPLE/:_AUTH", none, false),
            ("npm_config_//r.example/:_authToken", none, false),
            ("pnpm_config_//r.example/:_authToken", none, false),
            ("npm_config_//r.example/:_password", none, false),
            // A login or a client's key that does not look like one; listing it takes it no further.
            ("npm_config__auth", login, false),
            ("pnpm_config__auth", login, false),
            ("Npm_Config__Auth", login, false),
            ("npm_config_key", login, false),
            ("PNPM_CONFIG_KEY", login, false),
            ("npm_config_//r.example/:username", login, false),
            ("pnpm_config_//r.example/:keyfile", login, false),
            // The names that pnpm 9 and 10 give those settings in a package script's environment.
            ("npm_config___r_example__key", login, false),
            ("npm_config___r_example__username", login, false),
            ("REGISTRY_AUTH", [true, true, true, false], false),
            ("PRIVATE_REGISTRY_TOKEN", [true, false, true, false], false),
            ("registry_auth", all, true),
            ("NPM_TOKEN", [true, false, true, false], false),
            ("NODE_AUTH_TOKEN", [true, false, true, false], false),
            ("YARN_NPM_AUTH_TOKEN", [true, false, true, false], false),
            ("COREPACK_NPM_TOKEN", [true, false, true, false], false),
            ("GITHUB_TOKEN", [true, false, true, false], false),
            ("GH_TOKEN", [true, false, true, false], false),
        ] {
            for at in [INSTALL, FETCH, OWN, REST] {
                for label in children[at] {
                    for (from_outside, expected) in [(false, own[at]), (true, outside)] {
                        let policy = pnpm_policy(&listed, from_outside);
                        let given = policy.gives(label, std::ffi::OsStr::new(name), &policy.kept);
                        assert_eq!(given, expected, "{name} for {label}, outside code: {from_outside}");
                    }
                }
            }
        }
        // The six usual names need no list.
        let unlisted = pnpm_policy(&[], false);
        for name in ["NPM_TOKEN", "NODE_AUTH_TOKEN", "YARN_NPM_AUTH_TOKEN", "COREPACK_NPM_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] {
            assert!(unlisted.gives("pnpm-install", std::ffi::OsStr::new(name), &[]), "{name}");
            assert!(!unlisted.gives("expo-run-ios", std::ffi::OsStr::new(name), &[]), "{name}");
        }
        assert!(unlisted.gives("expo-run-ios", std::ffi::OsStr::new("REGISTRY_AUTH"), &[]));
        // QaReN's own GitHub calls and its own child are no app's children.
        let policy = pnpm_policy(&["GH_TOKEN"], true);
        assert!(policy.gives("gh-pr-view", std::ffi::OsStr::new("GH_TOKEN"), &[]));
        assert!(policy.gives("core-walk", std::ffi::OsStr::new("TYPESAFE_API_KEY"), &[]));
    }
}

pub struct InputValues {
    entries: std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString>,
    test_pii_only: std::sync::atomic::AtomicBool,
    // This run, or one it continues from, answered app requests from fixture files, whose text no redaction value
    // covers once the app shows it.
    request_fixtures: std::sync::atomic::AtomicBool,
    // Kept apart from the values: those are also cut out of JSON keys, where a short name such as "Pat" would break
    // the ledger key "path".
    listed: std::sync::RwLock<Vec<String>>,
}

pub struct ResolvedInputs<'a> {
    owner: &'a InputValues,
    names: Vec<String>,
    // Names an earlier run of the same app session typed, outside this run's plan: masked, never filled.
    inherited: Vec<String>,
    inherited_strict: bool,
    // Names this plan fills that the earlier run held at the secret tier: they stay secret here.
    kept_secret: Vec<String>,
}

impl InputValues {
    pub fn capture() -> Self {
        Self::from_entries(std::env::vars_os())
    }

    pub fn from_entries(
        entries: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    ) -> Self {
        Self {
            entries: entries
                .into_iter()
                .filter(|(key, _)| key.as_encoded_bytes().starts_with(b"QAREN_INPUT_"))
                .collect(),
            test_pii_only: Default::default(),
            request_fixtures: Default::default(),
            listed: Default::default(),
        }
    }

    pub fn with_listed(self, texts: Vec<String>) -> Self {
        Self {
            listed: texts.into(),
            ..self
        }
    }

    fn listed(&self) -> Vec<String> {
        self.listed
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    // A log helper's redaction scope: values only, never consulted for withholding.
    pub fn from_values(values: Vec<String>) -> Self {
        Self::from_entries(
            values
                .into_iter()
                .enumerate()
                .map(|(i, value)| (format!("QAREN_INPUT_{i}").into(), value.into())),
        )
    }

    pub fn has_namespace(&self) -> bool {
        !self.entries.is_empty()
    }

    fn answers_requests(&self) -> bool {
        self.request_fixtures
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    fn values(&self) -> Vec<String> {
        self.entries
            .values()
            .filter_map(|value| value.to_str())
            .filter(|value| !value.is_empty())
            .map(String::from)
            .collect()
    }

    pub fn admit(&self, names: &[String]) -> Result<ResolvedInputs<'_>, crate::failure::Failure> {
        use crate::failure::{Failure, FailureCode};
        let invalid = || {
            Failure::new(
                "preflight",
                FailureCode::CoreRefused,
                "runtime inputs are invalid",
                "supply bounded owner-resolved runtime inputs",
            )
        };
        let names: Vec<String> = names
            .iter()
            .cloned()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        if names.len() > 64 || names.iter().any(|name| !valid_input_name(name)) {
            return Err(invalid());
        }
        let missing: Vec<_> = names
            .iter()
            .filter(|name| {
                self.entries
                    .get(&std::ffi::OsString::from(format!("QAREN_INPUT_{name}")))
                    .is_none_or(|value| value.is_empty())
            })
            .cloned()
            .collect();
        if !missing.is_empty() {
            return Err(Failure::new(
                "preflight",
                FailureCode::PlanInputMissing,
                format!(
                    "required runtime inputs are missing: {}",
                    self.redact(&missing.join(", "))
                ),
                "set the required QAREN_INPUT_<NAME> variables and re-run",
            ));
        }
        self.check_values(&names, &mut 0).ok_or_else(invalid)?;
        Ok(ResolvedInputs {
            owner: self,
            names,
            inherited: Vec::new(),
            inherited_strict: false,
            kept_secret: Vec::new(),
        })
    }

    // None when a value is unreadable or outside the bounds the core accepts.
    fn check_values(&self, names: &[String], total: &mut usize) -> Option<()> {
        for name in names {
            let value = self
                .entries
                .get(&std::ffi::OsString::from(format!("QAREN_INPUT_{name}")))
                .and_then(|value| value.to_str())?;
            *total += value.len();
            let scheme = value.split_once(':').is_some_and(|(prefix, _)| {
                !prefix.is_empty()
                    && prefix.as_bytes()[0].is_ascii_alphabetic()
                    && prefix
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b))
            });
            if value.len() > 4096
                || value.trim().chars().count() < 3
                || *total > 65536
                || value.bytes().any(|b| b < 32 || b == 127)
                || scheme
                || ["${", "$(", "{{"]
                    .iter()
                    .any(|pattern| value.contains(pattern))
            {
                return None;
            }
        }
        Some(())
    }

    // The exported value, read only to key a continuation verifier; never logged or recorded.
    pub fn value_of(&self, name: &str) -> Option<String> {
        self.entries
            .get(&std::ffi::OsString::from(format!("QAREN_INPUT_{name}")))
            .and_then(|value| value.to_str())
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    }

    // QAREN_INPUT_<NAME> is set and not empty; its value stays unread.
    pub fn exported(&self, name: &str) -> bool {
        self.entries
            .get(&std::ffi::OsString::from(format!("QAREN_INPUT_{name}")))
            .is_some_and(|value| !value.is_empty())
    }

    // Every place a value shows in one of its forms, the longest forms first.
    fn matches(&self, raw: &str) -> Vec<(usize, usize)> {
        use crate::letter_case::fold_case;
        let mut forms: Vec<String> = self
            .values()
            .into_iter()
            .flat_map(|value| {
                let encoded = serde_json::to_string(&value).unwrap_or_default();
                let mut forms = email_forms(&value);
                forms.extend([
                    encoded[1..encoded.len() - 1].to_string(),
                    value.trim().to_string(),
                    value,
                ]);
                forms.retain(|form| !form.is_empty());
                forms
            })
            .collect();
        forms.sort_by_key(|value| std::cmp::Reverse(value.len()));
        forms.dedup();
        let hay = fold_case(raw);
        let mut spans = Vec::new();
        for form in forms {
            for (start, found) in hay.text.match_indices(&fold_case(&form).text) {
                spans.push((hay.spans[start].0, hay.spans[start + found.len() - 1].1));
            }
        }
        spans
    }

    pub fn redact(&self, raw: &str) -> String {
        let mut spans: Vec<(usize, usize)> = Vec::new();
        for (start, end) in self.matches(raw) {
            if spans.iter().all(|&(a, b)| end <= a || start >= b) {
                spans.push((start, end));
            }
        }
        spans.sort_unstable();
        let mut out = String::with_capacity(raw.len());
        let mut at = 0;
        for (start, end) in spans {
            out.push_str(&raw[at..start]);
            out.push_str("[REDACTED_INPUT]");
            at = end;
        }
        out.push_str(&raw[at..]);
        out
    }
}

pub fn valid_input_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && name.as_bytes()[0].is_ascii_uppercase()
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

impl ResolvedInputs<'_> {
    pub fn has_inputs(&self) -> bool {
        !self.names.is_empty() || !self.inherited.is_empty()
    }
    // check --continue-from: the source run's input names, exported again by the caller. strict is the source
    // run's tier: any secret input makes every inherited value a secret one.
    pub fn inherit(
        &mut self,
        names: &[String],
        strict: bool,
    ) -> Result<(), crate::failure::Failure> {
        let inherited: Vec<String> = names
            .iter()
            .filter(|name| valid_input_name(name) && !self.names.contains(name))
            .cloned()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        let mut total = 0;
        if self.names.len() + inherited.len() > 64
            || self
                .owner
                .check_values(&self.names, &mut total)
                .and_then(|()| self.owner.check_values(&inherited, &mut total))
                .is_none()
        {
            return Err(crate::failure::Failure::new(
                "preflight",
                crate::failure::FailureCode::CoreRefused,
                "runtime inputs are invalid",
                "supply bounded owner-resolved runtime inputs",
            ));
        }
        // A name this plan fills is deduplicated, never downgraded: the earlier run's secret tier wins.
        self.kept_secret = if strict {
            self.names
                .iter()
                .filter(|name| names.contains(name))
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        self.inherited_strict = strict && (!inherited.is_empty() || !self.kept_secret.is_empty());
        self.inherited = inherited;
        Ok(())
    }
    pub fn inherited(&self) -> &[String] {
        &self.inherited
    }
    pub fn inherited_strict(&self) -> bool {
        self.inherited_strict
    }
    pub fn declare_test_pii(&self, test_pii: &[String]) {
        let only = self.has_inputs()
            && !self.inherited_strict
            && self.owner.entries.keys().all(|key| {
                key.to_str()
                    .and_then(|key| key.strip_prefix("QAREN_INPUT_"))
                    .is_some_and(|name| {
                        (self.names.iter().any(|n| n == name) && test_pii.iter().any(|n| n == name))
                            || self.inherited.iter().any(|n| n == name)
                    })
            });
        self.owner
            .test_pii_only
            .store(only, std::sync::atomic::Ordering::SeqCst);
    }
    pub fn names(&self) -> &[String] {
        &self.names
    }
    pub fn write_private(
        &self,
        writer: &mut impl std::io::Write,
        public: &impl serde::Serialize,
        run_id: Option<&str>,
    ) -> std::io::Result<()> {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Payload<'a, T: serde::Serialize> {
            #[serde(flatten)]
            public: &'a T,
            input_protocol: u8,
            inputs: std::collections::BTreeMap<&'a str, &'a str>,
            #[serde(skip_serializing_if = "Vec::is_empty")]
            inherited_inputs: Vec<Inherited<'a>>,
        }
        #[derive(serde::Serialize)]
        struct Inherited<'a> {
            name: &'a str,
            value: &'a str,
            sensitivity: &'static str,
        }
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Envelope<'a, T: serde::Serialize> {
            v: u8,
            run_id: &'a str,
            seq: u8,
            r#type: &'static str,
            payload: T,
        }
        let value_of = |name: &str| {
            self.owner
                .entries
                .get(&std::ffi::OsString::from(format!("QAREN_INPUT_{name}")))
                .and_then(|value| value.to_str())
                .expect("admitted immutable runtime input")
        };
        let values = self
            .names
            .iter()
            .map(|name| (name.as_str(), value_of(name)))
            .collect();
        let sensitivity = if self.inherited_strict {
            "secret"
        } else {
            "test-pii"
        };
        let inherited_inputs = self
            .inherited
            .iter()
            .map(|name| Inherited {
                name,
                value: value_of(name),
                sensitivity,
            })
            .chain(self.kept_secret.iter().map(|name| Inherited {
                name,
                value: value_of(name),
                sensitivity: "secret",
            }))
            .collect();
        let payload = Payload {
            public,
            input_protocol: 1,
            inputs: values,
            inherited_inputs,
        };
        let mut bytes = match run_id {
            Some(run_id) => serde_json::to_vec(&Envelope {
                v: 1,
                run_id,
                seq: 1,
                r#type: "request",
                payload,
            }),
            None => serde_json::to_vec(&payload),
        }
        .map_err(|_| std::io::Error::other("runtime input transport failed"))?;
        bytes.push(b'\n');
        if bytes.len() > 16 * 1024 * 1024 {
            return Err(std::io::Error::other("private request exceeds limit"));
        }
        writer.write_all(&bytes)
    }
}

thread_local! { static INPUT_SCOPE: std::cell::RefCell<Option<std::sync::Arc<InputValues>>> = const { std::cell::RefCell::new(None) }; }

pub fn capture_input_scope() -> Option<std::sync::Arc<InputValues>> {
    INPUT_SCOPE.with(|scope| scope.borrow().clone())
}

pub fn with_input_scope<T>(
    inputs: std::sync::Arc<InputValues>,
    operation: impl FnOnce() -> T,
) -> T {
    struct Restore(Option<std::sync::Arc<InputValues>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            INPUT_SCOPE.with(|scope| *scope.borrow_mut() = self.0.take());
        }
    }
    let _restore = Restore(INPUT_SCOPE.with(|scope| scope.replace(Some(inputs))));
    operation()
}

pub fn private_output_mode() -> bool {
    capture_input_scope().is_some_and(|scope| {
        scope.answers_requests()
            || scope.has_namespace()
                && !scope
                    .test_pii_only
                    .load(std::sync::atomic::Ordering::SeqCst)
    })
}

// Command output, excerpts and logs are withheld whole in such a run, because an app or a tool may print private text.
pub fn withholds_command_output() -> bool {
    capture_input_scope().is_some_and(|scope| scope.has_namespace() || scope.answers_requests())
}

// From here to the end of this run, as if it held a secret input. Set before any app process starts.
pub fn withhold_for_request_fixtures() {
    if let Some(scope) = capture_input_scope() {
        scope
            .request_fixtures
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

// What a log helper must redact when its output is not withheld.
pub fn log_redaction_values() -> Vec<String> {
    if private_output_mode() {
        return Vec::new();
    }
    capture_input_scope().map_or_else(Vec::new, |scope| scope.values())
}

// The project's private texts, hidden from here on in every log line, in quoted command output and in the public plan
// title.
pub fn hide_listed_texts(texts: &[String]) {
    if let Some(scope) = capture_input_scope() {
        *scope
            .listed
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = texts.to_vec();
    }
}

pub fn listed_texts() -> Vec<String> {
    capture_input_scope().map_or_else(Vec::new, |scope| scope.listed())
}

// Apps show a declared e-mail in parts or encoded, so each derived form is redacted with it.
fn email_forms(value: &str) -> Vec<String> {
    let whole = value.trim();
    let Some((local, domain)) = whole.split_once('@') else {
        return Vec::new();
    };
    if local.is_empty()
        || domain.contains('@')
        || !domain.trim_matches('.').contains('.')
        || whole.chars().any(char::is_whitespace)
    {
        return Vec::new();
    }
    let percent = |text: &str| {
        text.bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect::<String>()
    };
    let mut forms = vec![
        percent(whole),
        whole.replacen('@', "&#64;", 1),
        whole.replacen('@', "&#x40;", 1),
        whole.replacen('@', "&commat;", 1),
        local.to_string(),
        percent(local),
        local.split('+').next().unwrap_or(local).to_string(),
        domain.to_string(),
    ];
    forms.retain(|form| form.chars().count() >= 3 && form != whole);
    forms
}

pub fn redact_inputs(raw: &str) -> String {
    capture_input_scope().map_or_else(|| raw.to_string(), |scope| scope.redact(raw))
}

pub(crate) fn deserialize_registry_auth_env<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    let items = <Vec<serde_json::Value> as serde::Deserialize>::deserialize(deserializer)?;
    items
        .into_iter()
        .map(|item| match item {
            serde_json::Value::String(name) => Ok(name),
            _ => Err(serde::de::Error::custom(
                "registry auth environment requires a list of strings",
            )),
        })
        .collect()
}

pub fn valid_registry_auth_env_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    let mut bytes = name.bytes();
    name.len() <= 128
        && bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && upper != "TYPESAFE_API_KEY"
        && !upper.starts_with("QAREN_INPUT_")
}

pub fn valid_registry_auth_env_names(names: &[String]) -> bool {
    names.len() <= 64 && names.iter().all(|name| valid_registry_auth_env_name(name))
}

// Classification only: which children may receive registry auth. What each receives is `ChildPolicy::gives`.
pub(crate) fn is_registry_child(label: &str) -> bool {
    is_pnpm_registry_child(label) || is_app_registry_child(label)
}

fn is_pnpm_registry_child(label: &str) -> bool {
    matches!(
        label,
        "pnpm-install" | "expo-prebuild" | "deps-cache-pnpm" | "deps-cache-config"
    )
}

// npm's install and config reads, and an npm app's Expo prebuild.
pub(crate) fn is_app_registry_child(label: &str) -> bool {
    matches!(label, "npm-install" | "npm-config" | "expo-prebuild-app")
}

const PNPM_AUTOMATIC_GRANTS: [&str; 6] = [
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "YARN_NPM_AUTH_TOKEN",
    "COREPACK_NPM_TOKEN",
    "GITHUB_TOKEN",
    "GH_TOKEN",
];

// The grant for an npm app and for a command that belongs to no app; for a pnpm app `ChildPolicy::gives` decides. An npm
// app's children receive only the valid names the app lists in `registryAuthEnv`, so an empty list grants nothing. The
// labels of pnpm's children get their six usual names plus the listed ones.
pub(crate) fn registry_grant(label: &str, key: &std::ffi::OsStr, registry_auth_env: &[String]) -> bool {
    let listed = valid_registry_auth_env_names(registry_auth_env)
        && registry_auth_env
            .iter()
            .any(|allowed| key == std::ffi::OsStr::new(allowed));
    if is_pnpm_registry_child(label) {
        PNPM_AUTOMATIC_GRANTS.iter().any(|allowed| key == std::ffi::OsStr::new(allowed)) || listed
    } else {
        // A listed fixture name never reaches a child (scrub_secret_env always removes it), so it grants nothing.
        is_app_registry_child(label)
            && listed
            && !fixture_env(&key.as_encoded_bytes().to_ascii_uppercase())
    }
}

pub(crate) const RECOVERY_FIXTURE: &str = "QAREN_RECOVERY_FIXTURE";
pub(crate) const RECOVERY_LEDGER: &str = "QAREN_RECOVERY_LEDGER";

pub(crate) fn fixture_env(name: &[u8]) -> bool {
    name == RECOVERY_FIXTURE.as_bytes()
        || name == RECOVERY_LEDGER.as_bytes()
        || name.starts_with(b"RN_QAREN_FIXTURE")
        || name.starts_with(b"TEST_RUNNER_RN_QAREN_FIXTURE")
}

pub fn scrub_secret_env(
    command: &mut std::process::Command,
    label: &str,
    registry_auth_env: &[String],
) {
    ChildPolicy::default().apply(command, label, registry_auth_env);
}

// Every program needs these to run or to find its files, and none is a credential. An npm app whose client certificate
// is at `${HOME}/client.pem` has to list HOME; a pnpm app's list may name none of them.
pub(crate) const NEVER_KEPT: [&str; 6] = ["HOME", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER"];

// Which of the user's variables a run's children receive. The default knows a secret only by how its name looks: it is
// for a command that belongs to no app, and for the time before QaReN knows whose run it is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChildPolicy {
    // Kept from every child that is not granted them, although they need not look secret.
    pub kept: Vec<String>,
    // Set for a pnpm app, whose `kept` are the names it lists.
    pub pnpm: Option<PnpmChildren>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PnpmChildren {
    // The code is a pull request's from outside the repository: no child receives anything for a registry.
    pub outside: bool,
    // What a child gets in place of a name this policy hides from it, so that pnpm still reads the app's settings.
    pub stand_ins: Vec<(String, &'static str)>,
}

// A registry login that a manager reads from a variable, by its name without the manager's prefix and in lower case.
// The looks of `:_authToken`, `:_auth` and `:_password` give them away, but not `_auth`, a whole login in one value, or
// `key`, a client's private key. All that is read for one registry alone (`//host/:setting`) belongs to its login there,
// such as `keyfile`, the place of that key.
pub(crate) fn login_setting(setting: &str) -> bool {
    matches!(setting, "_auth" | "key") || setting.starts_with("//")
}

// pnpm reads both prefixes.
fn pnpm_login_setting(name: &str) -> Option<&str> {
    let setting = name.strip_prefix("npm_config_").or(name.strip_prefix("pnpm_config_"))?;
    // pnpm 9 and 10 hand a package script a setting for one registry as `__<host>__<setting>`.
    (login_setting(setting) || setting.starts_with("__")).then_some(setting)
}

fn looks_secret(upper: &[u8]) -> bool {
    upper.starts_with(b"QAREN_INPUT_")
        || [b"TOKEN".as_slice(), b"_API_KEY", b"APIKEY", b":_AUTH"]
            .iter()
            .any(|suffix| upper.ends_with(suffix))
        || [
            b"SECRET".as_slice(),
            b"PASSWORD",
            b"PASSWD",
            b"_CREDENTIALS",
            b"_PRIVATE_KEY",
        ]
        .iter()
        .any(|part| upper.windows(part.len()).any(|window| window == *part))
}

impl ChildPolicy {
    // Whether the child `label` receives the variable `key`.
    fn gives(&self, label: &str, key: &std::ffi::OsStr, registry_auth_env: &[String]) -> bool {
        let upper = key.as_encoded_bytes().to_ascii_uppercase();
        if fixture_env(&upper) {
            // No build, registry allowlist or inherited reader option can arm a later launch.
            return label == "core-walk" && (key == RECOVERY_FIXTURE || key == RECOVERY_LEDGER);
        }
        let model = key == "TYPESAFE_API_KEY" && matches!(label, "core-walk" | "plan-preflight");
        let github = crate::github::is_github_child(label) && (key == "GH_TOKEN" || key == "GITHUB_TOKEN");
        if model || github || NEVER_KEPT.iter().any(|name| key == *name) {
            return true;
        }
        let secret = looks_secret(&upper);
        let kept = self.kept.iter().any(|kept| key == kept.as_str());
        let Some(pnpm) = &self.pnpm else {
            return !(secret || kept) || registry_grant(label, key, registry_auth_env);
        };
        let login = pnpm_login_setting(&key.to_string_lossy().to_ascii_lowercase()).is_some();
        let automatic = PNPM_AUTOMATIC_GRANTS.iter().any(|name| key == *name);
        if !(kept || login || automatic) {
            return !secret;
        }
        !pnpm.outside
            && match label {
                "pnpm-install" => !(login && secret),
                "expo-prebuild" | "deps-cache-pnpm" | "deps-cache-config" => !login,
                "pnpm-fetch" => !secret,
                _ => false,
            }
    }

    pub(crate) fn apply(
        &self,
        command: &mut std::process::Command,
        label: &str,
        registry_auth_env: &[String],
    ) {
        let mut set: std::collections::BTreeMap<_, _> = std::env::vars_os().collect();
        for (key, value) in command.get_envs() {
            match value {
                Some(value) => set.insert(key.to_owned(), value.to_owned()),
                None => set.remove(key),
            };
        }
        set.retain(|key, _| !self.gives(label, key, registry_auth_env));
        for key in set.keys() {
            command.env_remove(key);
        }
        for (name, stand_in) in self.pnpm.iter().flat_map(|pnpm| &pnpm.stand_ins) {
            // A name that was hidden before this policy, or that was not set, stays absent, and an empty one stays empty:
            // pnpm says about them what it always did.
            let key = std::ffi::OsStr::new(name);
            let hidden_here = !looks_secret(&key.as_encoded_bytes().to_ascii_uppercase())
                || registry_grant(label, key, &self.kept);
            if let Some(value) = set.get(key).filter(|_| hidden_here) {
                command.env(name, if value.is_empty() { "" } else { *stand_in });
            }
        }
    }

    // Whether the install would receive this variable if the code were one's own.
    pub(crate) fn withholds_from_outside(&self, name: &str) -> bool {
        let Some(pnpm) = self.pnpm.clone() else {
            return false;
        };
        let own = ChildPolicy {
            kept: self.kept.clone(),
            pnpm: Some(PnpmChildren { outside: false, ..pnpm }),
        };
        let received = |policy: &ChildPolicy| policy.gives("pnpm-install", std::ffi::OsStr::new(name), &[]);
        received(&own) && !received(self)
    }

    // An install that receives a login or a client's key can print it, with no list too.
    pub(crate) fn withholds_output(&self, spec: &crate::exec::CmdSpec) -> bool {
        spec.withholds_registry_output()
            || self.pnpm.is_some()
                && matches!(spec.label.as_str(), "pnpm-install" | "pnpm-fetch")
                && std::env::vars_os().any(|(key, value)| {
                    let name = key.to_string_lossy().to_ascii_lowercase();
                    pnpm_login_setting(&name)
                        .is_some_and(|setting| {
                            matches!(setting, "_auth" | "key") || setting.ends_with(":key") || setting.ends_with("__key")
                        })
                        && !value.is_empty()
                        && self.gives(&spec.label, &key, &spec.registry_auth_env)
                })
    }
}
