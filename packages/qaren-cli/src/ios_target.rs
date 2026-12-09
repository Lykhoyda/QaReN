// The iOS target of a check: a simulator, or a physical iPhone borrowed only to test an app already installed on it.
use crate::candidate::sha256_hex;
use serde::{Deserialize, Serialize, Serializer};

// What `--device` names on iOS, told apart by the UDID's shape alone, before any device command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IosUdid {
    Simulator(String),
    Physical(String),
}

impl IosUdid {
    pub fn classify(raw: &str) -> Option<IosUdid> {
        crate::adapters::ios::canonical_udid(raw)
            .map(IosUdid::Simulator)
            .or_else(|| canonical_physical_udid(raw).map(IosUdid::Physical))
    }
}

// Current iPhones use 8-16 hex digits with one hyphen; older ones use 40 hex digits.
pub fn canonical_physical_udid(raw: &str) -> Option<String> {
    let hex = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit());
    let current = raw.len() == 25 && raw.as_bytes()[8] == b'-' && hex(&raw[..8]) && hex(&raw[9..]);
    let older = raw.len() == 40 && hex(raw);
    (current || older).then(|| raw.to_ascii_uppercase())
}

pub fn is_physical_udid(raw: &str) -> bool {
    canonical_physical_udid(raw).is_some()
}

// The Apple development team that signs QaReN's runner for the phone; never the runner project's own team.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TeamId(String);

impl TeamId {
    pub fn parse(raw: &str) -> Option<TeamId> {
        (raw.len() == 10
            && raw
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
        .then(|| TeamId(raw.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

// The two apps QaReN installs on the phone to drive it, named inside the team's own namespace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerProducts {
    pub host: String,
    pub xctrunner: String,
}

impl RunnerProducts {
    pub fn for_team(team: &TeamId) -> RunnerProducts {
        let host = format!("dev.qaren.runner.{}", team.as_str().to_ascii_lowercase());
        RunnerProducts {
            xctrunner: format!("{host}.uitests.xctrunner"),
            host,
        }
    }

    pub fn ids(&self) -> [String; 2] {
        [self.host.clone(), self.xctrunner.clone()]
    }

    pub fn collides_with(&self, app_id: &str) -> bool {
        self.host == app_id || self.xctrunner == app_id
    }
}

// The phone as admission proved it. The name is never kept: it is the owner's own text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhysicalIphone {
    pub hardware_udid: String,
    pub coredevice_id: String,
    pub product_type: String,
    pub os_version: String,
    pub tunnel_address: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IosTarget {
    Simulator {
        device_type: String,
        runtime: String,
    },
    Physical(PhysicalIphone),
}

impl IosTarget {
    pub fn iphone(&self) -> Option<&PhysicalIphone> {
        match self {
            IosTarget::Physical(iphone) => Some(iphone),
            IosTarget::Simulator { .. } => None,
        }
    }
}

// What CoreDevice says about the installed app. The URL changes with every install, so it tells
// a same-version replacement apart; it stays private.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallIdentity {
    pub bundle_id: String,
    pub version: String,
    pub build: String,
    pub url: String,
    pub built_by_developer: Option<bool>,
}

impl InstallIdentity {
    pub fn digest(&self) -> String {
        let fields = serde_json::json!([
            self.bundle_id,
            self.version,
            self.build,
            self.url,
            self.built_by_developer,
        ]);
        sha256_hex(fields.to_string().as_bytes())
    }
}

// The end-of-run re-read of the install identity against the one the run started on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IdentityReread {
    Unchanged,
    Changed,
    Unreadable,
}

impl IdentityReread {
    pub fn as_str(self) -> &'static str {
        match self {
            IdentityReread::Unchanged => "unchanged",
            IdentityReread::Changed => "changed",
            IdentityReread::Unreadable => "unreadable",
        }
    }

    pub fn judge(started_digest: &str, now: Option<&InstallIdentity>) -> IdentityReread {
        match now {
            None => IdentityReread::Unreadable,
            Some(now) if now.digest() == started_digest => IdentityReread::Unchanged,
            Some(_) => IdentityReread::Changed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DeveloperInstall {
    Yes,
    No,
    #[default]
    Unknown,
}

impl From<Option<bool>> for DeveloperInstall {
    fn from(value: Option<bool>) -> Self {
        match value {
            Some(true) => DeveloperInstall::Yes,
            Some(false) => DeveloperInstall::No,
            None => DeveloperInstall::Unknown,
        }
    }
}

impl Serialize for DeveloperInstall {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            DeveloperInstall::Yes => s.serialize_bool(true),
            DeveloperInstall::No => s.serialize_bool(false),
            DeveloperInstall::Unknown => s.serialize_str("unknown"),
        }
    }
}

impl<'de> Deserialize<'de> for DeveloperInstall {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(match serde_json::Value::deserialize(d)? {
            serde_json::Value::Bool(true) => DeveloperInstall::Yes,
            serde_json::Value::Bool(false) => DeveloperInstall::No,
            _ => DeveloperInstall::Unknown,
        })
    }
}

impl DeveloperInstall {
    pub fn as_str(self) -> &'static str {
        match self {
            DeveloperInstall::Yes => "true",
            DeveloperInstall::No => "false",
            DeveloperInstall::Unknown => "unknown",
        }
    }
}

