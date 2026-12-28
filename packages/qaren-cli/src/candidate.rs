use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::scenario::Scenario;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Candidate {
    pub repo_root: PathBuf,
    pub project_root: PathBuf,
    // The selected app's folder when it is not the project root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_root: Option<PathBuf>,
    pub app_id: String,
    pub git_sha: String,
    pub git_dirty: bool,
    pub lockfile_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_fingerprint: Option<WorktreeFingerprint>,
    // Absent for pnpm, so a pnpm candidate serializes as it always has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<crate::package_manager::Manager>,
}

impl Candidate {
    pub fn manager(&self) -> crate::package_manager::Manager {
        crate::package_manager::Manager::of_record(self.package_manager)
    }
}

// The digest decides whether the checkout changed. The state of each file behind it only lets a failure name
// what changed, and never leaves the process: beside a file name in a shared run.json, it could be checked
// against guessed contents.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct WorktreeFingerprint {
    digest: String,
    #[serde(skip)]
    files: BTreeMap<String, u64>,
}

impl PartialEq for WorktreeFingerprint {
    fn eq(&self, other: &Self) -> bool {
        self.digest == other.digest
    }
}

impl WorktreeFingerprint {
    pub fn digest(&self) -> &str {
        &self.digest
    }

    fn changed_files<'a>(&'a self, now: &'a Self) -> Vec<&'a str> {
        self.files
            .keys()
            .chain(now.files.keys())
            .filter(|path| self.files.get(*path) != now.files.get(*path))
            .map(String::as_str)
            .collect()
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    format!("{:x}", hasher.finalize())
}

// The nearest folder at or above `dir` holding a `.git` entry, for those who may not ask git: doctor's rows add no command,
// and the rules for a scenario's app come before the first one. A check asks `git rev-parse --show-toplevel`.
pub(crate) fn checkout_root(dir: &Path) -> Option<PathBuf> {
    dir.ancestors()
        .find(|here| std::fs::symlink_metadata(here.join(".git")).is_ok())
        .map(Path::to_path_buf)
}

// An explicit worktree must BE a git toplevel, not merely live inside one:
// binding to a parent repo would couple the run to files outside the project
// the scenario named.
fn resolve_explicit_worktree(runner: &mut dyn Runner, worktree: &str) -> Result<PathBuf, Failure> {
    let canonical = std::fs::canonicalize(worktree).map_err(|e| {
        Failure::new(
            "validate",
            FailureCode::CandidatePathInvalid,
            format!("candidate.worktree {worktree:?} cannot be resolved: {e}"),
            "fix candidate.worktree in the scenario",
        )
    })?;
    let toplevel = runner.run(&CmdSpec::new(
        "git-toplevel",
        "git",
        &[
            "-C",
            &canonical.to_string_lossy(),
            "rev-parse",
            "--show-toplevel",
        ],
        20,
    ));
    if !toplevel.ok() {
        return Err(Failure::new(
            "validate",
            FailureCode::CandidateGitUnavailable,
            format!(
                "git toplevel of candidate.worktree {} failed: {}",
                canonical.display(),
                toplevel.summary()
            ),
            "candidate.worktree must be a git checkout",
        ));
    }
    let resolved = std::fs::canonicalize(toplevel.stdout.trim())
        .unwrap_or_else(|_| PathBuf::from(toplevel.stdout.trim()));
    if resolved != canonical {
        return Err(Failure::new(
            "validate",
            FailureCode::CandidatePathInvalid,
            format!(
                "candidate.worktree {} is not a git toplevel (the enclosing toplevel is {}); refusing an ambiguous worktree binding",
                canonical.display(),
                resolved.display()
            ),
            "point candidate.worktree at the exact git toplevel of the project",
        ));
    }
    Ok(canonical)
}

// Above this size a changed file is compared by size and modification time: reading a forgotten 10 GiB disk
// image whole took about 36 s at every comparison, the first of them before any device work. The limit is
// generous because a tool that rewrites a file with the same bytes also moves its modification time, and that
// false drift fails the run.
const CONTENT_LIMIT: u64 = 256 * 1024 * 1024;

const UNREAD_ADVICE: &str =
    "move any the app does not use out of the checkout, or add untracked ones to .gitignore";

const NAMED_CHANGES: usize = 5;

fn is_over_content_limit(metadata: &std::fs::Metadata) -> bool {
    metadata.is_file() && metadata.len() > CONTENT_LIMIT
}

fn unread_bytes(repo_root: &Path, path: &str) -> Option<u64> {
    std::fs::symlink_metadata(repo_root.join(path))
        .ok()
        .filter(is_over_content_limit)
        .map(|metadata| metadata.len())
}

// A changed file for a person to read, with its size when its content is not read. Debug quoting keeps a control
// character in a file name off the terminal.
fn file_phrase(path: &str, unread: Option<u64>) -> String {
    match unread {
        Some(bytes) => format!(
            "{path:?} ({:.1} GiB)",
            bytes as f64 / (1024.0 * 1024.0 * 1024.0)
        ),
        None => format!("{path:?}"),
    }
}

// The same inside a failure detail, where a name with the words "private key" would make the redaction withhold
// the whole detail.
fn failure_file_phrase(path: &str, unread: Option<u64>) -> String {
    if crate::redact::names_private_key(path) {
        return "a file whose name is withheld".to_string();
    }
    file_phrase(path, unread)
}

// The changed files the fingerprint does not read, as a phrase for a person.
fn unread_files(repo_root: &Path, porcelain: &str) -> Option<String> {
    let mut unread: Vec<(u64, &str)> = parse_porcelain_z(porcelain)?
        .into_iter()
        .filter_map(|entry| Some((unread_bytes(repo_root, entry.path)?, entry.path)))
        .collect();
    unread.sort_unstable_by(|a, b| b.cmp(a));
    let (bytes, largest) = unread.first()?;
    let named = file_phrase(largest, Some(*bytes));
    Some(match unread.len() - 1 {
        0 => named,
        more => format!("{named} and {more} more"),
    })
}

// The files behind a drift, as a phrase for its failure detail. Very large ones come first, so the advice about
// them never stands without a name.
fn changed_files_phrase(repo_root: &Path, changed: Vec<&str>) -> Option<String> {
    let mut files: Vec<_> = changed
        .into_iter()
        .map(|path| (std::cmp::Reverse(unread_bytes(repo_root, path)), path))
        .collect();
    files.sort_unstable();
    files.dedup();
    let (std::cmp::Reverse(largest), _) = files.first()?;
    let mut phrase = files
        .iter()
        .take(NAMED_CHANGES)
        .map(|(std::cmp::Reverse(unread), path)| failure_file_phrase(path, *unread))
        .collect::<Vec<_>>()
        .join(", ");
    if files.len() > NAMED_CHANGES {
        phrase.push_str(&format!(" and {} more", files.len() - NAMED_CHANGES));
    }
    if largest.is_some() {
        phrase.push_str(&format!(
            " (very large files are compared by size and modification time: {UNREAD_ADVICE})"
        ));
    }
    Some(phrase)
}

struct FileState {
    kind: &'static [u8],
    content: Vec<u8>,
    executable: u32,
}

// None is a file that is no longer there.
fn file_state(
    repo_root: &Path,
    path: &str,
    commits: &BTreeMap<String, String>,
) -> Result<Option<FileState>, &'static str> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let relative = Path::new(path);
    if relative
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err("git status path escapes the candidate");
    }
    let full = repo_root.join(relative);
    let mut parent = repo_root.to_path_buf();
    for component in relative.parent().into_iter().flat_map(Path::components) {
        parent.push(component);
        if std::fs::symlink_metadata(&parent).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("git status path has a symlinked parent");
        }
    }
    let metadata = match std::fs::symlink_metadata(&full) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("cannot inspect dirty candidate file"),
    };
    let (kind, content): (&[u8], _) = if metadata.file_type().is_symlink() {
        let target = std::fs::read_link(&full).map_err(|_| "cannot read candidate symlink")?;
        (b"symlink", target.as_os_str().as_bytes().to_vec())
    } else if is_over_content_limit(&metadata) {
        // The status-change time stays out: tagging or syncing a file moves it without touching the
        // content, which would be false drift.
        let seen = format!(
            "{} {}.{}",
            metadata.len(),
            metadata.mtime(),
            metadata.mtime_nsec()
        );
        (b"unread", seen.into_bytes())
    } else if metadata.is_file() {
        let content = std::fs::read(&full).map_err(|_| "cannot read dirty candidate file")?;
        (b"file", content)
    } else if let Some(commit) = commits.get(path) {
        (b"commit", commit.as_bytes().to_vec())
    } else {
        return Err("git status entry is not a candidate file");
    };
    Ok(Some(FileState {
        kind,
        content,
        executable: metadata.permissions().mode() & 0o111,
    }))
}

