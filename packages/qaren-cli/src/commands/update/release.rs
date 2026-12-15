//! The latest published QaReN release, read once from GitHub and compared with this binary.

use std::process::Command;
use std::time::Duration;

use super::domain::{shown, ReleaseCheck, MAX_LINE, MAX_NOTES};
use super::process::{run_bounded, RunError};

pub const LATEST_URL: &str = "https://api.github.com/repos/Lykhoyda/QaReN/releases/latest";
pub const RELEASES_PAGE: &str = "https://github.com/Lykhoyda/QaReN/releases/";
// curl's own --max-time is 5 s; this catches a curl that ignores it.
const CURL_DEADLINE: Duration = Duration::from_secs(8);

/// Where the latest release document comes from; tests answer without a network.
pub trait ReleasePort {
    /// The JSON body of the latest release, or why it could not be read.
    fn latest(&self) -> Result<String, String>;
}

pub struct GithubReleases;

// The release page's redirect names the latest tag without the API's per-address rate limit.
const LATEST_PAGE: &str = "https://github.com/Lykhoyda/QaReN/releases/latest";

fn curl(extra: &[&str], url: &str) -> Result<super::process::Finished, String> {
    let mut curl = Command::new("curl");
    curl.args([
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--tlsv1.2",
        "--connect-timeout",
        "3",
        "--max-time",
        "5",
        "-sS",
        "-H",
        "User-Agent: qaren-update",
    ])
    .args(extra)
    .arg(url);
    match run_bounded(curl, CURL_DEADLINE) {
        Ok(done) if done.success => Ok(done),
        Ok(done) => Err(match done.code {
            Some(6) | Some(7) => "GitHub could not be reached".to_string(),
            Some(28) => "GitHub did not answer within 5 s".to_string(),
            Some(code) => format!("curl exited with code {code}"),
            None => "curl was stopped by a signal".to_string(),
        }),
        Err(RunError::TimedOut) => Err("GitHub did not answer in time".to_string()),
        Err(RunError::Spawn(_)) => Err("curl is not available".to_string()),
    }
}

impl GithubReleases {
    /// The tag the release page redirects to, as a release document without notes.
    fn from_page(api_reason: &str) -> Result<String, String> {
        let done = curl(
            &["-o", "/dev/null", "-w", "%{http_code} %{redirect_url}"],
            LATEST_PAGE,
        )
        .map_err(|e| format!("{api_reason}; {e}"))?;
        let (status, location) = done.stdout.trim().split_once(' ').unwrap_or(("", ""));
        let tag = location
            .strip_prefix(RELEASES_PAGE)
            .and_then(|rest| rest.strip_prefix("tag/"))
            .filter(|tag| Version::parse(tag).is_some() && status.starts_with('3'))
            .ok_or_else(|| format!("{api_reason}; the release page named no tag"))?;
        Ok(serde_json::json!({ "tag_name": tag, "html_url": location }).to_string())
    }
}

impl ReleasePort for GithubReleases {
    fn latest(&self) -> Result<String, String> {
        let done = curl(
            &[
                "-L",
                "-H",
                "Accept: application/vnd.github+json",
                "-w",
                "\n%{http_code}",
            ],
            LATEST_URL,
        )?;
        let (body, status) = done.stdout.rsplit_once('\n').unwrap_or(("", ""));
        match status.trim() {
            "200" => Ok(body.to_string()),
            "403" | "429" => Self::from_page("GitHub's API rate limit for this network is used up"),
            "404" => Err("no published release was found".to_string()),
            other => Self::from_page(&format!("GitHub's API answered {other}")),
        }
    }
}

/// `major.minor.patch` and an optional prerelease; a `-dev.<commit>` source build compares as its base.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    core: [u64; 3],
    pre: Option<String>,
}

impl Version {
    pub fn parse(raw: &str) -> Option<Self> {
        let raw = raw.strip_prefix('v').unwrap_or(raw);
        let (core, pre) = match raw.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (raw, None),
        };
        let mut parts = core.split('.');
        let mut numbers = [0u64; 3];
        for slot in &mut numbers {
            let part = parts.next()?;
            if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            *slot = part.parse().ok()?;
        }
        if parts.next().is_some() {
            return None;
        }
        let pre = match pre {
            None => None,
            // A source build is its release plus commits; it is not older than that release.
            Some(pre) if pre.starts_with("dev.") => None,
            Some(pre)
                if !pre.is_empty()
                    && pre
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') =>
            {
                Some(pre.to_string())
            }
            Some(_) => return None,
        };
        Some(Version { core: numbers, pre })
    }

    pub fn is_newer_than(&self, other: &Version) -> bool {
        match self.core.cmp(&other.core) {
            std::cmp::Ordering::Greater => true,
            std::cmp::Ordering::Less => false,
            // Same numbers: a release is newer than any prerelease of it.
            std::cmp::Ordering::Equal => match (&self.pre, &other.pre) {
                (None, Some(_)) => true,
                (Some(a), Some(b)) => a > b,
                _ => false,
            },
        }
    }
}