// The public face of a physical device: model and OS only; never its UDID, CoreDevice id, name or address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceProjection {
    pub kind: String,
    pub model: String,
    pub ios: String,
}

impl DeviceProjection {
    pub fn physical_iphone(model: &str, ios: &str) -> DeviceProjection {
        DeviceProjection {
            kind: "physical-iphone".to_string(),
            model: model.to_string(),
            ios: ios.to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IdentityComparison {
    InstallIdentity,
    Unavailable,
}

// The public face of the app under test: QaReN claims no store, TestFlight or source provenance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppProjection {
    pub version: String,
    pub build: String,
    pub developer_install: DeveloperInstall,
    pub identity_comparison: IdentityComparison,
    // Absent until the end-of-run re-read; a run that stopped before it compared nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<IdentityReread>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_physical_udid_formats_classify_as_physical_and_canonicalize_upper() {
        assert_eq!(
            IosUdid::classify("00008130-001a2b3c4d5e6f70"),
            Some(IosUdid::Physical("00008130-001A2B3C4D5E6F70".into()))
        );
        let older = "a".repeat(40);
        assert_eq!(
            IosUdid::classify(&older),
            Some(IosUdid::Physical("A".repeat(40)))
        );
        assert_eq!(
            IosUdid::classify("1dc408c4-51da-4c4f-aca1-39881c916fdd"),
            Some(IosUdid::Simulator(
                "1DC408C4-51DA-4C4F-ACA1-39881C916FDD".into()
            ))
        );
        for not_a_udid in [
            "booted",
            "00008130_0000000000000001",
            "00008130-00000000000000",
            "00008130-000000000000000Z",
            &"a".repeat(39),
            "",
        ] {
            assert_eq!(IosUdid::classify(not_a_udid), None, "{not_a_udid}");
        }
    }

    #[test]
    fn a_team_is_ten_uppercase_letters_or_digits_and_names_both_runner_products() {
        let team = TeamId::parse("ABCDE12345").unwrap();
        let products = RunnerProducts::for_team(&team);
        assert_eq!(products.host, "dev.qaren.runner.abcde12345");
        assert_eq!(
            products.xctrunner,
            "dev.qaren.runner.abcde12345.uitests.xctrunner"
        );
        assert!(products.collides_with("dev.qaren.runner.abcde12345"));
        assert!(!products.collides_with("com.example.installed"));
        for bad in ["abcde12345", "ABCDE1234", "ABCDE123456", "ABCDE-1234", ""] {
            assert!(TeamId::parse(bad).is_none(), "{bad}");
        }
    }

    fn identity() -> InstallIdentity {
        InstallIdentity {
            bundle_id: "com.example.installed".into(),
            version: "19.9.0".into(),
            build: "272".into(),
            url: "file:///private/var/containers/Bundle/Application/A/Example.app/".into(),
            built_by_developer: Some(true),
        }
    }

    #[test]
    fn a_reread_is_unchanged_only_when_every_identity_field_is_equal() {
        let started = identity().digest();
        assert_eq!(
            IdentityReread::judge(&started, Some(&identity())),
            IdentityReread::Unchanged
        );
        let mut replaced = identity();
        replaced.url = "file:///private/var/containers/Bundle/Application/B/Example.app/".into();
        assert_eq!(
            IdentityReread::judge(&started, Some(&replaced)),
            IdentityReread::Changed
        );
        let mut rebuilt = identity();
        rebuilt.build = "273".into();
        assert_eq!(
            IdentityReread::judge(&started, Some(&rebuilt)),
            IdentityReread::Changed
        );
        let mut provenance = identity();
        provenance.built_by_developer = None;
        assert_eq!(
            IdentityReread::judge(&started, Some(&provenance)),
            IdentityReread::Changed
        );
        assert_eq!(
            IdentityReread::judge(&started, None),
            IdentityReread::Unreadable
        );
    }

    #[test]
    fn developer_install_projects_as_a_boolean_or_unknown() {
        let json = |value| serde_json::to_string(&DeveloperInstall::from(value)).unwrap();
        assert_eq!(json(Some(true)), "true");
        assert_eq!(json(Some(false)), "false");
        assert_eq!(json(None), "\"unknown\"");
    }
}
