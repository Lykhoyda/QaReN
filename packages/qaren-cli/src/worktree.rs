use crate::commands::cleanup::Outcome;
use crate::exec::{CmdOutput, CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::github::PrInfo;
use crate::request_fixtures::{self, Invalid};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

// About six seconds in all. Each try of a fetch goes to origin again, so the pauses grow.
const CHANGING_WORKTREE_PAUSES_MS: [u64; 7] = [50, 100, 200, 400, 800, 1600, 3200];

pub fn pr_worktree_path(run_dir: &Path) -> PathBuf {
    run_dir.join("wt")
}

pub(crate) fn git(
    runner: &mut dyn Runner,
    label: &str,
    cwd: &Path,
    args: &[&str],
    timeout: u64,
) -> CmdOutput {
    runner.run(&CmdSpec::new(label, "git", args, timeout).cwd(cwd))
}

// A Git folder that is the asked folder or above it is not a checkout's, unless a .git entry leads to it. Git does
// not always refuse such a folder itself.
pub(crate) fn within_git_folder(asked: &Path, git_dir: &Path) -> bool {
    asked.canonicalize().is_ok_and(|asked| {
        asked.starts_with(git_dir)
            && !asked
                .ancestors()
                .take_while(|dir| dir.starts_with(git_dir))
                .any(|dir| dir.join(".git").symlink_metadata().is_ok())
    })
}

// A Git command that looks at every worktree, tried again while another command is at work on one. `adding` is the
// folder of a new worktree. Git deletes it when the add itself fails, so when it is there only a post-checkout hook
// failed, whose own Git commands can meet the same errors, and a second add would hide the hook's words behind
// "already exists".
pub(crate) fn git_on_worktrees(
    runner: &mut dyn Runner,
    label: &str,
    cwd: &Path,
    args: &[&str],
    timeout: u64,
    adding: Option<&Path>,
) -> Result<(), GitFailed> {
    // met_changing_worktree reads Git's English words. LC_ALL=C gives them too, but also takes UTF-8 away from hooks.
    let spec = CmdSpec::new(label, "git", args, timeout).cwd(cwd).env("LANGUAGE", "en");
    let mut pauses = CHANGING_WORKTREE_PAUSES_MS.into_iter();
    loop {
        let output = runner.run(&spec);
        if output.ok() {
            return Ok(());
        }
        let changing = met_changing_worktree(&output)
            && adding.is_none_or(|folder| matches!(presence(folder), Presence::Absent));
        let Some(pause) = pauses.next().filter(|_| changing) else {
            return Err(GitFailed { output, changing });
        };
        runner.sleep(Duration::from_millis(pause));
    }
}

// `changing`: another command was still at work at the last of all tries.
pub(crate) struct GitFailed {
    output: CmdOutput,
    changing: bool,
}

// A fetch and a worktree add, remove or prune look at every entry of .git/worktrees with no lock, and die, leaving every
// worktree as it was, when another command is at work there: `git worktree add` creates an entry's commondir empty and
// then fills it, and `git worktree remove` can delete an entry between two looks at it, and .git/worktrees itself with
// the last one, even while an add is about to make its own. The other command can be another run's or the person's own,
// so a lock of QaReN's cannot prevent this. Any other missing file counts only in Git's own "fatal:" line, since a
// checkout filter prints its own errors.
fn met_changing_worktree(output: &CmdOutput) -> bool {
    let in_entries = |line: &str| {
        let path = line.rsplit_once(".git/").map_or(line, |(_, inside)| inside);
        path.split(['/', '\'']).any(|part| part == "worktrees")
    };
    let changing = |line: &str| {
        in_entries(line)
            && !line.contains("Permission denied")
            && (line.contains("/commondir")
                || line.contains("Invalid path")
                || line.starts_with("fatal: ") && line.contains("No such file or directory"))
    };
    !output.ok() && !output.timed_out && output.stderr.lines().any(changing)
}

impl GitFailed {
    // In a refusal's words, with how often it ran.
    pub(crate) fn error(&self, what: &str) -> String {
        let tries = if self.changing {
            let pauses = CHANGING_WORKTREE_PAUSES_MS;
            format!(" {} times, with pauses of {} seconds in all", pauses.len() + 1, pauses.iter().sum::<u64>() / 1000)
        } else {
            String::new()
        };
        format!("{what} failed{tries}: {}", self.output.summary())
    }
}

fn failed(detail: String) -> Failure {
    Failure::new(
        "pr",
        FailureCode::PrWorktreeFailed,
        detail,
        "check that origin is the pull request's repository and that git can fetch it, then re-run",
    )
}

fn git_failed(what: &str, git: &GitFailed) -> Failure {
    let detail = git.error(what);
    if !git.changing {
        return failed(detail);
    }
    Failure::new(
        "pr",
        FailureCode::PrWorktreeFailed,
        detail,
        "wait until no other git command runs in this repository, then re-run; if the error names the same folder below .git/worktrees again, a git worktree command was stopped part way: move that folder out of .git/worktrees and re-run",
    )
}

pub fn add(
    runner: &mut dyn Runner,
    repo_root: &Path,
    pr: &PrInfo,
    wt: &Path,
) -> Result<(), Failure> {
    fetch_head(runner, repo_root, pr)?;
    add_prepared(runner, repo_root, pr, wt)
}

pub fn fetch_head(runner: &mut dyn Runner, repo_root: &Path, pr: &PrInfo) -> Result<(), Failure> {
    let mut random = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut random))
        .map_err(|_| failed("cannot name the private fetch ref".into()))?;
    let suffix: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let run_ref = format!("refs/qaren/pr/{suffix}");
    let refspec = format!("pull/{}/head:{run_ref}", pr.number);
    git_on_worktrees(
        runner,
        "git-fetch-pr",
        repo_root,
        &["fetch", "origin", &refspec, "--no-write-fetch-head"],
        300,
        None,
    )
    .map_err(|git| git_failed(&format!("git fetch origin {refspec}"), &git))?;
    let fetched = git(
        runner,
        "git-fetch-head",
        repo_root,
        &["rev-parse", &run_ref],
        20,
    );
    git(
        &mut crate::exec::CleanupRunner(runner),
        "git-fetch-ref-remove",
        repo_root,
        &["update-ref", "-d", &run_ref],
        20,
    );
    crate::cancel::ensure_running(runner, "pr")?;
    if !fetched.ok() || fetched.stdout.trim() != pr.head_ref_oid {
        return Err(failed(format!(
            "origin's {refspec} is {}, not the head gh reported ({}); the pull request moved or origin is another repository",
            fetched.stdout.trim(),
            pr.head_ref_oid
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy)]
pub struct PullRequest<'a> {
    // The caller's checkout it was fetched in.
    pub checkout: &'a Path,
    // The number, branch or address the person gave.
    pub target: &'a str,
    pub info: &'a PrInfo,
}

// Why a pull request counts as from outside the repository origin names, and the person's next step.
#[derive(Debug, Clone, PartialEq)]
pub struct Outside {
    pub why: String,
    pub next: String,
}

const FORK_STEPS: &str = "review the pull request's changes, push its commit to a branch of origin's repository, open a pull request from that branch, then run qaren pr on the new pull request";

// None only for a pull request of the repository origin names. gh asks the server in the address the person gave, and
// that server's answer can claim any repository and any commit, so its host must be origin's before the answer counts.
// An SSH host alias is a name only the person's own computer knows: a full address never matches it, a number does.
pub fn outside_origin(runner: &mut dyn Runner, pr: &PullRequest) -> Option<Outside> {
    if pr.info.is_cross_repository {
        return Some(Outside {
            why: "this pull request comes from a fork".into(),
            next: FORK_STEPS.into(),
        });
    }
    // These words reach the person's terminal, so only the characters of a plain address do.
    let plain = |text: &&str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._/:".contains(&b));
    let origin = git(runner, "git-origin-url", pr.checkout, &["remote", "get-url", "origin"], 20);
    let origin = origin.ok().then(|| crate::publish::remote_repo(origin.stdout.trim())).flatten();
    let Some((origin_host, origin_name)) = origin.as_deref().and_then(|repo| repo.split_once('/')) else {
        return Some(Outside {
            why: "QaReN cannot read an owner and a repository in origin's address".into(),
            next: format!("if this pull request is your own repository's, set origin to that repository's address, such as git@github.com:owner/app.git, and run the same command again; otherwise {FORK_STEPS}"),
        });
    };
    // gh reads a server only from an address, which holds a colon; a number holds none.
    if pr.target.contains(':') {
        let host = pr.target.split_once("://").and_then(|(_, rest)| rest.split(['/', '?', '#']).next());
        if !host.is_some_and(|host| host.eq_ignore_ascii_case(origin_host)) {
            return Some(Outside {
                why: match host.filter(plain) {
                    Some(host) => format!("the address you gave is on {host}, and origin is on {origin_host}"),
                    None => "QaReN cannot read a server in the address you gave".into(),
                },
                next: format!("if this pull request is your own repository's, run qaren pr {} instead, which asks for this checkout's own repository; otherwise {FORK_STEPS}", pr.info.number),
            });
        }
    }
    let repo = pr.info.repo().map(|repo| repo.to_ascii_lowercase());
    let repo = repo.as_deref();
    if repo.and_then(|repo| repo.split_once('/')).is_some_and(|(_, name)| name == origin_name) {
        return None;
    }
    let repo = repo.filter(plain).unwrap_or("another repository");
    Some(Outside {
        why: format!("this pull request belongs to {repo}, and origin names {origin_host}/{origin_name}"),
        next: format!("if {repo} is your own repository, for example after a rename, set origin to its address and run the same command again; otherwise {FORK_STEPS}"),
    })
}

pub fn add_prepared(
    runner: &mut dyn Runner,
    repo_root: &Path,
    pr: &PrInfo,
    wt: &Path,
) -> Result<(), Failure> {
    let wt_arg = wt
        .to_str()
        .ok_or_else(|| failed("worktree path is not UTF-8".into()))?;
    add_detached(runner, repo_root, wt_arg, &pr.head_ref_oid)
        .map_err(|git| git_failed("git worktree add", &git))
}

pub(crate) fn add_detached(
    runner: &mut dyn Runner,
    repo_root: &Path,
    wt: &str,
    commit: &str,
) -> Result<(), GitFailed> {
    let args = ["worktree", "add", "--detach", wt, commit];
    git_on_worktrees(runner, "git-worktree-add", repo_root, &args, 120, Some(Path::new(wt)))
}

enum Presence {
    Present,
    Absent,
    Unknown(String),
}

fn presence(path: &Path) -> Presence {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Presence::Present,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Presence::Absent,
        Err(e) => Presence::Unknown(format!("cannot inspect {}: {e}", path.display())),
    }
}

