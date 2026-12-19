// What QaReN may send to an installed app. The core enforces the policy on every dispatch
// (packages/qaren-core/src/qa/interaction-policy.ts); this module only decides which one a run uses.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InteractionPolicy {
    Full,
    NavigationOnly,
}

pub const NAVIGATION_ONLY_FLAG: &str = "--navigation-only";

impl InteractionPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            InteractionPolicy::Full => "full",
            InteractionPolicy::NavigationOnly => "navigation-only",
        }
    }

    pub fn parse(declared: &str) -> Option<InteractionPolicy> {
        [InteractionPolicy::Full, InteractionPolicy::NavigationOnly]
            .into_iter()
            .find(|policy| policy.as_str() == declared)
    }
}

// The policy one run uses, and what chose it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub policy: InteractionPolicy,
    pub source: String,
}

impl Resolved {
    pub fn outcomes(&self) -> [(String, String); 2] {
        [
            (
                "interaction_policy".to_string(),
                self.policy.as_str().to_string(),
            ),
            ("interaction_policy_source".to_string(), self.source.clone()),
        ]
    }
}

// The flag only tightens: nothing on the command line turns a declared navigation-only mode off.
pub fn resolve(
    flag: bool,
    declared: Option<InteractionPolicy>,
    default: InteractionPolicy,
    config_source: &str,
) -> Resolved {
    let (policy, source) = match (flag, declared) {
        (true, _) => (InteractionPolicy::NavigationOnly, NAVIGATION_ONLY_FLAG),
        (false, Some(declared)) => (declared, config_source),
        (false, None) => (default, "default"),
    };
    Resolved {
        policy,
        source: source.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use InteractionPolicy::{Full, NavigationOnly};

    // Intent: the flag may only make a run stricter, and a staging config that states `full`
    // keeps every control available whatever the default is.
    #[test]
    fn the_flag_only_tightens_and_a_declared_policy_beats_the_default() {
        let config = ".qaren/config.yaml";
        for (flag, declared, default, policy, source) in [
            (true, None, Full, "navigation-only", "--navigation-only"),
            (
                true,
                Some(Full),
                Full,
                "navigation-only",
                "--navigation-only",
            ),
            (
                true,
                Some(NavigationOnly),
                Full,
                "navigation-only",
                "--navigation-only",
            ),
            (false, Some(Full), Full, "full", config),
            (false, Some(Full), NavigationOnly, "full", config),
            (false, Some(NavigationOnly), Full, "navigation-only", config),
            (false, None, Full, "full", "default"),
            (false, None, NavigationOnly, "navigation-only", "default"),
        ] {
            assert_eq!(
                resolve(flag, declared, default, config).outcomes(),
                [
                    ("interaction_policy".to_string(), policy.to_string()),
                    ("interaction_policy_source".to_string(), source.to_string()),
                ],
                "flag {flag}, declared {declared:?}, default {default:?}"
            );
        }
    }
}
