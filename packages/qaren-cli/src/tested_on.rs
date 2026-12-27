// The words a pull request comment uses for what was tested on, and by which of the owner's machines.
use crate::exec::Runner;
use crate::failure::{Failure, FailureCode};
use crate::redact::MachineIdentity;
use serde::{Deserialize, Serialize};

pub const MACHINE_NAME: &str = "QAREN_MACHINE_NAME";

// The owner's own name for this machine. An empty value counts as unset, as for the other QAREN_ settings.
pub fn machine_name(runner: &dyn Runner, own: &MachineIdentity) -> Result<Option<String>, Failure> {
    let Some(raw) = runner.env_var_os(MACHINE_NAME).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    // The refused value is not repeated: it can be the host or user name that must stay private.
    let refuse = |detail: &str| {
        Failure::new(
            "preflight",
            FailureCode::MachineNameInvalid,
            format!("{MACHINE_NAME} {detail}"),
            format!("set {MACHINE_NAME} to a short name you choose for this machine, such as mac-1, or unset it; then re-run"),
        )
    };
    let name = raw.to_str().filter(|name| is_machine_name(name)).ok_or_else(|| {
        refuse("must be 1 to 32 lowercase letters, digits or hyphens and start with a letter or digit")
    })?;
    if own.is_named(name) {
        return Err(refuse(
            "is this computer's host name or user name, which QaReN keeps out of reports",
        ));
    }
    Ok(Some(name.to_string()))
}

fn is_machine_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && !name.starts_with('-')
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

// What the run read about its device, without its name or identifiers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TestedDevice {
    // CoreSimulator's own identifiers, such as com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_level: Option<u32>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub emulator: bool,
}

impl TestedDevice {
    pub fn is_empty(&self) -> bool {
        *self == TestedDevice::default()
    }
}

// These words skip the comment's redaction, which would mask the model of a simulator named after it. So
// every part must match a strict form here; a part that does not is left out. None: an unknown platform.
pub fn words(
    platform: &str,
    device: &TestedDevice,
    machine: Option<&str>,
    own: &MachineIdentity,
) -> Option<String> {
    let mut parts = match platform {
        "ios" => vec![
            Some("iOS".to_string()),
            device.device_type.as_deref().and_then(simulator_model),
            device.runtime.as_deref().and_then(ios_version),
        ],
        "android" => vec![
            Some("Android".to_string()),
            device.api_level.map(|level| {
                let kind = if device.emulator {
                    "emulator"
                } else {
                    "device"
                };
                format!("API {level} {kind}")
            }),
        ],
        _ => return None,
    };
    parts.push(
        machine
            .filter(|name| is_machine_name(name) && !own.is_named(name))
            .map(|name| format!("by {name}")),
    );
    Some(parts.into_iter().flatten().collect::<Vec<_>>().join(", "))
}

// Older iPad identifiers spell punctuation as empty segments (iPad-Pro--9-7-inch-); they cannot be read back.
fn simulator_model(device_type: &str) -> Option<String> {
    let model = device_type.strip_prefix("com.apple.CoreSimulator.SimDeviceType.")?;
    (model.len() <= 48
        && (model.starts_with("iPhone-") || model.starts_with("iPad-"))
        && model
            .split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric())))
    .then(|| model.replace('-', " "))
}

fn ios_version(runtime: &str) -> Option<String> {
    let version = runtime.strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")?;
    let parts: Vec<&str> = version.split('-').collect();
    (parts.len() <= 3
        && parts
            .iter()
            .all(|p| (1..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit())))
    .then(|| format!("iOS {}", parts.join(".")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::MockRunner;

    fn own() -> MachineIdentity {
        MachineIdentity {
            hostname: Some("Work-Mac.local".into()),
            username: Some("Robin".into()),
            ..Default::default()
        }
    }

    fn read(value: &str) -> Result<Option<String>, Failure> {
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert("QAREN_MACHINE_NAME".into(), value.into());
        machine_name(&runner, &own())
    }

    // Intent: the owner chooses the name, and it is never this computer's own.
    #[test]
    fn a_name_that_is_malformed_or_this_computers_own_is_refused_without_repeating_it() {
        for name in ["mac-1", "1", &"a".repeat(32)] {
            assert_eq!(read(name).unwrap().as_deref(), Some(name));
        }
        assert_eq!(read("").unwrap(), None);
        for (value, reason) in [
            ("a".repeat(33), "1 to 32"),
            ("team/mac".into(), "1 to 32"),
            ("Mac-1".into(), "1 to 32"),
            ("-mac".into(), "1 to 32"),
            ("mac-1\n".into(), "1 to 32"),
            ("work-mac".into(), "host name or user name"),
            ("robin".into(), "host name or user name"),
        ] {
            let failure = read(&value).unwrap_err();
            assert_eq!(failure.code, FailureCode::MachineNameInvalid);
            assert!(failure.code.is_refusal());
            let detail = failure.detail.to_string();
            assert!(detail.contains(reason), "{value}: {detail}");
            assert!(!detail.contains(&value), "{detail}");
        }
    }

    // Intent: a fact that does not match its strict form is left out, never guessed.
    #[test]
    fn a_fact_that_does_not_match_its_form_is_left_out() {
        const TYPE: &str = "com.apple.CoreSimulator.SimDeviceType.";
        const RUNTIME: &str = "com.apple.CoreSimulator.SimRuntime.";
        for (model, version, expected) in [
            ("iPhone-17-Pro", "iOS-27-1", "iOS, iPhone 17 Pro, iOS 27.1"),
            (
                "iPad-Pro-11-inch-M4",
                "iOS-26-4-1",
                "iOS, iPad Pro 11 inch M4, iOS 26.4.1",
            ),
            ("iPad-Pro--9-7-inch-", "iOS-17-0", "iOS, iOS 17.0"),
            ("iPhone-17 @team", "iOS-27-1", "iOS, iOS 27.1"),
            ("Robins-Phone", "iOS-27-1", "iOS, iOS 27.1"),
            ("iPhone-17", "iOS-27-beta", "iOS, iPhone 17"),
            ("iPhone-17", "tvOS-27-1", "iOS, iPhone 17"),
        ] {
            let device = TestedDevice {
                device_type: Some(format!("{TYPE}{model}")),
                runtime: Some(format!("{RUNTIME}{version}")),
                ..Default::default()
            };
            assert_eq!(
                words("ios", &device, None, &own()).as_deref(),
                Some(expected)
            );
        }
        for name in ["work-mac", "Mac 1"] {
            let shown = words("ios", &TestedDevice::default(), Some(name), &own());
            assert_eq!(shown.as_deref(), Some("iOS"), "{name}");
        }
    }
}