pub fn remove(runner: &mut dyn Runner, repo_root: &Path, wt: &Path) -> Outcome {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let Some(wt_arg) = wt.to_str() else {
        return Outcome::Unresolved(format!("{} is not a UTF-8 path", wt.display()));
    };
    let bytes;
    match presence(wt) {
        Presence::Unknown(why) => return Outcome::Unresolved(why),
        Presence::Present => {
            bytes = crate::commands::cleanup::reclaimed_bytes(runner, wt);
            let removed = git_on_worktrees(
                runner,
                "git-worktree-remove",
                repo_root,
                &["worktree", "remove", "--force", wt_arg],
                120,
                None,
            );
            if let Err(git) = removed {
                return Outcome::Unresolved(git.error("git worktree remove"));
            }
        }
        // ponytail: prune is repo-wide; it only runs when our directory is already gone (a dead owner or a partial add).
        Presence::Absent => {
            let pruned = git_on_worktrees(
                runner,
                "git-worktree-prune",
                repo_root,
                &["worktree", "prune"],
                60,
                None,
            );
            return match pruned {
                Ok(()) => Outcome::Absent,
                Err(git) => Outcome::Unresolved(git.error("git worktree prune")),
            };
        }
    }
    match presence(wt) {
        Presence::Absent => Outcome::RemovedBytes(bytes),
        Presence::Present => Outcome::Unresolved(format!("{} still exists", wt.display())),
        Presence::Unknown(why) => Outcome::Unresolved(why),
    }
}

