use crate::core::Ledger;
use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::github::{self, PrInfo, NEEDS_QA};
use crate::receipt::{Receipt, ReceiptResult};
use crate::record::{self, VideoPublication, VideoStatus};
use crate::redact::{redact_machine, MachineIdentity};
use crate::report::{self, PrRun, ReportInput};
use crate::runrecord::{validate_run_id, RunRecord, RunState};
use crate::tested_on::{self, TestedDevice};
use crate::timefmt;
use crate::worktree;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

// `<run_dir>/pr.json`: what `qaren pr` tested, for `qaren publish`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrRunRecord {
    pub number: u64,
    pub url: String,
    pub head_ref_oid: String,
    pub head_ref_name: String,
    pub is_cross_repository: bool,
    pub repo_root: PathBuf,
    pub app_rel: String,
    pub platform: String,
    pub app_id: String,
    pub device: String,
    // Records from before these two were kept lack both, and still publish.
    #[serde(default, skip_serializing_if = "TestedDevice::is_empty")]
    pub tested_device: TestedDevice,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    pub plan_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_title: Option<String>,
    // The project lists private texts and this run cannot show that its failing picture holds none of them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub failing_picture_held: bool,
    pub video: VideoStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_reason: Option<record::VideoReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_interruption: Option<VideoInterruption>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub video_continuity: Vec<record::VideoStall>,
    #[serde(default, deserialize_with = "video_publication")]
    pub video_publication: VideoPublication,
    #[serde(default)]
    pub video_policy: record::VideoPolicy,
    // New PR records omit it (public records name no config path); older records are still read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_policy_source: Option<String>,
    #[serde(default, deserialize_with = "non_strict_publication")]
    pub non_strict_publication: Option<record::NonStrictPublication>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "withholding_reason"
    )]
    pub video_withholding_reason: Option<String>,
    #[serde(default)]
    pub tested_older_commit: bool,
    #[serde(default)]
    pub blocks: Vec<String>,
    #[serde(default)]
    pub identity_values: Vec<String>,
    #[serde(default)]
    pub proof_in_description: bool,
    #[serde(default)]
    pub keep_blocks_local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInterruption {
    pub signal: crate::core::ContinuitySignal,
    pub owner: String,
    pub at_ms: u64,
    pub after_admission_ms: Option<u64>,
    pub video_ms: Option<u64>,
    pub line: Option<u32>,
}

impl VideoInterruption {
    pub fn from_ledger(video: &VideoStatus, ledger: &Ledger, recording_from: u64) -> Option<Self> {
        if video.reason() != Some(record::VideoReason::Interrupted) {
            return None;
        }
        let event = ledger.first_counted()?;
        Some(Self {
            signal: event.signal,
            owner: event.owner().into(),
            at_ms: event.at_ms,
            after_admission_ms: ledger
                .admitted_at_ms
                .and_then(|admitted| event.at_ms.checked_sub(admitted)),
            video_ms: event.at_ms.checked_sub(recording_from),
            line: event.line,
        })
    }
}

fn video_publication<'de, D: serde::Deserializer<'de>>(d: D) -> Result<VideoPublication, D::Error> {
    Ok(serde_json::from_value(serde_json::Value::deserialize(d)?).unwrap_or_default())
}

fn non_strict_publication<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<record::NonStrictPublication>, D::Error> {
    Ok(serde_json::from_value(serde_json::Value::deserialize(d)?).ok())
}

fn withholding_reason<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(serde_json::from_value(serde_json::Value::deserialize(d)?).ok())
}

// `<run_dir>/publication.json`, rewritten atomically after every step so a rerun resumes.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Publication {
    #[serde(default)]
    pub rendered: bool,
    #[serde(default)]
    pub comment_attempted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writeback_commit: Option<String>,
    #[serde(default)]
    pub blocks_comment_attempted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writeback: Option<String>,
    #[serde(default)]
    pub video_attached: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_reason: Option<record::VideoReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

const PUBLICATION: &str = "publication.json";
const LOCK: &str = "publish.lock";
const UPLOAD_LOCK: &str = "upload.lock";
const COMMENT_BODY: &str = "comment.md";
const BLOCKS_BODY: &str = "blocks-comment.md";
const DESCRIPTION_BODY: &str = "description.md";

fn failure(detail: impl Into<String>, next: impl Into<String>) -> Failure {
    Failure::new("publish", FailureCode::PublishFailed, detail, next)
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, Failure> {
    let bytes = std::fs::read(path).map_err(|e| {
        failure(
            format!("cannot read {}: {e}", path.display()),
            "publish a run that `qaren pr` completed",
        )
    })?;
    serde_json::from_slice(&bytes).map_err(|e| {
        failure(
            format!("{} is unreadable: {e}", path.display()),
            "publish a run that `qaren pr` completed",
        )
    })
}

fn save(run_dir: &Path, publication: &Publication) -> Result<(), Failure> {
    let path = run_dir.join(PUBLICATION);
    let tmp = run_dir.join(format!("{PUBLICATION}.tmp"));
    let bytes = serde_json::to_vec_pretty(publication).unwrap_or_default();
    std::fs::write(&tmp, bytes)
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| {
            failure(
                format!("cannot persist {}: {e}", path.display()),
                "fix the run directory permissions, then re-run qaren publish",
            )
        })
}

