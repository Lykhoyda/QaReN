//! How an update reads: live phase lines on stderr, one summary on stdout, or one JSON document.

use std::time::Duration;

use super::domain::{
    ArtifactVerification, LinkStatus, LinkSummary, ReleaseCheck, StageRecord, StageStatus,
    UpdateError, UpdateMode, UpdateOutcome, UpdateReport,
};

const NAME_WIDTH: usize = 11;
const DETAIL_INDENT: &str = "                ";

pub fn elapsed(ms: u64) -> String {
    let d = Duration::from_millis(ms);
    if d.as_secs() < 60 {
        format!("{:.1}s", d.as_secs_f64())
    } else {
        format!("{}:{:02}", d.as_secs() / 60, d.as_secs() % 60)
    }
}

pub fn short_sha(sha: &str) -> String {
    sha.chars().take(8).collect()
}

/// 6529429 -> "6,529,429".
pub fn grouped(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

pub fn size(bytes: u64) -> String {
    if bytes < 1024 * 1024 {
        format!("{} KiB", bytes.div_ceil(1024))
    } else {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    }
}

pub fn header(report: &UpdateReport) -> String {
    let title = match report.mode {
        UpdateMode::Source => "qaren update (source checkout)",
        UpdateMode::Release => "qaren update (release install · outside a QaReN checkout)",
    };
    let mut out = format!("{title}\n");
    if let Some(before) = &report.before {
        let place = match (&before.branch, &before.commit, &before.binary) {
            (Some(branch), Some(commit), _) => format!("  ({branch} @ {commit})"),
            (None, Some(commit), _) => format!("  (detached @ {commit})"),
            (_, None, Some(binary)) => format!("  ({})", binary.display()),
            _ => String::new(),
        };
        out.push_str(&format!("  current  {}{place}\n", before.version));
    }
    out.push_str(&format!("  home     {}\n\n", report.home.display()));
    out
}

/// A long phase begins: said before it runs so a quiet terminal is not mistaken for a hang.
pub fn started(name: &str, what: &str) -> String {
    format!("  ▸ {name:<NAME_WIDTH$} {what}\n")
}

pub fn stage_line(stage: &StageRecord) -> String {
    let glyph = match stage.status {
        StageStatus::Passed => '✓',
        StageStatus::Skipped | StageStatus::Notice => '·',
        StageStatus::Failed => '✗',
    };
    let took = stage
        .ms
        .map(|ms| format!("  {}", elapsed(ms)))
        .unwrap_or_default();
    let mut out = format!(
        "  {glyph} {:<NAME_WIDTH$} {}{took}\n",
        stage.name, stage.summary
    );
    for detail in &stage.details {
        out.push_str(&format!("{DETAIL_INDENT}{detail}\n"));
    }
    out
}

pub fn verify_summary(artifact: &ArtifactVerification) -> (String, Vec<String>) {
    let mut figures = format!(
        "bytes {} · sha256 {}…",
        grouped(artifact.bytes),
        &artifact.sha256.chars().take(12).collect::<String>()
    );
    if let Some(entries) = artifact.entries {
        figures.push_str(&format!(" · ustar {entries} entries"));
    }
    if let Some(unpacked) = artifact.unpacked_bytes {
        figures.push_str(&format!(" ({} unpacked)", size(unpacked)));
    }
    let summary = if artifact.verified {
        format!("{} ({})", artifact.name, size(artifact.bytes))
    } else {
        format!("{} already installed and verified", artifact.name)
    };
    (summary, vec![figures])
}

pub fn link_stage(link: &LinkSummary) -> (StageStatus, String, Vec<String>) {
    let path = link
        .path
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let target = link.target.clone().unwrap_or_default();
    let mut hint: Vec<String> = Vec::new();
    if let Some(written) = &link.written {
        hint.push(format!("linked {} at this build", written.display()));
    }
    hint.extend(link.hint.iter().cloned());
    match link.status {
        LinkStatus::Linked if target.is_empty() => {
            (StageStatus::Passed, format!("{path} runs this build"), hint)
        }
        LinkStatus::Linked => (StageStatus::Passed, format!("{path} → {target}"), hint),
        LinkStatus::Current => (StageStatus::Passed, format!("{path} runs this build"), hint),
        LinkStatus::Kept if target.is_empty() => {
            (StageStatus::Notice, format!("kept {path}"), hint)
        }
        LinkStatus::Kept => (StageStatus::Notice, format!("kept {path} → {target}"), hint),
        LinkStatus::Absent => (StageStatus::Notice, "no qaren on PATH".to_string(), hint),
        LinkStatus::Failed => (StageStatus::Notice, format!("could not link {path}"), hint),
    }
}

/// The stdout answer for a run without an error.
pub fn summary(report: &UpdateReport) -> String {
    let took = elapsed(report.elapsed_ms);
    let after = report.after.as_ref();
    let version = after.map(|a| a.version.as_str()).unwrap_or("");
    let build = after
        .and_then(|a| a.build_sha256.as_deref())
        .map(short_sha)
        .unwrap_or_default();
    let binary = after
        .and_then(|a| a.binary.as_ref())
        .map(|b| format!("binary: {}\n", b.display()))
        .unwrap_or_default();
    let before = report.before.as_ref();
    match (report.mode, report.outcome) {
        (UpdateMode::Source, UpdateOutcome::Updated) => format!(
            "updated qaren {} → {version} (build {build}) in {took}\n{binary}",
            before.map(|b| b.version.as_str()).unwrap_or("")
        ),
        (UpdateMode::Source, UpdateOutcome::Rebuilt) => format!(
            "rebuilt qaren {version} (build {} → {build}) in {took}\n{binary}",
            before
                .and_then(|b| b.build_sha256.as_deref())
                .map(short_sha)
                .unwrap_or_default()
        ),
        (UpdateMode::Source, UpdateOutcome::Installed) => {
            format!("installed qaren {version} (build {build}) in {took}\n{binary}")
        }
        (UpdateMode::Source, UpdateOutcome::AlreadyCurrent) => {
            format!("already current: qaren {version} (build {build}) in {took}\n{binary}")
        }
        (UpdateMode::Source, UpdateOutcome::UpdateAvailable) => {
            let upstream = report.upstream.as_deref().unwrap_or("the upstream");
            match report.changes.as_ref().and_then(|c| c.commits) {
                Some(n) if n > 0 => format!(
                    "update available: {n} new commit{} on {upstream}; run qaren update\n",
                    if n == 1 { "" } else { "s" }
                ),
                _ => format!("update available: {upstream} has new commits; run qaren update\n"),
            }
        }
        (UpdateMode::Source, UpdateOutcome::Ahead) => {
            let commits = match report.ahead {
                Some(1) => "1 commit".to_string(),
                Some(n) => format!("{n} commits"),
                None => "commits".to_string(),
            };
            format!(
                "nothing to pull: {} has {commits} that {} lacks; {}\n",
                before
                    .and_then(|b| b.branch.as_deref())
                    .unwrap_or("this branch"),
                report.upstream.as_deref().unwrap_or("its upstream"),
                installed_state(report)
            )
        }
        (UpdateMode::Source, _) => format!(
            "up to date with {}; {}\n",
            report.upstream.as_deref().unwrap_or("its upstream"),
            installed_state(report)
        ),
        (UpdateMode::Release, _) => report
            .release
            .as_ref()
            .map(|r| release_block(r, report.outcome == UpdateOutcome::Guidance))
            .unwrap_or_default(),
    }
}

/// Where the checkout stands is not whether its build is installed; `--check` says both.
fn installed_state(report: &UpdateReport) -> String {
    let version = report
        .before
        .as_ref()
        .map(|b| b.version.as_str())
        .unwrap_or("");
    match report.installed {
        Some(true) => format!("qaren {version} is installed"),
        Some(false) => format!("qaren {version} is not installed; run qaren update to build it"),
        None => format!("this is qaren {version}"),
    }
}

/// `steps`: a run without --check, which promised how to update whatever the comparison found.
fn release_block(release: &ReleaseCheck, steps: bool) -> String {
    let mut out = String::new();
    let tag = release
        .latest
        .as_ref()
        .map(|v| format!("v{v}"))
        .unwrap_or_else(|| "v<version>".to_string());
    match (&release.latest, release.update_available) {
        (Some(latest), true) => {
            out.push_str(&format!(
                "update available: qaren {} → {latest}\n",
                release.current
            ));
        }
        (Some(latest), false) => out.push_str(&format!(
            "up to date: qaren {} (latest release {latest})\n",
            release.current
        )),
        (None, _) => out.push_str(&format!(
            "latest release unknown ({}); this is qaren {}\n",
            release.unavailable.as_deref().unwrap_or("not read"),
            release.current
        )),
    }
    if !release.notes.is_empty() || release.url.is_some() {
        if release.update_available {
            out.push_str(&format!("\nwhat changed in {tag}:\n"));
        } else {
            out.push_str(&format!("\nin the latest release, {tag}:\n"));
        }
        for note in &release.notes {
            out.push_str(&format!("  · {note}\n"));
        }
        if let Some(url) = &release.url {
            out.push_str(&format!("  · full notes: {url}\n"));
        }
    }
    if steps || release.update_available || release.latest.is_none() {
        if release.latest.is_some() && !release.update_available {
            out.push_str("\nhow to update when a newer release is out (the plugin's runner manifest verifies the download):\n");
        } else {
            out.push_str("\nhow to update (the plugin's runner manifest verifies the download):\n");
        }
        out.push_str("  Claude Code plugin\n");
        out.push_str("    claude plugin marketplace update qaren\n    claude plugin update qaren@qaren, then restart Claude Code\n");
        out.push_str("  Codex plugin\n");
        out.push_str(
            "    codex plugin marketplace upgrade qaren\n    codex plugin add qaren@qaren\n",
        );
        out.push_str("  Cursor plugin\n");
        out.push_str("    cursor-agent plugin marketplace update https://github.com/Lykhoyda/QaReN\n    reinstall qaren from /plugin > Marketplace\n");
        out.push_str("  then, in any host, install the runtime the updated plugin names\n");
        out.push_str("    bash <plugin>/scripts/ensure-qaren.sh --install\n");
        out.push_str("  Claude Plugin Directory bundle or no plugin\n");
        out.push_str(&format!(
            "    update the bundle in Claude Code, then install the CLI from the tag matching its version\n    git clone --depth 1 --branch {tag} https://github.com/Lykhoyda/QaReN.git <dir>\n    bash <dir>/packages/qaren-plugin/scripts/ensure-qaren.sh --install\n"
        ));
        out.push_str("  QaReN source checkout\n    run qaren update from the checkout root\n");
    }
    out
}

/// The stderr block for a refusal or failure.
pub fn error_block(error: &UpdateError) -> String {
    let word = if error.kind.exit_code() == 1 {
        "failed:"
    } else {
        "refused:"
    };
    let mut out = format!("\n{word:<8} {}\n", error.detail);
    for (i, line) in error.tail.iter().enumerate() {
        let label = if i == 0 { "detail:" } else { "" };
        out.push_str(&format!("{label:<8} {line}\n"));
    }
    if let Some(log) = &error.log {
        out.push_str(&format!("{:<8} {}\n", "log:", log.display()));
    }
    out.push_str(&format!("{:<8} {}\n", "next:", error.next));
    out
}

/// The note for a release-mode run without --check, which changes nothing and exits 2.
pub fn guidance_note() -> &'static str {
    "\nqaren update installs nothing outside a QaReN checkout; follow the steps above, or pass --check to only compare versions.\n"
}

pub fn json(report: &UpdateReport) -> String {
    let mut text = serde_json::to_string_pretty(report).unwrap_or_else(|e| {
        format!("{{\"schema\":\"qaren/update/1\",\"outcome\":\"failed\",\"error\":{{\"detail\":\"{e}\"}}}}")
    });
    text.push('\n');
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn figures_read_like_the_preview() {
        assert_eq!(grouped(6529429), "6,529,429");
        assert_eq!(grouped(999), "999");
        assert_eq!(size(6529429), "6.2 MiB");
        assert_eq!(size(3000), "3 KiB");
        assert_eq!(elapsed(40_500), "40.5s");
        assert_eq!(elapsed(61_000), "1:01");
    }
}
