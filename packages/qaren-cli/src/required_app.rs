// The release build a plan names in its `requires app` line, as the core read it.
use crate::failure::{Failure, FailureCode};
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequiredApp {
    version: Option<String>,
    build: Option<String>,
}

impl RequiredApp {
    // `Ok(None)` is a plan without the line. `None` is a reply this command cannot read.
    pub fn from_reply(value: &Value) -> Option<Option<RequiredApp>> {
        if value.is_null() {
            return Some(None);
        }
        let required: RequiredApp = serde_json::from_value(value.clone()).ok()?;
        let named = [&required.version, &required.build];
        let usable = named.iter().any(|part| part.is_some())
            && named.iter().all(|part| part.as_deref() != Some(""));
        usable.then_some(Some(required))
    }

    // Exact text: 7.42 is not 7.42.0, and a build is not compared as a number.
    pub fn admit(
        &self,
        phase: &str,
        app_id: &str,
        installed_version: &str,
        installed_build: &str,
    ) -> Result<(), Failure> {
        let matches = |wanted: &Option<String>, installed: &str| {
            wanted.as_deref().is_none_or(|wanted| wanted == installed)
        };
        if matches(&self.version, installed_version) && matches(&self.build, installed_build) {
            return Ok(());
        }
        Err(Failure::new(
            phase,
            FailureCode::InstalledAppVersionMismatch,
            format!(
                "the plan requires {app_id} {}; the installed app is version \"{installed_version}\" build \"{installed_build}\"; QaReN launched nothing",
                self.describe()
            ),
            format!(
                "install {app_id} {} and re-run; or, if the installed build is the one to test, edit the plan's requires app line",
                self.describe()
            ),
        ))
    }

    pub fn describe(&self) -> String {
        [("version", &self.version), ("build", &self.build)]
            .iter()
            .filter_map(|(name, value)| value.as_ref().map(|value| format!("{name} \"{value}\"")))
            .collect::<Vec<_>>()
            .join(" ")
    }
}