fn pr_info(pr: &PrRunRecord) -> PrInfo {
    PrInfo {
        number: pr.number,
        url: pr.url.clone(),
        head_ref_oid: pr.head_ref_oid.clone(),
        head_ref_name: pr.head_ref_name.clone(),
        is_cross_repository: pr.is_cross_repository,
        labels: Vec::new(),
    }
}

#[derive(Deserialize)]
struct Author {
    login: String,
}

#[derive(Deserialize)]
struct Comment {
    body: String,
    url: String,
    author: Option<Author>,
}

#[derive(Deserialize)]
struct Comments {
    comments: Vec<Comment>,
}

fn find_own_comment(
    runner: &mut dyn Runner,
    pr: &PrInfo,
    markers: &[&str],
    actor: &str,
    cwd: &Path,
) -> Result<Option<String>, Failure> {
    Ok(list_comments(runner, pr, cwd)?
        .into_iter()
        .find(|c| {
            c.body.lines().next().is_some_and(|first| markers.contains(&first))
                && c.author.as_ref().is_some_and(|a| a.login == actor)
        })
        .map(|c| c.url))
}

fn list_comments(
    runner: &mut dyn Runner,
    pr: &PrInfo,
    cwd: &Path,
) -> Result<Vec<Comment>, Failure> {
    let repo = pr.repo().ok_or_else(|| {
        failure(
            format!("unexpected PR URL {}", pr.url),
            "re-run qaren pr for this pull request",
        )
    })?;
    let output = runner.run(
        &CmdSpec::new(
            "gh-pr-comments",
            "gh",
            &[
                "pr",
                "view",
                &pr.number.to_string(),
                "-R",
                &repo,
                "--json",
                "comments",
            ],
            60,
        )
        .cwd(cwd),
    );
    if !output.ok() {
        return Err(failure(
            format!(
                "could not list comments to confirm an earlier post: {}",
                output.summary()
            ),
            "re-run qaren publish once gh can read the pull request",
        ));
    }
    let comments: Comments = serde_json::from_str(output.stdout.trim()).map_err(|e| {
        failure(
            format!("unreadable comment list: {e}"),
            "re-run qaren publish",
        )
    })?;
    Ok(comments.comments)
}

// gh appends an unreferenced video as a bare URL on its own final line; comment bodies are
// editable, so the line is validated rather than trusted.
fn comment_video_url(
    runner: &mut dyn Runner,
    pr: &PrInfo,
    comment_url: &str,
    cwd: &Path,
) -> Result<Option<String>, Failure> {
    let comments = list_comments(runner, pr, cwd)?;
    let Some(comment) = comments.into_iter().find(|c| c.url == comment_url) else {
        return Ok(None);
    };
    let last = comment
        .body
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .unwrap_or_default();
    let valid = last.len() > "https://".len()
        && last.starts_with("https://")
        && last != comment_url
        && last.chars().all(|c| {
            c.is_ascii_graphic()
                && !matches!(c, '<' | '>' | '"' | '`' | '\\' | '(' | ')' | '[' | ']')
        });
    Ok(valid.then(|| last.to_string()))
}

fn publish_ledger(run_dir: &Path, pr: &PrRunRecord) -> Result<Ledger, Failure> {
    let mut ledger: Ledger = read_json(&run_dir.join("ledger.json"))?;
    ledger.video_policy = pr.video_policy;
    ledger.video_policy_source = pr.video_policy_source.clone();
    ledger.non_strict_publication = pr.non_strict_publication.clone();
    Ok(ledger)
}

fn effective_video(pr: &PrRunRecord, attached: bool) -> VideoStatus {
    if pr.video == VideoStatus::Available && !attached {
        VideoStatus::unavailable("published recording is unavailable".into())
    } else {
        pr.video.clone()
    }
}

fn authenticated_login(runner: &mut dyn Runner, cwd: &Path) -> Result<String, Failure> {
    let output =
        runner.run(&CmdSpec::new("gh-user", "gh", &["api", "user", "--jq", ".login"], 60).cwd(cwd));
    if !output.ok() || output.stdout.trim().is_empty() {
        return Err(failure(
            "could not identify the authenticated publishing user",
            "check gh authentication, then re-run qaren publish",
        ));
    }
    Ok(output.stdout.trim().to_string())
}

#[allow(clippy::too_many_arguments)]
fn post_once(
    runner: &mut dyn Runner,
    pr: &PrInfo,
    run_dir: &Path,
    body_file: &str,
    attachments: &[(PathBuf, Option<String>)],
    attempted: bool,
    actor: &mut Option<String>,
    render_body: &mut dyn FnMut() -> Result<String, Failure>,
    mark_attempted: &mut dyn FnMut() -> Result<(), Failure>,
) -> Result<String, Failure> {
    // Before any read: a comment list taken while an earlier upload still runs misses what it posts.
    let upload = UploadLock::wait(runner, run_dir, pr)?;
    let rendered = render_body()?;
    let (marker, content) = rendered
        .split_once('\n')
        .ok_or_else(|| failure("report has no marker line", "re-run qaren publish"))?;
    let prefix = marker
        .strip_suffix(" -->")
        .ok_or_else(|| failure("report has an invalid marker", "re-run qaren publish"))?;
    let mark = |content: &str| {
        format!("{prefix} report={} -->", crate::candidate::sha256_hex(content.as_bytes()))
    };
    let marker = mark(content);
    let body = format!("{marker}\n{content}");
    if attempted {
        if actor.is_none() {
            *actor = Some(authenticated_login(runner, run_dir)?);
        }
        // A lost response may have posted the QA comment written last time, which can render differently after
        // an upgrade; accept its marker too when it names this run and matches that body's own digest. A
        // saved-block comment must match the body generated from the blocks admitted now, so it never falls back.
        let earlier = (body_file == COMMENT_BODY)
            .then(|| std::fs::read_to_string(run_dir.join(body_file)).ok())
            .flatten();
        let earlier = earlier.as_deref().and_then(|old| {
            let (old_marker, old_content) = old.split_once('\n')?;
            (old_marker == mark(old_content)).then_some(old_marker)
        });
        let markers = [marker.as_str(), earlier.unwrap_or(&marker)];
        if let Some(url) =
            find_own_comment(runner, pr, &markers, actor.as_deref().unwrap(), run_dir)?
        {
            return Ok(url);
        }
    }
    std::fs::write(run_dir.join(body_file), body).map_err(|e| {
        failure(
            format!("cannot write {body_file}: {e}"),
            "fix the run directory permissions, then re-run",
        )
    })?;
    mark_attempted()?;
    github::comment_create(
        runner,
        pr,
        Path::new(body_file),
        attachments,
        run_dir,
        Some(upload.fd()),
    )
}