// `commits` holds the commit of each repository inside the checkout that `porcelain` lists, by its path there.
pub fn worktree_fingerprint(
    repo_root: &Path,
    porcelain: &str,
    commits: &BTreeMap<String, String>,
) -> Result<WorktreeFingerprint, String> {
    let entries = parse_porcelain_z(porcelain).ok_or("invalid git status records")?;
    let mut digest = Sha256::new();
    digest.update(porcelain.as_bytes());
    // Each file's state starts from its whole status entry: staging it or pairing a rename differently moves the
    // digest too.
    let mut states: BTreeMap<&str, DefaultHasher> = BTreeMap::new();
    for entry in entries {
        for path in entry.paths() {
            entry.hash(states.entry(path).or_default());
        }
    }
    let mut files = BTreeMap::new();
    for (path, mut state) in states {
        let file = file_state(repo_root, path, commits)
            .map_err(|why| format!("{why}: {}", failure_file_phrase(path, None)))?;
        digest.update((path.len() as u64).to_le_bytes());
        digest.update(path.as_bytes());
        match file {
            None => digest.update(b"absent"),
            Some(file) => {
                digest.update(file.kind);
                digest.update((file.content.len() as u64).to_le_bytes());
                digest.update(&file.content);
                digest.update(file.executable.to_le_bytes());
                (file.kind, file.content, file.executable).hash(&mut state);
            }
        }
        files.insert(path.to_string(), state.finish());
    }
    Ok(WorktreeFingerprint {
        digest: format!("{:x}", digest.finalize()),
        files,
    })
}

#[derive(Clone, Copy, Hash)]
struct PorcelainEntry<'a> {
    status: &'a str,
    path: &'a str,
    original_path: Option<&'a str>,
}

impl<'a> PorcelainEntry<'a> {
    fn paths(self) -> impl Iterator<Item = &'a str> {
        std::iter::once(self.path).chain(self.original_path)
    }
}

fn parse_porcelain_z(porcelain: &str) -> Option<Vec<PorcelainEntry<'_>>> {
    if !porcelain.is_empty() && !porcelain.ends_with('\0') {
        return None;
    }
    let mut records = porcelain.split_terminator('\0');
    let mut entries = Vec::new();
    while let Some(record) = records.next() {
        let status = record.get(..2)?;
        if record.as_bytes().get(2) != Some(&b' ') {
            return None;
        }
        let path = record.get(3..)?;
        if path.is_empty() {
            return None;
        }
        let original_path = if status.contains('R') || status.contains('C') {
            Some(records.next().filter(|path| !path.is_empty())?)
        } else {
            None
        };
        entries.push(PorcelainEntry {
            status,
            path,
            original_path,
        });
    }
    Some(entries)
}

fn serialize_porcelain_z<'a>(entries: impl IntoIterator<Item = PorcelainEntry<'a>>) -> String {
    let mut serialized = String::new();
    for entry in entries {
        serialized.push_str(entry.status);
        serialized.push(' ');
        serialized.push_str(entry.path);
        serialized.push('\0');
        if let Some(original_path) = entry.original_path {
            serialized.push_str(original_path);
            serialized.push('\0');
        }
    }
    serialized
}

#[derive(Default)]
struct WorktreeState {
    porcelain: String,
    commits: BTreeMap<String, String>,
}

fn run_git(
    runner: &mut dyn Runner,
    spec: &CmdSpec,
    name: &str,
    folder: &str,
) -> Result<String, String> {
    let output = runner.run(spec);
    if output.ok() {
        return Ok(output.stdout);
    }
    let place = if folder.is_empty() {
        String::new()
    } else {
        format!(" in {}", failure_file_phrase(folder, None))
    };
    Err(format!("git {name} failed{place}: {}", output.summary()))
}

// Git sets these for a hook or a `git rebase --exec` command, and they win over `-C`: a command in a repository inside
// the checkout would answer for the checkout's own.
fn for_nested_repository(spec: CmdSpec) -> CmdSpec {
    spec.env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_INDEX_FILE")
}

// Git lists a repository inside the checkout, such as a submodule, as one folder, whatever changed in it. Its own
// listing joins the checkout's here, so a file in it is left out, compared and named like any other.
fn read_worktree(
    runner: &mut dyn Runner,
    repo_root: &Path,
    app_root: &Path,
) -> Result<WorktreeState, String> {
    let mut state = WorktreeState::default();
    let mut unread = vec![(String::new(), "--untracked-files=all")];
    while let Some((folder, untracked)) = unread.pop() {
        let repository = match folder.as_str() {
            "" => repo_root.to_path_buf(),
            folder => repo_root.join(folder),
        };
        let repository = repository.to_string_lossy();
        let mut status = CmdSpec::new(
            "git-dirty",
            "git",
            &[
                "-C",
                &repository,
                "status",
                "--porcelain=v1",
                "-z",
                untracked,
            ],
            30,
        );
        if !folder.is_empty() {
            // Git may otherwise rewrite the index in that repository's .git, which can lie in a folder the build reads.
            status = for_nested_repository(status).env("GIT_OPTIONAL_LOCKS", "0");
        }
        let listed = run_git(runner, &status, "status --porcelain=v1 -z", &folder)?;
        let listed =
            porcelain_without_qaren_state(&below_folder(&folder, listed), repo_root, app_root);
        let Some(entries) = parse_porcelain_z(&listed) else {
            state.porcelain.push_str(&listed);
            continue;
        };
        for mut entry in entries {
            let path = entry.path.trim_end_matches('/');
            let staged_only;
            if is_repository(&repo_root.join(path)) {
                let change = repository_change(runner, &repository, &folder, entry)?;
                if let Some(untracked) = change.listing {
                    unread.push((format!("{path}/"), untracked));
                }
                if let Some(staged) = entry.status.strip_suffix('M').filter(|_| !change.moved) {
                    staged_only = format!("{staged} ");
                    if staged_only.trim().is_empty() {
                        continue;
                    }
                    entry.status = &staged_only;
                }
                let commit = head_commit(runner, repo_root, path)?;
                state.commits.insert(entry.path.to_string(), commit);
            }
            state.porcelain.push_str(&serialize_porcelain_z([entry]));
        }
    }
    Ok(state)
}