pub fn safe_slug(slug: &str) -> bool {
    !slug.is_empty()
        && !slug.starts_with('.')
        && slug
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

// The one entry `git ls-tree` names at `path`, as its header fields; None when the commit has none there.
fn tree_entry(
    runner: &mut dyn Runner,
    repo: &Path,
    label: &str,
    listing: &[&str],
    path: &str,
) -> Result<Option<Vec<String>>, ()> {
    let args = [listing, &["--", path]].concat();
    let output = runner.run_private(&CmdSpec::new(label, "git", &args, 30).cwd(repo), b"");
    if !output.clean() {
        return Err(());
    }
    let raw = output.stdout();
    if raw.is_empty() {
        return Ok(None);
    }
    let (header, actual) = raw
        .strip_suffix('\0')
        .and_then(|line| line.split_once('\t'))
        .ok_or(())?;
    if actual != path || header.contains('\0') {
        return Err(());
    }
    let fields: Vec<String> = header.split_whitespace().map(String::from).collect();
    (fields.len() >= 3).then_some(Some(fields)).ok_or(())
}

fn regular_blob(entry: &[String]) -> bool {
    (entry[0] == "100644" || entry[0] == "100755") && entry[1] == "blob"
}

// Whether every folder of `parent` is a plain one in the commit; false when one is absent. A link, a submodule or a
// file in its place is Err(None).
fn normal_folders<E>(
    parent: &str,
    mut inspect: impl FnMut(&str) -> Result<Option<Vec<String>>, E>,
) -> Result<bool, Option<E>> {
    let mut path = String::new();
    for component in Path::new(parent).components() {
        let std::path::Component::Normal(component) = component else {
            return Err(None);
        };
        if !path.is_empty() {
            path.push('/');
        }
        path.push_str(component.to_str().ok_or(None)?);
        match inspect(&path).map_err(Some)? {
            None => return Ok(false),
            Some(entry) if entry[0] == "040000" && entry[1] == "tree" => {}
            _ => return Err(None),
        }
    }
    Ok(true)
}

const ACTIONS: &str = ".qaren/actions";

fn in_app(app_rel: &str, rest: &str) -> String {
    if app_rel == "." {
        rest.to_string()
    } else {
        format!("{app_rel}/{rest}")
    }
}

// One request fixture's bytes at the pull request's exact commit, never the owner's checkout.
pub fn fixture_at_head(
    runner: &mut dyn Runner,
    repo: &Path,
    sha: &str,
    app_rel: &str,
    name: &str,
) -> Result<Vec<u8>, Invalid> {
    let listing = ["--literal-pathspecs", "ls-tree", "-z", "-l", sha];
    let mut inspect = |path: &str| {
        tree_entry(runner, repo, "git-fixture-tree", &listing, path)
            .map_err(|()| Invalid::Unreadable)
    };
    let parent = in_app(app_rel, &request_fixtures::FOLDERS.join("/"));
    if !normal_folders(&parent, &mut inspect).map_err(|e| e.unwrap_or(Invalid::NotRegular))? {
        return Err(Invalid::Missing);
    }
    let entry = inspect(&format!("{parent}/{name}"))?.ok_or(Invalid::Missing)?;
    if !regular_blob(&entry) {
        return Err(Invalid::NotRegular);
    }
    let size: u64 = entry
        .get(3)
        .and_then(|size| size.parse().ok())
        .ok_or(Invalid::Unreadable)?;
    if size > request_fixtures::MAX_BYTES {
        return Err(Invalid::TooLarge);
    }
    // By object id, so no path, filter or attribute is resolved again after the checks above.
    let output = runner.run_private(
        &CmdSpec::new("git-fixture-blob", "git", &["cat-file", "blob", &entry[2]], 30).cwd(repo),
        b"",
    );
    if !output.clean() {
        return Err(Invalid::Unreadable);
    }
    let text = output.exact_stdout().ok_or(Invalid::NotJson)?;
    if text.len() as u64 != size {
        return Err(Invalid::Unreadable);
    }
    Ok(text.as_bytes().to_vec())
}

pub fn login_at_head(
    runner: &mut dyn Runner,
    repo: &Path,
    sha: &str,
    app_rel: &str,
    slug: &str,
) -> Result<Option<String>, Failure> {
    let refused = || {
        Failure::new(
            "preflight",
            FailureCode::CoreRefused,
            "runtime input corpus inventory refused",
            "restore an inspectable regular login corpus at the exact pull request head",
        )
    };
    if !safe_slug(slug) {
        return Err(refused());
    }
    let parent = in_app(app_rel, ACTIONS);
    let inspect = |runner: &mut dyn Runner, path: &str| {
        tree_entry(runner, repo, "git-login-tree", &["ls-tree", "-z", sha], path)
            .map_err(|()| refused())
    };
    let linked = || {
        Failure::new(
            "preflight",
            FailureCode::CoreRefused,
            format!("the saved blocks folder {parent} of the pull request is not a plain folder, or lies below a link"),
            "make it a plain folder in the pull request, not a link, then re-run",
        )
    };
    if !normal_folders(&parent, |path| inspect(runner, path)).map_err(|e| e.unwrap_or_else(linked))? {
        return Ok(None);
    }
    let mut chosen = None;
    for extension in ["yaml", "yml"] {
        let file = format!("{parent}/{slug}.{extension}");
        match inspect(runner, &file)? {
            None => {}
            Some(entry) if regular_blob(&entry) && chosen.is_none() => chosen = Some(file),
            _ => return Err(refused()),
        }
    }
    let Some(file) = chosen else {
        return Ok(None);
    };
    let spec = format!("{sha}:{file}");
    let output = runner.run_private(
        &CmdSpec::new("git-login-blob", "git", &["show", &spec], 30).cwd(repo),
        b"",
    );
    if !output.clean() {
        return Err(refused());
    }
    Ok(Some(output.stdout().to_string()))
}

// The selected app's folder in the pull request's worktree; the commit may not hold it yet. The commit decides what lies
// at that path and at the saved blocks folder below it, so a link there could lead the run's reads and saved blocks out
// of the worktree.
pub fn app_root(wt: &Path, app_rel: &str) -> Result<PathBuf, Failure> {
    let refused = |what: String| {
        Failure::new(
            "pr",
            FailureCode::CandidatePathInvalid,
            format!("{what} of the pull request does not resolve inside its worktree"),
            "make it a plain folder in the pull request, not a link, then re-run",
        )
    };
    let app = || refused(format!("the app folder {app_rel}"));
    let root = wt.canonicalize().map_err(|_| app())?;
    // The first entry on the way up decides, even a link that leads nowhere yet.
    let inside = |folder: &Path| {
        folder
            .ancestors()
            .find(|entry| entry.symlink_metadata().is_ok())
            .and_then(|entry| entry.canonicalize().ok())
            .is_some_and(|entry| entry.starts_with(&root))
    };
    let folder = root.join(app_rel);
    if !inside(&folder) {
        return Err(app());
    }
    let folder = folder.canonicalize().unwrap_or(folder);
    if !inside(&folder.join(ACTIONS)) {
        let actions = in_app(app_rel, ACTIONS);
        return Err(refused(format!("the saved blocks folder {actions}")));
    }
    Ok(folder)
}

fn is_real(path: &Path, dir: bool) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| {
        let kind = m.file_type();
        !kind.is_symlink() && if dir { kind.is_dir() } else { kind.is_file() }
    })
}