use crate::worktree::git;

type Blocks = Vec<(String, String)>;
type Withheld = Vec<(String, &'static str)>;

// Blocks leave the machine verbatim, and only when the walk itself was eligible for publication and
// the machine redaction would not change them; anything else stays in the run directory, never rewritten.
fn saved_blocks(
    run_dir: &Path,
    pr: &PrRunRecord,
    machine: &MachineIdentity,
) -> Result<(Blocks, Withheld), Failure> {
    let mut published = Vec::new();
    let mut withheld = Vec::new();
    for slug in &pr.blocks {
        let path = worktree::safe_slug(slug)
            .then(|| {
                crate::actions::action_path(&run_dir.join("blocks"), slug)
                    .ok()
                    .flatten()
            })
            .flatten();
        let Some(path) = path else {
            return Err(failure(
                format!("the saved block {slug} is missing or ambiguous in the run directory"),
                "re-run qaren pr to save the blocks again",
            ));
        };
        let real = std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_file());
        let Some(yaml) = real.then(|| std::fs::read_to_string(&path).ok()).flatten() else {
            return Err(failure(
                format!("the saved block {slug} is missing or unreadable in the run directory"),
                "re-run qaren pr to save the blocks again",
            ));
        };
        if pr.video_publication != VideoPublication::Eligible {
            withheld.push((slug.clone(), "the walk was not eligible for publication"));
        } else if redact_machine(&yaml, machine) != yaml {
            withheld.push((
                slug.clone(),
                "the block carries a secret or machine identity",
            ));
        } else {
            published.push((
                path.file_name().unwrap().to_string_lossy().into_owned(),
                yaml,
            ));
        }
    }
    Ok((published, withheld))
}

// `[HOST/]OWNER/REPO` a remote URL points at, for https, ssh and scp-style forms.
pub(crate) fn remote_repo(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("ssh://"))
        .map(|r| r.split_once('@').map_or(r, |(_, host)| host).to_string())
        .or_else(|| {
            let (_, scp) = url.split_once('@')?;
            Some(scp.replacen(':', "/", 1))
        })?;
    let rest = rest.trim_end_matches('/').trim_end_matches(".git");
    let parts: Vec<&str> = rest.split('/').collect();
    (parts.len() == 3).then(|| parts.join("/").to_ascii_lowercase())
}

// The lease authenticates the ref value only; the destination must also be the PR's repository.
fn origin_is_pr_repo(runner: &mut dyn Runner, pr: &PrRunRecord) -> bool {
    let output = git(
        runner,
        "git-push-url",
        &pr.repo_root,
        &["remote", "get-url", "--push", "--all", "origin"],
        20,
    );
    let expected = pr_info(pr).repo().map(|r| r.to_ascii_lowercase());
    output.ok()
        && expected.is_some()
        && !output.stdout.trim().is_empty()
        && output
            .stdout
            .lines()
            .all(|url| remote_repo(url.trim()) == expected)
}