// The paths of a repository's own listing, as the checkout around it names them.
fn below_folder(folder: &str, porcelain: String) -> String {
    if folder.is_empty() {
        return porcelain;
    }
    let Some(entries) = parse_porcelain_z(&porcelain) else {
        return porcelain;
    };
    let mut below = String::new();
    for entry in entries {
        let path = format!("{folder}{}", entry.path);
        let original_path = entry.original_path.map(|path| format!("{folder}{path}"));
        below.push_str(&serialize_porcelain_z([PorcelainEntry {
            status: entry.status,
            path: &path,
            original_path: original_path.as_deref(),
        }]));
    }
    below
}

// A link to a repository is a file of the checkout.
fn is_repository(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
        && std::fs::symlink_metadata(path.join(".git")).is_ok()
}

struct RepositoryChange {
    // It is at another commit than the one the checkout's index records.
    moved: bool,
    // How to list its own changes, when it has any.
    listing: Option<&'static str>,
}

// Git answers from the submodule's `ignore` setting: what a person told Git to leave out there must stay left out.
fn repository_change(
    runner: &mut dyn Runner,
    parent: &str,
    folder: &str,
    entry: PorcelainEntry<'_>,
) -> Result<RepositoryChange, String> {
    // The index records no commit for these, so Git says nothing of what changed inside.
    if entry.status == "??" || entry.status.ends_with('T') {
        return Ok(RepositoryChange {
            moved: true,
            listing: Some("--untracked-files=all"),
        });
    }
    let path = entry.path.strip_prefix(folder).unwrap_or(entry.path);
    let mut status = CmdSpec::new(
        "git-submodule-state",
        "git",
        &[
            "-C",
            parent,
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
            "--",
            path,
        ],
        30,
    )
    .env("GIT_LITERAL_PATHSPECS", "1")
    .env("GIT_OPTIONAL_LOCKS", "0");
    if !folder.is_empty() {
        status = for_nested_repository(status);
    }
    let listed = run_git(runner, &status, "status --porcelain=v2 -z", folder)?;
    // Header lines may come first: a person's `status.showStash` setting adds one.
    let record = listed.split('\0').find(|line| !line.starts_with('#'));
    // <record type> SP <status> SP S<C: moved><M: tracked changes><U: untracked files> SP ...
    let Some(flags) = record.and_then(|record| record.split(' ').nth(2)) else {
        return Err(format!(
            "git status --porcelain=v2 -z did not answer for {}",
            failure_file_phrase(entry.path, None)
        ));
    };
    Ok(RepositoryChange {
        moved: flags.contains('C'),
        listing: match (flags.contains('M'), flags.contains('U')) {
            (_, true) => Some("--untracked-files=all"),
            (true, false) => Some("--untracked-files=no"),
            (false, false) => None,
        },
    })
}

fn head_commit(runner: &mut dyn Runner, repo_root: &Path, path: &str) -> Result<String, String> {
    let repository = repo_root.join(path);
    let head = runner.run(&for_nested_repository(CmdSpec::new(
        "git-submodule-head",
        "git",
        &[
            "-C",
            &repository.to_string_lossy(),
            "rev-parse",
            "--quiet",
            "--verify",
            "HEAD",
        ],
        20,
    )));
    // Git answers this way, without a message, before the repository's first commit.
    if head.exit_code == Some(1) && head.stderr.is_empty() {
        return Ok("none".to_string());
    }
    if !head.ok() {
        return Err(format!(
            "git rev-parse HEAD failed in {}: {}",
            failure_file_phrase(path, None),
            head.summary()
        ));
    }
    Ok(head.stdout.trim().to_string())
}

pub(crate) fn is_untracked_watchman_cookie(
    status: &str,
    path: &str,
    original_path: Option<&str>,
) -> bool {
    status == "??"
        && original_path.is_none()
        && !path.ends_with('/')
        && Path::new(path)
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with(".watchman-cookie-"))
}

pub fn porcelain_without_qaren_state(
    porcelain_stdout: &str,
    repo_root: &Path,
    app_root: &Path,
) -> String {
    let app_qaren = app_root
        .strip_prefix(repo_root)
        .ok()
        .map(|relative| relative.join(".qaren"));
    let actions = app_qaren.as_ref().map(|qaren| qaren.join("actions"));
    let plans = app_qaren.as_ref().map(|qaren| qaren.join("plans"));
    let playbooks = app_qaren.as_ref().map(|qaren| qaren.join("playbooks"));
    let profile = app_qaren.map(|qaren| qaren.join("QA.md"));
    let Some(entries) = parse_porcelain_z(porcelain_stdout) else {
        return porcelain_stdout.to_string();
    };
    serialize_porcelain_z(entries.into_iter().filter(|entry| {
        !is_untracked_watchman_cookie(entry.status, entry.path, entry.original_path)
            && !entry.paths().all(|path| {
                let path_ref = Path::new(path);
                is_qaren_state_path(path)
                    || is_gradle_output_path(repo_root, path_ref)
                    || actions.as_deref().is_some_and(|actions| {
                        path_ref == actions
                            || path_ref.parent() == Some(actions)
                                && path_ref.extension().is_some_and(|extension| {
                                    extension == "yaml" || extension == "yml"
                                })
                    })
                    || profile.as_deref() == Some(path_ref)
                    || [plans.as_deref(), playbooks.as_deref()]
                        .into_iter()
                        .flatten()
                        .any(|folder| {
                            path_ref.parent() == Some(folder)
                                && path_ref
                                    .extension()
                                    .is_some_and(|extension| extension == "md")
                        })
            })
    }))
}

fn is_qaren_state_path(path: &str) -> bool {
    path == ".qaren" || path.starts_with(".qaren/")
}

// The run's own Android build writes here, between the baseline and the comparison. Only the Gradle script beside the
// folder tells Gradle's output from a source package or a JavaScript build that is also named `build`.
pub(crate) fn is_gradle_output_path(repo_root: &Path, path: &Path) -> bool {
    // Gradle makes folders, so an entry that is itself named `build` is a person's file, link or repository.
    path.ancestors().skip(1).any(|folder| {
        let scripts: &[&str] = match folder.file_name().and_then(|name| name.to_str()) {
            Some("build" | ".cxx") => &["build.gradle", "build.gradle.kts"],
            // These lie at the top of a whole build, such as the Gradle plugin a module brings, and that folder may hold
            // no build script.
            Some(".gradle" | ".kotlin") => &[
                "build.gradle",
                "build.gradle.kts",
                "settings.gradle",
                "settings.gradle.kts",
            ],
            _ => return false,
        };
        folder.parent().is_some_and(|project| {
            scripts
                .iter()
                .any(|script| repo_root.join(project).join(script).is_file())
        })
    })
}

