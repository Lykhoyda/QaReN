use crate::failure::{Failure, FailureCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::fmt;
use std::fs::File;
use std::io::Read;

mod calls;
pub(crate) mod preflight;
pub(crate) mod walk;

pub const MOCK_PROTOCOL_VERSION: u8 = 1;

// Public, case-sensitive slug: ASCII [a-z][a-z0-9-]{0,62}, no trimming or escapes.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct MockScenarioName(String);

impl MockScenarioName {
    pub fn parse(raw: &str) -> Result<Self, &'static str> {
        let slug = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
        let named = raw.len() <= 63
            && raw.starts_with(|first: char| first.is_ascii_lowercase())
            && raw.bytes().all(slug);
        named
            .then(|| Self(raw.to_string()))
            .ok_or("mock scenario name must match [a-z][a-z0-9-]{0,62}")
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    // What a preflight request says of the scenario; only the walk carries the nonce.
    pub(crate) fn preflight(&self) -> Value {
        serde_json::json!({ "v": MOCK_PROTOCOL_VERSION, "name": self })
    }
}

impl fmt::Display for MockScenarioName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for MockScenarioName {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MockConfirmation {
    Requested,
    Confirmed,
    Lost,
}

impl fmt::Display for MockConfirmation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Requested => "requested",
            Self::Confirmed => "confirmed",
            Self::Lost => "lost",
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MockSummary {
    pub mocked: bool,
    pub scenario: MockScenarioName,
    pub confirmation: MockConfirmation,
}

impl MockSummary {
    pub fn requested(scenario: MockScenarioName) -> Self {
        Self {
            mocked: true,
            scenario,
            confirmation: MockConfirmation::Requested,
        }
    }

    pub fn verdict_label(&self) -> String {
        format!(
            "MOCKED · {} · {} (not a real-server check)",
            self.scenario, self.confirmation
        )
    }
}

// Transient 128-bit per-check correlation token; never serialized to RunRecord, config, or logs.
#[derive(Clone, PartialEq, Eq)]
pub struct MockNonce(String);

impl MockNonce {
    pub fn generate(source: &std::path::Path) -> Result<Self, &'static str> {
        let mut bytes = [0u8; 16];
        let mut file =
            File::open(source).map_err(|_| "operating system random source unavailable")?;
        file.read_exact(&mut bytes)
            .map_err(|_| "operating system random source unreadable")?;
        Ok(Self(bytes.iter().map(|b| format!("{b:02x}")).collect()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for MockNonce {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MockNonce([REDACTED])")
    }
}

// A saved login step as the core names it. What a step may ask the model depends on it, so a kind the
// CLI does not know is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LoginStep {
    CheckLiteral,
    CheckPhrase,
    Press,
    PressDouble,
    Wait,
    Fill,
    Scroll,
    Back,
    Dialog,
    Echo,
    Draw,
    Field,
}

#[derive(Debug, Clone)]
pub struct MockLaunchSpec {
    pub name: MockScenarioName,
    pub nonce: MockNonce,
}

// The one owner of what each mock refusal says and advises; the core child's own words are never shown.
pub(crate) fn refusal(code: &str) -> Option<(FailureCode, &'static str, &'static str)> {
    Some(match code {
        UNSUPPORTED => (
            FailureCode::MockScenarioUnsupported,
            "mock scenarios run only on development simulator or emulator builds in qaren check",
            "Use a development build on an iOS simulator or booted Android emulator without --installed-app or --continue-from.",
        ),
        PROTOCOL => (
            FailureCode::MockProtocolUnavailable,
            "the QaReN core runtime does not match the mock scenario protocol version",
            "Rebuild or reinstall a matching QaReN CLI and core runtime, then start a new check.",
        ),
        CONFLICT => (
            FailureCode::MockRequestFaultConflict,
            "request fault steps cannot run in a named mock scenario because the app owns its network mocks",
            "Remove request fault lines from this mocked plan, or run the fault plan without --mock-scenario.",
        ),
        "MOCK_SCENARIO_PROCESS_UNPROVEN" => (
            FailureCode::MockScenarioProcessUnproven,
            "the mocked app process could not be proven before attaching",
            "Check why the development app exited or restarted during startup, then start a new named mock check.",
        ),
        UNCONFIRMED => (
            FailureCode::MockScenarioUnconfirmed,
            "the app did not confirm entering the requested mock scenario",
            "Enable the requested development mock launch hook in the app, keep the native launch selection across startup reloads, rebuild, and start a new check.",
        ),
        LOST => (
            FailureCode::MockScenarioLost,
            "the confirmed mock scenario runtime was lost during the walk",
            "The mocked app process or JavaScript runtime changed after confirmation; inspect startup or reload behavior and start a new named mock check.",
        ),
        _ => return None,
    })
}

pub(crate) const UNSUPPORTED: &str = "MOCK_SCENARIO_UNSUPPORTED";
pub(crate) const PROTOCOL: &str = "MOCK_PROTOCOL_UNAVAILABLE";
pub(crate) const CONFLICT: &str = "MOCK_REQUEST_FAULT_CONFLICT";
pub(crate) const UNCONFIRMED: &str = "MOCK_SCENARIO_UNCONFIRMED";
pub(crate) const LOST: &str = "MOCK_SCENARIO_LOST";

pub(crate) fn failure(phase: &str, code: &str) -> Failure {
    let (code, detail, next) = refusal(code)
        .or_else(|| refusal(PROTOCOL))
        .expect("the protocol refusal is in the table");
    Failure::new(phase, code, detail, next)
}

pub(crate) fn entropy_failure() -> Failure {
    Failure::new(
        "launch",
        FailureCode::MockProtocolUnavailable,
        "operating system random source unavailable for mock launch correlation",
        "Restore access to the operating system random source, then start a new check.",
    )
}

// Reads JSON only when nothing in it was dropped, defaulted or changed on the way in.
fn exact<T: DeserializeOwned + Serialize>(raw: &Value) -> Option<T> {
    let read: T = serde_json::from_value(raw.clone()).ok()?;
    same(&serde_json::to_value(&read).ok()?, raw).then_some(read)
}

// JSON equality that takes 12 and 12.0 for the same number.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a == b || a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| same(a, b)))
        }
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_slug_boundaries_and_rejects_invalid_forms() {
        assert!(MockScenarioName::parse("a").is_ok());
        assert!(MockScenarioName::parse("comments-roundtrip").is_ok());
        assert!(MockScenarioName::parse(&format!("a{}", "b".repeat(62))).is_ok());
        assert!(MockScenarioName::parse(&format!("a{}", "b".repeat(63))).is_err());
        for bad in [
            "",
            "Comments",
            " comments",
            "comments ",
            "comments\nroundtrip",
            "comments_roundtrip",
            "1abc",
            "-abc",
            "café",
            "a;rm -rf /",
        ] {
            assert!(
                MockScenarioName::parse(bad).is_err(),
                "expected err for {bad:?}"
            );
        }
    }

    #[test]
    fn generates_32_char_lowercase_hex_and_redacts_debug() {
        let random = std::path::Path::new("/dev/urandom");
        let n1 = MockNonce::generate(random).expect("urandom readable");
        let n2 = MockNonce::generate(random).expect("urandom readable");
        assert_eq!(n1.as_str().len(), 32);
        assert!(n1
            .as_str()
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert_ne!(n1.as_str(), n2.as_str());
        let dbg = format!("{n1:?}");
        assert!(!dbg.contains(n1.as_str()));
        assert!(dbg.contains("REDACTED"));
    }
}