// Every existing component must be a real directory; missing ones are created. A PR controls this tree.
fn real_dir_under(root: &Path, rel: &Path) -> Result<PathBuf, String> {
    let mut at = root.to_path_buf();
    for part in rel.components() {
        let std::path::Component::Normal(name) = part else {
            return Err(format!("{} is not a plain relative path", rel.display()));
        };
        at.push(name);
        match std::fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_dir() => {}
            Ok(_) => return Err(format!("{} is not a real directory", at.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&at).map_err(|e| e.to_string())?
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(at)
}

fn fence(content: &str, min: usize) -> String {
    let longest = content.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    "`".repeat(min.max(longest + 1))
}

fn action_rel(app_rel: &str, filename: &str) -> String {
    let rel = format!(".qaren/actions/{filename}");
    if app_rel == "." {
        rel
    } else {
        format!("{app_rel}/{rel}")
    }
}

// Commits the blocks on the tested commit in a short-lived worktree; returns the commit sha.
fn commit_blocks(
    runner: &mut dyn Runner,
    run_id: &str,
    run_dir: &Path,
    pr: &PrRunRecord,
    blocks: &[(String, String)],
) -> Result<String, String> {
    let repo = &pr.repo_root;
    // The tested commit may be gone from the object store after a force-push; fetch it by id.
    let _ = worktree::git_on_worktrees(
        runner,
        "git-fetch-tested",
        repo,
        &["fetch", "origin", &pr.head_ref_oid],
        300,
        None,
    );
    let tmp = run_dir.join("writeback-wt");
    if std::fs::symlink_metadata(&tmp).is_ok() {
        let outcome = worktree::remove(runner, repo, &tmp);
        if !outcome.clean() {
            return Err(format!(
                "an earlier writeback worktree is still present: {}",
                outcome.render()
            ));
        }
    }
    let added = worktree::add_detached(runner, repo, &tmp.to_string_lossy(), &pr.head_ref_oid);
    let result = (|| {
        added.map_err(|git| git.error("git worktree add"))?;
        let mut paths = Vec::new();
        for (filename, yaml) in blocks {
            let rel = action_rel(&pr.app_rel, filename);
            let dir = real_dir_under(&tmp, Path::new(&rel).parent().unwrap_or(Path::new("")))?;
            let slug = Path::new(filename).file_stem().unwrap().to_string_lossy();
            if let Some(existing) = crate::actions::action_path(&dir, &slug)? {
                if existing.file_name() != Some(std::ffi::OsStr::new(filename)) {
                    return Err(format!("{rel} would create an ambiguous action"));
                }
            }
            let dest = dir.join(filename);
            if std::fs::symlink_metadata(&dest).is_ok_and(|m| !m.file_type().is_file()) {
                return Err(format!("{rel} exists and is not a regular file"));
            }
            std::fs::write(&dest, yaml).map_err(|e| e.to_string())?;
            paths.push(rel);
        }
        let slugs: Vec<_> = blocks
            .iter()
            .map(|(filename, _)| Path::new(filename).file_stem().unwrap().to_string_lossy())
            .collect();
        let mut add_args = vec!["add", "-f", "--"];
        add_args.extend(paths.iter().map(String::as_str));
        let added = git(runner, "git-add-blocks", &tmp, &add_args, 60);
        if !added.ok() {
            return Err(format!("git add failed: {}", added.summary()));
        }
        let subject = format!("qaren: save block {}", slugs.join(", "));
        let trailer = format!("Qaren-Run: {run_id}");
        let committed = git(
            runner,
            "git-commit-blocks",
            &tmp,
            &["commit", "-m", &subject, "-m", &trailer],
            60,
        );
        if !committed.ok() {
            return Err(format!("git commit failed: {}", committed.summary()));
        }
        let head = git(runner, "git-head", &tmp, &["rev-parse", "HEAD"], 20);
        if !head.ok() {
            return Err(format!("git rev-parse failed: {}", head.summary()));
        }
        let commit = head.stdout.trim().to_string();
        if !cached_blocks_match(runner, pr, &commit, blocks) {
            return Err("the writeback commit does not preserve the admitted blocks".into());
        }
        Ok(commit)
    })();
    let removed = worktree::remove(runner, repo, &tmp);
    match (result, removed.clean()) {
        (Ok(commit), true) => Ok(commit),
        (Ok(_), false) => Err(format!(
            "the writeback worktree was not removed: {}",
            removed.render()
        )),
        (Err(e), _) => Err(e),
    }
}

fn cached_blocks_match(
    runner: &mut dyn Runner,
    pr: &PrRunRecord,
    commit: &str,
    blocks: &[(String, String)],
) -> bool {
    let parents = git(
        runner,
        "git-blocks-parents",
        &pr.repo_root,
        &["rev-list", "--parents", "-n", "1", commit],
        20,
    );
    if !parents.ok()
        || parents.stdout.split_whitespace().collect::<Vec<_>>() != [commit, &pr.head_ref_oid]
    {
        return false;
    }
    let paths: Vec<_> = blocks
        .iter()
        .map(|(filename, _)| action_rel(&pr.app_rel, filename))
        .collect();
    let diff = git(
        runner,
        "git-blocks-diff",
        &pr.repo_root,
        &[
            "diff",
            "--name-only",
            "--no-renames",
            "-z",
            &pr.head_ref_oid,
            commit,
            "--",
        ],
        20,
    );
    if !diff.ok()
        || diff
            .stdout
            .split_terminator('\0')
            .any(|path| !paths.iter().any(|p| p == path))
    {
        return false;
    }
    blocks.iter().zip(paths).all(|((_, yaml), path)| {
        let sibling = Path::new(&path).with_extension(if path.ends_with(".yml") {
            "yaml"
        } else {
            "yml"
        });
        let entry = git(
            runner,
            "git-blocks-entry",
            &pr.repo_root,
            &[
                "ls-tree",
                "-z",
                commit,
                "--",
                &path,
                &sibling.to_string_lossy(),
            ],
            20,
        );
        if !entry.ok()
            || !entry
                .stdout
                .strip_suffix(&format!("\t{path}\0"))
                .is_some_and(|meta| {
                    let fields: Vec<_> = meta.split_whitespace().collect();
                    fields.len() == 3
                        && matches!(fields[0], "100644" | "100755")
                        && fields[1] == "blob"
                })
        {
            return false;
        }
        let content = git(
            runner,
            "git-blocks-content",
            &pr.repo_root,
            &["show", &format!("{commit}:{path}")],
            20,
        );
        content.ok() && content.stdout == *yaml
    })
}

fn push_with_lease(runner: &mut dyn Runner, pr: &PrRunRecord, commit: &str) -> bool {
    let refspec = format!("{commit}:refs/heads/{}", pr.head_ref_name);
    let lease = format!(
        "--force-with-lease={}:{}",
        pr.head_ref_name, pr.head_ref_oid
    );
    git(
        runner,
        "git-push-blocks",
        &pr.repo_root,
        &["push", "origin", &refspec, &lease],
        300,
    )
    .ok()
}

fn remote_head(runner: &mut dyn Runner, pr: &PrRunRecord) -> Option<String> {
    let destination = git(
        runner,
        "git-fetch-url",
        &pr.repo_root,
        &["remote", "get-url", "origin"],
        20,
    );
    let expected = pr_info(pr).repo().map(|repo| repo.to_ascii_lowercase());
    if !destination.ok() || expected.is_none() || remote_repo(destination.stdout.trim()) != expected
    {
        return None;
    }
    let output = git(
        runner,
        "git-ls-remote",
        &pr.repo_root,
        &[
            "ls-remote",
            "origin",
            &format!("refs/heads/{}", pr.head_ref_name),
        ],
        60,
    );
    output
        .ok()
        .then(|| output.stdout.split_whitespace().next().map(str::to_string))
        .flatten()
}

fn blocks_comment(
    run_id: &str,
    pr: &PrRunRecord,
    blocks: &[(String, String)],
    machine: &MachineIdentity,
) -> String {
    let mut out = format!("<!-- qaren-run: {run_id} blocks -->\n");
    out.push_str("These blocks were saved by the QA run but could not be pushed to the branch. Commit them to replay the walk next time.\n\n");
    out.push_str("<details><summary>Saved blocks to commit</summary>\n\n");
    // YAML is committable content, so it is fenced verbatim rather than rewritten.
    for (filename, yaml) in blocks {
        let path = action_rel(&pr.app_rel, filename);
        let tick = fence(&path, 1);
        let block = fence(yaml, 3);
        out.push_str(&format!(
            "{tick} {path} {tick}\n\n{block}yaml\n{}{}{block}\n\n",
            yaml,
            if yaml.ends_with('\n') { "" } else { "\n" }
        ));
    }
    out.push_str("</details>\n");
    redact_machine(&out, machine)
}

struct PublishLock {
    file: std::fs::File,
}

impl PublishLock {
    fn acquire(run_dir: &Path) -> Result<Self, Failure> {
        use std::os::fd::AsRawFd;
        let path = run_dir.join(LOCK);
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|e| {
                failure(
                    format!("cannot lock {}: {e}", path.display()),
                    "re-run qaren publish",
                )
            })?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(failure(
                format!(
                    "another qaren publish holds the lock or locking failed: {}",
                    std::io::Error::last_os_error()
                ),
                "wait for it to finish, then re-run qaren publish",
            ));
        }
        Ok(Self { file })
    }
}