// Only file-level untracked integration outputs belong to the session.
fn is_untracked_integration_entry(entry: PorcelainEntry<'_>, rn_agent_prefix: &str) -> bool {
    entry.status == "??"
        && entry.original_path.is_none()
        && entry
            .path
            .starts_with(&format!("{rn_agent_prefix}/integration/"))
        && !entry.path.ends_with('/')
}

// True when the working package.json differs from HEAD only in the two
// integration-owned script entries. A failed git or file read is an error,
// never a mismatch.
fn package_json_delta_is_integration_only(
    runner: &mut dyn Runner,
    repo_root: &Path,
    rel_path: &str,
) -> Result<bool, String> {
    let head = runner.run(&CmdSpec::new(
        "git-show-package-json",
        "git",
        &[
            "-C",
            &repo_root.to_string_lossy(),
            "show",
            &format!("HEAD:{rel_path}"),
        ],
        20,
    ));
    if !head.ok() {
        return Err(format!(
            "git show HEAD:{rel_path} failed: {}",
            head.summary()
        ));
    }
    let working = read_working_file(repo_root, rel_path)?;
    let (Some(mut working), Ok(mut head_json)) = (
        working.and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok()),
        serde_json::from_str::<serde_json::Value>(&head.stdout),
    ) else {
        return Ok(false);
    };
    let head_has_scripts = head_json.get("scripts").is_some();
    let removed_working_scripts = working
        .get_mut("scripts")
        .and_then(|scripts| scripts.as_object_mut())
        .is_some_and(|scripts| {
            let removed_ios = scripts.remove("ios").is_some();
            let removed_android = scripts.remove("android").is_some();
            (removed_ios || removed_android) && scripts.is_empty()
        });
    if !head_has_scripts && removed_working_scripts {
        if let Some(object) = working.as_object_mut() {
            object.remove("scripts");
        }
    }
    if let Some(scripts) = head_json
        .get_mut("scripts")
        .and_then(|scripts| scripts.as_object_mut())
    {
        scripts.remove("ios");
        scripts.remove("android");
    }
    Ok(working == head_json)
}

// The file's text, or None when its bytes are not UTF-8 (a content mismatch,
// not a read failure).
fn read_working_file(repo_root: &Path, rel_path: &str) -> Result<Option<String>, String> {
    std::fs::read(repo_root.join(rel_path))
        .map(|bytes| String::from_utf8(bytes).ok())
        .map_err(|e| format!("cannot read {rel_path}: {}", e.kind()))
}

const METRO_INTEGRATION_BEGIN: &str = "// qaren session integration: begin";
const METRO_INTEGRATION_END: &str = "// qaren session integration: end";
const METRO_INTEGRATION_BODY: &str =
    "module.exports = require('./.qaren/integration/rn-session-metro.cjs')(module.exports);";

fn metro_integration_transform(head: &str) -> String {
    format!(
        "{}\n\n{METRO_INTEGRATION_BEGIN}\n{METRO_INTEGRATION_BODY}\n{METRO_INTEGRATION_END}\n",
        head.trim_end()
    )
}

// True when the working metro config differs from HEAD only by the session's
// marked integration block.
fn metro_config_delta_is_integration_only(
    runner: &mut dyn Runner,
    repo_root: &Path,
    rel_path: &str,
) -> Result<bool, String> {
    let head = runner.run(&CmdSpec::new(
        "git-show-metro-config",
        "git",
        &[
            "-C",
            &repo_root.to_string_lossy(),
            "show",
            &format!("HEAD:{rel_path}"),
        ],
        20,
    ));
    if !head.ok() {
        return Err(format!(
            "git show HEAD:{rel_path} failed: {}",
            head.summary()
        ));
    }
    let Some(working) = read_working_file(repo_root, rel_path)? else {
        return Ok(false);
    };
    Ok(working == metro_integration_transform(&head.stdout))
}

fn git_object_record<'a>(stdout: &'a str, expected_path: &str) -> Option<&'a str> {
    let record = stdout.strip_suffix('\0')?;
    if record.contains('\0') {
        return None;
    }
    let (metadata, path) = record.split_once('\t')?;
    (path == expected_path).then_some(metadata)
}

fn tracked_file_identity_is_unchanged(
    runner: &mut dyn Runner,
    repo_root: &Path,
    rel_path: &str,
) -> Result<bool, String> {
    let repo = repo_root.to_string_lossy();
    let head = runner.run(&CmdSpec::new(
        "git-ls-tree-integration",
        "git",
        &["-C", &repo, "ls-tree", "-z", "HEAD", "--", rel_path],
        20,
    ));
    let index = runner.run(&CmdSpec::new(
        "git-ls-files-integration",
        "git",
        &["-C", &repo, "ls-files", "--stage", "-z", "--", rel_path],
        20,
    ));
    if !head.ok() {
        return Err(format!("git ls-tree HEAD failed: {}", head.summary()));
    }
    if !index.ok() {
        return Err(format!("git ls-files --stage failed: {}", index.summary()));
    }
    let Some(head_metadata) = git_object_record(&head.stdout, rel_path) else {
        return Ok(false);
    };
    let Some(index_metadata) = git_object_record(&index.stdout, rel_path) else {
        return Ok(false);
    };
    let mut head_fields = head_metadata.split_whitespace();
    let (Some(head_mode), Some("blob"), Some(head_oid), None) = (
        head_fields.next(),
        head_fields.next(),
        head_fields.next(),
        head_fields.next(),
    ) else {
        return Ok(false);
    };
    let mut index_fields = index_metadata.split_whitespace();
    let (Some(index_mode), Some(index_oid), Some("0"), None) = (
        index_fields.next(),
        index_fields.next(),
        index_fields.next(),
        index_fields.next(),
    ) else {
        return Ok(false);
    };
    if !matches!(head_mode, "100644" | "100755")
        || head_mode != index_mode
        || head_oid.is_empty()
        || head_oid != index_oid
    {
        return Ok(false);
    }
    working_file_mode_matches(repo_root, rel_path, head_mode)
}

#[cfg(unix)]
fn working_file_mode_matches(
    repo_root: &Path,
    rel_path: &str,
    git_mode: &str,
) -> Result<bool, String> {
    use std::os::unix::fs::PermissionsExt;

    std::fs::metadata(repo_root.join(rel_path))
        .map(|metadata| (metadata.permissions().mode() & 0o111 != 0) == (git_mode == "100755"))
        .map_err(|e| format!("cannot inspect {rel_path}: {}", e.kind()))
}

#[cfg(not(unix))]
fn working_file_mode_matches(
    _repo_root: &Path,
    _rel_path: &str,
    _git_mode: &str,
) -> Result<bool, String> {
    Ok(false)
}