// Keeps the blocks a pull request run saved in its worktree, which the run then removes.
pub fn copy_blocks(app_root: &Path, slugs: &[String], dest: &Path) -> (Vec<String>, Vec<String>) {
    let actions = crate::actions::own_actions_dir(app_root).ok();
    let mut copied = Vec::new();
    let mut refused = Vec::new();
    for slug in slugs {
        let source = actions
            .as_ref()
            .filter(|_| safe_slug(slug))
            .and_then(|actions| crate::actions::action_path(actions, slug).ok().flatten());
        let ok = source.is_some_and(|source| {
            is_real(&source, false)
                && std::fs::create_dir_all(dest).is_ok()
                && std::fs::copy(&source, dest.join(source.file_name().unwrap())).is_ok()
        });
        if ok {
            copied.push(slug.clone());
        } else {
            refused.push(slug.clone());
        }
    }
    (copied, refused)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner};

    // Intent: QaReN reads an app's Git state only from a checkout. Git is asked without any setting that would answer
    // for it, so the rule is seen on real answers.
    #[test]
    fn a_git_folder_at_or_above_the_app_folder_counts_only_when_a_git_entry_leads_to_it() {
        let scratch = crate::test_tmp::TestDir::new("qaren-within-git-folder");
        let root = scratch.canonicalize().unwrap();
        let git = |cwd: &Path, args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(cwd)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.invalid"])
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap()
        };
        let within = |asked: &Path| {
            let git_dir = git(asked, &["rev-parse", "--absolute-git-dir"]);
            within_git_folder(asked, Path::new(git_dir.trim_end_matches('\n')))
        };

        git(&root, &["init", "--template=", "main"]);
        let bare = root.join("main/app");
        for dir in ["objects", "refs", "below"] {
            std::fs::create_dir_all(bare.join(dir)).unwrap();
        }
        std::fs::write(bare.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        assert!(within(&bare), "a bare repository");
        assert!(within(&bare.join("below")), "a folder below a bare repository");

        let main = root.join("main");
        git(&main, &["commit", "--allow-empty", "-m", "initial"]);
        git(&main, &["worktree", "add", "--detach", "../linked"]);
        let monorepo_app = root.join("linked/apps/example");
        std::fs::create_dir_all(&monorepo_app).unwrap();
        assert!(!within(&monorepo_app), "a linked worktree of a monorepo");

        git(&root, &["init", "--template=", "--separate-git-dir", "hub", "hub/work"]);
        assert!(!within(&root.join("hub/work")), "a separate Git folder that holds its own work tree");

        git(&root, &["init", "--template=", "--bare", "linking"]);
        let below = root.join("linking/work");
        std::fs::create_dir(&below).unwrap();
        std::os::unix::fs::symlink("..", below.join(".git")).unwrap();
        assert!(!within(&below), "a .git that links to the folder above");
    }

    fn pr() -> PrInfo {
        PrInfo {
            number: 12,
            url: "https://github.com/o/r/pull/12".into(),
            head_ref_oid: "a".repeat(40),
            head_ref_name: "feat/x".into(),
            is_cross_repository: false,
            labels: Vec::new(),
        }
    }

    #[test]
    fn add_fetches_the_pr_head_and_checks_out_that_exact_sha() {
        let mut mock = MockRunner::new();
        mock.expect_run("fetch origin pull/12/head", CmdOutput::success(""));
        mock.expect_run(
            "rev-parse refs/qaren/pr/",
            CmdOutput::success(&format!("{}\n", "a".repeat(40))),
        );
        mock.expect_run("update-ref -d", CmdOutput::success(""));
        mock.expect_run("worktree add --detach", CmdOutput::success(""));
        add(
            &mut mock,
            Path::new("/repo"),
            &pr(),
            Path::new("/runs/r/wt"),
        )
        .unwrap();
        assert_eq!(
            mock.calls[3].args,
            ["worktree", "add", "--detach", "/runs/r/wt", &"a".repeat(40)]
        );
        assert_eq!(mock.calls[3].cwd.as_deref(), Some(Path::new("/repo")));
    }

    #[test]
    fn a_fetched_head_other_than_the_viewed_one_refuses_before_any_worktree() {
        let mut mock = MockRunner::new();
        mock.expect_run("fetch", CmdOutput::success(""));
        mock.expect_run(
            "rev-parse refs/qaren/pr/",
            CmdOutput::success(&"b".repeat(40)),
        );
        mock.expect_run("update-ref -d", CmdOutput::success(""));
        let failure = add(
            &mut mock,
            Path::new("/repo"),
            &pr(),
            Path::new("/runs/r/wt"),
        )
        .unwrap_err();
        assert_eq!(failure.code, FailureCode::PrWorktreeFailed);
        assert_eq!(mock.calls.len(), 3);
    }

    #[test]
    fn cancellation_during_ref_cleanup_prevents_worktree_creation() {
        let mut mock = MockRunner::new();
        mock.expect_run("fetch", CmdOutput::success(""));
        mock.expect_run("rev-parse", CmdOutput::success(&"a".repeat(40)));
        mock.expect_run("update-ref -d", CmdOutput::success(""));
        mock.cancel_after = Some(("update-ref -d".into(), "received SIGTERM".into()));
        let failure = add(
            &mut mock,
            Path::new("/repo"),
            &pr(),
            Path::new("/runs/r/wt"),
        )
        .unwrap_err();
        assert_eq!(failure.code, FailureCode::RunCancelled);
        assert_eq!(mock.calls.len(), 3);
        assert_eq!(mock.remaining(), 0);
    }

    // Runs the real git. `pause` stands for what other processes do while the code under test waits.
    struct RealGit<'a> {
        after_fetch: Option<&'a std::sync::Barrier>,
        pause: &'a mut dyn FnMut(Duration),
    }

    impl Runner for RealGit<'_> {
        fn execute(&mut self, spec: &CmdSpec, _interruptible: bool) -> CmdOutput {
            let output = std::process::Command::new(&spec.program)
                .args(&spec.args)
                .current_dir(spec.cwd.as_deref().unwrap_or(Path::new(".")))
                .output()
                .unwrap();
            if let Some(barrier) = self.after_fetch.filter(|_| spec.label == "git-fetch-pr") {
                barrier.wait();
            }
            CmdOutput {
                exit_code: output.status.code(),
                stdout: String::from_utf8(output.stdout).unwrap(),
                stderr: String::from_utf8(output.stderr).unwrap(),
                ..Default::default()
            }
        }
        fn spawn_group_unchecked(
            &mut self,
            _: &CmdSpec,
            _: &Path,
        ) -> std::io::Result<crate::exec::Spawned> {
            unreachable!()
        }
        fn spawn_piped_unchecked(
            &mut self,
            _: &CmdSpec,
            _: &Path,
        ) -> std::io::Result<crate::exec::PipedChild> {
            unreachable!()
        }
        fn sleep(&mut self, duration: Duration) {
            (self.pause)(duration);
        }
        fn now_epoch_ms(&self) -> u64 {
            0
        }
        fn commands_executed(&self) -> u64 {
            0
        }
    }

    fn real_git(cwd: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git").args(args).current_dir(cwd).output().unwrap();
        assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    // A checkout whose origin holds pull requests 12 and 13, each at a commit of its own.
    fn checkout_with_two_pull_requests(root: &Path) -> (PathBuf, PrInfo, PrInfo) {
        let origin = root.join("origin");
        let repo = root.join("repo");
        for dir in [&origin, &repo] {
            std::fs::create_dir(dir).unwrap();
            real_git(dir, &["init"]);
        }
        real_git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        let [first, second] = [12, 13].map(|number| {
            let message = format!("PR {number}");
            let identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
            real_git(&origin, &[&identity[..], &["commit", "--allow-empty", "-m", &message]].concat());
            let head = real_git(&origin, &["rev-parse", "HEAD"]);
            real_git(&origin, &["update-ref", &format!("refs/pull/{number}/head"), &head]);
            PrInfo { number, head_ref_oid: head, ..pr() }
        });
        (repo, first, second)
    }

    // Intent: two `qaren pr` runs in one checkout each verify and check out their own pull request, never the other's.
    #[test]
    fn concurrent_pr_fetches_verify_their_own_heads() {
        let root = crate::test_tmp::TestDir::new("qaren-concurrent-fetch");
        let (repo, first, second) = checkout_with_two_pull_requests(&root);
        let both_fetched = std::sync::Barrier::new(2);
        let run = |info: &PrInfo, wt: &Path| {
            let mut runner = RealGit { after_fetch: Some(&both_fetched), pause: &mut std::thread::sleep };
            add(&mut runner, &repo, info, wt)
        };
        let wt1 = root.join("run1/wt");
        let wt2 = root.join("run2/wt");
        std::thread::scope(|scope| {
            let a = scope.spawn(|| run(&first, &wt1));
            let b = scope.spawn(|| run(&second, &wt2));
            a.join().unwrap().unwrap();
            b.join().unwrap().unwrap();
        });
        assert_eq!(real_git(&wt1, &["rev-parse", "HEAD"]), first.head_ref_oid);
        assert_eq!(real_git(&wt2, &["rev-parse", "HEAD"]), second.head_ref_oid);
        assert!(real_git(&repo, &["for-each-ref", "refs/qaren/pr/"]).is_empty());
    }

    // Another worktree of the checkout. Answers its commondir file and what belongs in it.
    fn other_worktree(root: &Path, repo: &Path) -> (PathBuf, Vec<u8>) {
        real_git(repo, &["fetch", "origin", "pull/13/head"]);
        real_git(repo, &["worktree", "add", "--detach", root.join("other").to_str().unwrap(), "FETCH_HEAD"]);
        let commondir = repo.join(".git/worktrees/other/commondir");
        let content = std::fs::read(&commondir).unwrap();
        (commondir, content)
    }

    // Intent: the bug this fixes. Two `qaren pr` runs share a checkout, and one ended with git's "failed to read
    // .git/worktrees/wt/commondir" because the other was adding its worktree at that moment. Under load, a worktree
    // that is just being removed ends a run the same way, with "Invalid path '<repo>/.git/worktrees/wt'".
    #[test]
    fn a_worktree_another_command_adds_or_removes_does_not_end_a_pull_request_run() {
        let root = crate::test_tmp::TestDir::new("qaren-changing-worktree");
        let (repo, first, _) = checkout_with_two_pull_requests(&root);
        let (commondir, content) = other_worktree(&root, &repo);
        let wt = root.join("run/wt");
        // Empty is what an add leaves for an instant. The path through an absent folder makes git fail as it does when
        // the entry is deleted between the read and its use, a moment no file on disk can hold still.
        for (other, broken) in [("adds", ""), ("removes", "gone/../../..")] {
            for step in ["fetch", "add", "remove"] {
                std::fs::write(&commondir, broken).unwrap();
                let mut pauses = 0;
                let mut other_command_ends = |_| {
                    pauses += 1;
                    if pauses == 2 {
                        std::fs::write(&commondir, &content).unwrap();
                    }
                };
                let mut runner = RealGit { after_fetch: None, pause: &mut other_command_ends };
                match step {
                    "fetch" => fetch_head(&mut runner, &repo, &first).unwrap(),
                    "add" => {
                        add_prepared(&mut runner, &repo, &first, &wt).unwrap();
                        assert_eq!(real_git(&wt, &["rev-parse", "HEAD"]), first.head_ref_oid);
                    }
                    _ => {
                        let outcome = remove(&mut runner, &repo, &wt);
                        assert!(matches!(outcome, Outcome::RemovedBytes(_)), "{other}: {}", outcome.render());
                        assert!(!wt.exists());
                    }
                }
                assert_eq!(pauses, 2, "{other}, {step}: this git no longer fails here, so nothing was waited for");
            }
        }
    }

    // Intent: the bug this fixes, in the forms no file on disk can hold still. Git 2.98.0 wrote every line that is tried
    // again here, most of them while another real Git command ran between two of its file operations. An error that
    // waiting cannot clear, and one that a checkout filter prints, must end the command at once.
    #[test]
    fn only_a_changing_worktree_makes_git_run_again() {
        let wt = Path::new("/runs/r/wt");
        for (words, again) in [
            ("fatal: Invalid path '/repo/.git/worktrees': No such file or directory", true),
            ("fatal: could not create directory of '.git/worktrees/wt': No such file or directory", true),
            ("fatal: could not open '.git/worktrees/wt/locked' for writing: No such file or directory", true),
            ("fatal: failed to read .git/worktrees/other/commondir: No such file or directory", true),
            // A repository cloned with `git clone --bare <address> .bare`.
            ("fatal: Invalid path '/repo/.bare/worktrees/other/gone': No such file or directory", true),
            ("fatal: failed to read .git/worktrees/other/commondir: Permission denied", false),
            ("fatal: could not create directory of '.git/worktrees/wt': Permission denied", false),
            ("fatal: Invalid path '/repo/.git/worktrees-backup/other': No such file or directory", false),
            ("fatal: Invalid path '/worktrees/repo/.git/gone': No such file or directory", false),
            ("cat: /repo/.git/worktrees/wt/none: No such file or directory", false),
        ] {
            let mut mock = MockRunner::new();
            mock.expect_run("git worktree add", CmdOutput::failed(128, words));
            if again {
                mock.expect_run("git worktree add", CmdOutput::success(""));
            }
            let added = add_prepared(&mut mock, Path::new("/repo"), &pr(), wt);
            assert_eq!(mock.remaining(), 0, "{words}");
            assert_eq!(added.is_ok(), again, "{words}");
            // Git translates "fatal:" and most of these words into the person's language unless it is asked not to.
            let english = ("LANGUAGE".to_string(), "en".to_string());
            assert!(mock.calls.iter().all(|call| call.env.contains(&english)), "{words}");
            if let Err(failure) = added {
                assert!(!failure.detail.contains("times"), "{}", failure.detail);
                assert!(failure.next_action.contains("check that origin is"), "{words}: {}", failure.next_action);
            }
        }

        let mut mock = MockRunner::new();
        let words = "fatal: Invalid path '/repo/.git/worktrees': No such file or directory";
        mock.expect_run("git worktree prune", CmdOutput::failed(128, words));
        mock.expect_run("git worktree prune", CmdOutput::success(""));
        let outcome = remove(&mut mock, Path::new("/repo"), wt);
        assert!(matches!(outcome, Outcome::Absent), "{}", outcome.render());
        assert_eq!(mock.remaining(), 0);
    }

    // Intent: a hook's failure ends the run with the hook's own error, as it did before QaReN waited for other commands.
    // The hook's Git commands can fail on a path in .git/worktrees too, and a second `git worktree add` would then say
    // only that the folder exists.
    #[test]
    fn a_failed_hook_ends_the_git_command_at_once_with_its_own_error() {
        let root = crate::test_tmp::TestDir::new("qaren-failed-hook");
        let (repo, first, _) = checkout_with_two_pull_requests(&root);
        let (commondir, _) = other_worktree(&root, &repo);
        let hooks = root.join("hooks");
        std::fs::create_dir(&hooks).unwrap();
        real_git(&repo, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
        // A child writes the hook: a handle of this process could leak into another test's child and keep the file busy.
        let hook = |name: &str, command: &str| {
            let write = r##"printf '#!/bin/sh\n%s\n' "$1" > "$0" && chmod 755 "$0""##;
            let written = std::process::Command::new("/bin/sh").args(["-c", write]).arg(hooks.join(name)).arg(command).status();
            assert!(written.unwrap().success());
        };
        let reads_a_missing_file = r#"exec git tag -F "$(git rev-parse --git-dir)/note" x"#;
        let fetches_beside_an_add = format!(": > '{}'; exec git fetch origin", commondir.display());
        let mut pause = |_| panic!("nothing here is worth waiting for");
        let mut runner = RealGit { after_fetch: None, pause: &mut pause };
        let wt = root.join("missing/wt");
        for (wt, command, error) in [
            (&wt, reads_a_missing_file, ".git/worktrees/wt/note': No such file or directory"),
            (&root.join("fetch/wt"), fetches_beside_an_add.as_str(), ".git/worktrees/other/commondir"),
        ] {
            hook("post-checkout", command);
            let failure = add_prepared(&mut runner, &repo, &first, wt).unwrap_err();
            assert!(failure.detail.contains(error), "{}", failure.detail);
            assert!(!failure.detail.contains("times"), "{}", failure.detail);
            assert!(failure.next_action.contains("check that origin is"), "{}", failure.next_action);
            assert!(wt.exists(), "this git deletes the folder when the hook fails, so QaReN cannot know why the add failed");
        }

        hook("pre-commit", reads_a_missing_file);
        let commit = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "x"];
        let committed = git(&mut runner, "git-commit-blocks", &wt, &commit, 60);
        assert!(!committed.ok() && committed.stderr.contains(".git/worktrees/wt/note"), "{}", committed.stderr);
    }

    // Intent: QaReN's reliability rules. An add that was killed part way never ends, so the wait has a limit, and the
    // refusal names the file, what QaReN tried and a step that works. A removal says how often it tried and leaves the
    // worktree in place.
    #[test]
    fn a_worktree_that_is_never_finished_refuses_in_time_with_a_step_that_works() {
        let root = crate::test_tmp::TestDir::new("qaren-never-added");
        let (repo, first, _) = checkout_with_two_pull_requests(&root);
        let (commondir, _) = other_worktree(&root, &repo);
        std::fs::write(&commondir, "").unwrap();
        let wt = root.join("run/wt");
        for step in ["fetch", "add"] {
            let mut waited = Duration::ZERO;
            let mut pause = |duration| waited += duration;
            let mut runner = RealGit { after_fetch: None, pause: &mut pause };
            let failure = match step {
                "fetch" => fetch_head(&mut runner, &repo, &first),
                _ => add_prepared(&mut runner, &repo, &first, &wt),
            }
            .unwrap_err();
            assert_eq!(failure.code, FailureCode::PrWorktreeFailed, "{step}");
            assert!(failure.detail.contains(".git/worktrees/other/commondir"), "{step}: {}", failure.detail);
            assert!(failure.detail.contains("failed 8 times, with pauses of 6 seconds in all"), "{step}: {}", failure.detail);
            assert!(failure.next_action.contains("move that folder out of .git/worktrees"), "{step}: {}", failure.next_action);
            assert!(waited > Duration::ZERO && waited < Duration::from_secs(10), "{step}: {waited:?}");
        }
        let entry = commondir.parent().unwrap();
        std::fs::rename(entry, root.join("moved")).unwrap();
        let mut pause = |_| panic!("nothing is left to wait for");
        let mut runner = RealGit { after_fetch: None, pause: &mut pause };
        add(&mut runner, &repo, &first, &wt).unwrap();

        real_git(&repo, &["remote", "remove", "origin"]);
        let failure = fetch_head(&mut runner, &repo, &first).unwrap_err();
        assert!(!failure.detail.contains("times"), "{}", failure.detail);
        assert!(failure.next_action.contains("check that origin is"), "{}", failure.next_action);

        std::fs::rename(root.join("moved"), entry).unwrap();
        let mut runner = RealGit { after_fetch: None, pause: &mut |_| {} };
        let outcome = remove(&mut runner, &repo, &wt).render();
        assert!(outcome.contains("git worktree remove failed 8 times"), "{outcome}");
        assert!(wt.exists());
    }

    // Intent: when --config names a nested app, a pull request's own files must not lead its run out of the worktree.
    #[test]
    fn the_app_folder_of_a_pull_request_never_leads_out_of_its_worktree() {
        let root = crate::test_tmp::TestDir::new("qaren-app-root");
        let wt = root.join("wt");
        std::fs::create_dir_all(wt.join("apps/demo")).unwrap();
        std::fs::create_dir_all(root.join("outside/demo")).unwrap();
        std::os::unix::fs::symlink(root.join("outside"), wt.join("linked")).unwrap();
        std::os::unix::fs::symlink(root.join("outside/demo"), wt.join("apps/linked")).unwrap();
        std::os::unix::fs::symlink(root.join("absent"), wt.join("apps/dangling")).unwrap();
        let real = wt.canonicalize().unwrap();
        for (app_rel, inside) in [
            (".", Some(real.clone())),
            ("apps/demo", Some(real.join("apps/demo"))),
            ("apps/not-committed", Some(real.join("apps/not-committed"))),
            ("apps/linked", None),
            ("apps/dangling", None),
            ("linked/demo", None),
            ("linked/not-committed", None),
        ] {
            match (app_root(&wt, app_rel), inside) {
                (Ok(found), Some(expected)) => {
                    assert_eq!(found.as_os_str(), expected.as_os_str(), "{app_rel}")
                }
                (Err(failure), None) => {
                    assert_eq!(failure.code, FailureCode::CandidatePathInvalid, "{app_rel}")
                }
                (found, _) => panic!("{app_rel}: {found:?}"),
            }
        }
    }

    // Intent: a pull request run saves its steps in its own worktree, so its saved blocks folder never leads out of it.
    #[test]
    fn the_saved_blocks_folder_of_a_pull_request_never_leads_out_of_its_worktree() {
        use std::os::unix::fs::symlink;
        let root = crate::test_tmp::TestDir::new("qaren-pr-actions");
        let owner = root.join("owner/.qaren/actions");
        std::fs::create_dir_all(&owner).unwrap();
        for (case, inside) in [
            ("absent", true),
            ("plain", true),
            ("link inside the worktree", true),
            ("actions link", false),
            ("relative actions link", false),
            ("dangling actions link", false),
            (".qaren link", false),
        ] {
            let wt = root.join(case);
            let qaren = wt.join("apps/demo/.qaren");
            std::fs::create_dir_all(&qaren).unwrap();
            let actions = qaren.join("actions");
            match case {
                "plain" => std::fs::create_dir(&actions).unwrap(),
                "link inside the worktree" => {
                    std::fs::create_dir(wt.join("shared")).unwrap();
                    symlink("../../../shared", &actions).unwrap();
                }
                "actions link" => symlink(&owner, &actions).unwrap(),
                "relative actions link" => {
                    symlink("../../../../owner/.qaren/actions", &actions).unwrap()
                }
                "dangling actions link" => symlink(root.join("gone"), &actions).unwrap(),
                ".qaren link" => {
                    std::fs::remove_dir(&qaren).unwrap();
                    symlink(owner.parent().unwrap(), &qaren).unwrap();
                }
                _ => {}
            }
            match app_root(&wt, "apps/demo") {
                Ok(found) => assert!(inside && found == wt.join("apps/demo"), "{case}"),
                Err(failure) => {
                    assert!(!inside, "{case}");
                    assert_eq!(failure.code, FailureCode::CandidatePathInvalid, "{case}");
                    assert_eq!(
                        failure.detail,
                        "the saved blocks folder apps/demo/.qaren/actions of the pull request does not resolve inside its worktree",
                        "{case}"
                    );
                }
            }
        }
    }

    #[test]
    fn slugs_cannot_escape_the_actions_directory() {
        assert!(safe_slug("login-flow_2.v1"));
        for bad in ["", "../x", "a/b", ".hidden", "x y"] {
            assert!(!safe_slug(bad), "{bad}");
        }
    }

    #[test]
    fn failed_walks_preserve_saved_actions_using_canonical_wire_identifiers() {
        let root = crate::test_tmp::TestDir::new("qaren-canonical-block");
        let app = root.join("app");
        let actions = app.join(".qaren/actions");
        std::fs::create_dir_all(&actions).unwrap();
        let bytes = b"appId: com.example.app\n---\n# id: alice\n# intent: alice\n- assertVisible: { text: Hello }\n";
        std::fs::write(actions.join("alice.yaml"), bytes).unwrap();
        let ledger: crate::core::Ledger = serde_json::from_value(serde_json::json!({
            "verdict": "FAIL", "path": "walk",
            "blocks": [{"key": "•••", "outcome": "pass", "source": "discovered"}],
            "blocksWritten": ["alice"], "steps": [],
            "jev": {"calls": 0, "medianMs": 0},
            "llmTurns": 0, "escapes": 0, "recoveries": 0
        }))
        .unwrap();
        let dest = root.join("blocks");
        let (copied, refused) = copy_blocks(&app, ledger.blocks_written.as_deref().unwrap(), &dest);
        assert_eq!(copied, ["alice"]);
        assert!(refused.is_empty());
        std::fs::remove_dir_all(&app).unwrap();
        assert_eq!(std::fs::read(dest.join("alice.yaml")).unwrap(), bytes);
    }

    #[test]
    fn copied_blocks_keep_the_unique_extension_and_exact_bytes() {
        let root = crate::test_tmp::TestDir::new("qaren-block-ext");
        let app = root.join("app");
        let actions = app.join(".qaren/actions");
        std::fs::create_dir_all(&actions).unwrap();
        let bytes = b"# patched block\r\nsteps: []\r\n\n";
        for (slug, ext) in [("tasks", "yml"), ("control", "yaml")] {
            std::fs::write(actions.join(format!("{slug}.{ext}")), bytes).unwrap();
        }
        for ext in ["yaml", "yml"] {
            std::fs::write(actions.join(format!("ambiguous.{ext}")), bytes).unwrap();
        }
        let dest = root.join("blocks");
        let (copied, refused) = copy_blocks(
            &app,
            &["tasks".into(), "control".into(), "ambiguous".into()],
            &dest,
        );
        assert_eq!(copied, ["tasks", "control"]);
        assert_eq!(refused, ["ambiguous"]);
        assert_eq!(std::fs::read(dest.join("tasks.yml")).unwrap(), bytes);
        assert_eq!(std::fs::read(dest.join("control.yaml")).unwrap(), bytes);
        assert!(!dest.join("tasks.yaml").exists());
        assert!(!dest.join("control.yml").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_blocks_are_refused_not_followed() {
        let root = crate::test_tmp::TestDir::new("qaren-wt");
        let app = root.join("app");
        let actions = app.join(".qaren/actions");
        std::fs::create_dir_all(&actions).unwrap();
        std::fs::write(actions.join("real.yaml"), "steps: []\n").unwrap();
        std::fs::write(root.join("secret"), "host file").unwrap();
        std::os::unix::fs::symlink(root.join("secret"), actions.join("leak.yaml")).unwrap();
        let dest = root.join("blocks");
        let (copied, refused) = copy_blocks(
            &app,
            &["real".to_string(), "leak".to_string(), "../x".to_string()],
            &dest,
        );
        assert_eq!(copied, ["real"]);
        assert_eq!(refused, ["leak", "../x"]);
        assert!(!dest.join("leak.yaml").exists());

        let linked = root.join("linked");
        std::fs::create_dir_all(&linked).unwrap();
        std::os::unix::fs::symlink(&app.join(".qaren"), linked.join(".qaren")).unwrap();
        let (copied, _) = copy_blocks(&linked, &["real".to_string()], &root.join("blocks2"));
        assert!(copied.is_empty());
    }
}