impl Drop for PublishLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // A concurrent fork may retain this file description until exec.
        unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_UN) };
    }
}

// `<run_dir>/upload.lock`, held while a comment is posted: by the publisher and, through an inherited
// descriptor, by its gh child. gh runs in its own process group, so a publisher stopped mid-upload
// leaves gh running, and the lock stays held until gh ends.
struct UploadLock {
    file: std::fs::File,
}

impl UploadLock {
    fn wait(runner: &mut dyn Runner, run_dir: &Path, pr: &PrInfo) -> Result<Self, Failure> {
        use std::os::fd::AsRawFd;
        let path = run_dir.join(UPLOAD_LOCK);
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|e| {
                failure(
                    format!("cannot lock {}: {e}", path.display()),
                    "re-run qaren publish",
                )
            })?;
        // The upload got this long from its publisher, which is gone: past it, the upload has
        // outlived its own limit.
        let minutes = github::COMMENT_SECONDS / 60;
        let deadline = runner.monotonic_ms() + github::COMMENT_SECONDS * 1000;
        let mut told = false;
        loop {
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                return Ok(Self { file });
            }
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EWOULDBLOCK) {
                return Err(failure(
                    format!("cannot lock {}: {error}", path.display()),
                    "re-run qaren publish",
                ));
            }
            if runner.monotonic_ms() >= deadline {
                return Err(failure(
                    format!(
                        "the gh pr comment an earlier qaren publish of this run started for pull request #{} is still running after the {minutes}-minute upload limit, and it may still post the report",
                        pr.number
                    ),
                    "stop that gh pr comment process, then re-run qaren publish",
                ));
            }
            if !told {
                eprintln!(
                    "qaren publish: an earlier qaren publish of this run stopped while its gh pr comment was still running; waiting up to {minutes} minutes for it to end, so the report is posted once"
                );
                told = true;
            }
            runner.sleep(std::time::Duration::from_millis(250));
        }
    }

    fn fd(&self) -> std::os::fd::BorrowedFd<'_> {
        use std::os::fd::AsFd;
        self.file.as_fd()
    }
}

impl Drop for UploadLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // A killed gh not yet reaped, or a concurrent fork before its exec, may share this description.
        unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_UN) };
    }
}