// Errs when a git or file read the comparison needs fails.
pub fn filter_integration_entries(
    runner: &mut dyn Runner,
    repo_root: &Path,
    project_root: &Path,
    porcelain: &str,
) -> Result<String, String> {
    let Some(entries) = parse_porcelain_z(porcelain) else {
        return Ok(porcelain.to_string());
    };
    let project_rel = project_root
        .strip_prefix(repo_root)
        .map(|rel| rel.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (package_json_rel, metro_config_prefix, rn_agent_prefix) = if project_rel.is_empty() {
        (
            "package.json".to_string(),
            "metro.config.".to_string(),
            ".qaren".to_string(),
        )
    } else {
        (
            format!("{project_rel}/package.json"),
            format!("{project_rel}/metro.config."),
            format!("{project_rel}/.qaren"),
        )
    };
    let mut kept = Vec::new();
    for entry in entries {
        if is_untracked_integration_entry(entry, &rn_agent_prefix) {
            continue;
        }
        let entry_path = entry.original_path.is_none().then_some(entry.path);
        if entry.status == " M"
            && entry_path == Some(package_json_rel.as_str())
            && package_json_delta_is_integration_only(runner, repo_root, &package_json_rel)?
            && tracked_file_identity_is_unchanged(runner, repo_root, &package_json_rel)?
        {
            continue;
        }
        if let Some(path) = entry_path {
            if entry.status == " M"
                && path.starts_with(&metro_config_prefix)
                && !path[metro_config_prefix.len()..].contains('/')
                && metro_config_delta_is_integration_only(runner, repo_root, path)?
                && tracked_file_identity_is_unchanged(runner, repo_root, path)?
            {
                continue;
            }
        }
        kept.push(entry);
    }
    Ok(serialize_porcelain_z(kept))
}

// The project's pnpm-lock.yaml hash, None when it is absent (a deletion is
// compared as drift); any other read failure leaves the candidate unreadable.
pub fn lockfile_sha256(project_root: &Path) -> Result<Option<String>, String> {
    crate::package_manager::lockfile_sha256(project_root, crate::package_manager::Manager::Pnpm)
}

// Why a recorded candidate did not verify. Drifted is a proven change to a
// readable candidate; Unreadable means the candidate could not be read at all,
// so nothing is known to have changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CandidateCheck {
    Drifted(String),
    Unreadable(String),
}

impl CandidateCheck {
    pub fn detail(&self) -> &str {
        match self {
            CandidateCheck::Drifted(detail) | CandidateCheck::Unreadable(detail) => detail,
        }
    }