/// Compares `current` with the latest release document; never fails, only says what it lacks.
pub fn check(current: &str, offline: bool, port: &dyn ReleasePort) -> ReleaseCheck {
    let mut result = ReleaseCheck {
        current: current.to_string(),
        latest: None,
        published_at: None,
        url: None,
        notes: Vec::new(),
        update_available: false,
        unavailable: None,
    };
    if offline {
        result.unavailable = Some("QAREN_OFFLINE=1 is set".to_string());
        return result;
    }
    let body = match port.latest() {
        Ok(body) => body,
        Err(reason) => {
            result.unavailable = Some(shown(&reason, MAX_LINE));
            return result;
        }
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) else {
        result.unavailable = Some("GitHub's answer was not a release".to_string());
        return result;
    };
    let tag = json.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
    let Some(latest) = Version::parse(tag) else {
        result.unavailable = Some("GitHub's latest release has no version tag".to_string());
        return result;
    };
    let latest_text = tag.strip_prefix('v').unwrap_or(tag).to_string();
    result.update_available =
        Version::parse(current).is_some_and(|current| latest.is_newer_than(&current));
    result.published_at = json
        .get("published_at")
        .and_then(|v| v.as_str())
        .and_then(|s| s.get(..10))
        .filter(|day| day.bytes().all(|b| b.is_ascii_digit() || b == b'-'))
        .map(str::to_string);
    // Only this project's release page is printed, whatever the document claims.
    let own = format!("{RELEASES_PAGE}tag/v{latest_text}");
    result.url = Some(
        json.get("html_url")
            .and_then(|v| v.as_str())
            .filter(|url| {
                url.starts_with(RELEASES_PAGE)
                    && url
                        .bytes()
                        .all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'<' | b'>' | b'`'))
            })
            .map_or(own, str::to_string),
    );
    result.notes = notes(json.get("body").and_then(|v| v.as_str()).unwrap_or(""));
    result.latest = Some(latest_text);
    result
}

/// The release body's first bullet points, sanitized and bounded.
fn notes(body: &str) -> Vec<String> {
    body.lines()
        .filter_map(|line| {
            let line = line.trim_start();
            line.strip_prefix("- ").or_else(|| line.strip_prefix("* "))
        })
        .map(|bullet| shown(bullet, MAX_LINE))
        .filter(|bullet| !bullet.is_empty())
        .take(MAX_NOTES)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Answer(Result<String, String>);

    impl ReleasePort for Answer {
        fn latest(&self) -> Result<String, String> {
            self.0.clone()
        }
    }

    // Shape of GitHub's GET /repos/{owner}/{repo}/releases/latest answer, trimmed to what is read.
    fn release(tag: &str, url: &str, body: &str) -> Answer {
        Answer(Ok(serde_json::json!({
            "tag_name": tag,
            "html_url": url,
            "published_at": "2026-12-15T10:02:11Z",
            "body": body,
            "draft": false,
            "prerelease": false,
        })
        .to_string()))
    }

    #[test]
    fn a_newer_release_is_available_with_its_notes() {
        let port = release(
            "v2.6.0",
            "https://github.com/Lykhoyda/QaReN/releases/tag/v2.6.0",
            "### Minor Changes\n\n- Add `--installed-app` on Android\n- Add `Double tap`\n",
        );
        let result = check("2.5.1", false, &port);
        assert!(result.update_available);
        assert_eq!(result.latest.as_deref(), Some("2.6.0"));
        assert_eq!(result.published_at.as_deref(), Some("2026-12-15"));
        assert_eq!(
            result.url.as_deref(),
            Some("https://github.com/Lykhoyda/QaReN/releases/tag/v2.6.0")
        );
        assert_eq!(
            result.notes,
            ["Add `--installed-app` on Android", "Add `Double tap`"]
        );
    }

    #[test]
    fn the_latest_release_and_its_source_builds_are_current() {
        let port = release(
            "v2.6.0",
            "https://github.com/Lykhoyda/QaReN/releases/tag/v2.6.0",
            "",
        );
        assert!(!check("2.6.0", false, &port).update_available);
        assert!(!check("2.6.0-dev.6b1dbb17467d", false, &port).update_available);
        assert!(check("2.6.0-rc.1", false, &port).update_available);
        assert!(check("2.5.9-dev.6b1dbb17467d", false, &port).update_available);
    }

    #[test]
    fn offline_never_asks() {
        struct Tripwire;
        impl ReleasePort for Tripwire {
            fn latest(&self) -> Result<String, String> {
                panic!("the network was used while offline")
            }
        }
        let result = check("2.6.0", true, &Tripwire);
        assert_eq!(
            result.unavailable.as_deref(),
            Some("QAREN_OFFLINE=1 is set")
        );
        assert!(result.latest.is_none());
    }

    #[test]
    fn unreachable_and_unreadable_answers_degrade() {
        let result = check(
            "2.6.0",
            false,
            &Answer(Err("GitHub could not be reached".into())),
        );
        assert_eq!(
            result.unavailable.as_deref(),
            Some("GitHub could not be reached")
        );
        let result = check(
            "2.6.0",
            false,
            &Answer(Ok("<html>rate limited</html>".into())),
        );
        assert_eq!(
            result.unavailable.as_deref(),
            Some("GitHub's answer was not a release")
        );
        let result = check("2.6.0", false, &release("nightly", "", ""));
        assert_eq!(
            result.unavailable.as_deref(),
            Some("GitHub's latest release has no version tag")
        );
    }

    #[test]
    fn hostile_release_text_is_sanitized() {
        let port = release(
            "v9.0.0",
            "https://evil.example/phish",
            "- ok\x1b]0;pwned\x07 title\n- token ghp_0123456789abcdefghijABCDEFGHIJ012345 leaked\n",
        );
        let result = check("2.6.0", false, &port);
        assert_eq!(
            result.url.as_deref(),
            Some("https://github.com/Lykhoyda/QaReN/releases/tag/v9.0.0")
        );
        assert_eq!(result.notes[0], "ok]0;pwned title");
        assert!(
            !result.notes[1].contains("ghp_0123456789"),
            "{:?}",
            result.notes
        );
    }
}