pub fn publish(
    runner: &mut dyn Runner,
    runs_root: &Path,
    run_id: &str,
    machine: &MachineIdentity,
) -> Receipt {
    let mut publication = Publication::default();
    let mut transient = None;
    let outcome = publish_inner(
        runner,
        runs_root,
        run_id,
        machine,
        &mut publication,
        &mut transient,
    );
    let (result, failure) = match outcome {
        Ok(()) => (ReceiptResult::Published, None),
        Err(f) if f.code.is_refusal() => (ReceiptResult::Refused, Some(f)),
        Err(f) => (ReceiptResult::Failed, Some(f)),
    };
    let mut receipt = Receipt::new(
        "publish",
        run_id,
        result,
        "publish",
        timefmt::iso8601_utc(runner.now_epoch_ms()),
    );
    if let Some(url) = &publication.comment_url {
        receipt.outcomes.insert("comment".into(), url.clone());
    }
    if let Some(label) = &publication.label {
        receipt.outcomes.insert("label".into(), label.clone());
    }
    if let Some(writeback) = &publication.writeback {
        receipt
            .outcomes
            .insert("writeback".into(), writeback.clone());
    }
    if let Some(code) = publication.video_reason {
        receipt
            .outcomes
            .insert("publicationVideoReason".into(), code.as_str().into());
    }
    if publication.rendered && !publication.video_attached {
        let run_dir = RunRecord::run_dir(runs_root, run_id);
        if let Ok(pr) = read_json::<PrRunRecord>(&run_dir.join("pr.json")) {
            if let Ok(ledger) = publish_ledger(&run_dir, &pr) {
                let video = effective_video(&pr, false);
                if let Some(line) =
                    report::public_video_outcome_line(&ledger, &pr.video_publication, &video)
                {
                    receipt.outcomes.insert("video_summary".into(), line);
                }
            }
        }
    }
    let retry = transient.is_some();
    let description = publication.description.or(transient);
    if let Some(description) = &description {
        receipt
            .outcomes
            .insert("description".into(), description.clone());
    }
    let described = matches!(description.as_deref(), Some("written" | "replaced"));
    receipt.next_action = match &failure {
        Some(f) => f.next_action.to_string(),
        None if description.as_deref() == Some(MARKERS_AMBIGUOUS) => {
            "fix the marker pair in the pull request description so one QaReN start line precedes one end line, then publish a new qaren pr run; this run's comment already carries the proof and video".to_string()
        }
        None if retry => {
            "re-run qaren publish to write the proof section into the description".to_string()
        }
        None if described => {
            "nothing left; the pull request has the QA comment and the proof section".to_string()
        }
        None => "nothing left; the pull request has the QA comment".to_string(),
    };
    receipt.failure = failure;
    receipt.commands_executed = runner.commands_executed();
    receipt
}

// A skip the next publish may recover is reported, not persisted.
enum Described {
    Persist(String),
    Retry(String),
}

const HEAD_MOVED: &str = "skipped (head moved; the comment carries the proof)";
const MARKERS_AMBIGUOUS: &str =
    "skipped for this run (the description's QaReN markers are ambiguous; the comment carries the proof)";
const KEPT_CHANGING: &str = "skipped (the description kept changing; re-run qaren publish)";
const EDIT_REFUSED: &str =
    "skipped (the description could not be edited; check write access, then re-run qaren publish)";
const COMMENT_UNREADABLE: &str =
    "skipped (the comment could not be read back; re-run qaren publish)";
const PR_UNREADABLE: &str = "skipped (the pull request could not be read; re-run qaren publish)";

// Writes the QaReN section into the PR description. Only local I/O fails the receipt.
fn describe(
    runner: &mut dyn Runner,
    run_dir: &Path,
    run_id: &str,
    refusal: Option<&Failure>,
    pr: &PrRunRecord,
    publication: &Publication,
    machine: &MachineIdentity,
) -> Result<Described, Failure> {
    let skip = |outcome: &str| Ok(Described::Persist(outcome.to_string()));
    let retry = |outcome: &str| Ok(Described::Retry(outcome.to_string()));
    let accepted_head = |head: &str| {
        head == pr.head_ref_oid || publication.writeback_commit.as_deref() == Some(head)
    };
    match github::pr_view(runner, &pr.url, &pr.repo_root) {
        Ok(current) if !accepted_head(&current.head_ref_oid) => return skip(HEAD_MOVED),
        Ok(_) => {}
        Err(_) => return retry(PR_UNREADABLE),
    }
    let info = pr_info(pr);
    let comment_url = publication.comment_url.as_deref().unwrap_or_default();
    // The policy owner decides again; a read-back never overrides a withheld video.
    let eligible = publication.video_attached
        && pr
            .video_policy
            .publication(&pr.video_publication, pr.non_strict_publication.as_ref())
            == VideoPublication::Eligible;
    let video_url = if eligible {
        match comment_video_url(runner, &info, comment_url, run_dir) {
            Ok(url) => url,
            Err(_) => return retry(COMMENT_UNREADABLE),
        }
    } else {
        None
    };
    let ledger = publish_ledger(run_dir, pr)?;
    let video = effective_video(pr, publication.video_attached);
    let section = report::render_pr_description(
        &ReportInput {
            installed_app: None,
            video: Some(report::RunVideo::PullRequest(&video)),
            run_id,
            platform: &pr.platform,
            app_id: &pr.app_id,
            device: &pr.device,
            ledger: &ledger,
        },
        refusal,
        &PrRun {
            tested_sha: &pr.head_ref_oid,
            tested_on: None,
            tested_older_commit: pr.tested_older_commit,
            video: &video,
            video_continuity: &pr.video_continuity,
            screenshot: None,
            failing_picture_held: pr.failing_picture_held,
            plan_sha256: &pr.plan_sha256,
            plan_title: pr.plan_title.as_deref(),
            video_publication: &pr.video_publication,
        },
        machine,
        comment_url,
        video_url.as_deref(),
    );
    // Two equal reads in a row stand in for the conditional update GitHub does not offer.
    let mut previous: Option<String> = None;
    for _ in 0..3 {
        let Ok(read) = github::pr_body(runner, &info, run_dir) else {
            return retry(PR_UNREADABLE);
        };
        if !accepted_head(&read.head_ref_oid) {
            return skip(HEAD_MOVED);
        }
        let Ok((body, replaced)) = report::splice_proof_section(&read.body, &section) else {
            return skip(MARKERS_AMBIGUOUS);
        };
        if previous.as_deref() == Some(read.body.as_str()) {
            std::fs::write(run_dir.join(DESCRIPTION_BODY), body).map_err(|e| {
                failure(
                    format!("cannot write {DESCRIPTION_BODY}: {e}"),
                    "fix the run directory permissions, then re-run",
                )
            })?;
            if github::edit_body(runner, &info, Path::new(DESCRIPTION_BODY), run_dir).is_err() {
                return retry(EDIT_REFUSED);
            }
            return skip(if replaced { "replaced" } else { "written" });
        }
        previous = Some(read.body);
    }
    retry(KEPT_CHANGING)
}