    pub fn classification(&self) -> VerificationClass {
        match self {
            CandidateCheck::Drifted(_) => VerificationClass::Drifted,
            CandidateCheck::Unreadable(_) => VerificationClass::Unreadable,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerificationClass {
    Drifted,
    Unreadable,
}

// Re-verifies the live worktree against a recorded candidate identity (sha,
// cleanliness, worktree fingerprint, lockfile). Returns the typed outcome so
// callers wrap it in their own phase/next-action failure. Handoff-mode
// callers pass `tolerate_integration: true` so the session's declared
// integration surface is not read as drift; their baseline was recorded
// through the same filter.
pub fn verify_unchanged_with(
    runner: &mut dyn Runner,
    recorded: &Candidate,
    tolerate_integration: bool,
) -> Result<(), CandidateCheck> {
    verify_unchanged_inner(runner, recorded, tolerate_integration)
}

pub fn verify_unchanged(
    runner: &mut dyn Runner,
    recorded: &Candidate,
) -> Result<(), CandidateCheck> {
    verify_unchanged_inner(runner, recorded, false)
}

fn verify_unchanged_inner(
    runner: &mut dyn Runner,
    recorded: &Candidate,
    tolerate_integration: bool,
) -> Result<(), CandidateCheck> {
    use CandidateCheck::{Drifted, Unreadable};
    if !recorded.repo_root.is_dir() {
        return Err(Unreadable(
            "the candidate repository root is missing or not a directory".to_string(),
        ));
    }
    if !recorded.project_root.is_dir() {
        return Err(Unreadable(
            "the candidate project root is missing or not a directory".to_string(),
        ));
    }
    let repo_root = recorded.repo_root.to_string_lossy().into_owned();
    let head = runner.run(&CmdSpec::new(
        "git-head",
        "git",
        &["-C", &repo_root, "rev-parse", "HEAD"],
        20,
    ));
    if !head.ok() {
        return Err(Unreadable(format!(
            "git rev-parse HEAD failed: {}",
            head.summary()
        )));
    }
    let sha_now = head.stdout.trim();
    if sha_now != recorded.git_sha {
        return Err(Drifted(format!(
            "checkout HEAD moved: recorded {}, now {sha_now}",
            recorded.git_sha
        )));
    }
    let state = read_worktree(
        runner,
        &recorded.repo_root,
        recorded.app_root.as_ref().unwrap_or(&recorded.project_root),
    )
    .map_err(Unreadable)?;
    let project_state = if tolerate_integration {
        filter_integration_entries(
            runner,
            &recorded.repo_root,
            &recorded.project_root,
            &state.porcelain,
        )
        .map_err(Unreadable)?
    } else {
        state.porcelain
    };
    let dirty_now = !project_state.trim().is_empty();
    if dirty_now != recorded.git_dirty {
        // One side is clean, so every file the other side lists is a change.
        let changed = match &recorded.worktree_fingerprint {
            _ if dirty_now => parse_porcelain_z(&project_state)
                .unwrap_or_default()
                .into_iter()
                .flat_map(PorcelainEntry::paths)
                .collect(),
            Some(before) => before.files.keys().map(String::as_str).collect(),
            None => Vec::new(),
        };
        let changed = changed_files_phrase(&recorded.repo_root, changed)
            .map(|files| format!("{files}; "))
            .unwrap_or_default();
        return Err(Drifted(format!(
            "worktree cleanliness changed: {changed}recorded dirty={}, now dirty={dirty_now}",
            recorded.git_dirty
        )));
    }
    let now = worktree_fingerprint(&recorded.repo_root, &project_state, &state.commits)
        .map_err(Drifted)?;
    if let Some(before) = &recorded.worktree_fingerprint {
        if before != &now {
            let digests = format!("recorded fingerprint {}, now {}", before.digest, now.digest);
            // A dirty candidate without files was read back from a run record.
            let changed = if before.files.is_empty() {
                Vec::new()
            } else {
                before.changed_files(&now)
            };
            return Err(Drifted(
                match changed_files_phrase(&recorded.repo_root, changed) {
                    Some(files) => format!("worktree contents changed: {files}; {digests}"),
                    None => format!(
                        "worktree contents changed: {digests}; the run record does not hold which file changed"
                    ),
                },
            ));
        }
    }
    let manager = recorded.manager();
    let lockfile_now = crate::package_manager::lockfile_sha256(&recorded.project_root, manager)
        .map_err(Unreadable)?;
    if lockfile_now != recorded.lockfile_sha256 {
        return Err(Drifted(format!("{} changed", manager.lockfile())));
    }
    Ok(())
}

pub fn resolve(
    runner: &mut dyn Runner,
    scenario: &Scenario,
    scenario_dir: &Path,
) -> Result<Candidate, Failure> {
    resolve_for_app(runner, scenario, scenario_dir, None)
}

// `app_root` is the selected app's folder when its config lies below the project root. Only the blocks, plans, playbooks
// and QA profile in its `.qaren` are left out, of this reading and of every later comparison alike; its source counts.
pub fn resolve_for_app(
    runner: &mut dyn Runner,
    scenario: &Scenario,
    scenario_dir: &Path,
    app_root: Option<&Path>,
) -> Result<Candidate, Failure> {
    let options = Resolve {
        app_root,
        ..Resolve::default()
    };
    resolve_with(runner, scenario, scenario_dir, options).map(|resolved| resolved.candidate)
}

// How `resolve_with` reads the app beyond its Git provenance.
#[derive(Debug, Default, Clone, Copy)]
pub struct Resolve<'a> {
    // As in `resolve_for_app`.
    pub app_root: Option<&'a Path>,
    // The app config's `packageManager` key; without it the app's lockfile and package.json decide.
    pub declared: Option<crate::package_manager::Manager>,
    // The pull request under test: the worktree must be exactly its head before any package file is read.
    pub pull_request: Option<crate::worktree::PullRequest<'a>>,
    // Installed-app mode installs and builds nothing, so it reads no registry or install settings.
    pub provenance_only: bool,
}

// The files that decide the manager and what it installs. A clean status does not see ignored files, and a sparse
// checkout can leave a committed file out, so in every pull request's worktree each one on disk must be a regular
// file the head commits with the same bytes (the pinned commit is the evidence: its blobs cannot change), and each
// the head commits must be on disk as one; anything else refuses before any of them is read.
const HEAD_MANAGER_INPUTS: [&str; 5] = [
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
];

pub(crate) fn check_head_manager_inputs(
    runner: &mut dyn Runner,
    repo_root: &Path,
    project_root: &Path,
    pinned: &str,
) -> Result<(), Failure> {
    let refuse = |detail: String| {
        Failure::new(
            "pr",
            FailureCode::CandidateUnavailable,
            detail,
            "re-run qaren pr; the worktree must hold exactly the files the pull request head commits",
        )
    };
    let mut on_disk = Vec::new();
    for name in HEAD_MANAGER_INPUTS {
        match std::fs::symlink_metadata(project_root.join(name)) {
            Ok(meta) => on_disk.push((name, meta.file_type().is_file())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(refuse(format!(
                    "cannot inspect {} in the pull request worktree ({})",
                    name,
                    error.kind()
                )))
            }
        }
    }
    let rel = project_root.strip_prefix(repo_root).unwrap_or(Path::new(""));
    let paths: Vec<String> = HEAD_MANAGER_INPUTS
        .iter()
        .map(|name| rel.join(name).to_string_lossy().into_owned())
        .collect();
    let mut args = vec![
        "-C".to_string(),
        repo_root.to_string_lossy().into_owned(),
        "ls-tree".into(),
        "-z".into(),
        "--full-tree".into(),
        pinned.to_string(),
        "--".into(),
    ];
    args.extend(paths.iter().cloned());
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // The paths are the app's literal file names, never patterns.
    let listed = runner.run(&CmdSpec::new("git-head-inputs", "git", &arg_refs, 30).env("GIT_LITERAL_PATHSPECS", "1"));
    if !listed.ok() {
        return Err(refuse(format!(
            "cannot list the pull request head's package files: {}",
            listed.summary()
        )));
    }
    let mut committed = Vec::new();
    for entry in listed.stdout.split('\0').filter(|e| !e.is_empty()) {
        // <mode> SP <type> SP <object> TAB <path>
        let Some((meta, path)) = entry.split_once('\t') else {
            return Err(refuse(format!("unreadable git ls-tree entry {entry:?}")));
        };
        let regular = meta.starts_with("100644 blob ") || meta.starts_with("100755 blob ");
        let object = meta.rsplit(' ').next().unwrap_or_default().to_string();
        committed.push((path.to_string(), regular, object));
    }
    let mut compare = Vec::new();
    for (name, path) in HEAD_MANAGER_INPUTS.iter().zip(&paths) {
        let disk = on_disk.iter().find(|(n, _)| n == name).map(|(_, file)| *file);
        let head = committed.iter().find(|(p, _, _)| p == path);
        match (disk, head.map(|(_, regular, _)| *regular)) {
            (None, None) => {}
            (Some(true), Some(true)) => compare.push((*name, path.clone(), head.unwrap().2.clone())),
            (Some(_), None) => {
                return Err(refuse(format!(
                    "{name} is in the pull request worktree but the head does not commit it"
                )))
            }
            (None, Some(_)) => {
                return Err(refuse(format!(
                    "the pull request head commits {name} but the worktree does not hold it"
                )))
            }
            _ => {
                return Err(refuse(format!(
                    "{name} is not a regular file in both the pull request head and its worktree"
                )))
            }
        }
    }
    if compare.is_empty() {
        return Ok(());
    }
    // Git's object ids of the worktree bytes exactly as they are: no clean filter or line-ending conversion, which
    // could make other bytes hash to the committed blob.
    let mut args = vec![
        "-C".to_string(),
        repo_root.to_string_lossy().into_owned(),
        "hash-object".into(),
        "--no-filters".into(),
        "--".into(),
    ];
    args.extend(compare.iter().map(|(_, path, _)| path.clone()));
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let hashed = runner.run(&CmdSpec::new("git-head-input-ids", "git", &arg_refs, 30));
    let ids: Vec<&str> = hashed.stdout.lines().collect();
    if !hashed.ok() || ids.len() != compare.len() {
        return Err(refuse(format!(
            "cannot read the pull request worktree's package files: {}",
            hashed.summary()
        )));
    }
    for ((name, _, committed), id) in compare.iter().zip(ids) {
        if id.trim() != committed {
            return Err(refuse(format!(
                "{name} in the pull request worktree differs from the file its head commits"
            )));
        }
    }
    Ok(())
}

#[derive(Debug)]
pub struct Resolved {
    pub candidate: Candidate,
    // The listed registry variables its install, that install's settings read and its Expo prebuild may receive.
    pub granted: Vec<String>,
    // Why they receive none: for an npm app only when its config lists some.
    pub withheld: Option<crate::worktree::Outside>,
}

pub fn resolve_with(
    runner: &mut dyn Runner,
    scenario: &Scenario,
    scenario_dir: &Path,
    options: Resolve,
) -> Result<Resolved, Failure> {
    let Resolve {
        app_root,
        declared,
        pull_request,
        provenance_only,
    } = options;
    let listed = &scenario.deps.registry_auth_env;
    if let Some(app_root) = app_root {
        crate::package_manager::restrict_early(runner, app_root, declared, listed);
    }
    let repo_root = match &scenario.candidate.worktree {
        Some(worktree) => resolve_explicit_worktree(runner, worktree)?,
        None => {
            let toplevel = runner.run(&CmdSpec::new(
                "git-toplevel",
                "git",
                &[
                    "-C",
                    &scenario_dir.to_string_lossy(),
                    "rev-parse",
                    "--show-toplevel",
                ],
                20,
            ));
            if !toplevel.ok() {
                return Err(Failure::new(
                    "validate",
                    FailureCode::CandidateGitUnavailable,
                    format!(
                        "git toplevel of {} failed: {}",
                        scenario_dir.display(),
                        toplevel.summary()
                    ),
                    "run qaren with the scenario inside the qaren-workspace checkout",
                ));
            }
            PathBuf::from(toplevel.stdout.trim())
        }
    };
    let project_root = if scenario.candidate.project_root == "." {
        repo_root.clone()
    } else {
        repo_root.join(&scenario.candidate.project_root)
    };
    let contained = repo_root
        .canonicalize()
        .and_then(|repo| {
            project_root
                .canonicalize()
                .map(|proj| proj.starts_with(&repo))
        })
        .unwrap_or(false);
    if !contained {
        return Err(Failure::new(
            "validate",
            FailureCode::CandidatePathInvalid,
            format!(
                "{} does not resolve inside {}",
                project_root.display(),
                repo_root.display()
            ),
            "fix candidate.project_root in the scenario",
        ));
    }
    if !project_root.join("package.json").is_file() {
        return Err(Failure::new(
            "validate",
            FailureCode::CandidatePathInvalid,
            format!("{} has no package.json", project_root.display()),
            "fix candidate.project_root in the scenario",
        ));
    }
    let head = runner.run(&CmdSpec::new(
        "git-head",
        "git",
        &["-C", &repo_root.to_string_lossy(), "rev-parse", "HEAD"],
        20,
    ));
    if !head.ok() {
        return Err(Failure::new(
            "validate",
            FailureCode::CandidateGitUnavailable,
            format!("git rev-parse HEAD failed: {}", head.summary()),
            "ensure the checkout has a resolvable HEAD",
        ));
    }
    let git_sha = head.stdout.trim().to_string();
    if scenario.candidate.revision != "HEAD" && scenario.candidate.revision != git_sha {
        return Err(Failure::new(
            "validate",
            FailureCode::CandidateRevisionMismatch,
            format!(
                "scenario pins revision {} but checkout HEAD is {git_sha}",
                scenario.candidate.revision
            ),
            "check out the pinned revision or update the scenario",
        ));
    }
    let git_unavailable = |detail: String| {
        Failure::new(
            "validate",
            FailureCode::CandidateGitUnavailable,
            detail,
            "ensure git can inspect the checkout",
        )
    };
    let state = read_worktree(runner, &repo_root, app_root.unwrap_or(&project_root))
        .map_err(git_unavailable)?;
    // A pull request's checkout is compared with its pinned head before its package files are read. A clean status at
    // that head proves its tracked files; it cannot see an ignored or sparse-checkout-omitted manager input, which
    // `check_head_manager_inputs` proves before this runs.
    if let Some(pinned) = pull_request.map(|pr| pr.info.head_ref_oid.as_str()) {
        let dirty = !state.porcelain.trim().is_empty();
        if git_sha != pinned || dirty {
            return Err(Failure::new(
                "pr",
                FailureCode::PrWorktreeFailed,
                format!(
                    "the worktree is at {git_sha} (dirty={dirty}), not the clean pull request head {pinned}"
                ),
                "re-run qaren pr; the worktree must hold exactly the pull request head",
            ));
        }
    }
    let manager = crate::package_manager::select(&project_root, &repo_root, declared)?;
    let pnpm = manager == crate::package_manager::Manager::Pnpm;
    crate::package_manager::check_listed_names(manager, listed)?;
    // The .npmrc of a pull request picks the server the install sends a token to, and its package scripts can read one, so
    // a pull request from outside the repository, which anyone can open, receives none. A pnpm install is given some
    // variables without a list, so origin is always asked there; for npm only when its install could need one.
    let outside = match pull_request {
        Some(pr)
            if pnpm
                || (pr.info.is_cross_repository
                    || !provenance_only
                        && (!listed.is_empty()
                            || !crate::package_manager::registry_auth_names(&project_root)?.is_empty())) =>
        {
            crate::worktree::outside_origin(runner, &pr)
        }
        _ => None,
    };
    // A scrub that knows a secret only by how its name looks would pass a listed NPM_AUTH into the app's own code.
    let policy = crate::package_manager::child_policy(runner, &project_root, manager, listed, outside.is_some());
    runner.restrict_children(&policy);
    // Installed-app provenance reads no registry or install settings: nothing installs.
    if !provenance_only {
        if let Some(outside) = &outside {
            if pnpm {
                crate::package_manager::check_withheld_pnpm_settings(runner, &project_root, &policy, outside)?;
            } else {
                crate::package_manager::check_withheld_registry_auth(&project_root, outside)?;
            }
        } else {
            crate::package_manager::check_registry_auth(
                runner,
                &project_root,
                manager,
                listed,
            )?;
        }
        crate::package_manager::admit_install(runner, &project_root, manager)?;
    }
    let lockfile = project_root.join(manager.lockfile());
    let lockfile_sha256 = match crate::package_manager::read_file(&lockfile) {
        Ok(bytes) => Some(sha256_hex(&bytes)),
        Err(e) => {
            return Err(Failure::new(
                "validate",
                FailureCode::CandidatePathInvalid,
                format!("cannot read {} for provenance: {e}", lockfile.display()),
                format!(
                    "the candidate must carry a {}; commit one or fix project_root",
                    manager.lockfile()
                ),
            ))
        }
    };
    let app_root = app_root
        .filter(|root| *root != project_root)
        .map(Path::to_path_buf);
    // Handoff-mode baselines are normalized through the integration filter so
    // the same comparison holds before and after the session applies (or has
    // left applied) its declared integration surface.
    let project_state = if scenario.build.owner == crate::scenario::BuildOwner::Qaren {
        filter_integration_entries(runner, &repo_root, &project_root, &state.porcelain)
            .map_err(git_unavailable)?
    } else {
        state.porcelain
    };
    if let Some(files) = unread_files(&repo_root, &project_state) {
        eprintln!("▸ very large changed or untracked files in this checkout: {files}. QaReN looks for changes in them by size and modification time, but a run without --installed-app still reads native inputs, such as files under the app's assets/, in full: that is slow at this size. A change to one during such a run can fail it. To avoid both, {UNREAD_ADVICE}");
    }
    let fingerprint =
        worktree_fingerprint(&repo_root, &project_state, &state.commits).map_err(|detail| {
            Failure::new(
                "validate",
                FailureCode::CandidatePathInvalid,
                detail,
                "restore readable candidate files and retry",
            )
        })?;
    let candidate = Candidate {
        repo_root,
        project_root,
        app_root,
        app_id: scenario.candidate.app_id.clone(),
        git_sha,
        git_dirty: !project_state.trim().is_empty(),
        lockfile_sha256,
        worktree_fingerprint: Some(fingerprint),
        package_manager: manager.recorded(),
    };
    Ok(Resolved {
        candidate,
        granted: if outside.is_some() { Vec::new() } else { listed.clone() },
        withheld: outside.filter(|_| pnpm || !listed.is_empty()),
    })
}

#[cfg(test)]
mod tests {
    fn porcelain_without_qaren_state(porcelain: &str) -> String {
        super::porcelain_without_qaren_state(
            porcelain,
            std::path::Path::new("repo"),
            std::path::Path::new("repo"),
        )
    }

    #[test]
    fn app_actions_are_outputs_but_cross_boundary_renames_are_changes() {
        for (porcelain, expected) in [
            ("?? test-app/.qaren/actions\0", ""),
            (
                "R  test-app/.qaren/actions\0test-app/App.tsx\0",
                "R  test-app/.qaren/actions\0test-app/App.tsx\0",
            ),
            ("?? test-app/.qaren/actions/tasks.yaml\0", ""),
            (" M test-app/.qaren/actions/tasks.yml\0", ""),
            (" D test-app/.qaren/actions/tasks.yaml\0", ""),
            (
                "R  test-app/.qaren/actions/new.yml\0test-app/.qaren/actions/old.yaml\0",
                "",
            ),
            (
                "R  test-app/.qaren/actions/tasks.yaml\0test-app/App.tsx\0",
                "R  test-app/.qaren/actions/tasks.yaml\0test-app/App.tsx\0",
            ),
            (
                "R  test-app/App.tsx\0test-app/.qaren/actions/tasks.yaml\0",
                "R  test-app/App.tsx\0test-app/.qaren/actions/tasks.yaml\0",
            ),
            (
                " M other-app/.qaren/actions/tasks.yaml\0",
                " M other-app/.qaren/actions/tasks.yaml\0",
            ),
            (
                " M test-app/.qaren/config.yaml\0",
                " M test-app/.qaren/config.yaml\0",
            ),
            (
                " M test-app/.qaren/actions/source.ts\0",
                " M test-app/.qaren/actions/source.ts\0",
            ),
        ] {
            assert_eq!(
                super::porcelain_without_qaren_state(
                    porcelain,
                    std::path::Path::new("repo"),
                    std::path::Path::new("repo/test-app"),
                ),
                expected,
            );
        }
    }

    #[test]
    fn saved_plans_of_a_nested_app_are_outputs() {
        for (porcelain, expected) in [
            ("?? test-app/.qaren/plans/add-a-task.md\0", ""),
            (" M test-app/.qaren/plans/add-a-task.md\0", ""),
            (
                "?? test-app/.qaren/plans/notes.txt\0",
                "?? test-app/.qaren/plans/notes.txt\0",
            ),
            (
                "?? other-app/.qaren/plans/x.md\0",
                "?? other-app/.qaren/plans/x.md\0",
            ),
        ] {
            assert_eq!(
                super::porcelain_without_qaren_state(
                    porcelain,
                    std::path::Path::new("repo"),
                    std::path::Path::new("repo/test-app"),
                ),
                expected,
            );
        }
    }

    #[test]
    fn project_profile_of_a_nested_app_is_state() {
        for (porcelain, expected) in [
            ("?? test-app/.qaren/QA.md\0", ""),
            (" M test-app/.qaren/QA.md\0", ""),
            (" D test-app/.qaren/QA.md\0", ""),
            ("?? test-app/.qaren/playbooks/login.md\0", ""),
            (" M test-app/.qaren/playbooks/login.md\0", ""),
            (
                "R  test-app/.qaren/playbooks/sign-in.md\0test-app/.qaren/playbooks/login.md\0",
                "",
            ),
            ("?? test-app/.qaren/qa.md\0", "?? test-app/.qaren/qa.md\0"),
            (
                "?? test-app/.qaren/playbooks/notes.txt\0",
                "?? test-app/.qaren/playbooks/notes.txt\0",
            ),
            (
                "?? test-app/.qaren/playbooks/deeper/x.md\0",
                "?? test-app/.qaren/playbooks/deeper/x.md\0",
            ),
            ("?? other-app/.qaren/QA.md\0", "?? other-app/.qaren/QA.md\0"),
            (
                "R  test-app/.qaren/QA.md\0test-app/README.md\0",
                "R  test-app/.qaren/QA.md\0test-app/README.md\0",
            ),
        ] {
            assert_eq!(
                super::porcelain_without_qaren_state(
                    porcelain,
                    std::path::Path::new("repo"),
                    std::path::Path::new("repo/test-app"),
                ),
                expected,
                "{porcelain:?}",
            );
        }
    }

    #[test]
    fn drops_the_untracked_qaren_dir_entry() {
        assert_eq!(porcelain_without_qaren_state("?? .qaren/\0"), "");
    }

    #[test]
    fn drops_entries_for_files_under_qaren() {
        assert_eq!(
            porcelain_without_qaren_state(
                "?? .qaren/runs/run-1/run.json\0 M .qaren/native-cache/state.json\0"
            ),
            ""
        );
    }

    #[test]
    fn drops_only_untracked_watchman_cookie_files() {
        for porcelain in [
            "?? .watchman-cookie-host-123-4\0",
            "?? apps/mobile/.watchman-cookie-host-123-4\0",
        ] {
            assert_eq!(porcelain_without_qaren_state(porcelain), "");
        }
        for porcelain in [
            " M .watchman-cookie-host-123-4\0",
            "A  .watchman-cookie-x\0",
            "?? .watchman-cookies.txt\0",
            "?? .watchman-cookie\0",
            "?? .watchman-cookie-x/\0",
            "?? .watchman-cookie-x/source.ts\0",
            "R  .watchman-cookie-a\0old.txt\0",
            "C  new.txt\0.watchman-cookie-b\0",
            "?? .watchman-cookie-host-123-4",
        ] {
            assert_eq!(porcelain_without_qaren_state(porcelain), porcelain);
        }
    }

    #[test]
    fn keeps_entries_outside_qaren() {
        let porcelain = " M test-app/App.tsx\0?? stray.txt\0";
        assert_eq!(porcelain_without_qaren_state(porcelain), porcelain);
    }

    #[test]
    fn keeps_paths_that_merely_share_the_qaren_prefix() {
        let porcelain = "?? .qaren-notes.txt\0";
        assert_eq!(porcelain_without_qaren_state(porcelain), porcelain);
    }

    #[test]
    fn keeps_renames_that_cross_the_qaren_boundary() {
        let porcelain = "R  .qaren/App.tsx\0src/App.tsx\0";
        assert_eq!(porcelain_without_qaren_state(porcelain), porcelain);
    }

    #[test]
    fn drops_renames_fully_inside_qaren() {
        assert_eq!(
            porcelain_without_qaren_state("R  .qaren/b.json\0.qaren/a.json\0"),
            ""
        );
    }

    #[test]
    fn drops_paths_with_special_characters_under_qaren() {
        assert_eq!(porcelain_without_qaren_state("?? .qaren/wei\nrd\0"), "");
    }

    #[test]
    fn preserves_surviving_entries_byte_for_byte() {
        let porcelain = "?? .qaren/\0 M test-app/App.tsx\0?? .qaren/runs/x\0";
        assert_eq!(
            porcelain_without_qaren_state(porcelain),
            " M test-app/App.tsx\0"
        );
    }
}