fn publish_inner(
    runner: &mut dyn Runner,
    runs_root: &Path,
    run_id: &str,
    machine: &MachineIdentity,
    publication: &mut Publication,
    transient: &mut Option<String>,
) -> Result<(), Failure> {
    validate_run_id(run_id)?;
    let run_dir = RunRecord::run_dir(runs_root, run_id);
    let _lock = PublishLock::acquire(&run_dir)?;
    let run = RunRecord::load(runs_root, run_id)?;
    let RunState::Ended {
        walked: Some(terminal),
        ..
    } = run.state()
    else {
        return Err(Failure::new(
            "publish",
            FailureCode::RunRecordInvalid,
            format!("run {run_id} has no final result; it did not finish"),
            "re-run qaren pr; only a finished run can be published",
        ));
    };
    if let Some(refusal) = terminal.publication_refusal() {
        return Err(refusal);
    }
    let pr: PrRunRecord = read_json(&run_dir.join("pr.json"))?;
    let machine = &machine.with_values(&pr.identity_values);
    let info = pr_info(&pr);
    let state = run_dir.join(PUBLICATION);
    if std::fs::symlink_metadata(&state).is_ok() {
        *publication = read_json(&state)?;
    }

    let mut publishing_actor = None;
    if publication.comment_url.is_none() {
        let mut attachments = Vec::new();
        let video_publication = pr
            .video_policy
            .publication(&pr.video_publication, pr.non_strict_publication.as_ref());
        if video_publication == VideoPublication::Eligible
            && pr.video == VideoStatus::Available
            && record::published_video_path(&run_dir).is_file()
            && !(publication.comment_attempted && publication.video_reason.is_some())
        {
            attachments.push((PathBuf::from("./media/video-published.mp4"), None));
        }
        let video_present = !attachments.is_empty();
        // Retry the same publication finding. A lost upload response must still match
        // its original report marker even if the local attachment has since vanished.
        let retained_finding = publication.comment_attempted
            && (publication.video_attached || publication.video_reason.is_some());
        let video_attached = if retained_finding && video_publication == VideoPublication::Eligible
        {
            publication.video_attached
        } else {
            video_present
        };
        let video = effective_video(&pr, video_attached);
        let ledger: Option<Ledger> = read_json(&run_dir.join("ledger.json")).ok();
        if !retained_finding {
            publication.video_reason = video.reason().filter(|_| {
                video_publication == VideoPublication::Eligible
                    || ledger
                        .as_ref()
                        .is_some_and(|ledger| report::run_ruled_out_video(ledger, &video))
            });
            save(&run_dir, publication)?;
        }
        let mut screenshot = None;
        if let Some(shot) = ledger
            .as_ref()
            .and_then(|ledger| report::final_failing_screenshot(ledger, run.failure.as_ref()))
            .filter(|_| !pr.failing_picture_held)
        {
            if run_dir.join(&shot).is_file() {
                attachments.push((
                    PathBuf::from(format!("./{shot}")),
                    Some("Failing step".to_string()),
                ));
                screenshot = Some(shot);
            }
        }
        let tested_on =
            tested_on::words(&pr.platform, &pr.tested_device, pr.machine.as_deref(), machine);
        let attempted = publication.comment_attempted;
        let url = post_once(
            runner,
            &info,
            &run_dir,
            COMMENT_BODY,
            &attachments,
            attempted,
            &mut publishing_actor,
            &mut || {
                let ledger = publish_ledger(&run_dir, &pr)?;
                Ok(report::render_pr_comment(
                    &ReportInput {
                        installed_app: None,
                        video: Some(report::RunVideo::PullRequest(&video)),
                        run_id,
                        platform: &pr.platform,
                        app_id: &pr.app_id,
                        device: &pr.device,
                        ledger: &ledger,
                    },
                    run.failure.as_ref(),
                    &PrRun {
                        tested_sha: &pr.head_ref_oid,
                        tested_on: tested_on.as_deref(),
                        tested_older_commit: pr.tested_older_commit,
                        video: &video,
                        video_continuity: &pr.video_continuity,
                        screenshot: screenshot.as_deref(),
                        failing_picture_held: pr.failing_picture_held,
                        plan_sha256: &pr.plan_sha256,
                        plan_title: pr.plan_title.as_deref(),
                        video_publication: &pr.video_publication,
                    },
                    machine,
                ))
            },
            &mut || {
                if video_attached && !video_present {
                    return Err(failure("the attempted video attachment is missing and no matching comment was found", "restore the published copy before retrying qaren publish"));
                }
                publication.rendered = true;
                publication.comment_attempted = true;
                publication.video_attached = video_attached;
                save(&run_dir, publication)
            },
        )?;
        publication.comment_url = Some(url);
        save(&run_dir, publication)?;
    }

    if publication.label.is_none() {
        let current = github::pr_view(runner, &pr.url, &pr.repo_root)?;
        publication.label = Some(if current.head_ref_oid != pr.head_ref_oid {
            "retained-head-changed".to_string()
        } else {
            let removed = github::remove_label(runner, &current, NEEDS_QA, &pr.repo_root)?;
            if removed { "removed" } else { "absent" }.to_string()
        });
        save(&run_dir, publication)?;
    }

    if pr.proof_in_description && publication.description.is_none() {
        let refusal = run.failure.as_ref();
        match describe(runner, &run_dir, run_id, refusal, &pr, publication, machine)? {
            Described::Persist(outcome) => {
                publication.description = Some(outcome);
                save(&run_dir, publication)?;
            }
            Described::Retry(outcome) => *transient = Some(outcome),
        }
    }

    if publication.writeback.is_none() {
        let (blocks, withheld) = saved_blocks(&run_dir, &pr, machine)?;
        let withheld_note = withheld
            .iter()
            .map(|(slug, reason)| format!("withheld {slug}: {reason}"))
            .collect::<Vec<_>>()
            .join("; ");
        let mut needs_comment = false;
        if blocks.is_empty() {
            publication.writeback = Some(if withheld_note.is_empty() {
                "none".to_string()
            } else {
                withheld_note.clone()
            });
        } else if pr.keep_blocks_local {
            publication.writeback = Some("kept in the run folder".to_string());
        } else if pr.is_cross_repository || !origin_is_pr_repo(runner, &pr) {
            needs_comment = true;
        } else {
            let commit = match &publication.writeback_commit {
                Some(commit) if remote_head(runner, &pr).as_deref() == Some(commit.as_str()) => {
                    publication.writeback = Some(format!("committed {commit}"));
                    Ok(commit.clone())
                }
                Some(commit) if cached_blocks_match(runner, &pr, commit, &blocks) => {
                    Ok(commit.clone())
                }
                Some(_) => commit_blocks(runner, run_id, &run_dir, &pr, &blocks),
                None => commit_blocks(runner, run_id, &run_dir, &pr, &blocks),
            };
            match commit {
                Ok(commit) => {
                    publication.writeback_commit = Some(commit.clone());
                    save(&run_dir, publication)?;
                    let landed = publication.writeback.is_some()
                        || remote_head(runner, &pr).as_deref() == Some(commit.as_str())
                        || push_with_lease(runner, &pr, &commit);
                    if landed {
                        publication.writeback = Some(format!("committed {commit}"));
                    } else {
                        needs_comment = true;
                    }
                }
                Err(_) => needs_comment = true,
            }
        }
        if needs_comment {
            let attempted = publication.blocks_comment_attempted;
            let url = post_once(
                runner,
                &info,
                &run_dir,
                BLOCKS_BODY,
                &[],
                attempted,
                &mut publishing_actor,
                &mut || Ok(blocks_comment(run_id, &pr, &blocks, machine)),
                &mut || {
                    publication.blocks_comment_attempted = true;
                    save(&run_dir, publication)
                },
            )?;
            publication.writeback = Some(format!("attached {url}"));
        }
        if !blocks.is_empty() && !withheld_note.is_empty() {
            if let Some(writeback) = publication.writeback.as_mut() {
                writeback.push_str("; ");
                writeback.push_str(&withheld_note);
            }
        }
        save(&run_dir, publication)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{fence, remote_repo, PublishLock};

    #[test]
    fn descriptor_lock_excludes_contenders_and_releases_without_unlinking() {
        let dir = std::env::temp_dir().join(format!("qaren-publish-lock-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = PublishLock::acquire(&dir).unwrap();
        assert!(PublishLock::acquire(&dir).is_err());
        assert!(dir.join("publish.lock").exists());
        drop(first);
        let second = PublishLock::acquire(&dir).unwrap();
        assert!(PublishLock::acquire(&dir).is_err());
        drop(second);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn descriptor_inherited_by_a_child_does_not_extend_publication_ownership() {
        let dir = std::env::temp_dir().join(format!(
            "qaren-publish-inherited-lock-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let first = PublishLock::acquire(&dir).unwrap();
        // dup shares the open file description, just as inheritance across fork does.
        let inherited = first.file.try_clone().unwrap();
        assert!(PublishLock::acquire(&dir).is_err());
        drop(first);
        let next = PublishLock::acquire(&dir);
        drop(inherited);
        let next = next.expect("an inherited descriptor must not retain publication ownership");
        assert!(PublishLock::acquire(&dir).is_err());
        drop(next);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn remote_urls_resolve_to_host_owner_repo() {
        for url in [
            "git@github.com:O/r.git",
            "https://github.com/o/r.git",
            "https://user:tok@github.com/o/r",
            "ssh://git@github.com/o/r.git",
        ] {
            assert_eq!(remote_repo(url).as_deref(), Some("github.com/o/r"), "{url}");
        }
        assert_eq!(remote_repo("https://github.com/o/r/extra"), None);
        assert_eq!(remote_repo("/local/path"), None);
    }

    #[test]
    fn fences_outgrow_the_content_they_wrap() {
        assert_eq!(fence("a: 1", 3), "```");
        assert_eq!(fence("x: |\n  ````\n", 3), "`````");
        assert_eq!(fence("dir`name", 1), "``");
    }
}
