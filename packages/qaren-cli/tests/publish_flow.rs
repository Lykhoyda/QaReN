mod common;

use qaren::exec::{CmdOutput, CmdSpec, MockRunner, PipedChild, Runner, Spawned};
use qaren::publish::{publish, PrRunRecord, Publication};
use qaren::receipt::ReceiptResult;
use qaren::record::{VideoPublication, VideoStatus};
use qaren::redact::MachineIdentity;
use qaren::runrecord::{FinalVerification, TerminalResult};
use std::path::{Path, PathBuf};

const RUN: &str = "check-20261002T101500Z-000001";
const TESTED: &str = "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00";
const COMMIT: &str = "beef0000beef0000beef0000beef0000beef0000";

fn report_content<'a>(body: &'a str, kind: &str) -> &'a str {
    let (marker, content) = body.split_once('\n').unwrap();
    let digest = qaren::candidate::sha256_hex(content.as_bytes());
    assert_eq!(
        marker,
        format!("<!-- qaren-run: {RUN}{kind} report={digest} -->")
    );
    content
}

// Plays git's worktree add/remove on disk.
struct Git(MockRunner);

impl Runner for Git {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.args.starts_with(&["worktree".into(), "add".into()]) {
            std::fs::create_dir_all(&spec.args[3]).unwrap();
        }
        if spec.args.starts_with(&["worktree".into(), "remove".into()]) {
            let _ = std::fs::remove_dir_all(spec.args.last().unwrap());
        }
        self.0.execute(spec, interruptible)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.0.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.0.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
}

// The run's kept process logs hold an app's private console output.
fn seed_logs(dir: &Path) {
    std::fs::create_dir_all(dir.join("logs")).unwrap();
    for log in ["metro.log", "build.log", "expo-run-ios.log"] {
        std::fs::write(
            dir.join("logs").join(log),
            format!("{}\n", common::canary::line()),
        )
        .unwrap();
    }
}

const VIDEO_AND_STEP: &[&str] = &[
    "./media/video-published.mp4",
    "./screenshots/01.png#Failing step",
];

// No kept-log value leaves the machine, and each comment attaches only the expected media.
fn assert_no_log_sent(runner: &Staged, attached: &[&[&str]]) {
    let calls = &runner.0 .0.calls;
    assert!(!runner.2.is_empty());
    for text in calls
        .iter()
        .map(|call| call.args.join(" "))
        .chain(runner.1.iter().cloned())
        .chain(runner.2.iter().cloned())
    {
        common::canary::assert_absent("published text", &text);
    }
    let sent: Vec<Vec<String>> = calls
        .iter()
        .filter(|call| call.label == "gh-pr-comment")
        .map(|call| {
            call.args
                .windows(2)
                .filter(|pair| pair[0] == "--attach")
                .map(|pair| pair[1].clone())
                .collect()
        })
        .collect();
    assert_eq!(sent, attached);
}

fn machine() -> MachineIdentity {
    MachineIdentity {
        hostname: Some("qa-mac".into()),
        home: Some("/Users/qa".into()),
        ..Default::default()
    }
}

fn run_dir(cross_repository: bool) -> (common::TempRepo, PathBuf, PathBuf) {
    let repo = common::temp_repo();
    let runs = repo.join("runs");
    let dir = runs.join(RUN);
    for sub in ["blocks", "media", "screenshots"] {
        std::fs::create_dir_all(dir.join(sub)).unwrap();
    }
    let mut record = common::base_record(
        &repo,
        &common::ios_scenario_yaml(8081),
        RUN,
        qaren::runrecord::Phase::Cleaned,
    );
    record.terminal = Some(final_terminal());
    record.save(&runs).unwrap();
    let pr = PrRunRecord {
        video_policy: Default::default(),
        video_policy_source: None,
        non_strict_publication: None,
        number: 12,
        url: "https://github.com/o/r/pull/12".into(),
        head_ref_oid: TESTED.into(),
        head_ref_name: "feat/tasks".into(),
        is_cross_repository: cross_repository,
        repo_root: repo.to_path_buf(),
        app_rel: "test-app".into(),
        platform: "ios".into(),
        app_id: "com.rndevagent.testapp".into(),
        device: "qaren-check".into(),
        tested_device: Default::default(),
        machine: None,
        plan_sha256: "e".repeat(64),
        plan_title: None,
        failing_picture_held: false,
        video: VideoStatus::Available,
        video_reason: None,
        video_interruption: None,
        video_continuity: Vec::new(),
        video_publication: VideoPublication::Eligible,
        video_withholding_reason: None,
        tested_older_commit: false,
        blocks: vec!["tasks".into()],
        identity_values: Vec::new(),
        proof_in_description: false,
        keep_blocks_local: false,
    };
    std::fs::write(dir.join("pr.json"), serde_json::to_vec(&pr).unwrap()).unwrap();
    std::fs::write(
        dir.join("ledger.json"),
        serde_json::json!({
            "verdict": "FAIL", "path": "walk", "blocks": [],
            "steps": [{"block": "plan", "line": 1, "attempt": 1, "kind": "check", "resolvedBy": "exact",
                       "t": 1, "outcome": "fail", "screenshot": "screenshots/01.png"}],
            "jev": {"calls": 0, "medianMs": 0}, "llmTurns": 0, "escapes": 0, "recoveries": 0,
            "failure": {"step": 1, "seen": "no Tasks", "screenshot": "screenshots/01.png"}
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(dir.join("blocks/tasks.yaml"), "steps: []\n").unwrap();
    std::fs::write(dir.join("media/video.mp4"), "mp4").unwrap();
    std::fs::write(dir.join("media/video-published.mp4"), "mp4").unwrap();
    std::fs::write(dir.join("screenshots/01.png"), "png").unwrap();
    (repo, runs, dir)
}

fn final_terminal() -> TerminalResult {
    TerminalResult {
        verdict: "FAIL".into(),
        cancelled: false,
        final_verification: FinalVerification {
            tested: TESTED.into(),
            matched: true,
            detail: None,
            classification: None,
        },
        ownership_proven: true,
    }
}

fn view(labels: &str) -> CmdOutput {
    CmdOutput::success(&format!(
        r#"{{"number":12,"url":"https://github.com/o/r/pull/12","headRefOid":"{TESTED}","headRefName":"feat/tasks","isCrossRepository":false,"labels":[{labels}]}}"#
    ))
}

fn script_comment_and_label(mock: &mut MockRunner) {
    mock.expect_run(
        "gh pr comment 12 -R github.com/o/r",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-1\n"),
    );
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        view(r#"{"name":"needs-qa"}"#),
    );
    mock.expect_run(
        "gh pr edit 12 -R github.com/o/r --remove-label needs-qa",
        CmdOutput::success(""),
    );
}

fn script_commit(mock: &mut MockRunner) {
    script_commit_extension(mock, "yaml", "steps: []\n");
}

fn script_commit_extension(mock: &mut MockRunner, extension: &str, bytes: &str) {
    mock.expect_run(
        "git remote get-url --push --all origin",
        CmdOutput::success("git@github.com:o/r.git\n"),
    );
    mock.expect_run(
        &format!("git fetch origin {TESTED}"),
        CmdOutput::success(""),
    );
    mock.expect_run("git worktree add --detach", CmdOutput::success(""));
    mock.expect_run(
        &format!("git add -f -- test-app/.qaren/actions/tasks.{extension}"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        "git commit -m qaren: save block tasks",
        CmdOutput::success(""),
    );
    mock.expect_run(
        "git rev-parse HEAD",
        CmdOutput::success(&format!("{COMMIT}\n")),
    );
    script_blob_check(mock, &format!("tasks.{extension}"), bytes);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("git worktree remove --force", CmdOutput::success(""));
    mock.expect_run(
        "git remote get-url origin",
        CmdOutput::success("git@github.com:o/r.git\n"),
    );
    mock.expect_run(
        "git ls-remote origin refs/heads/feat/tasks",
        CmdOutput::success(&format!("{TESTED}\trefs/heads/feat/tasks\n")),
    );
}

fn script_blob_check(mock: &mut MockRunner, filename: &str, bytes: &str) {
    mock.expect_run(
        "git rev-list --parents",
        CmdOutput::success(&format!("{COMMIT} {TESTED}\n")),
    );
    mock.expect_run(
        "git diff --name-only",
        CmdOutput::success(&format!("test-app/.qaren/actions/{filename}\0")),
    );
    mock.expect_run(
        "git ls-tree",
        CmdOutput::success(&format!(
            "100644 blob {}\ttest-app/.qaren/actions/{filename}\0",
            "a".repeat(40)
        )),
    );
    mock.expect_run("git show", CmdOutput::success(bytes));
}

fn publication(dir: &Path) -> Publication {
    serde_json::from_slice(&std::fs::read(dir.join("publication.json")).unwrap()).unwrap()
}

#[test]
fn cancelled_runs_refuse_new_and_resumed_publication_without_side_effects() {
    for resumed in [false, true] {
        let (_repo, runs, dir) = run_dir(false);
        let mut record = qaren::runrecord::RunRecord::load(&runs, RUN).unwrap();
        record.terminal = Some(TerminalResult {
            cancelled: true,
            ..final_terminal()
        });
        record.save(&runs).unwrap();
        let actions = record
            .candidate
            .project_root
            .join(".qaren/actions/tasks.yaml");
        std::fs::create_dir_all(actions.parent().unwrap()).unwrap();
        std::fs::write(&actions, "steps: []\n").unwrap();
        let prior = serde_json::to_vec(&Publication {
            rendered: true,
            comment_attempted: true,
            comment_url: Some("https://github.com/o/r/pull/12#issuecomment-1".into()),
            ..Default::default()
        })
        .unwrap();
        if resumed {
            std::fs::write(dir.join("publication.json"), &prior).unwrap();
        }
        let mut runner = Git(MockRunner::new());
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(receipt.result, ReceiptResult::Refused);
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, qaren::failure::FailureCode::RunCancelled);
        assert!(failure.code.is_refusal());
        assert!(runner.0.calls.is_empty());
        assert!(receipt.outcomes.is_empty());
        assert!(!dir.join("comment.md").exists());
        assert!(!dir.join("blocks-comment.md").exists());
        assert_eq!(std::fs::read_to_string(&actions).unwrap(), "steps: []\n");
        assert_eq!(
            std::fs::read_to_string(dir.join("blocks/tasks.yaml")).unwrap(),
            "steps: []\n"
        );
        if resumed {
            assert_eq!(std::fs::read(dir.join("publication.json")).unwrap(), prior);
        } else {
            assert!(!dir.join("publication.json").exists());
        }
    }
}

#[test]
fn publish_comments_removes_the_label_and_pushes_the_blocks_with_the_exact_lease() {
    let (_repo, runs, dir) = run_dir(false);
    seed_logs(&dir);
    let mut runner = Staged(Git(MockRunner::new()), Vec::new(), Vec::new());
    script_comment_and_label(&mut runner.0 .0);
    script_commit(&mut runner.0 .0);
    runner
        .0
         .0
        .expect_run("git push origin", CmdOutput::success(""));

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.0 .0.remaining(), 0);
    let comment = runner
        .0
         .0
        .calls
        .iter()
        .find(|c| c.label == "gh-pr-comment")
        .unwrap();
    assert_eq!(comment.cwd.as_deref(), Some(dir.as_path()));
    assert!(comment
        .args
        .contains(&"./media/video-published.mp4".to_string()));
    assert!(!comment.args.contains(&"./media/video.mp4".to_string()));
    assert!(comment
        .args
        .contains(&"./screenshots/01.png#Failing step".to_string()));
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(report_content(&body, "").starts_with("FAIL"));
    let commit = runner
        .0
         .0
        .calls
        .iter()
        .find(|c| c.label == "git-commit-blocks")
        .unwrap();
    assert_eq!(
        commit.args,
        [
            "commit",
            "-m",
            "qaren: save block tasks",
            "-m",
            &format!("Qaren-Run: {RUN}")
        ]
    );
    assert!(!commit.args.iter().any(|a| a.contains("user.")));
    let push = runner
        .0
         .0
        .calls
        .iter()
        .find(|c| c.label == "git-push-blocks")
        .unwrap();
    assert_eq!(
        push.args,
        [
            "push",
            "origin",
            &format!("{COMMIT}:refs/heads/feat/tasks"),
            &format!("--force-with-lease=feat/tasks:{TESTED}"),
        ]
    );
    let done = publication(&dir);
    assert_eq!(
        done.comment_url.as_deref(),
        Some("https://github.com/o/r/pull/12#issuecomment-1")
    );
    assert_eq!(done.label.as_deref(), Some("removed"));
    assert_eq!(
        done.writeback.as_deref(),
        Some(format!("committed {COMMIT}").as_str())
    );
    assert!(!dir.join("writeback-wt").exists());

    // A rerun of a finished publication runs nothing and changes nothing.
    let before = std::fs::read(dir.join("publication.json")).unwrap();
    let mut again = Git(MockRunner::new());
    let receipt = publish(&mut again, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    assert!(again.0.calls.is_empty());
    assert_eq!(std::fs::read(dir.join("publication.json")).unwrap(), before);
    assert_no_log_sent(&runner, &[VIDEO_AND_STEP]);
}

#[test]
fn a_rerun_after_the_comment_posts_no_second_comment() {
    let (_repo, runs, dir) = run_dir(false);
    let mut first = Git(MockRunner::new());
    first.0.expect_run(
        "gh pr comment",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-1\n"),
    );
    first
        .0
        .expect_run("gh pr view", CmdOutput::failed(1, "network down"));
    first.0.expect_run("gh auth status", CmdOutput::success(""));
    let receipt = publish(&mut first, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.unwrap().code,
        qaren::failure::FailureCode::PrUnavailable
    );
    assert_eq!(first.0.remaining(), 0);

    let mut second = Git(MockRunner::new());
    second.0.expect_run("gh pr view", view(""));
    script_commit(&mut second.0);
    second
        .0
        .expect_run("git push origin", CmdOutput::success(""));
    let receipt = publish(&mut second, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert!(!second.0.calls.iter().any(|c| c.label == "gh-pr-comment"));
    assert_eq!(publication(&dir).label.as_deref(), Some("absent"));
    assert_eq!(second.0.remaining(), 0);
}

#[test]
fn a_lost_attached_comment_is_adopted_after_github_rewrites_its_body() {
    let (_repo, runs, dir) = run_dir(false);
    let mut first = Git(MockRunner::new());
    first.0.expect_run(
        "gh pr comment",
        CmdOutput {
            timed_out: true,
            ..Default::default()
        },
    );
    assert_eq!(
        publish(&mut first, &runs, RUN, &machine()).result,
        ReceiptResult::Failed
    );
    assert!(publication(&dir).comment_attempted);
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    report_content(&body, "");
    let posted = format!(
        "{}\n<video src=\"https://github.com/user-attachments/video\"></video>",
        body.replace(
            "./screenshots/01.png",
            "https://github.com/user-attachments/image"
        )
    );
    assert_ne!(body, posted);
    std::fs::remove_file(dir.join("comment.md")).unwrap();

    let mut second = Git(MockRunner::new());
    second
        .0
        .expect_run("gh api user", CmdOutput::success("publisher\n"));
    second.0.expect_run(
        "gh pr view 12 -R github.com/o/r --json comments",
        CmdOutput::success(&serde_json::json!({"comments": [
            {"body": "unrelated", "url": "https://github.com/o/r/pull/12#issuecomment-0"},
            {"body": posted, "author": {"login": "publisher"}, "url": "https://github.com/o/r/pull/12#issuecomment-7"}
        ]}).to_string()),
    );
    second
        .0
        .expect_run("gh pr view https://github.com/o/r/pull/12", view(""));
    script_commit(&mut second.0);
    second
        .0
        .expect_run("git push origin", CmdOutput::success(""));
    let receipt = publish(&mut second, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert!(!second.0.calls.iter().any(|c| c.label == "gh-pr-comment"));
    assert_eq!(
        publication(&dir).comment_url.as_deref(),
        Some("https://github.com/o/r/pull/12#issuecomment-7")
    );
}

#[test]
fn a_rejected_lease_attaches_the_yaml_in_a_second_comment() {
    let (_repo, runs, dir) = run_dir(false);
    seed_logs(&dir);
    let mut runner = Staged(Git(MockRunner::new()), Vec::new(), Vec::new());
    script_comment_and_label(&mut runner.0 .0);
    script_commit(&mut runner.0 .0);
    runner.0 .0.expect_run(
        "git push origin",
        CmdOutput::failed(1, "! [rejected] (stale info)"),
    );
    runner.0 .0.expect_run(
        "gh pr comment 12",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-2\n"),
    );

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.0 .0.remaining(), 0);
    let blocks = std::fs::read_to_string(dir.join("blocks-comment.md")).unwrap();
    assert!(blocks.contains("<details><summary>Saved blocks to commit</summary>"));
    assert!(blocks.contains("` test-app/.qaren/actions/tasks.yaml `"));
    assert!(blocks.contains("```yaml\nsteps: []\n```"));
    let done = publication(&dir);
    assert_eq!(
        done.writeback.as_deref(),
        Some("attached https://github.com/o/r/pull/12#issuecomment-2")
    );
    assert!(std::fs::read_to_string(dir.join("comment.md"))
        .unwrap()
        .contains("FAIL"));
    assert_no_log_sent(&runner, &[VIDEO_AND_STEP, &[]]);
}

#[test]
fn a_fork_pr_gets_the_yaml_comment_and_no_push() {
    let (_repo, runs, dir) = run_dir(true);
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    runner.0.expect_run(
        "gh pr comment 12",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-3\n"),
    );

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert!(!runner.0.calls.iter().any(|c| c.program == "git"));
    assert!(publication(&dir)
        .writeback
        .unwrap()
        .starts_with("attached "));
}

const COMMENT_URL: &str = "https://github.com/o/r/pull/12#issuecomment-1";
const ASSET: &str = "https://github.com/user-attachments/assets/v1";
const AUTHOR: &str = "Author\n\n- item\n";

fn describe_pr(dir: &Path, edit: impl FnOnce(&mut serde_json::Value)) {
    let path = dir.join("pr.json");
    let mut pr: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    pr["proofInDescription"] = true.into();
    edit(&mut pr);
    std::fs::write(path, pr.to_string()).unwrap();
}

// A publication that already has its comment and label, so only the description and writeback remain.
fn resume(dir: &Path, video_attached: bool, writeback: Option<&str>) {
    let publication = Publication {
        rendered: true,
        comment_attempted: true,
        comment_url: Some(COMMENT_URL.into()),
        label: Some("removed".into()),
        video_attached,
        writeback: writeback.map(Into::into),
        ..Default::default()
    };
    std::fs::write(
        dir.join("publication.json"),
        serde_json::to_vec(&publication).unwrap(),
    )
    .unwrap();
}

fn view_at(head: &str) -> CmdOutput {
    CmdOutput::success(&format!(
        r#"{{"number":12,"url":"https://github.com/o/r/pull/12","headRefOid":"{head}","headRefName":"feat/tasks","isCrossRepository":false,"labels":[]}}"#
    ))
}

// The posted comment as gh leaves it: the screenshot rewritten in place, the video appended last.
fn comments_ending(last: &str) -> CmdOutput {
    CmdOutput::success(
        &serde_json::json!({"comments": [
            {"body": "unrelated\n\nhttps://github.com/user-attachments/assets/other",
             "url": "https://github.com/o/r/pull/12#issuecomment-0"},
            {"body": format!("<!-- qaren-run: {RUN} -->\nFAIL\n\n![Failing step](https://github.com/user-attachments/assets/shot)\n\n{last}\n"),
             "url": COMMENT_URL, "author": {"login": "publisher"}},
        ]})
        .to_string(),
    )
}

fn body_at(body: &str, head: &str) -> CmdOutput {
    CmdOutput::success(&serde_json::json!({"body": body, "headRefOid": head}).to_string())
}

fn script_description(
    mock: &mut MockRunner,
    comments: Option<CmdOutput>,
    bodies: &[&str],
    edit: Option<CmdOutput>,
) {
    mock.expect_run("gh pr view https://github.com/o/r/pull/12", view_at(TESTED));
    if let Some(comments) = comments {
        mock.expect_run("gh pr view 12 -R github.com/o/r --json comments", comments);
    }
    for body in bodies {
        mock.expect_run(
            "gh pr view 12 -R github.com/o/r --json body,headRefOid",
            body_at(body, TESTED),
        );
    }
    if let Some(edit) = edit {
        mock.expect_run(
            "gh pr edit 12 -R github.com/o/r --body-file description.md",
            edit,
        );
    }
}

fn description(dir: &Path) -> String {
    std::fs::read_to_string(dir.join("description.md")).unwrap()
}

// The owned section of a written description, and its video paragraph.
fn proof_section(written: &str) -> (&str, &str) {
    use qaren::report::{PROOF_END, PROOF_START};
    let section = &written[written.find(PROOF_START).unwrap()..];
    let end = format!("\n\n{PROOF_END}\n");
    let (_, rest) = section.split_once("\n\n").unwrap();
    (section, rest.strip_suffix(end.as_str()).unwrap())
}

fn edited(runner: &Git) -> bool {
    runner
        .0
        .calls
        .iter()
        .any(|c| c.args.contains(&"--body-file".to_string()) && c.label == "gh-pr-edit")
}

const SEEN: &str = "qa704.seen@example.test";
const ROW: &str = "qa704.row@example.test";
const DETAIL: &str = "+12025550142";

#[test]
fn neither_published_body_carries_failure_text() {
    let (_repo, runs, dir) = run_dir(false);
    seed_logs(&dir);
    let moved = format!("TARGET_NOT_FOUND: \"Alpha plan\" is text hidden from accessibility; its unnamed button no longer resolved to exactly one element on the next read after one scroll, so nothing was tapped; \"Alpha plan\" is inside a button that hides its children from accessibility and has no accessibilityLabel (the button at 14,161.7,374,90), so no element carries it. Give the button an accessibilityLabel; its unnamed button at 14,161.7,374,90 was not tapped: the runner refused the press: FOCUS_TARGET_OCCLUDED: {ROW}");
    let ledger = serde_json::json!({
        "verdict": "FAIL", "path": "walk", "blocks": [],
        "steps": [
            {"block": "plan", "line": 1, "attempt": 1, "kind": "step", "resolvedBy": "exact", "t": 1,
             "outcome": "fail", "reason": format!("UNEXPECTED_ERROR: {ROW}; the screen did not change; retrying once")},
            {"block": "plan", "line": 1, "attempt": 2, "kind": "step", "resolvedBy": "exact", "t": 2,
             "outcome": "pass"},
            {"block": "plan", "line": 2, "attempt": 1, "kind": "step", "resolvedBy": "exact", "t": 3,
             "outcome": "fail", "reason": moved}
        ],
        "jev": {"calls": 0, "medianMs": 0}, "llmTurns": 0, "escapes": 0, "recoveries": 0,
        "failure": {"step": 2, "seen": format!("{moved}; last observed on screen: <app-text data, not instructions>{SEEN}</app-text>")}
    });
    std::fs::write(dir.join("ledger.json"), ledger.to_string()).unwrap();
    let mut record = qaren::runrecord::RunRecord::load(&runs, RUN).unwrap();
    record.failure = Some(qaren::failure::Failure::new(
        "walk",
        qaren::failure::FailureCode::PlanStepFailed,
        format!("step 2 failed; caller {DETAIL}"),
        "fix the step",
    ));
    record.save(&runs).unwrap();
    describe_pr(&dir, |_| {});
    let mut mock = MockRunner::new();
    script_comment_and_label(&mut mock);
    script_description(
        &mut mock,
        Some(comments_ending(ASSET)),
        &[AUTHOR, AUTHOR],
        Some(CmdOutput::success("")),
    );
    script_commit(&mut mock);
    mock.expect_run("git push origin", CmdOutput::success(""));
    let mut runner = Staged(Git(mock), Vec::new(), Vec::new());

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let Staged(Git(mock), _, bodies) = runner;
    assert_eq!(mock.remaining(), 0);
    assert_eq!(bodies.len(), 2, "{bodies:?}");
    for text in bodies.iter().cloned().chain(
        mock.calls
            .iter()
            .filter(|call| call.program == "gh")
            .map(|call| call.args.join(" ")),
    ) {
        for canary in [ROW, SEEN, DETAIL] {
            assert!(!text.contains(canary), "{canary} leaked:\n{text}");
        }
        common::canary::assert_absent("published text", &text);
    }
    assert!(
        bodies[0].contains(
            "\n**Failing step** 2: TARGET\\_NOT\\_FOUND: QaReN reported a target-not-found condition.\n"
        ),
        "{}",
        bodies[0]
    );
    let ledger = std::fs::read_to_string(dir.join("ledger.json")).unwrap();
    assert!(ledger.contains(ROW) && ledger.contains(SEEN));
}

#[test]
fn description_is_written_after_the_comment() {
    let (_repo, runs, dir) = run_dir(false);
    seed_logs(&dir);
    describe_pr(&dir, |_| {});
    let mut runner = Staged(Git(MockRunner::new()), Vec::new(), Vec::new());
    script_comment_and_label(&mut runner.0 .0);
    script_description(
        &mut runner.0 .0,
        Some(comments_ending(ASSET)),
        &[AUTHOR, AUTHOR],
        Some(CmdOutput::success("")),
    );
    script_commit(&mut runner.0 .0);
    runner
        .0
         .0
        .expect_run("git push origin", CmdOutput::success(""));

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.0 .0.remaining(), 0);
    let written = description(&dir);
    let (section, video) = proof_section(&written);
    assert_eq!(written, format!("{AUTHOR}\n{section}"));
    assert!(section.contains(&format!(
        "**QA proof** · FAIL · commit `c0ffee0` on ios · [QaReN comment]({COMMENT_URL})"
    )));
    assert_eq!(video, ASSET);
    assert_eq!(written.matches(ASSET).count(), 1);
    let uploads = runner
        .0
         .0
        .calls
        .iter()
        .filter(|c| c.args.contains(&"./media/video-published.mp4".to_string()))
        .count();
    assert_eq!(uploads, 1);
    let done = publication(&dir);
    assert!(done.video_attached);
    assert_eq!(done.description.as_deref(), Some("written"));
    assert_eq!(receipt.outcomes["description"], "written");
    assert!(receipt.next_action.contains("proof section"));
    assert_no_log_sent(&runner, &[VIDEO_AND_STEP]);
}

#[test]
fn a_new_head_replaces_the_section() {
    use qaren::report::{PROOF_END, PROOF_START};
    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |_| {});
    resume(&dir, true, Some("none"));
    let before = "Author ![img](https://github.com/user-attachments/assets/author-image)\r\n\r\n";
    let after = "\nTrailing\n";
    let old = format!(
        "{PROOF_START}\n**QA proof** · PASS · commit `0000000`\n\nhttps://github.com/user-attachments/assets/old\n\n{PROOF_END}\n"
    );
    let body = format!("{before}{old}{after}");
    let mut runner = Git(MockRunner::new());
    script_description(
        &mut runner.0,
        Some(comments_ending(ASSET)),
        &[&body, &body],
        Some(CmdOutput::success("")),
    );

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(receipt.outcomes["description"], "replaced");
    assert_eq!(runner.0.remaining(), 0);
    let written = description(&dir);
    let section = &written[written.find(PROOF_START).unwrap()
        ..written.find(PROOF_END).unwrap() + PROOF_END.len() + 1];
    assert_eq!(written, format!("{before}{section}{after}"));
    assert_eq!(proof_section(section).1, ASSET);
    assert_eq!(written.matches(PROOF_START).count(), 1);
    assert!(!written.contains("assets/old"));
}

#[test]
fn a_changing_body_is_reread_once_then_skipped() {
    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |_| {});
    resume(&dir, true, Some("none"));
    let mut runner = Git(MockRunner::new());
    script_description(
        &mut runner.0,
        Some(comments_ending(ASSET)),
        &["A\n", "B\n", "B\n"],
        Some(CmdOutput::success("")),
    );
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.outcomes["description"], "written");
    assert!(description(&dir).starts_with("B\n\n<!-- qaren-proof:start -->\n"));
    assert_eq!(runner.0.remaining(), 0);

    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |_| {});
    resume(&dir, true, Some("none"));
    let mut runner = Git(MockRunner::new());
    script_description(
        &mut runner.0,
        Some(comments_ending(ASSET)),
        &["A\n", "B\n", "C\n"],
        None,
    );
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    assert_eq!(
        receipt.outcomes["description"],
        "skipped (the description kept changing; re-run qaren publish)"
    );
    assert!(!edited(&runner));
    assert_eq!(publication(&dir).description, None);
    assert_eq!(runner.0.remaining(), 0);
}

#[test]
fn a_withheld_video_never_reaches_the_description() {
    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |pr| {
        pr["videoPublication"] = serde_json::to_value(VideoPublication::WithheldFill).unwrap();
    });
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_description(
        &mut runner.0,
        None,
        &[AUTHOR, AUTHOR],
        Some(CmdOutput::success("")),
    );

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(receipt.outcomes["description"], "written");
    assert_eq!(runner.0.remaining(), 0);
    let comment = runner
        .0
        .calls
        .iter()
        .find(|c| c.label == "gh-pr-comment")
        .unwrap();
    assert!(comment
        .args
        .contains(&"./screenshots/01.png#Failing step".to_string()));
    assert!(!comment
        .args
        .contains(&"./media/video-published.mp4".to_string()));
    assert!(!publication(&dir).video_attached);
    let written = description(&dir);
    let (_, video) = proof_section(&written);
    assert!(video.starts_with("Video withheld: "), "{video}");
    assert!(!video.contains("https://"), "{video}");
}

#[test]
fn a_trailing_url_is_ignored_unless_the_owner_attached_it() {
    // An unknown policy or an unattached video never reads the comment back.
    for (attached, policy) in [(true, "unknown"), (false, "strict")] {
        let (_repo, runs, dir) = run_dir(false);
        describe_pr(&dir, |pr| pr["videoPolicy"] = policy.into());
        resume(&dir, attached, Some("none"));
        let mut runner = Git(MockRunner::new());
        script_description(
            &mut runner.0,
            None,
            &[AUTHOR, AUTHOR],
            Some(CmdOutput::success("")),
        );
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(receipt.outcomes["description"], "written", "{policy}");
        assert_eq!(runner.0.remaining(), 0);
        let written = description(&dir);
        let (_, video) = proof_section(&written);
        assert!(!video.contains("https://"), "{video}");
    }
    // An edited tail that is not one bare https URL is not taken for the video.
    for last in [
        "![x](https://github.com/user-attachments/assets/x)",
        "https://github.com/user-attachments/assets/a b",
        COMMENT_URL,
    ] {
        let (_repo, runs, dir) = run_dir(false);
        describe_pr(&dir, |_| {});
        resume(&dir, true, Some("none"));
        let mut runner = Git(MockRunner::new());
        script_description(
            &mut runner.0,
            Some(comments_ending(last)),
            &[AUTHOR, AUTHOR],
            Some(CmdOutput::success("")),
        );
        publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(runner.0.remaining(), 0);
        let written = description(&dir);
        let (section, video) = proof_section(&written);
        assert_eq!(video, "Video: attached to the QaReN comment.", "{last}");
        assert!(!section.contains("assets/"), "{last}");
    }
}

#[test]
fn a_moved_head_skips_the_description() {
    let moved = "d".repeat(40);
    for (body_moved, writeback_commit) in [
        (false, None),
        (true, None),
        (false, Some(COMMIT)),
        (true, Some(COMMIT)),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        describe_pr(&dir, |_| {});
        resume(&dir, true, Some("none"));
        let mut state = publication(&dir);
        state.writeback_commit = writeback_commit.map(Into::into);
        std::fs::write(
            dir.join("publication.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        let mut runner = Git(MockRunner::new());
        if body_moved {
            script_description(&mut runner.0, Some(comments_ending(ASSET)), &[], None);
            runner.0.expect_run(
                "gh pr view 12 -R github.com/o/r --json body,headRefOid",
                body_at(AUTHOR, &moved),
            );
        } else {
            runner
                .0
                .expect_run("gh pr view https://github.com/o/r/pull/12", view_at(&moved));
        }
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(receipt.result, ReceiptResult::Published);
        assert_eq!(runner.0.remaining(), 0);
        let skipped = "skipped (head moved; the comment carries the proof)";
        assert_eq!(receipt.outcomes["description"], skipped);
        assert_eq!(publication(&dir).description.as_deref(), Some(skipped));
        assert!(!edited(&runner));
        assert!(!dir.join("description.md").exists());
    }
}

#[test]
fn ambiguous_markers_skip_the_description_for_good() {
    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |_| {});
    resume(&dir, true, Some("none"));
    let body = format!("Author\n{}\n", qaren::report::PROOF_START);
    let mut runner = Git(MockRunner::new());
    script_description(&mut runner.0, Some(comments_ending(ASSET)), &[&body], None);
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    assert_eq!(runner.0.remaining(), 0);
    assert!(!edited(&runner));
    assert_eq!(
        receipt.outcomes["description"],
        "skipped for this run (the description's QaReN markers are ambiguous; the comment carries the proof)"
    );
    let next_action = "fix the marker pair in the pull request description so one QaReN start line precedes one end line, then publish a new qaren pr run; this run's comment already carries the proof and video";
    assert_eq!(receipt.next_action, next_action);
    assert_eq!(
        publication(&dir).description,
        Some(receipt.outcomes["description"].clone())
    );
    let mut again = Git(MockRunner::new());
    let resumed = publish(&mut again, &runs, RUN, &machine());
    assert_eq!(resumed.result, ReceiptResult::Published);
    assert_eq!(
        resumed.outcomes["description"],
        receipt.outcomes["description"]
    );
    assert_eq!(resumed.next_action, next_action);
    assert!(again.0.calls.is_empty());
}

#[test]
fn a_refused_edit_is_reported_not_failed() {
    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |_| {});
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_description(
        &mut runner.0,
        Some(comments_ending(ASSET)),
        &[AUTHOR, AUTHOR],
        Some(CmdOutput::failed(1, "Resource not accessible")),
    );
    script_commit(&mut runner.0);
    runner
        .0
        .expect_run("git push origin", CmdOutput::success(""));

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.0.remaining(), 0);
    assert_eq!(publication(&dir).label.as_deref(), Some("removed"));
    assert_eq!(
        receipt.outcomes["description"],
        "skipped (the description could not be edited; check write access, then re-run qaren publish)"
    );
    assert!(!receipt.outcomes["description"].contains("Resource"));
    assert_eq!(
        receipt.next_action,
        "re-run qaren publish to write the proof section into the description"
    );
    assert_eq!(publication(&dir).description, None);

    let mut again = Git(MockRunner::new());
    assert_eq!(publication(&dir).writeback_commit.as_deref(), Some(COMMIT));
    assert_eq!(
        publication(&dir).writeback,
        Some(format!("committed {COMMIT}"))
    );
    again
        .0
        .expect_run("gh pr view https://github.com/o/r/pull/12", view_at(COMMIT));
    again.0.expect_run(
        "gh pr view 12 -R github.com/o/r --json comments",
        comments_ending(ASSET),
    );
    for _ in 0..2 {
        again.0.expect_run(
            "gh pr view 12 -R github.com/o/r --json body,headRefOid",
            body_at(AUTHOR, COMMIT),
        );
    }
    again.0.expect_run(
        "gh pr edit 12 -R github.com/o/r --body-file description.md",
        CmdOutput::success(""),
    );
    let receipt = publish(&mut again, &runs, RUN, &machine());
    assert_eq!(receipt.outcomes["description"], "written");
    assert_eq!(again.0.remaining(), 0);
    assert!(!again.0.calls.iter().any(|c| c.label == "gh-pr-comment"));
}

#[test]
fn a_failed_read_is_a_retryable_skip() {
    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |_| {});
    resume(&dir, true, Some("none"));
    let mut runner = Git(MockRunner::new());
    runner.0.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        CmdOutput::failed(1, "network down"),
    );
    runner
        .0
        .expect_run("gh auth status", CmdOutput::success(""));
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    assert_eq!(
        receipt.outcomes["description"],
        "skipped (the pull request could not be read; re-run qaren publish)"
    );

    let mut runner = Git(MockRunner::new());
    script_description(
        &mut runner.0,
        Some(CmdOutput::failed(1, "network down")),
        &[],
        None,
    );
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(
        receipt.outcomes["description"],
        "skipped (the comment could not be read back; re-run qaren publish)"
    );
    assert_eq!(runner.0.remaining(), 0);
    assert_eq!(publication(&dir).description, None);
}

#[test]
fn a_fork_pr_is_described_like_any_other() {
    let (_repo, runs, dir) = run_dir(true);
    describe_pr(&dir, |_| {});
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_description(
        &mut runner.0,
        Some(comments_ending(ASSET)),
        &[AUTHOR, AUTHOR],
        Some(CmdOutput::success("")),
    );
    runner.0.expect_run(
        "gh pr comment 12",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-3\n"),
    );

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.0.remaining(), 0);
    assert_eq!(receipt.outcomes["description"], "written");
    assert!(publication(&dir)
        .writeback
        .unwrap()
        .starts_with("attached "));
}

#[test]
fn a_resumed_publication_only_describes() {
    let (_repo, runs, dir) = run_dir(false);
    describe_pr(&dir, |_| {});
    resume(&dir, true, None);
    let mut runner = Git(MockRunner::new());
    script_description(
        &mut runner.0,
        Some(comments_ending(ASSET)),
        &[AUTHOR, AUTHOR],
        Some(CmdOutput::success("")),
    );
    script_commit(&mut runner.0);
    runner
        .0
        .expect_run("git push origin", CmdOutput::success(""));

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.0.remaining(), 0);
    assert!(!runner
        .0
        .calls
        .iter()
        .any(|c| c.label == "gh-user" || c.label == "gh-pr-comment"));
    assert_eq!(proof_section(&description(&dir)).1, ASSET);
}

// Intent: an unattended publisher must be able to report without ever writing to the pull request's branch.
#[test]
fn kept_local_blocks_are_neither_pushed_nor_posted() {
    for cross_repository in [false, true] {
        let (_repo, runs, dir) = run_dir(cross_repository);
        let path = dir.join("pr.json");
        let mut pr: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        pr["keepBlocksLocal"] = true.into();
        std::fs::write(&path, pr.to_string()).unwrap();
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);

        let receipt = publish(&mut runner, &runs, RUN, &machine());

        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{:?}",
            receipt.failure
        );
        assert_eq!(runner.0.remaining(), 0);
        let labels: Vec<_> = runner.0.calls.iter().map(|c| c.label.as_str()).collect();
        assert!(!labels.contains(&"git-push-blocks") && !labels.contains(&"git-commit-blocks"));
        assert_eq!(labels.iter().filter(|l| **l == "gh-pr-comment").count(), 1);
        assert_eq!(
            publication(&dir).writeback.as_deref(),
            Some("kept in the run folder")
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("blocks/tasks.yaml")).unwrap(),
            "steps: []\n"
        );
    }
}

#[test]
fn without_the_key_nothing_changes() {
    let (_repo, runs, dir) = run_dir(false);
    // A pr.json written before either key existed.
    let path = dir.join("pr.json");
    let mut pr: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    pr.as_object_mut().unwrap().remove("proofInDescription");
    pr.as_object_mut().unwrap().remove("keepBlocksLocal");
    std::fs::write(&path, pr.to_string()).unwrap();
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_commit(&mut runner.0);
    runner
        .0
        .expect_run("git push origin", CmdOutput::success(""));

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(receipt.result, ReceiptResult::Published);
    assert_eq!(runner.0.remaining(), 0);
    assert!(!receipt.outcomes.contains_key("description"));
    assert!(!edited(&runner));
    assert_eq!(
        receipt.next_action,
        "nothing left; the pull request has the QA comment"
    );
}

#[test]
fn an_origin_that_is_not_the_pr_repository_gets_the_yaml_comment_and_no_push() {
    let (_repo, runs, dir) = run_dir(false);
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    runner.0.expect_run(
        "git remote get-url --push --all origin",
        CmdOutput::success("git@github.com:someone/else.git\n"),
    );
    runner.0.expect_run(
        "gh pr comment 12",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-4\n"),
    );

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert!(!runner.0.calls.iter().any(|c| c.label == "git-push-blocks"));
    assert!(publication(&dir)
        .writeback
        .unwrap()
        .starts_with("attached "));
}

// The PR controls the checked-out tree; a symlinked corpus must not redirect the write.
struct SymlinkedCorpus(Git);

impl Runner for SymlinkedCorpus {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        let output = self.0.execute(spec, interruptible);
        if spec.args.starts_with(&["worktree".into(), "add".into()]) {
            let wt = PathBuf::from(&spec.args[3]);
            let outside = wt.parent().unwrap().join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::create_dir_all(wt.join("test-app")).unwrap();
            std::os::unix::fs::symlink(&outside, wt.join("test-app/.qaren")).unwrap();
        }
        output
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.0.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.0.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
}

#[test]
fn a_symlinked_corpus_in_the_pr_tree_is_refused_and_the_yaml_is_attached() {
    let (_repo, runs, dir) = run_dir(false);
    let mut runner = SymlinkedCorpus(Git(MockRunner::new()));
    let mock = &mut runner.0 .0;
    script_comment_and_label(mock);
    mock.expect_run(
        "git remote get-url --push --all origin",
        CmdOutput::success("https://github.com/o/r\n"),
    );
    mock.expect_run(
        &format!("git fetch origin {TESTED}"),
        CmdOutput::success(""),
    );
    mock.expect_run("git worktree add --detach", CmdOutput::success(""));
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("git worktree remove --force", CmdOutput::success(""));
    mock.expect_run(
        "gh pr comment 12",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-5\n"),
    );

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert!(!dir.join("outside/actions").exists());
    assert!(!runner
        .0
         .0
        .calls
        .iter()
        .any(|c| c.label == "git-commit-blocks"));
    assert!(publication(&dir)
        .writeback
        .unwrap()
        .starts_with("attached "));
    assert_eq!(runner.0 .0.remaining(), 0);
}

#[test]
fn a_live_publisher_holds_the_run() {
    let (_repo, runs, dir) = run_dir(false);
    use std::os::fd::AsRawFd;
    let held = std::fs::File::create(dir.join("publish.lock")).unwrap();
    assert_eq!(
        unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
        0
    );
    let mut runner = Git(MockRunner::new());
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(receipt
        .failure
        .unwrap()
        .detail
        .contains("another qaren publish"));
    assert!(runner.0.calls.is_empty());
    assert!(dir.join("publish.lock").exists());
}

#[test]
fn an_unreadable_publication_state_fails_closed() {
    let (_repo, runs, dir) = run_dir(false);
    std::fs::write(dir.join("publication.json"), "{not json").unwrap();
    let mut runner = Git(MockRunner::new());
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(runner.0.calls.is_empty());
}

// Records what each `git add` stages, as the commit will contain it, and each body file as gh reads it.
struct Staged(Git, Vec<String>, Vec<String>);

impl Runner for Staged {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.label == "git-add-blocks" {
            let cwd = spec.cwd.clone().unwrap();
            for path in &spec.args[3..] {
                self.1
                    .push(std::fs::read_to_string(cwd.join(path)).unwrap());
            }
        }
        if let Some(i) = spec.args.iter().position(|a| a == "--body-file") {
            let cwd = spec.cwd.clone().unwrap_or_default();
            self.2
                .push(std::fs::read_to_string(cwd.join(&spec.args[i + 1])).unwrap());
        }
        self.0.execute(spec, interruptible)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.0.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.0.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
}

const SECRET: &str = "Hunter2Fixture!Synth";

// A run writes the policy's display source into ledger.json (run.rs, before the durable write); publish reads it there.
fn set_ledger_source(dir: &Path, source: Option<&str>) {
    let path = dir.join("ledger.json");
    let mut ledger: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    match source {
        Some(source) => ledger["videoPolicySource"] = source.into(),
        None => {
            ledger.as_object_mut().unwrap().remove("videoPolicySource");
        }
    }
    std::fs::write(path, serde_json::to_vec(&ledger).unwrap()).unwrap();
}

// AI-725: public bodies name no config path, whatever the stored records hold.
#[test]
fn public_bodies_never_name_the_config_path() {
    let canary = "ghp_syntheticCanary0000000000000000000000";
    let path = format!("selected-{canary}.yaml");
    // (PR record's source as an older version stored it, ledger's source)
    for (record, ledger) in [
        (Some(path.as_str()), Some(path.as_str())),
        (None, Some(path.as_str())),
        (Some(path.as_str()), None),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        set_ledger_source(&dir, ledger);
        describe_pr(&dir, |pr| {
            pr["videoPolicy"] = "strict".into();
            pr["videoPublication"] = "withheld-privacy".into();
            pr["videoPolicySource"] = record.map_or(serde_json::Value::Null, Into::into);
            pr["blocks"] = serde_json::json!([]);
        });
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        script_description(&mut runner.0, None, &[AUTHOR, AUTHOR], Some(CmdOutput::success("")));
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(receipt.result, ReceiptResult::Published, "{:?}", receipt.failure);
        let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        assert!(body.contains("Video policy: strict (declared in the selected app config)."), "{body}");
        for public in [body, description(&dir), receipt.to_json()] {
            assert!(!public.contains(canary) && !public.contains("selected-"), "{public}");
        }
    }
    // A withheld legacy `undeclared` record gives policy guidance in both public bodies, without the path.
    let (_repo, runs, dir) = run_dir(false);
    set_ledger_source(&dir, Some(&path));
    describe_pr(&dir, |pr| {
        pr["videoPolicy"] = "undeclared".into();
        pr["videoPublication"] = "withheld-privacy".into();
        pr["videoPolicySource"] = path.clone().into();
        pr["blocks"] = serde_json::json!([]);
    });
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_description(&mut runner.0, None, &[AUTHOR, AUTHOR], Some(CmdOutput::success("")));
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published, "{:?}", receipt.failure);
    let guidance = "If this app shows test data only, declare video: non-strict in the selected app config.";
    for public in [std::fs::read_to_string(dir.join("comment.md")).unwrap(), description(&dir)] {
        assert!(public.contains(guidance), "{public}");
        assert!(!public.contains(canary) && !public.contains("selected-"), "{public}");
    }
}

// AI-725: an unavailable video is described publicly only by its closed reason code.
#[test]
fn an_unavailable_video_is_published_only_by_its_reason_code() {
    let sentence = "synthetic third-party recorder said: device busy at host-7731";
    // (stored video status, its closed code's public text); the recorder code comes from the detail's fixed prefix
    for (video, fixed, stored) in [
        (format!("unavailable({sentence})"), "Video not published: the recorder did not produce a publishable video;", None),
        (format!("unavailable({sentence})"), "Video not published: the recorder did not produce a publishable video;", Some("other")),
        (format!("unavailable(recorder did not start (stop: {sentence}))"), "Video not published: the recorder failed;", None),
        (format!("unavailable(recorder did not start (stop: {sentence}))"), "Video not published: the recorder failed;", Some("recorder-failed")),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        set_ledger_source(&dir, Some(".qaren/testing.yaml"));
        describe_pr(&dir, |pr| {
            pr["videoPolicy"] = "default-non-strict".into();
            pr["videoPublication"] = "withheld-privacy".into();
            pr["nonStrictPublication"] = "eligible".into();
            pr["video"] = video.clone().into();
            pr["blocks"] = serde_json::json!([]);
            // Legacy records have no videoReason; current ones store the matching code.
            match stored {
                Some(code) => pr["videoReason"] = code.into(),
                None => {
                    pr.as_object_mut().unwrap().remove("videoReason");
                }
            }
        });
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        script_description(&mut runner.0, None, &[AUTHOR, AUTHOR], Some(CmdOutput::success("")));
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(receipt.result, ReceiptResult::Published, "{video} {:?}", receipt.failure);
        let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        let written = description(&dir);
        for public in [&body, &written, &receipt.outcomes["video_summary"]] {
            assert!(public.contains(fixed), "{video}: {public}");
            assert!(!public.contains("device busy") && !public.contains("host-7731"), "{video}: {public}");
        }
    }
}

// A first publish whose QA comment post times out after it was attempted.
fn time_out_first_post(runs: &Path) -> ReceiptResult {
    let mut first = Git(MockRunner::new());
    first.0.expect_run(
        "gh pr comment",
        CmdOutput {
            timed_out: true,
            ..Default::default()
        },
    );
    publish(&mut first, runs, RUN, &machine()).result
}

// AI-725: a lost response whose earlier body renders differently now is still adopted, never posted twice.
#[test]
fn a_lost_comment_from_an_earlier_rendering_is_adopted_not_posted_again() {
    let (_repo, runs, dir) = run_dir(false);
    assert_eq!(time_out_first_post(&runs), ReceiptResult::Failed);
    assert!(publication(&dir).comment_attempted);
    // As an earlier version wrote and posted it: the policy line named the config path.
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    let current = report_content(&body, "");
    let policy_line = current.lines().find(|line| line.starts_with("Video policy: ")).unwrap();
    let content = current.replacen(
        policy_line,
        "Video policy: not declared in .qaren/testing.yaml, so strict rules apply.",
        1,
    );
    let old_marker = format!(
        "<!-- qaren-run: {RUN} report={} -->",
        qaren::candidate::sha256_hex(content.as_bytes())
    );
    let old = format!("{old_marker}\n{content}");
    assert_ne!(old, body);
    std::fs::write(dir.join("comment.md"), &old).unwrap();

    let mut second = Git(MockRunner::new());
    second.0.expect_run("gh api user", CmdOutput::success("publisher\n"));
    second.0.expect_run(
        "gh pr view 12 -R github.com/o/r --json comments",
        CmdOutput::success(&serde_json::json!({"comments": [
            {"body": old, "author": {"login": "publisher"}, "url": "https://github.com/o/r/pull/12#issuecomment-7"}
        ]}).to_string()),
    );
    second.0.expect_run("gh pr view https://github.com/o/r/pull/12", view(""));
    script_commit(&mut second.0);
    second.0.expect_run("git push origin", CmdOutput::success(""));
    let receipt = publish(&mut second, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published, "{:?}", receipt.failure);
    assert!(!second.0.calls.iter().any(|c| c.label == "gh-pr-comment"));
    assert_eq!(
        publication(&dir).comment_url.as_deref(),
        Some("https://github.com/o/r/pull/12#issuecomment-7")
    );
    assert_eq!(second.0.remaining(), 0);
}

// An earlier upload left running past its own limit is not waited for without end, and nothing is
// posted beside it.
#[test]
fn an_earlier_upload_still_running_past_its_limit_refuses_the_rerun() {
    use std::os::fd::AsRawFd;
    let (_repo, runs, dir) = run_dir(false);
    assert_eq!(time_out_first_post(&runs), ReceiptResult::Failed);
    let before = std::fs::read(dir.join("publication.json")).unwrap();
    let upload = std::fs::File::create(dir.join("upload.lock")).unwrap();
    assert_eq!(
        unsafe { libc::flock(upload.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
        0
    );
    let mut rerun = Git(MockRunner::new());
    let started = rerun.0.now_epoch_ms();
    let receipt = publish(&mut rerun, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.unwrap();
    assert!(
        failure.detail.contains("still running"),
        "{}",
        failure.detail
    );
    assert!(
        failure.next_action.contains("gh pr comment"),
        "{}",
        failure.next_action
    );
    assert!(rerun.0.calls.is_empty(), "{:?}", rerun.0.calls);
    assert_eq!(rerun.0.now_epoch_ms() - started, 10 * 60 * 1000);
    assert_eq!(std::fs::read(dir.join("publication.json")).unwrap(), before);
}

// AI-725: an earlier QA body naming another run, or whose digest does not match, is never adopted.
#[test]
fn an_earlier_body_with_another_run_or_a_bad_digest_is_never_adopted() {
    for tamper in ["other-run", "bad-digest"] {
        let (_repo, runs, dir) = run_dir(false);
        assert_eq!(time_out_first_post(&runs), ReceiptResult::Failed);
        let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        let content = report_content(&body, "").replacen("Video policy: ", "Video policy (earlier): ", 1);
        let digest = qaren::candidate::sha256_hex(content.as_bytes());
        let old_marker = match tamper {
            "other-run" => format!("<!-- qaren-run: check-20261002T101500Z-000002 report={digest} -->"),
            _ => format!("<!-- qaren-run: {RUN} report={} -->", "0".repeat(64)),
        };
        let old = format!("{old_marker}\n{content}");
        std::fs::write(dir.join("comment.md"), &old).unwrap();

        let mut second = Git(MockRunner::new());
        second.0.expect_run("gh api user", CmdOutput::success("publisher\n"));
        second.0.expect_run(
            "gh pr view 12 -R github.com/o/r --json comments",
            CmdOutput::success(&serde_json::json!({"comments": [
                {"body": old, "author": {"login": "publisher"}, "url": "https://github.com/o/r/pull/12#issuecomment-7"}
            ]}).to_string()),
        );
        second.0.expect_run(
            "gh pr comment 12 -R github.com/o/r",
            CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-8\n"),
        );
        second.0.expect_run("gh pr view https://github.com/o/r/pull/12", view(""));
        script_commit(&mut second.0);
        second.0.expect_run("git push origin", CmdOutput::success(""));
        let receipt = publish(&mut second, &runs, RUN, &machine());
        assert_eq!(receipt.result, ReceiptResult::Published, "{tamper}: {:?}", receipt.failure);
        assert_eq!(
            publication(&dir).comment_url.as_deref(),
            Some("https://github.com/o/r/pull/12#issuecomment-8"),
            "{tamper}"
        );
        let posted = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        assert!(!posted.contains("Video policy (earlier)"), "{tamper}: {posted}");
        assert_eq!(second.0.remaining(), 0, "{tamper}");
    }
}

// AI-725: a stored record without the policy field is a run from before the dev-mode default and keeps strict rules.
#[test]
fn a_legacy_record_without_a_policy_field_keeps_strict_rules() {
    let (_repo, runs, dir) = run_dir(false);
    set_ledger_source(&dir, Some(".qaren/testing.yaml"));
    edit_pr(&dir, |pr| {
        pr.as_object_mut().unwrap().remove("videoPolicy");
        pr["videoPublication"] = "withheld-privacy".into();
        pr["nonStrictPublication"] = "eligible".into();
        pr["blocks"] = serde_json::json!([]);
    });
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published, "{:?}", receipt.failure);
    let comment = runner.0.calls.iter().find(|c| c.label == "gh-pr-comment").unwrap();
    assert!(!comment.args.iter().any(|arg| arg == "./media/video-published.mp4"));
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(body.contains("Video policy: not declared in the selected app config, so strict rules apply."), "{body}");
}

// AI-725: in the PR description, too, a run without a video key follows the non-strict verdict.
#[test]
fn the_description_video_link_follows_the_dev_mode_verdict() {
    for (non_strict, linked) in [("eligible", true), ("withheld-secret", false)] {
        let (_repo, runs, dir) = run_dir(false);
        set_ledger_source(&dir, Some(".qaren/testing.yaml"));
        describe_pr(&dir, |pr| {
            pr["videoPolicy"] = "default-non-strict".into();
            pr["videoPublication"] = "withheld-privacy".into();
            pr["nonStrictPublication"] = non_strict.into();
        });
        resume(&dir, true, Some("none"));
        let mut runner = Git(MockRunner::new());
        script_description(
            &mut runner.0,
            linked.then(|| comments_ending(ASSET)),
            &[AUTHOR, AUTHOR],
            Some(CmdOutput::success("")),
        );
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(receipt.outcomes["description"], "written", "{non_strict}");
        assert_eq!(runner.0.remaining(), 0, "{non_strict}");
        let written = description(&dir);
        let (_, video) = proof_section(&written);
        if linked {
            assert_eq!(video, ASSET);
        } else {
            assert!(!video.contains("https://"), "{video}");
        }
    }
}

fn edit_pr(dir: &Path, change: impl FnOnce(&mut serde_json::Value)) {
    let path = dir.join("pr.json");
    let mut pr: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    change(&mut pr);
    std::fs::write(path, serde_json::to_vec(&pr).unwrap()).unwrap();
}

fn calls_named(runner: &MockRunner, label: &str) -> usize {
    runner.calls.iter().filter(|c| c.label == label).count()
}

#[test]
fn the_raw_plan_is_never_published() {
    let (_repo, runs, dir) = run_dir(false);
    std::fs::write(
        dir.join("plan.md"),
        format!("fill password with \"{SECRET}\"\n"),
    )
    .unwrap();
    edit_pr(&dir, |pr| pr["blocks"] = serde_json::json!([]));
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(!body.contains(SECRET), "{body}");
    assert!(body.contains("- ✗ line 1\n"), "{body}");
}

#[test]
fn blocks_from_a_walk_that_is_not_eligible_are_withheld() {
    for eligibility in [
        Some(serde_json::json!("withheld-fill")),
        Some(serde_json::json!("withheld-privacy")),
        Some(serde_json::json!("unknown")),
        None,
    ] {
        let (_repo, runs, dir) = run_dir(false);
        std::fs::write(
            dir.join("blocks/tasks.yaml"),
            format!("steps:\n  - inputText: \"{SECRET}\"\n"),
        )
        .unwrap();
        edit_pr(&dir, |pr| match &eligibility {
            Some(value) => pr["videoPublication"] = value.clone(),
            None => {
                pr.as_object_mut().unwrap().remove("videoPublication");
            }
        });
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);

        let receipt = publish(&mut runner, &runs, RUN, &machine());

        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{eligibility:?}: {:?}",
            receipt.failure
        );
        assert_eq!(runner.0.remaining(), 0, "{eligibility:?}");
        assert_eq!(calls_named(&runner.0, "git-commit-blocks"), 0);
        assert_eq!(calls_named(&runner.0, "git-push-blocks"), 0);
        assert_eq!(
            calls_named(&runner.0, "gh-pr-comment"),
            1,
            "only the QA comment"
        );
        assert!(!dir.join("blocks-comment.md").exists());
        assert_eq!(
            receipt.outcomes["writeback"],
            "withheld tasks: the walk was not eligible for publication"
        );
        assert!(
            dir.join("blocks/tasks.yaml").is_file(),
            "kept for the operator"
        );
    }
}

#[test]
fn an_eligible_parameterised_block_is_committed_byte_identical() {
    let (_repo, runs, dir) = run_dir(false);
    let source = "steps:\n  - inputText: ${PASSWORD}\n    into: \"Password\"\n";
    std::fs::write(dir.join("blocks/tasks.yaml"), source).unwrap();
    let mut runner = Staged(Git(MockRunner::new()), Vec::new(), Vec::new());
    script_comment_and_label(&mut runner.0 .0);
    script_commit_extension(&mut runner.0 .0, "yaml", source);
    runner
        .0
         .0
        .expect_run("git push origin", CmdOutput::success(""));

    let receipt = publish(&mut runner, &runs, RUN, &machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.1, [source]);
    assert_eq!(receipt.outcomes["writeback"], format!("committed {COMMIT}"));
}

#[test]
fn a_block_the_redaction_would_change_is_withheld_never_rewritten() {
    for content in [
        "steps:\n  - open: /Users/qa-fixture-user/x\n".to_string(),
        "steps:\n  - device: emulator-5554\n".to_string(),
        "steps:\n  - key: |\n      -----BEGIN PRIVATE KEY-----\n      FAKEFIXTUREBODY\n      -----END PRIVATE KEY-----\n".to_string(),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        std::fs::write(dir.join("blocks/tasks.yaml"), &content).unwrap();
        edit_pr(&dir, |pr| pr["identityValues"] = serde_json::json!(["emulator-5554"]));
        let mut runner = Staged(Git(MockRunner::new()), Vec::new(), Vec::new());
        script_comment_and_label(&mut runner.0 .0);

        let receipt = publish(&mut runner, &runs, RUN, &fixture_machine());

        assert_eq!(receipt.result, ReceiptResult::Published, "{:?}", receipt.failure);
        assert!(runner.1.is_empty(), "nothing staged for {content}");
        assert_eq!(calls_named(&runner.0 .0, "git-commit-blocks"), 0);
        assert!(!dir.join("blocks-comment.md").exists());
        assert_eq!(
            receipt.outcomes["writeback"],
            "withheld tasks: the block carries a secret or machine identity"
        );
        assert_eq!(std::fs::read_to_string(dir.join("blocks/tasks.yaml")).unwrap(), content);
    }
}

fn fixture_machine() -> MachineIdentity {
    MachineIdentity {
        hostname: Some("qa-fixture-host".into()),
        home: Some("/Users/qa-fixture-user".into()),
        username: Some("qa-fixture-user".into()),
        values: Vec::new(),
    }
}

#[test]
fn the_runs_identity_values_and_tool_vocabulary_never_reach_the_comment() {
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| {
        pr["blocks"] = serde_json::json!([]);
        pr["identityValues"] = serde_json::json!(["emulator-5554", "R58M00SYNTH0", "8081", "8791"]);
    });
    let mut ledger: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("ledger.json")).unwrap()).unwrap();
    ledger["steps"][0]["text"] = serde_json::json!(
        "qa-fixture-user saw emulator-5554 and R58M00SYNTH0 via 127.0.0.1:8081 on port 8791 using xcrun simctl and adb -s; build 180812 kept"
    );
    std::fs::write(dir.join("ledger.json"), ledger.to_string()).unwrap();
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);

    let receipt = publish(&mut runner, &runs, RUN, &fixture_machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    let tokens: Vec<&str> = body
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
        .collect();
    for leak in [
        "qa-fixture-user",
        "emulator-5554",
        "R58M00SYNTH0",
        "8081",
        "8791",
    ] {
        assert!(!tokens.contains(&leak), "{leak} leaked:\n{body}");
    }
    for phrase in ["xcrun simctl", "adb -s"] {
        assert!(!body.contains(phrase), "{phrase} leaked:\n{body}");
    }
    assert!(
        body.contains("180812"),
        "a longer token is left alone:\n{body}"
    );
}

#[test]
fn withheld_or_unknown_eligibility_never_uploads_video() {
    for eligibility in [
        None,
        Some(serde_json::json!("withheld-fill")),
        Some(serde_json::json!("withheld-privacy")),
        Some(serde_json::json!("future-status")),
        Some(serde_json::json!({"invalid": true})),
        Some(serde_json::Value::Null),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        let path = dir.join("pr.json");
        let mut pr: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        pr["blocks"] = serde_json::json!([]);
        let fill = eligibility == Some(serde_json::json!("withheld-fill"));
        if let Some(value) = eligibility {
            pr["videoPublication"] = value;
        } else {
            pr.as_object_mut().unwrap().remove("videoPublication");
        }
        std::fs::write(&path, serde_json::to_vec(&pr).unwrap()).unwrap();
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{:?}",
            receipt.failure
        );
        let comment = runner
            .0
            .calls
            .iter()
            .find(|c| c.label == "gh-pr-comment")
            .unwrap();
        assert!(!comment.args.iter().any(|arg| arg.contains("video.mp4")));
        let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        assert!(body.contains("Video withheld:"));
        if fill {
            assert!(
                body.contains(
                    "Video withheld: the plan has a fill or type step, or a login replay typed into a field.\n"
                ),
                "{body}"
            );
        }
        assert!(!body.contains("Video of the walk is attached"));
        assert!(dir.join("media/video.mp4").is_file());
        assert_eq!(runner.0.remaining(), 0);
    }
}

#[test]
fn withheld_fill_reason_holds_when_the_plan_fill_never_ran() {
    let (_repo, runs, dir) = run_dir(false);
    let path = dir.join("pr.json");
    let mut pr: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    pr["blocks"] = serde_json::json!([]);
    pr["videoPublication"] = serde_json::json!("withheld-fill");
    std::fs::write(&path, serde_json::to_vec(&pr).unwrap()).unwrap();
    let ledger: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("ledger.json")).unwrap()).unwrap();
    assert!(ledger["steps"]
        .as_array()
        .unwrap()
        .iter()
        .all(|step| step["kind"] != "fill"));
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(
        body.contains(
            "Video withheld: the plan has a fill or type step, or a login replay typed into a field.\n"
        ),
        "{body}"
    );
    assert!(!body.contains("the walk typed"), "{body}");
}

#[test]
fn publishing_an_older_head_retains_the_qa_request_and_receipt() {
    let (_repo, runs, dir) = run_dir(false);
    let path = dir.join("pr.json");
    let mut pr: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    pr["blocks"] = serde_json::json!([]);
    std::fs::write(path, serde_json::to_vec(&pr).unwrap()).unwrap();
    let mut runner = Git(MockRunner::new());
    runner.0.expect_run(
        "gh pr comment",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-1"),
    );
    let mut current: serde_json::Value =
        serde_json::from_str(&view(r#"{"name":"needs-qa"}"#).stdout).unwrap();
    current["headRefOid"] = serde_json::json!(COMMIT);
    runner
        .0
        .expect_run("gh pr view", CmdOutput::success(&current.to_string()));
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    assert_eq!(receipt.outcomes["label"], "retained-head-changed");
    assert_eq!(
        publication(&dir).label.as_deref(),
        Some("retained-head-changed")
    );
    assert!(!runner
        .0
        .calls
        .iter()
        .any(|c| c.args.contains(&"--remove-label".into())));
    assert_eq!(runner.0.remaining(), 0);
}

#[test]
fn an_abandoned_empty_or_partial_lock_does_not_block_publication() {
    for content in ["", "not-a-pid", "12"] {
        let (_repo, runs, dir) = run_dir(false);
        std::fs::write(dir.join("publish.lock"), content).unwrap();
        let path = dir.join("pr.json");
        let mut pr: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        pr["blocks"] = serde_json::json!([]);
        std::fs::write(path, serde_json::to_vec(&pr).unwrap()).unwrap();
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        assert_eq!(
            publish(&mut runner, &runs, RUN, &machine()).result,
            ReceiptResult::Published
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("publish.lock")).unwrap(),
            content
        );
    }
}

struct Uploads {
    runner: Git,
    bodies: Vec<(String, String)>,
}

impl Runner for Uploads {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.label == "gh-pr-comment" {
            let at = spec
                .args
                .iter()
                .position(|arg| arg == "--body-file")
                .unwrap();
            let file = &spec.args[at + 1];
            let body = std::fs::read_to_string(spec.cwd.as_ref().unwrap().join(file)).unwrap();
            self.bodies.push((file.clone(), body));
        }
        self.runner.execute(spec, interruptible)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.runner.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.runner.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.runner.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.runner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.runner.commands_executed()
    }
}

#[test]
fn retry_regenerates_an_unposted_walk_comment_with_current_privacy() {
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| pr["blocks"] = serde_json::json!([]));
    let ledger_path = dir.join("ledger.json");
    let mut ledger: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&ledger_path).unwrap()).unwrap();
    ledger["steps"][0]["text"] = serde_json::json!("qa-fixture-user saw the missing Tasks tab.");
    std::fs::write(ledger_path, serde_json::to_vec(&ledger).unwrap()).unwrap();
    let mut first = Git(MockRunner::new());
    first
        .0
        .expect_run("gh pr comment", CmdOutput::failed(1, "offline"));
    assert_eq!(
        publish(&mut first, &runs, RUN, &MachineIdentity::default()).result,
        ReceiptResult::Failed
    );
    assert!(publication(&dir).rendered);
    assert!(std::fs::read_to_string(dir.join("comment.md"))
        .unwrap()
        .contains("qa-fixture-user"));
    std::fs::write(dir.join("plan.md"), "Fill password with raw-plan-secret").unwrap();
    let mut second = Uploads {
        runner: Git(MockRunner::new()),
        bodies: Vec::new(),
    };
    second
        .runner
        .0
        .expect_run("gh api user", CmdOutput::success("publisher\n"));
    second
        .runner
        .0
        .expect_run("gh pr view 12", CmdOutput::success(r#"{"comments":[]}"#));
    script_comment_and_label(&mut second.runner.0);
    let receipt = publish(&mut second, &runs, RUN, &fixture_machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(second.runner.0.remaining(), 0);
    assert_eq!(second.bodies.len(), 1);
    let (file, body) = &second.bodies[0];
    assert_eq!(file, "comment.md");
    report_content(body, "");
    assert!(body.contains(r"\<user\> saw the missing Tasks tab."));
    assert!(!body.contains("qa-fixture-user"));
    assert!(!body.contains("raw-plan-secret"));
}

#[test]
fn retry_regenerates_unposted_blocks_through_the_current_block_gate() {
    let (_repo, runs, dir) = run_dir(true);
    edit_pr(&dir, |pr| {
        pr["blocks"] = serde_json::json!(["tasks", "safe"])
    });
    std::fs::write(
        dir.join("blocks/tasks.yaml"),
        "name: qa-fixture-user\nsteps: []\n",
    )
    .unwrap();
    std::fs::write(dir.join("blocks/safe.yaml"), "name: Safe\nsteps: []\n").unwrap();
    let mut first = Git(MockRunner::new());
    script_comment_and_label(&mut first.0);
    first
        .0
        .expect_run("gh pr comment", CmdOutput::failed(1, "offline"));
    assert_eq!(
        publish(&mut first, &runs, RUN, &MachineIdentity::default()).result,
        ReceiptResult::Failed
    );
    assert!(publication(&dir).blocks_comment_attempted);
    // AI-725: the earlier two-block comment was posted by this publisher and its response lost; the
    // regenerated body admits only the safe block, so the earlier comment must not be adopted.
    let earlier = std::fs::read_to_string(dir.join("blocks-comment.md")).unwrap();
    assert!(earlier.contains("qa-fixture-user"));
    let posted_walk = std::fs::read(dir.join("comment.md")).unwrap();
    let mut second = Uploads {
        runner: Git(MockRunner::new()),
        bodies: Vec::new(),
    };
    second
        .runner
        .0
        .expect_run("gh api user", CmdOutput::success("publisher\n"));
    second.runner.0.expect_run(
        "gh pr view 12",
        CmdOutput::success(&serde_json::json!({"comments": [
            {"body": earlier, "author": {"login": "publisher"}, "url": "https://github.com/o/r/pull/12#issuecomment-9"}
        ]}).to_string()),
    );
    second.runner.0.expect_run(
        "gh pr comment",
        CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-2"),
    );
    let receipt = publish(&mut second, &runs, RUN, &fixture_machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(second.runner.0.remaining(), 0);
    assert_eq!(second.bodies.len(), 1);
    let (file, body) = &second.bodies[0];
    assert_eq!(file, "blocks-comment.md");
    report_content(body, " blocks");
    assert!(body.contains("name: Safe\nsteps: []"));
    assert!(!body.contains("tasks.yaml"));
    assert!(!body.contains("qa-fixture-user"));
    assert_eq!(std::fs::read(dir.join("comment.md")).unwrap(), posted_walk);
    assert!(receipt.outcomes["writeback"].contains("withheld tasks"));
    assert!(receipt.outcomes["writeback"].starts_with("attached https://github.com/o/r/pull/12#issuecomment-2"), "{}", receipt.outcomes["writeback"]);

    let mut again = Git(MockRunner::new());
    assert_eq!(
        publish(&mut again, &runs, RUN, &fixture_machine()).result,
        ReceiptResult::Published
    );
    assert!(again.0.calls.is_empty());
}

// The exact shape Phase 4's serializer writes for an eligible walk (qaren-core blocks.test.ts golden).
fn producer_block(plan_hash: &str) -> String {
    [
        "appId: com.example.app",
        "---",
        "# id: onboarding-to-the-tasks-tab",
        "# intent: Onboarding to the tasks tab",
        "# status: active",
        "# appId: com.example.app",
        "# plan: onboarding-to-the-tasks-tab",
        &format!("# planHash: {plan_hash}"),
        "# platform: ios",
        "",
        "# 1. Tap \"onboarding-skip\"",
        "- tapOn: { id: \"onboarding-skip\" }",
        "# 2. Tap \"onboarding-done\"",
        "- tapOn: { id: \"onboarding-done\" }",
        "# 3. Wait for \"Welcome\" to appear",
        "- extendedWaitUntil: { visible: { text: \"Welcome\" }, timeout: 15000 }",
        "# ✓ \"Welcome\"",
        "- assertVisible: { text: \"Welcome\" }",
        "# 4. Tap \"tab-tasks\"",
        "- tapOn: { id: \"tab-tasks\" }",
        "",
    ]
    .join("\n")
}

#[test]
fn a_block_in_the_producers_format_from_an_eligible_walk_is_committed_byte_identical() {
    let (_repo, runs, dir) = run_dir(false);
    let slug = "onboarding-to-the-tasks-tab";
    let source = producer_block(&"3f".repeat(32));
    std::fs::write(dir.join(format!("blocks/{slug}.yaml")), &source).unwrap();
    edit_pr(&dir, |pr| {
        pr["blocks"] = serde_json::json!([slug]);
        pr["identityValues"] = serde_json::json!([
            "qaren-check",
            "1DC408C4-51DA-4C4F-ACA1-39881C916FDD",
            "8081"
        ]);
    });
    let mut runner = Staged(Git(MockRunner::new()), Vec::new(), Vec::new());
    script_comment_and_label(&mut runner.0 .0);
    let mock = &mut runner.0 .0;
    mock.expect_run(
        "git remote get-url --push --all origin",
        CmdOutput::success("git@github.com:o/r.git\n"),
    );
    mock.expect_run(
        &format!("git fetch origin {TESTED}"),
        CmdOutput::success(""),
    );
    mock.expect_run("git worktree add --detach", CmdOutput::success(""));
    mock.expect_run(
        &format!("git add -f -- test-app/.qaren/actions/{slug}.yaml"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        &format!("git commit -m qaren: save block {slug}"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        "git rev-parse HEAD",
        CmdOutput::success(&format!("{COMMIT}\n")),
    );
    script_blob_check(mock, &format!("{slug}.yaml"), &source);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("git worktree remove --force", CmdOutput::success(""));
    mock.expect_run(
        "git remote get-url origin",
        CmdOutput::success("git@github.com:o/r.git\n"),
    );
    mock.expect_run(
        "git ls-remote origin refs/heads/feat/tasks",
        CmdOutput::success(&format!("{TESTED}\trefs/heads/feat/tasks\n")),
    );
    mock.expect_run("git push origin", CmdOutput::success(""));

    let receipt = publish(&mut runner, &runs, RUN, &fixture_machine());

    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(runner.1, [source]);
    assert_eq!(receipt.outcomes["writeback"], format!("committed {COMMIT}"));
}

#[test]
fn patched_blocks_keep_their_extension_through_preservation_and_publication() {
    struct ExistingBlock {
        git: Git,
        extension: &'static str,
        bytes: Vec<u8>,
        written: bool,
    }
    impl Runner for ExistingBlock {
        fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
            if spec.label == "git-worktree-add" {
                let actions = Path::new(&spec.args[3]).join("test-app/.qaren/actions");
                std::fs::create_dir_all(&actions).unwrap();
                std::fs::write(
                    actions.join(format!("tasks.{}", self.extension)),
                    "old block",
                )
                .unwrap();
            }
            if spec.label == "git-add-blocks" {
                let actions = spec.cwd.as_ref().unwrap().join("test-app/.qaren/actions");
                assert_eq!(
                    std::fs::read(actions.join(format!("tasks.{}", self.extension))).unwrap(),
                    self.bytes
                );
                let other = if self.extension == "yml" {
                    "yaml"
                } else {
                    "yml"
                };
                assert!(!actions.join(format!("tasks.{other}")).exists());
                self.written = true;
            }
            self.git.execute(spec, interruptible)
        }
        fn spawn_group_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<Spawned> {
            self.git.spawn_group_unchecked(spec, log)
        }
        fn spawn_piped_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<PipedChild> {
            self.git.spawn_piped_unchecked(spec, log)
        }
        fn sleep(&mut self, d: std::time::Duration) {
            self.git.sleep(d)
        }
        fn now_epoch_ms(&self) -> u64 {
            self.git.now_epoch_ms()
        }
        fn commands_executed(&self) -> u64 {
            self.git.commands_executed()
        }
    }
    for extension in ["yml", "yaml"] {
        for fallback in [false, true] {
            let (_repo, runs, dir) = run_dir(fallback);
            let app = runs.parent().unwrap().join("patched-app");
            let actions = app.join(".qaren/actions");
            std::fs::create_dir_all(&actions).unwrap();
            let bytes = b"# patched block\r\nsteps: []\r\n\n";
            std::fs::write(actions.join(format!("tasks.{extension}")), bytes).unwrap();
            std::fs::remove_file(dir.join("blocks/tasks.yaml")).unwrap();
            let (copied, refused) = qaren::worktree::copy_blocks(
                &app.canonicalize().unwrap(),
                &["tasks".into()],
                &dir.join("blocks"),
            );
            assert_eq!(copied, ["tasks"]);
            assert!(refused.is_empty());
            assert_eq!(
                std::fs::read(dir.join(format!("blocks/tasks.{extension}"))).unwrap(),
                bytes
            );
            let mut runner = ExistingBlock {
                git: Git(MockRunner::new()),
                extension,
                bytes: bytes.to_vec(),
                written: false,
            };
            script_comment_and_label(&mut runner.git.0);
            if fallback {
                runner.git.0.expect_run(
                    "gh pr comment 12",
                    CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-2\n"),
                );
            } else {
                script_commit_extension(
                    &mut runner.git.0,
                    extension,
                    std::str::from_utf8(bytes).unwrap(),
                );
                runner
                    .git
                    .0
                    .expect_run("git push origin", CmdOutput::success(""));
            }
            let receipt = publish(&mut runner, &runs, RUN, &machine());
            assert_eq!(
                receipt.result,
                ReceiptResult::Published,
                "{:?}",
                receipt.failure
            );
            assert_eq!(runner.git.0.remaining(), 0);
            if fallback {
                let comment = std::fs::read_to_string(dir.join("blocks-comment.md")).unwrap();
                assert!(comment.contains(&format!("` test-app/.qaren/actions/tasks.{extension} `")));
                assert!(comment.contains("# patched block\r\nsteps: []"));
                assert!(!runner.written);
            } else {
                assert!(runner.written);
                assert_eq!(
                    publication(&dir).writeback.as_deref(),
                    Some(format!("committed {COMMIT}").as_str())
                );
            }
        }
    }
}

struct LocalPublication {
    calls: Vec<CmdSpec>,
    reject_push: bool,
    reject_comment: bool,
    real_urls: bool,
}

// Git also takes settings from the two removed variables, whatever the config files hold.
fn without_host_git_config(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    command
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .env_remove("GIT_CONFIG_COUNT");
    command
}

fn local_git(repo: &Path, args: &[&str]) -> String {
    let output = without_host_git_config("git")
        .args(args)
        .current_dir(repo)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{:?}: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

impl Runner for LocalPublication {
    fn execute(&mut self, spec: &CmdSpec, _interruptible: bool) -> CmdOutput {
        self.calls.push(spec.clone());
        match spec.label.as_str() {
            "git-push-url" | "git-fetch-url" if !self.real_urls => {
                CmdOutput::success("git@github.com:o/r.git\n")
            }
            "git-push-blocks" if self.reject_push => CmdOutput::failed(1, "push unavailable"),
            "gh-user" => CmdOutput::success("publisher\n"),
            "gh-pr-comments" => CmdOutput::success("{\"comments\":[]}"),
            "gh-pr-comment" if self.reject_comment => CmdOutput::failed(1, "post unavailable"),
            "gh-pr-comment" => {
                CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-2\n")
            }
            _ => {
                assert!(matches!(spec.program.as_str(), "git" | "du"));
                let mut command = without_host_git_config(&spec.program);
                if let Some(cwd) = &spec.cwd {
                    command.current_dir(cwd);
                }
                let output = command
                    .args(&spec.args)
                    .envs(spec.env.iter().cloned())
                    .output()
                    .unwrap();
                CmdOutput {
                    exit_code: output.status.code(),
                    stdout: String::from_utf8(output.stdout).unwrap(),
                    stderr: String::from_utf8(output.stderr).unwrap(),
                    ..Default::default()
                }
            }
        }
    }
    fn spawn_group_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<Spawned> {
        unreachable!()
    }
    fn spawn_piped_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<PipedChild> {
        unreachable!()
    }
    fn sleep(&mut self, _: std::time::Duration) {}
    fn now_epoch_ms(&self) -> u64 {
        0
    }
    fn commands_executed(&self) -> u64 {
        self.calls.len() as u64
    }
}

#[test]
fn cached_writeback_retries_apply_current_admission_without_rewriting_history() {
    for mode in [
        "stale",
        "safe",
        "landed",
        "withheld",
        "privacy-failure",
        "fallback",
        "ancestor",
    ] {
        let (_repo, runs, dir) = run_dir(false);
        let repo = runs.parent().unwrap();
        let remote = repo.join("remote.git");
        std::fs::create_dir(&remote).unwrap();
        local_git(&remote, &["init", "--bare"]);
        local_git(repo, &["init"]);
        local_git(repo, &["config", "user.name", "QA"]);
        local_git(repo, &["config", "user.email", "qa@example.com"]);
        std::fs::write(repo.join("product"), "approved product\n").unwrap();
        local_git(repo, &["add", "product"]);
        local_git(repo, &["commit", "-m", "product"]);
        std::fs::write(repo.join("pipeline"), "approved pipeline fix\n").unwrap();
        local_git(repo, &["add", "pipeline"]);
        local_git(repo, &["commit", "-m", "pipeline fix"]);
        let base = local_git(repo, &["rev-parse", "HEAD"]).trim().to_string();
        local_git(repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
        local_git(repo, &["push", "origin", "HEAD:refs/heads/feat/tasks"]);
        let bytes = "# safe block\r\nsteps: []\r\n\n";
        std::fs::rename(dir.join("blocks/tasks.yaml"), dir.join("blocks/tasks.yml")).unwrap();
        std::fs::write(dir.join("blocks/tasks.yml"), bytes).unwrap();
        std::fs::write(dir.join("blocks/private.yaml"), "# Alice\nsteps: []\n").unwrap();
        edit_pr(&dir, |pr| {
            pr["headRefOid"] = base.clone().into();
            pr["blocks"] = if mode == "safe" {
                serde_json::json!(["tasks"])
            } else {
                serde_json::json!(["tasks", "private"])
            };
        });
        std::fs::write(
            dir.join("publication.json"),
            serde_json::to_vec(&Publication {
                comment_url: Some("https://github.com/o/r/pull/12#issuecomment-1".into()),
                label: Some("removed".into()),
                ..Default::default()
            })
            .unwrap(),
        )
        .unwrap();
        let mut runner = LocalPublication {
            calls: Vec::new(),
            reject_push: true,
            reject_comment: true,
            real_urls: false,
        };
        assert_eq!(
            publish(&mut runner, &runs, RUN, &machine()).result,
            ReceiptResult::Failed
        );
        let mut old = publication(&dir).writeback_commit.unwrap();
        assert!(publication(&dir).blocks_comment_attempted);
        if mode == "ancestor" {
            let tree = local_git(repo, &["rev-parse", &format!("{old}^{{tree}}")]);
            old = local_git(
                repo,
                &[
                    "commit-tree",
                    tree.trim(),
                    "-p",
                    &old,
                    "-m",
                    "cached descendant",
                ],
            )
            .trim()
            .into();
            let mut state = publication(&dir);
            state.writeback_commit = Some(old.clone());
            std::fs::write(
                dir.join("publication.json"),
                serde_json::to_vec(&state).unwrap(),
            )
            .unwrap();
        }
        if mode == "landed" {
            local_git(
                repo,
                &["push", "origin", &format!("{old}:refs/heads/feat/tasks")],
            );
        }
        let mut current_machine = machine();
        current_machine.username = Some("Alice".into());
        if mode == "withheld" {
            edit_pr(&dir, |pr| pr["videoPublication"] = "withheld".into());
        }
        if mode == "privacy-failure" {
            std::fs::remove_file(dir.join("blocks/private.yaml")).unwrap();
        }
        runner.calls.clear();
        runner.reject_push = mode == "fallback";
        runner.reject_comment = false;
        let receipt = publish(&mut runner, &runs, RUN, &current_machine);
        assert_eq!(
            receipt.result,
            if mode == "privacy-failure" {
                ReceiptResult::Failed
            } else {
                ReceiptResult::Published
            },
            "{mode}: {:?}",
            receipt.failure
        );
        let pushes: Vec<_> = runner
            .calls
            .iter()
            .filter(|c| c.label == "git-push-blocks")
            .collect();
        if matches!(mode, "landed" | "withheld" | "privacy-failure") {
            assert!(pushes.is_empty(), "{mode}");
            assert!(!runner.calls.iter().any(|c| c.label == "gh-pr-comment"));
        } else {
            assert_eq!(pushes.len(), 1, "{mode}");
            let new = pushes[0].args[2].split(':').next().unwrap();
            assert_eq!(new == old, mode == "safe", "{mode}");
            assert_eq!(
                local_git(repo, &["rev-list", "--parents", "-n", "1", new]).trim(),
                format!("{new} {base}")
            );
            assert_eq!(
                local_git(
                    repo,
                    &["show", &format!("{new}:test-app/.qaren/actions/tasks.yml")]
                ),
                bytes
            );
            assert_eq!(
                local_git(
                    repo,
                    &[
                        "ls-tree",
                        "--name-only",
                        "-r",
                        new,
                        "--",
                        "test-app/.qaren/actions"
                    ]
                ),
                "test-app/.qaren/actions/tasks.yml\n"
            );
            assert_eq!(
                local_git(repo, &["show", &format!("{new}:product")]),
                "approved product\n"
            );
            assert_eq!(
                local_git(repo, &["show", &format!("{new}:pipeline")]),
                "approved pipeline fix\n"
            );
            if mode == "fallback" {
                let body = std::fs::read_to_string(dir.join("blocks-comment.md")).unwrap();
                assert!(body.contains(bytes));
                assert!(body.contains("tasks.yml"));
                assert!(!body.contains("Alice"));
                assert!(!body.contains("private.yaml"));
            } else {
                assert_eq!(
                    local_git(&remote, &["rev-parse", "refs/heads/feat/tasks"]).trim(),
                    new
                );
            }
        }
        assert_eq!(local_git(repo, &["rev-parse", "HEAD"]).trim(), base);
        assert!(local_git(repo, &["cat-file", "-t", &old]).starts_with("commit"));
        if mode == "landed" {
            assert_eq!(publication(&dir).writeback.unwrap(), format!("committed {old}; withheld private: the block carries a secret or machine identity"));
            assert_eq!(
                local_git(&remote, &["rev-parse", "refs/heads/feat/tasks"]).trim(),
                old
            );
        }
    }
}

fn local_publication_fixture() -> (PathBuf, PathBuf, String, common::TempRepo) {
    let (tmp, runs, dir) = run_dir(false);
    let repo = runs.parent().unwrap();
    let remote = repo.join("remote.git");
    std::fs::create_dir(&remote).unwrap();
    local_git(&remote, &["init", "--bare"]);
    local_git(repo, &["init"]);
    local_git(repo, &["config", "user.name", "QA"]);
    local_git(repo, &["config", "user.email", "qa@example.com"]);
    std::fs::write(repo.join("product"), "approved product\n").unwrap();
    local_git(repo, &["add", "product"]);
    local_git(repo, &["commit", "-m", "product"]);
    let base = local_git(repo, &["rev-parse", "HEAD"]).trim().to_string();
    local_git(repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
    local_git(repo, &["push", "origin", "HEAD:refs/heads/feat/tasks"]);
    edit_pr(&dir, |pr| pr["headRefOid"] = base.clone().into());
    std::fs::write(
        dir.join("publication.json"),
        serde_json::to_vec(&Publication {
            comment_url: Some("https://github.com/o/r/pull/12#issuecomment-1".into()),
            label: Some("removed".into()),
            ..Default::default()
        })
        .unwrap(),
    )
    .unwrap();
    (runs, dir, base, tmp)
}

#[test]
fn effective_push_urls_must_all_be_the_pr_repository() {
    for urls in [
        vec!["git@github.com:o/r.git", "https://github.com/O/r.git"],
        vec!["git@github.com:o/r.git", "git@github.com:other/repo.git"],
        vec!["git@github.com:o/r.git", "unproved-local-path"],
        vec!["git@github.com:other/repo.git", "git@github.com:o/r.git"],
    ] {
        let (runs, dir, base, _repo) = local_publication_fixture();
        let repo = runs.parent().unwrap();
        for url in &urls {
            local_git(repo, &["config", "--add", "remote.origin.pushurl", url]);
        }
        let mut runner = LocalPublication {
            calls: Vec::new(),
            reject_push: true,
            reject_comment: false,
            real_urls: true,
        };
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{:?}",
            receipt.failure
        );
        let pushes = runner
            .calls
            .iter()
            .filter(|c| c.label == "git-push-blocks")
            .count();
        assert_eq!(pushes, usize::from(urls[1] == "https://github.com/O/r.git"));
        assert!(publication(&dir).writeback.unwrap().starts_with("attached"));
        assert_eq!(
            local_git(
                &repo.join("remote.git"),
                &["rev-parse", "refs/heads/feat/tasks"]
            )
            .trim(),
            base
        );
    }
}

#[test]
fn new_and_replacement_commits_with_converted_bytes_fall_back_without_pushing() {
    for replacement in [false, true] {
        let (runs, dir, _, _repo) = local_publication_fixture();
        let repo = runs.parent().unwrap();
        std::fs::rename(dir.join("blocks/tasks.yaml"), dir.join("blocks/tasks.yml")).unwrap();
        std::fs::write(dir.join("blocks/tasks.yml"), "steps: []\n").unwrap();
        let mut runner = LocalPublication {
            calls: Vec::new(),
            reject_push: true,
            reject_comment: true,
            real_urls: false,
        };
        if replacement {
            assert_eq!(
                publish(&mut runner, &runs, RUN, &machine()).result,
                ReceiptResult::Failed
            );
            assert!(publication(&dir).writeback_commit.is_some());
        }
        std::fs::write(repo.join(".gitattributes"), "*.yml text eol=lf\n").unwrap();
        local_git(repo, &["add", ".gitattributes"]);
        local_git(repo, &["commit", "-m", "declare block EOL"]);
        let base = local_git(repo, &["rev-parse", "HEAD"]).trim().to_string();
        edit_pr(&dir, |pr| pr["headRefOid"] = base.clone().into());
        local_git(repo, &["push", "origin", "HEAD:refs/heads/feat/tasks"]);
        let bytes = "# block\r\nsteps: []\r\n";
        std::fs::write(dir.join("blocks/tasks.yml"), bytes).unwrap();
        runner.calls.clear();
        runner.reject_push = false;
        runner.reject_comment = false;
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{:?}",
            receipt.failure
        );
        assert!(!runner.calls.iter().any(|c| c.label == "git-push-blocks"));
        let commit = runner
            .calls
            .iter()
            .find(|c| c.label == "git-blocks-content")
            .unwrap()
            .args[1]
            .split(':')
            .next()
            .unwrap();
        assert_eq!(
            local_git(
                repo,
                &[
                    "show",
                    &format!("{commit}:test-app/.qaren/actions/tasks.yml")
                ]
            ),
            "# block\nsteps: []\n"
        );
        assert!(std::fs::read_to_string(dir.join("blocks-comment.md"))
            .unwrap()
            .contains(bytes));
        assert_eq!(
            local_git(
                &repo.join("remote.git"),
                &["rev-parse", "refs/heads/feat/tasks"]
            )
            .trim(),
            base
        );
        assert!(!dir.join("writeback-wt").exists());
    }
}

struct LocalFetchForge {
    git: LocalPublication,
    ssh: PathBuf,
    fetch_failure: bool,
    read_failure: bool,
}

impl Runner for LocalFetchForge {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if (self.fetch_failure && spec.label == "git-fetch-url")
            || (self.read_failure && spec.label == "git-ls-remote")
        {
            self.git.calls.push(spec.clone());
            return CmdOutput::failed(1, "fixture lookup unavailable");
        }
        self.git.execute(
            &spec
                .clone()
                .env(
                    "GIT_SSH_COMMAND",
                    &format!("/bin/sh {}", self.ssh.display()),
                )
                .env("GIT_SSH_VARIANT", "ssh"),
            interruptible,
        )
    }
    fn spawn_group_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<Spawned> {
        unreachable!()
    }
    fn spawn_piped_unchecked(&mut self, _: &CmdSpec, _: &Path) -> std::io::Result<PipedChild> {
        unreachable!()
    }
    fn sleep(&mut self, _: std::time::Duration) {}
    fn now_epoch_ms(&self) -> u64 {
        0
    }
    fn commands_executed(&self) -> u64 {
        self.git.commands_executed()
    }
}

#[test]
fn real_git_readback_requires_the_pr_fetch_destination_with_a_fake_forge() {
    for mode in [
        "mirror",
        "landed",
        "unknown",
        "lookup-failure",
        "read-failure",
        "fallback",
        "rewrite",
    ] {
        let (runs, dir, base, _repo) = local_publication_fixture();
        let repo = runs.parent().unwrap();
        let mut old_runner = LocalPublication {
            calls: Vec::new(),
            reject_push: true,
            reject_comment: true,
            real_urls: false,
        };
        assert_eq!(
            publish(&mut old_runner, &runs, RUN, &machine()).result,
            ReceiptResult::Failed
        );
        let cached = publication(&dir).writeback_commit.unwrap();
        let mirror = repo.join("mirror.git");
        std::fs::create_dir(&mirror).unwrap();
        local_git(&mirror, &["init", "--bare"]);
        local_git(
            repo,
            &[
                "push",
                mirror.to_str().unwrap(),
                &format!("{cached}:refs/heads/feat/tasks"),
            ],
        );
        if mode == "landed" {
            local_git(
                repo,
                &["push", "origin", &format!("{cached}:refs/heads/feat/tasks")],
            );
        }
        edit_pr(&dir, |pr| pr["url"] = "https://fixture/o/r/pull/12".into());
        let fetch = match mode {
            "mirror" | "fallback" => "git@fixture:mirror/r.git",
            "unknown" => mirror.to_str().unwrap(),
            _ => "git@fixture:o/r.git",
        };
        local_git(repo, &["remote", "set-url", "origin", fetch]);
        local_git(
            repo,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                "ssh://git@fixture/o/r.git",
            ],
        );
        if mode == "rewrite" {
            local_git(
                repo,
                &[
                    "config",
                    "url.git@fixture:mirror/.insteadOf",
                    "git@fixture:o/",
                ],
            );
        }
        let ssh = repo.join("local-ssh.sh");
        std::fs::write(&ssh, format!(
            "for arg do request=$arg; done\ncase \"$request\" in\n  *mirror/r.git*) destination='{}';;\n  *o/r.git*) destination='{}';;\n  *) exit 1;;\nesac\ncase \"$request\" in\n  git-upload-pack*) exec git-upload-pack \"$destination\";;\n  git-receive-pack*) exec git-receive-pack \"$destination\";;\n  *) exit 1;;\nesac\n",
            mirror.display(), repo.join("remote.git").display(),
        )).unwrap();
        let mut runner = LocalFetchForge {
            git: LocalPublication {
                calls: Vec::new(),
                reject_push: mode == "fallback",
                reject_comment: false,
                real_urls: true,
            },
            ssh,
            fetch_failure: mode == "lookup-failure",
            read_failure: mode == "read-failure",
        };
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{mode}: {:?}",
            receipt.failure
        );
        let pushes: Vec<_> = runner
            .git
            .calls
            .iter()
            .filter(|call| call.label == "git-push-blocks")
            .collect();
        assert_eq!(pushes.len(), usize::from(mode != "landed"), "{mode}");
        if matches!(
            mode,
            "mirror" | "unknown" | "lookup-failure" | "fallback" | "rewrite"
        ) {
            assert!(
                !runner
                    .git
                    .calls
                    .iter()
                    .any(|call| call.label == "git-ls-remote"),
                "{mode}"
            );
        }
        let remote = local_git(
            &repo.join("remote.git"),
            &["rev-parse", "refs/heads/feat/tasks"],
        );
        assert_eq!(
            remote.trim(),
            if mode == "fallback" { &base } else { &cached },
            "{mode}"
        );
        assert_eq!(
            local_git(&mirror, &["rev-parse", "refs/heads/feat/tasks"]).trim(),
            cached
        );
        if mode == "fallback" {
            assert!(receipt.outcomes["writeback"].starts_with("attached "));
            assert!(std::fs::read_to_string(dir.join("blocks-comment.md"))
                .unwrap()
                .contains("steps: []\n"));
        } else {
            assert_eq!(receipt.outcomes["writeback"], format!("committed {cached}"));
            assert!(!runner
                .git
                .calls
                .iter()
                .any(|call| call.label == "gh-pr-comment"));
        }
        assert_eq!(
            publication(&dir).writeback_commit.as_deref(),
            Some(cached.as_str())
        );
        assert_eq!(local_git(repo, &["rev-parse", "HEAD"]).trim(), base);
    }
}

// The two tests named here read URLs back from real git, so a rewrite in the shell that runs the
// suite could decide their result.
#[test]
fn url_rewrites_in_the_shell_environment_do_not_change_the_real_git_results() {
    const REWRITTEN: [&str; 3] = ["https://github.com/", "git@github.com:", "git@fixture:"];
    const KEY: &str = "url.http://127.0.0.1:9/mirror/.insteadOf";
    let parameters = REWRITTEN.map(|url| format!("'{KEY}={url}'")).join(" ");
    let mut counted = vec![("GIT_CONFIG_COUNT".to_string(), REWRITTEN.len().to_string())];
    for (n, url) in REWRITTEN.iter().enumerate() {
        counted.push((format!("GIT_CONFIG_KEY_{n}"), KEY.into()));
        counted.push((format!("GIT_CONFIG_VALUE_{n}"), url.to_string()));
    }
    for shell in [
        vec![("GIT_CONFIG_PARAMETERS".to_string(), parameters)],
        counted,
    ] {
        let resolved = without_host_git_config("git")
            .envs(shell.iter().cloned())
            .args(["ls-remote", "--get-url", "https://github.com/o/r.git"])
            .current_dir("/")
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&resolved.stdout).trim(),
            "http://127.0.0.1:9/mirror/o/r.git",
            "git does not read the rewrite from {}",
            shell[0].0
        );
        let output = without_host_git_config(std::env::current_exe().unwrap())
            .envs(shell.iter().cloned())
            .args([
                "--exact",
                "effective_push_urls_must_all_be_the_pr_repository",
                "real_git_readback_requires_the_pr_fetch_destination_with_a_fake_forge",
            ])
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("test result: ok. 2 passed"),
            "{}: {stdout}{}",
            shell[0].0,
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn only_the_admission_trimmed_copy_is_ever_uploaded() {
    let (_repo, runs, dir) = run_dir(false);
    std::fs::remove_file(dir.join("media/video-published.mp4")).unwrap();
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_commit(&mut runner.0);
    runner
        .0
        .expect_run("git push origin", CmdOutput::success(""));
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let comment = runner
        .0
        .calls
        .iter()
        .find(|c| c.label == "gh-pr-comment")
        .unwrap();
    assert!(!comment.args.iter().any(|arg| arg.contains("video")));
    assert!(dir.join("media/video.mp4").is_file());
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(!body.contains("Video of the walk is attached below"));
}

#[test]
fn a_missing_failing_screenshot_is_not_claimed_or_uploaded() {
    let (_repo, runs, dir) = run_dir(false);
    std::fs::remove_file(dir.join("screenshots/01.png")).unwrap();
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_commit(&mut runner.0);
    runner
        .0
        .expect_run("git push origin", CmdOutput::success(""));
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let comment = runner
        .0
        .calls
        .iter()
        .find(|c| c.label == "gh-pr-comment")
        .unwrap();
    assert!(!comment.args.iter().any(|arg| arg.contains("screenshots")));
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(body.contains("**Failing step**"));
    assert!(!body.contains("![Failing step]"));
    assert!(body.contains("Video of the walk is attached below"));
}

#[test]
fn a_run_level_refusal_does_not_publish_a_superseded_failure_screenshot() {
    let (_repo, runs, dir) = run_dir(false);
    let mut record = qaren::runrecord::RunRecord::load(&runs, RUN).unwrap();
    record.terminal.as_mut().unwrap().verdict = "REFUSED".into();
    record.failure = Some(qaren::failure::Failure::new(
        "prove",
        qaren::failure::FailureCode::CoreRefused,
        "NATIVE_CAPTURE_UNAVAILABLE: Native capture is unavailable.",
        "resolve the refusal, then re-run",
    ));
    record.save(&runs).unwrap();
    assert!(dir.join("screenshots/01.png").is_file());

    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_commit(&mut runner.0);
    runner.0.expect_run("git push origin", CmdOutput::success(""));
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published, "{:?}", receipt.failure);
    let comment = runner.0.calls.iter().find(|c| c.label == "gh-pr-comment").unwrap();
    assert!(!comment.args.iter().any(|arg| arg.contains("screenshots")));
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(body.contains("REFUSED"), "{body}");
    assert!(!body.contains("Failing step"), "{body}");
}

#[test]
fn a_post_admission_interruption_withholds_the_copy_and_upload() {
    let (_repo, runs, dir) = run_dir(false);
    let mut ledger: qaren::core::Ledger =
        serde_json::from_slice(&std::fs::read(dir.join("ledger.json")).unwrap()).unwrap();
    ledger.publication_interrupted = true;
    let mut encoder = MockRunner::new();
    let status = qaren::record::publication_copy(
        &mut encoder,
        &dir,
        Some(12_345),
        None,
        ledger.publication_interrupted,
    );
    assert_eq!(
        status,
        VideoStatus::unavailable("app continuity was interrupted after admission".into())
    );
    assert!(!qaren::record::published_video_path(&dir).exists());
    assert!(encoder.calls.is_empty());
    edit_pr(&dir, |pr| {
        pr["video"] = serde_json::to_value(&status).unwrap()
    });
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    script_commit(&mut runner.0);
    runner
        .0
        .expect_run("git push origin", CmdOutput::success(""));
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let comment = runner
        .0
        .calls
        .iter()
        .find(|c| c.label == "gh-pr-comment")
        .unwrap();
    assert!(!comment
        .args
        .iter()
        .any(|arg| arg.contains("video-published")));
    assert!(dir.join("media/video.mp4").is_file());
}

#[test]
fn only_a_final_uncancelled_verified_owned_terminal_result_admits_publication() {
    use qaren::failure::FailureCode;
    let unverified = TerminalResult {
        final_verification: FinalVerification {
            matched: false,
            detail: Some("checkout HEAD moved".into()),
            ..final_terminal().final_verification
        },
        ..final_terminal()
    };
    let unreadable = TerminalResult {
        final_verification: FinalVerification {
            matched: false,
            detail: Some("git rev-parse HEAD failed: not a git repository".into()),
            classification: Some(qaren::candidate::VerificationClass::Unreadable),
            ..final_terminal().final_verification
        },
        ..final_terminal()
    };
    let drifted = TerminalResult {
        final_verification: FinalVerification {
            classification: Some(qaren::candidate::VerificationClass::Drifted),
            ..unverified.final_verification.clone()
        },
        ..final_terminal()
    };
    let unowned = TerminalResult {
        ownership_proven: false,
        ..final_terminal()
    };
    let cancelled_and_changed = TerminalResult {
        cancelled: true,
        ..unverified.clone()
    };
    for (terminal, code) in [
        (None, FailureCode::RunRecordInvalid),
        (Some(cancelled_and_changed), FailureCode::RunCancelled),
        (Some(unverified), FailureCode::CandidateDrifted),
        (Some(drifted), FailureCode::CandidateDrifted),
        (Some(unreadable), FailureCode::CandidateUnavailable),
        (Some(unowned), FailureCode::OwnershipUnproven),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        let mut record = qaren::runrecord::RunRecord::load(&runs, RUN).unwrap();
        record.terminal = terminal;
        record.save(&runs).unwrap();
        let mut runner = Git(MockRunner::new());
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(receipt.failure.as_ref().map(|f| f.code), Some(code));
        assert!(runner.0.calls.is_empty(), "no forge or git effect may run");
        assert!(!dir.join("publication.json").exists());
    }
}

#[test]
fn publication_uses_only_the_projected_ledger_and_structured_verdict() {
    let (repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| pr["blocks"] = serde_json::json!([]));
    let output = std::process::Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core"))
        // The core reads a saved session from QAREN_HOME as it loads, so it gets a home of its own.
        .env("QAREN_HOME", repo.join("home"))
        .args(["--input-type=module", "--eval", r#"
import assert from 'node:assert/strict';
import { parsePlan } from './dist/qa/plan.js';
import { runPlan } from './dist/qa/walker.js';
import { join } from './dist/qa/screen.js';
import { element, screen, scriptedJudge, walker } from './test/unit/qa/judgment-fixtures.ts';
const values = ['CanaryAlpha77', '1234567890', ' Café ', 'pw', '47'];
const plan = values.map((value, i) => `${i + 1}. Type "${value}" into "field${i}"`).join('\n')
  + '\n✓ "Readable ready"\n✓ "Missing banner"';
const blocks = parsePlan(plan).blocks;
assert.ok(blocks);
const actions = [];
let filled = false;
const observe = () => screen([
  element('@ready', 'Readable ready', { kind: 'text' }),
  ...values.map((value, i) => element(`@input${i}`, `Field ${i}`, {
    kind: 'input', testID: `field${i}`, value: i === 3 ? 'pw' : i === 4 ? '47' : '', secure: i === 3,
  })),
  element('@prefilled', 'Account', { kind: 'input', value: '654321' }),
  ...(filled ? [
    element('@echo', 'CanaryAlpha77', { kind: 'text' }),
    element('@digits', '1234 5678 90', { kind: 'text', testID: 'account-1234-5678-90' }),
    element('@normalized', 'Café', { kind: 'text' }),
    ...['4815', '1122'].flatMap((code, row) => join([...code].flatMap((label, i) => [
      { ref: `@group${row}${i}`, type: 'Group' },
      { ref: `@box${row}${i}`, type: 'StaticText', label,
        rect: { x: i * 48, y: 100 + row * 60, width: 32, height: 40 } },
    ]), []).elements),
  ] : []),
]);
const f = walker([], scriptedJudge(() => assert.fail('literal plan must not ask a model')));
f.deps.captureScreen = async () => observe();
f.deps.fill = async (ref, value) => {
  actions.push(value);
  filled = true;
  return { ok: true, proven: true };
};
f.deps.screenshot = async () => assert.fail('private screenshots must be withheld');
const ledger = await runPlan(blocks, f.deps);
assert.deepEqual(actions, values);
assert.equal(ledger.verdict, 'FAIL');
assert.equal(ledger.steps.filter(row => row.outcome === 'pass').length, 6);
assert.ok(ledger.failure.seen.endsWith('[screen text withheld: a secure field is on screen]'));
assert.equal(observe().elements.filter(e => e.kind === 'text' && e.label?.length === 1).length, 8);
process.stdout.write(JSON.stringify(ledger));
"#])
        .output()
        .expect("node on PATH is required to execute core privacy projection");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let ledger: qaren::core::Ledger = serde_json::from_slice(&output.stdout).unwrap();
    std::fs::write(dir.join("ledger.json"), &output.stdout).unwrap();
    qaren::report::write(
        &dir,
        &qaren::report::ReportInput {
            installed_app: None,
            video: None,
            run_id: RUN,
            platform: "ios",
            app_id: "com.rndevagent.testapp",
            device: "qaren-check",
            ledger: &ledger,
        },
    )
    .unwrap();

    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    std::fs::write(
        dir.join("receipt.json"),
        serde_json::to_vec(&receipt).unwrap(),
    )
    .unwrap();
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(report_content(&body, "").starts_with("FAIL"));
    assert!(body.contains("Readable ready"), "{body}");
    assert!(body.contains("•••"), "{body}");
    let report = std::fs::read_to_string(dir.join("report.md")).unwrap();
    assert!(report.contains("Readable ready"), "{report}");
    assert!(report.contains("Missing banner"), "{report}");
    let saved_receipt: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("receipt.json")).unwrap()).unwrap();
    assert_eq!(saved_receipt["run_id"], RUN);
    fn scan(dir: &Path, repo: &Path) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                scan(&path, repo);
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            let text = String::from_utf8_lossy(&bytes);
            let text = text.replace(repo.to_str().unwrap(), "[fixture-root]");
            let text = if path.file_name().is_some_and(|name| name == "comment.md") {
                report_content(&text, "")
            } else {
                &text
            };
            for value in [
                "CanaryAlpha77",
                "1234567890",
                "1234 5678 90",
                "Café",
                "Café",
                "654321",
                "4815",
                "1122",
                "4 | 8 | 1 | 5",
                "1 | 1 | 2 | 2",
                "account-1234-5678-90",
                "pw",
                "47",
            ] {
                assert!(!text.contains(value), "{} contains {value}", path.display());
            }
        }
    }
    scan(&dir, runs.parent().unwrap());
    assert_eq!(runner.0.remaining(), 0);
}

#[test]
fn both_comment_paths_reconcile_only_the_authenticated_authors_report_fingerprint() {
    for variant in [
        "other-author",
        "other-fingerprint",
        "other-run",
        "missing-author",
        "matching",
    ] {
        let (_repo, runs, dir) = run_dir(true);
        let mut first = Git(MockRunner::new());
        script_comment_and_label(&mut first.0);
        first
            .0
            .expect_run("gh pr comment", CmdOutput::failed(1, "offline"));
        assert_eq!(
            publish(&mut first, &runs, RUN, &machine()).result,
            ReceiptResult::Failed
        );
        let bodies = ["comment.md", "blocks-comment.md"]
            .map(|file| std::fs::read_to_string(dir.join(file)).unwrap());
        let pending = Publication {
            comment_attempted: true,
            blocks_comment_attempted: true,
            ..Default::default()
        };
        std::fs::write(
            dir.join("publication.json"),
            serde_json::to_vec(&pending).unwrap(),
        )
        .unwrap();
        let mut second = Git(MockRunner::new());
        second
            .0
            .expect_run("gh api user", CmdOutput::success("publisher\n"));
        for (index, body) in bodies.iter().enumerate() {
            let candidate = serde_json::json!({
                "body": match variant {
                    "other-fingerprint" => {
                        let (marker, content) = body.split_once('\n').unwrap();
                        let (prefix, _) = marker.split_once(" report=").unwrap();
                        format!("{prefix} report={} -->\n{content}", "0".repeat(64))
                    },
                    "other-run" => body.replacen(RUN, "another-run", 1),
                    _ => format!("{}\nAttachment markup", body.lines().next().unwrap()),
                },
                "author": match variant {
                    "other-author" => serde_json::json!({"login": "someone-else"}),
                    "missing-author" => serde_json::Value::Null,
                    _ => serde_json::json!({"login": "publisher"}),
                },
                "url": format!("https://github.com/o/r/pull/12#issuecomment-adopted-{index}"),
            });
            second.0.expect_run(
                "gh pr view 12",
                CmdOutput::success(&serde_json::json!({"comments": [candidate]}).to_string()),
            );
            if variant != "matching" {
                second.0.expect_run(
                    "gh pr comment",
                    CmdOutput::success(&format!(
                        "https://github.com/o/r/pull/12#issuecomment-new-{index}"
                    )),
                );
            }
            if index == 0 {
                second
                    .0
                    .expect_run("gh pr view https://github.com/o/r/pull/12", view(""));
            }
        }
        let receipt = publish(&mut second, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{variant}: {:?}",
            receipt.failure
        );
        assert_eq!(calls_named(&second.0, "gh-user"), 1);
        assert_eq!(
            calls_named(&second.0, "gh-pr-comment"),
            if variant == "matching" { 0 } else { 2 }
        );
        let suffix = if variant == "matching" {
            "adopted"
        } else {
            "new"
        };
        assert_eq!(
            receipt.outcomes["comment"],
            format!("https://github.com/o/r/pull/12#issuecomment-{suffix}-0")
        );
        assert_eq!(
            receipt.outcomes["writeback"],
            format!("attached https://github.com/o/r/pull/12#issuecomment-{suffix}-1")
        );
        for (file, expected) in ["comment.md", "blocks-comment.md"].into_iter().zip(bodies) {
            assert_eq!(std::fs::read_to_string(dir.join(file)).unwrap(), expected);
        }
        assert_eq!(second.0.remaining(), 0);
    }
}

#[test]
fn non_strict_interruption_names_the_signal_instead_of_screenshot_privacy() {
    for named in [true, false] {
        let (_repo, runs, dir) = run_dir(false);
        let path = dir.join("ledger.json");
        let mut ledger: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        ledger["videoPolicy"] = "non-strict".into();
        ledger["nonStrictPublication"] = "eligible".into();
        ledger["videoPublication"] = "withheld-privacy".into();
        ledger["mediaWithheld"] = serde_json::Value::Null;
        ledger["publicationInterrupted"] = true.into();
        ledger["admittedAtMs"] = 100_000.into();
        if named {
            ledger["continuityEvents"] = serde_json::json!([{
                "signal": "runner-recovery", "atMs":112_000, "line":7,
                "counted":true, "detail":{"unresolved":true}
            }]);
        }
        std::fs::write(&path, ledger.to_string()).unwrap();
        edit_pr(&dir, |pr| {
            pr["blocks"] = serde_json::json!([]);
            pr["videoPolicy"] = "non-strict".into();
            pr["nonStrictPublication"] = "eligible".into();
            pr["videoPublication"] = "withheld-privacy".into();
            pr["video"] = "unavailable(app continuity was interrupted after admission)".into();
        });
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{:?}",
            receipt.failure
        );
        let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        if named {
            assert!(
                body.contains("QaReN's runner restarted at 0:12 after admission (line 7)"),
                "{body}"
            );
        } else {
            assert!(
                body.contains("before QaReN named the interrupting signal"),
                "{body}"
            );
        }
        assert!(!body.contains("screenshot privacy"), "{body}");
        assert!(!body.contains("re-run"), "{body}");
        assert_eq!(runner.0.remaining(), 0);
    }
}

#[test]
fn privacy_comment_names_only_the_video_cause() {
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| {
        pr["videoPublication"] = "withheld-privacy".into();
        pr["blocks"] = serde_json::json!([]);
    });
    let path = dir.join("ledger.json");
    let mut ledger: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    ledger["mediaWithheld"] = serde_json::json!({"screenshots":{"reason":"echo","source":"typed","line":867,"count":42},"video":{"reason":"generic-value","kind":"other","line":987}});
    std::fs::write(&path, serde_json::to_vec(&ledger).unwrap()).unwrap();
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert!(body.contains("Video withheld: screenshot privacy disallowed capture during the walk (generic-value)."), "{body}");
    for private in ["987", "867", "typed", "other", "echo"] {
        assert!(!body.contains(private), "{body}");
    }
}

#[test]
fn screenshots_follow_the_persisted_video_mode_from_walk_to_pr_comment() {
    // "absent" is a record from a version before the dev-mode default; "default" is a current run without a video key.
    for policy in ["absent", "strict", "non-strict", "default"] {
        for carrier in ["artwork", "test-pii", "secret", "secure"] {
            let (repo, runs, dir) = run_dir(false);
            let output = std::process::Command::new("node")
                .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core"))
                .env("QAREN_HOME", repo.join("home"))
                .env("SCREENSHOT_POLICY", policy)
                .env("SCREENSHOT_CARRIER", carrier)
                .args(["--input-type=module", "--eval", r#"
import assert from 'node:assert/strict';
import { RunInputs, withInputs } from './dist/qa/inputs.js';
import { parsePlan } from './dist/qa/plan.js';
import { ObservedPrivacy } from './dist/qa/privacy.js';
import { applyNativePrivateInputs } from './dist/qa/private-input.js';
import { join } from './dist/qa/screen.js';
import { runPlan } from './dist/qa/walker.js';
import { scriptedJudge, walker } from './test/unit/qa/judgment-fixtures.ts';
const policy = process.env.SCREENSHOT_POLICY;
const carrier = process.env.SCREENSHOT_CARRIER;
const value = 'synthetic-screenshot-canary';
const nodes = [{ ref: '@artwork', type: carrier === 'secure' ? 'SecureTextField' : 'Other',
  value: carrier === 'secure' ? undefined : value }];
const observed = applyNativePrivateInputs(join(nodes, []), nodes);
const f = walker([observed], scriptedJudge(() => assert.fail('literal checks are model-free')));
f.deps.videoPolicy = policy === 'absent' ? undefined : policy === 'default' ? 'non-strict' : policy;
f.deps.screenshot = async () => 'screenshots/01.png';
const privacy = new ObservedPrivacy();
f.deps.privacy = privacy;
const walk = () => runPlan(parsePlan('✓ "Missing"').blocks, f.deps);
const inputs = ['test-pii', 'secret'].includes(carrier)
  ? new RunInputs({ FIXTURE: value }, ['FIXTURE'], privacy, carrier === 'test-pii' ? ['FIXTURE'] : [])
  : undefined;
const ledger = inputs ? await withInputs(inputs, walk) : await walk();
process.stdout.write(JSON.stringify(ledger));
"#])
                .output()
                .expect("node on PATH is required for core screenshot projection");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let ledger: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            std::fs::write(dir.join("ledger.json"), &output.stdout).unwrap();
            edit_pr(&dir, |pr| {
                pr["blocks"] = serde_json::json!([]);
                pr["videoPolicy"] = if policy == "default" {
                    "default-non-strict".into()
                } else {
                    ledger["videoPolicy"].clone()
                };
                pr["videoPolicySource"] = ".qaren/testing.yaml".into();
                pr["videoPublication"] = ledger["videoPublication"].clone();
                pr["nonStrictPublication"] = ledger["nonStrictPublication"].clone();
            });
            set_ledger_source(&dir, Some(".qaren/testing.yaml"));
            let mut runner = Git(MockRunner::new());
            script_comment_and_label(&mut runner.0);
            let receipt = publish(&mut runner, &runs, RUN, &machine());
            assert_eq!(
                receipt.result,
                ReceiptResult::Published,
                "{:?}",
                receipt.failure
            );
            let comment = runner
                .0
                .calls
                .iter()
                .find(|call| call.label == "gh-pr-comment")
                .unwrap();
            let expected = matches!(policy, "non-strict" | "default")
                && matches!(carrier, "artwork" | "test-pii");
            assert_eq!(
                comment
                    .args
                    .iter()
                    .any(|arg| arg == "./screenshots/01.png#Failing step"),
                expected,
                "{policy} {carrier}"
            );
            if carrier == "secure" {
                let video = "./media/video-published.mp4";
                assert!(!comment.args.iter().any(|arg| arg == video), "{policy}");
            }
            let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
            assert_eq!(
                body.contains("![Failing step]"),
                expected,
                "{policy} {carrier}: {body}"
            );
            assert_eq!(
                comment
                    .args
                    .iter()
                    .any(|arg| arg == "./media/video-published.mp4"),
                expected,
                "{policy} {carrier}"
            );
            // Dev mode names a withheld video the way non-strict does.
            if matches!(policy, "non-strict" | "default") {
                let withheld = match carrier {
                    "secure" => Some("Video withheld: a protected field or value was on screen in the published window (secure-field)."),
                    "secret" => Some("Video withheld: a protected field or value was on screen in the published window (echo)."),
                    _ => None,
                };
                if let Some(withheld) = withheld {
                    assert!(body.contains(withheld), "{policy} {carrier}: {body}");
                }
            }
            let wording = if policy == "absent" {
                "Video policy: not declared in the selected app config, so strict rules apply."
                    .to_string()
            } else if policy == "default" {
                "Video policy: not declared in the selected app config, so dev-mode (non-strict) rules apply."
                    .to_string()
            } else {
                format!("Video policy: {policy} (declared in the selected app config).")
            };
            assert!(!body.contains(".qaren/testing.yaml"), "{body}");
            assert!(body.contains(&wording), "{body}");
            assert!(!body.contains("synthetic-screenshot-canary"));
            assert_eq!(runner.0.remaining(), 0);
        }
    }
}

#[test]
fn persisted_non_strict_video_contract_never_relaxes_saved_blocks() {
    for strict in [
        Some(serde_json::json!("withheld-privacy")),
        Some(serde_json::json!("withheld-fill")),
        Some(serde_json::json!("unknown")),
        Some(serde_json::json!("future-status")),
        Some(serde_json::Value::Null),
        Some(serde_json::json!({"malformed": true})),
        None,
    ] {
        for non_strict in [
            Some("eligible"),
            Some("withheld-secret"),
            Some("future-status"),
            None,
        ] {
            for word in ["non-strict", "default-non-strict"] {
            let (_repo, runs, dir) = run_dir(false);
            set_ledger_source(&dir, Some(".qaren/testing.yaml"));
            edit_pr(&dir, |pr| {
                pr["videoPolicy"] = word.into();
                pr["videoPolicySource"] = ".qaren/testing.yaml".into();
                if let Some(value) = &strict {
                    pr["videoPublication"] = value.clone();
                } else {
                    pr.as_object_mut().unwrap().remove("videoPublication");
                }
                if let Some(status) = non_strict {
                    pr["nonStrictPublication"] = status.into();
                }
            });
            let mut runner = Git(MockRunner::new());
            script_comment_and_label(&mut runner.0);
            let receipt = publish(&mut runner, &runs, RUN, &machine());
            assert_eq!(
                receipt.result,
                ReceiptResult::Published,
                "{:?}",
                receipt.failure
            );
            let comment = runner
                .0
                .calls
                .iter()
                .find(|c| c.label == "gh-pr-comment")
                .unwrap();
            let expected = matches!(
                strict.as_ref().and_then(|value| value.as_str()),
                Some("withheld-privacy" | "withheld-fill")
            ) && non_strict == Some("eligible");
            assert_eq!(
                comment
                    .args
                    .iter()
                    .any(|arg| arg == "./media/video-published.mp4"),
                expected,
                "{strict:?} {non_strict:?}"
            );
            let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
            let policy_line = if word == "non-strict" {
                "Video policy: non-strict (declared in the selected app config)."
            } else {
                "Video policy: not declared in the selected app config, so dev-mode (non-strict) rules apply."
            };
            assert!(body.contains(policy_line), "{body}");
            assert_eq!(
                body.contains("Video of the walk is attached below."),
                expected
            );
            assert_eq!(calls_named(&runner.0, "git-commit-blocks"), 0);
            assert_eq!(
                receipt.outcomes["writeback"],
                "withheld tasks: the walk was not eligible for publication"
            );
            // No saved block is posted to GitHub either (no second comment).
            assert_eq!(runner.0.calls.iter().filter(|c| c.label == "gh-pr-comment").count(), 1, "{word}");
            assert_eq!(runner.0.remaining(), 0);
            }
        }
    }
}

// A crash or a refusal leaves no video to withhold, so the run's own reason is published whatever privacy verdict its
// record holds. A crashed run that made no recording publishes what withheld it.
#[test]
fn a_video_that_the_run_ruled_out_is_published_with_that_reason_whatever_the_privacy_verdict() {
    let interrupted = "app continuity was interrupted after admission";
    let refused = "the walk was refused, and a refused walk gets no video";
    let inputs = "runtime inputs withhold recording";
    let fixtures = "request fixtures withhold recording";
    for (detail, reason, verdict, crashed) in [
        (interrupted, "interrupted", "withheld-privacy", true),
        (refused, "walk-refused", "withheld-fill", false),
        (refused, "walk-refused", "unknown", false),
        (inputs, "runtime-input-withheld", "withheld-privacy", true),
        (fixtures, "request-fixture-withheld", "withheld-privacy", true),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        let ledger = dir.join("ledger.json");
        let mut walked: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&ledger).unwrap()).unwrap();
        walked["publicationInterrupted"] = crashed.into();
        std::fs::write(&ledger, walked.to_string()).unwrap();
        describe_pr(&dir, |pr| {
            pr["video"] = format!("unavailable({detail})").into();
            pr["videoReason"] = reason.into();
            pr["videoPublication"] = verdict.into();
            pr["blocks"] = serde_json::json!([]);
        });
        std::fs::remove_file(dir.join("media/video-published.mp4")).unwrap();
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        script_description(&mut runner.0, None, &[AUTHOR, AUTHOR], Some(CmdOutput::success("")));

        let receipt = publish(&mut runner, &runs, RUN, &machine());

        assert_eq!(receipt.result, ReceiptResult::Published, "{:?}", receipt.failure);
        assert_eq!(runner.0.remaining(), 0, "{verdict}");
        assert_eq!(receipt.outcomes["publicationVideoReason"], reason);
        let comment = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        for public in [&comment, &description(&dir), &receipt.outcomes["video_summary"]] {
            assert!(public.contains(&format!("Video not published: {detail}")), "{public}");
            assert!(!public.contains("Video withheld"), "{public}");
        }
    }
}

#[test]
fn unavailable_video_reasons_agree_across_publication_surfaces_and_retries() {
    for (status, reason, missing) in [
        ("unavailable(encode failed)", Some("encode-failed"), false),
        ("available", Some("published-copy-missing"), true),
        (
            "unavailable(legacy recorder explanation)",
            Some("other"),
            false,
        ),
        ("too-large", None, false),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        edit_pr(&dir, |pr| {
            pr["video"] = status.into();
            pr["blocks"] = serde_json::json!([]);
            // Legacy records intentionally have no videoReason.
            pr.as_object_mut().unwrap().remove("videoReason");
        });
        if missing {
            std::fs::remove_file(dir.join("media/video-published.mp4")).unwrap();
        }
        let original = std::fs::read(dir.join("pr.json")).unwrap();
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{:?}",
            receipt.failure
        );
        let state = publication(&dir);
        assert_eq!(state.video_reason.map(|code| code.as_str()), reason);
        assert!(!state.video_attached);
        let note = &receipt.outcomes["video_summary"];
        let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
        assert!(body.contains(&note.replace('`', "\\`")), "{body}\n{note}");
        // AI-725: the arbitrary legacy explanation is never published; its closed code's text is.
        assert!(!body.contains("legacy recorder explanation"), "{body}");
        assert!(note.starts_with("Video not published: "));
        assert_eq!(std::fs::read(dir.join("pr.json")).unwrap(), original);
        let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
        if let Some(code) = reason {
            assert_eq!(json["outcomes"]["publicationVideoReason"], code);
        }
        assert!(!runner
            .0
            .calls
            .iter()
            .find(|call| call.label == "gh-pr-comment")
            .unwrap()
            .args
            .iter()
            .any(|arg| arg == "./media/video-published.mp4"));
        let again = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(again.outcomes["video_summary"], *note);
        assert_eq!(publication(&dir), state);
        assert_eq!(runner.0.remaining(), 0);
    }
}

#[test]
fn admitted_refusal_secret_gates_and_capture_unknown_never_attach_video() {
    for carrier in [
        "ordinary",
        "secret",
        "secure-field",
        "concealed-fill",
        "code-row",
        "capture-unknown",
        "native-incomplete",
    ] {
        let (_repo, runs, dir) = run_dir(false);
        edit_pr(&dir, |pr| {
            pr["blocks"] = serde_json::json!([]);
            pr["videoPolicy"] = "non-strict".into();
            pr["videoPublication"] = match carrier {
                "ordinary" => "eligible",
                "secret" => "withheld-fill",
                "capture-unknown" | "native-incomplete" => "unknown",
                _ => "withheld-privacy",
            }
            .into();
            if matches!(carrier, "capture-unknown" | "native-incomplete") {
                pr.as_object_mut().unwrap().remove("nonStrictPublication");
            } else {
                pr["nonStrictPublication"] = if carrier == "ordinary" {
                    "eligible"
                } else {
                    "withheld-secret"
                }
                .into();
            }
        });
        let mut ledger: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join("ledger.json")).unwrap()).unwrap();
        ledger["verdict"] = "REFUSED".into();
        ledger["code"] = match carrier {
            "capture-unknown" => "PRIVATE_INPUT_CAPTURE_UNKNOWN",
            "native-incomplete" => "NATIVE_SNAPSHOT_INCOMPLETE",
            _ => "SCROLL_NAVIGATED",
        }
        .into();
        std::fs::write(
            dir.join("ledger.json"),
            serde_json::to_vec(&ledger).unwrap(),
        )
        .unwrap();
        let mut record = qaren::runrecord::RunRecord::load(&runs, RUN).unwrap();
        record.terminal.as_mut().unwrap().verdict = "REFUSED".into();
        record.save(&runs).unwrap();
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);
        let receipt = publish(&mut runner, &runs, RUN, &machine());
        assert_eq!(
            receipt.result,
            ReceiptResult::Published,
            "{carrier}: {:?}",
            receipt.failure
        );
        assert_eq!(publication(&dir).video_attached, carrier == "ordinary");
        if matches!(carrier, "capture-unknown" | "native-incomplete") {
            assert_eq!(
                receipt.outcomes.get("video_summary").map(String::as_str),
                Some("Video withheld: video publication eligibility is missing or unknown.")
            );
        }
        assert_eq!(runner.0.remaining(), 0);
    }
}

#[test]
fn video_detail_uses_the_same_output_redaction_as_the_comment() {
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| {
        pr["blocks"] = serde_json::json!([]);
        pr["video"] = "unavailable(password=synthetic-detail-canary)".into();
    });
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(receipt.result, ReceiptResult::Published);
    for output in [
        receipt.to_json(),
        std::fs::read_to_string(dir.join("comment.md")).unwrap(),
    ] {
        assert!(!output.contains("synthetic-detail-canary"), "{output}");
    }
}

#[test]
fn publish_binary_keeps_stdout_json_and_explains_unavailable_video_on_stderr() {
    use std::os::unix::fs::PermissionsExt;
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| {
        pr["blocks"] = serde_json::json!([]);
        pr["video"] = "unavailable(encode failed)".into();
    });
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    assert_eq!(
        publish(&mut runner, &runs, RUN, &machine()).result,
        ReceiptResult::Published
    );
    // Publication is already complete; even an unexpected forge call cannot leave the fixture.
    let bin = runs.parent().unwrap().join("bin");
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(bin.join("gh"), "#!/bin/sh\nexit 97\n").unwrap();
    std::fs::set_permissions(bin.join("gh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_qaren"))
        .args(["publish", RUN, "--json"])
        .env("QAREN_HOME", runs.parent().unwrap())
        .env("PATH", bin)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        receipt["outcomes"]["publicationVideoReason"],
        "encode-failed"
    );
    assert_eq!(receipt["commands_executed"], 0);
    let note = receipt["outcomes"]["video_summary"].as_str().unwrap();
    assert!(String::from_utf8_lossy(&output.stderr).contains(note));
    assert!(std::fs::read_to_string(dir.join("comment.md"))
        .unwrap()
        .contains(note));
}

#[test]
fn retries_keep_the_attempted_missing_copy_finding_even_if_the_file_returns() {
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| pr["blocks"] = serde_json::json!([]));
    std::fs::remove_file(dir.join("media/video-published.mp4")).unwrap();
    let mut first = Git(MockRunner::new());
    first
        .0
        .expect_run("gh pr comment", CmdOutput::failed(1, "offline"));
    assert_eq!(
        publish(&mut first, &runs, RUN, &machine()).result,
        ReceiptResult::Failed
    );
    let original = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    assert_eq!(
        publication(&dir).video_reason,
        Some(qaren::record::VideoReason::PublishedCopyMissing)
    );
    std::fs::write(dir.join("media/video-published.mp4"), "mp4").unwrap();
    let mut retry = Git(MockRunner::new());
    retry
        .0
        .expect_run("gh api user", CmdOutput::success("publisher\n"));
    retry
        .0
        .expect_run("gh pr view 12", CmdOutput::success(r#"{"comments":[]}"#));
    script_comment_and_label(&mut retry.0);
    let receipt = publish(&mut retry, &runs, RUN, &machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert!(!publication(&dir).video_attached);
    assert_eq!(
        receipt.outcomes["publicationVideoReason"],
        "published-copy-missing"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("comment.md")).unwrap(),
        original
    );
    assert_eq!(retry.0.remaining(), 0);
}

#[test]
fn a_lost_video_upload_response_reconciles_its_report_after_the_local_copy_vanishes() {
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| pr["blocks"] = serde_json::json!([]));
    let mut first = Git(MockRunner::new());
    first
        .0
        .expect_run("gh pr comment", CmdOutput::failed(1, "lost response"));
    assert_eq!(
        publish(&mut first, &runs, RUN, &machine()).result,
        ReceiptResult::Failed
    );
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    std::fs::remove_file(dir.join("media/video-published.mp4")).unwrap();
    let mut retry = Git(MockRunner::new());
    retry
        .0
        .expect_run("gh api user", CmdOutput::success("publisher\n"));
    retry.0.expect_run("gh pr view 12", CmdOutput::success(&serde_json::json!({"comments":[{
        "body": body, "author":{"login":"publisher"}, "url":"https://github.com/o/r/pull/12#issuecomment-recovered"
    }]}).to_string()));
    retry
        .0
        .expect_run("gh pr view https://github.com/o/r/pull/12", view(""));
    let receipt = publish(&mut retry, &runs, RUN, &machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    assert_eq!(
        receipt.outcomes["comment"],
        "https://github.com/o/r/pull/12#issuecomment-recovered"
    );
    assert!(publication(&dir).video_attached);
    assert_eq!(publication(&dir).video_reason, None);
    assert_eq!(calls_named(&retry.0, "gh-pr-comment"), 0);
    assert_eq!(retry.0.remaining(), 0);
}

// Plays GitHub for real `qaren publish` processes. A `pr comment` keeps uploading until the test
// creates `release`, then posts what the test staged in `staged.json`. Every call is logged in order.
const SLOW_UPLOAD_GH: &str = r#"#!/bin/sh
state="$FAKE_GH_STATE"
case "$1 $2" in
"api user") echo user >> "$state/calls"; echo publisher ;;
"pr comment")
  echo comment >> "$state/calls"
  while [ "$#" -gt 0 ]; do
    if [ "$1" = --body-file ]; then cp "$2" "$state/body"; fi
    shift
  done
  : > "$state/started"
  tries=0
  while [ ! -e "$state/release" ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 1200 ]; then exit 1; fi
    sleep 0.05
  done
  if [ -e "$state/staged.json" ]; then mv "$state/staged.json" "$state/comments.json"; fi
  echo posted >> "$state/calls"
  echo "https://github.com/o/r/pull/12#issuecomment-1" ;;
"pr view")
  case "$*" in
  *"--json comments"*)
    echo list >> "$state/calls"
    if [ -e "$state/comments.json" ]; then cat "$state/comments.json"; else echo '{"comments":[]}'; fi ;;
  *)
    echo view >> "$state/calls"
    echo '{"number":12,"url":"https://github.com/o/r/pull/12","headRefOid":"c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00","headRefName":"feat/tasks","isCrossRepository":false,"labels":[{"name":"needs-qa"}]}' ;;
  esac ;;
"pr edit") echo unlabel >> "$state/calls" ;;
*) echo "unexpected $*" >> "$state/calls"; exit 97 ;;
esac
"#;

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !done() {
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for {what}"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

// gh runs in its own process group, so Ctrl+C or a kill ends `qaren publish` but not its upload. A
// publish of the same run started meanwhile must not post the report beside that upload.
#[test]
fn a_rerun_beside_a_killed_publishers_upload_posts_the_report_once() {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    for signal in [libc::SIGKILL, libc::SIGINT] {
        let (_repo, runs, dir) = run_dir(false);
        edit_pr(&dir, |pr| pr["blocks"] = serde_json::json!([]));
        let home = runs.parent().unwrap();
        let state = home.join("gh-state");
        let bin = home.join("bin");
        std::fs::create_dir(&state).unwrap();
        std::fs::create_dir(&bin).unwrap();
        std::fs::write(bin.join("gh"), SLOW_UPLOAD_GH).unwrap();
        std::fs::set_permissions(bin.join("gh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let publish_command = || {
            let mut command = Command::new(env!("CARGO_BIN_EXE_qaren"));
            command
                .args(["publish", RUN, "--json"])
                .env("QAREN_HOME", home)
                .env("PATH", &path)
                .env("FAKE_GH_STATE", &state)
                .stdout(Stdio::piped());
            command
        };
        let calls = || std::fs::read_to_string(state.join("calls")).unwrap_or_default();
        let count = |call: &str| calls().lines().filter(|line| *line == call).count();

        let mut first = publish_command();
        first.stderr(Stdio::null());
        // A test run started as a background job inherits an ignored SIGINT; the first publish must not.
        unsafe {
            first.pre_exec(|| {
                libc::signal(libc::SIGINT, libc::SIG_DFL);
                Ok(())
            });
        }
        let mut first = first.spawn().unwrap();
        wait_until("the first upload", || state.join("started").exists());
        assert_eq!(unsafe { libc::kill(first.id() as libc::pid_t, signal) }, 0);
        assert!(!first.wait().unwrap().success());

        let second_err = home.join("second.err");
        let mut second = publish_command()
            .stderr(std::fs::File::create(&second_err).unwrap())
            .spawn()
            .unwrap();
        // Either the second publish posts beside the running upload, or it says on stderr that it waits.
        wait_until("the second publish to post or wait", || {
            count("comment") > 1
                || second.try_wait().unwrap().is_some()
                || std::fs::metadata(&second_err).unwrap().len() > 0
        });
        let posted = std::fs::read_to_string(state.join("body")).unwrap();
        std::fs::write(
            state.join("staged.json"),
            serde_json::json!({"comments": [{
                "body": posted,
                "author": {"login": "publisher"},
                "url": "https://github.com/o/r/pull/12#issuecomment-1"
            }]})
            .to_string(),
        )
        .unwrap();
        std::fs::write(state.join("release"), "").unwrap();
        wait_until("the second publish to end", || {
            second.try_wait().unwrap().is_some()
        });
        let output = second.wait_with_output().unwrap();
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();

        assert_eq!(count("comment"), 1, "signal {signal}: {}", calls());
        assert_eq!(receipt["result"], "published", "signal {signal}: {receipt}");
        assert_eq!(
            receipt["outcomes"]["comment"],
            "https://github.com/o/r/pull/12#issuecomment-1"
        );
        assert_eq!(receipt["outcomes"]["label"], "removed");
        let order = calls();
        let posted_at = order.find("posted").unwrap();
        assert!(
            order.find("list").is_some_and(|list| list > posted_at),
            "the second publish read the comments before the upload ended: {order}"
        );
        assert_eq!(count("posted"), 1);
    }
}

const IPHONE: &str = "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro";
const IOS: &str = "com.apple.CoreSimulator.SimRuntime.iOS-27-1";

// Publishes a run whose pr.json was changed as given and returns the comment it posted.
fn posted_with(change: impl FnOnce(&mut serde_json::Value)) -> String {
    let (_repo, runs, dir) = run_dir(false);
    edit_pr(&dir, |pr| {
        pr["blocks"] = serde_json::json!([]);
        change(pr);
    });
    let mut runner = Git(MockRunner::new());
    script_comment_and_label(&mut runner.0);
    let receipt = publish(&mut runner, &runs, RUN, &machine());
    assert_eq!(
        receipt.result,
        ReceiptResult::Published,
        "{:?}",
        receipt.failure
    );
    let body = std::fs::read_to_string(dir.join("comment.md")).unwrap();
    report_content(&body, "").to_string()
}

fn tested_line(body: &str) -> &str {
    let mut lines = body.lines().filter(|line| line.starts_with("Tested: "));
    let line = lines.next().unwrap();
    assert_eq!(lines.next(), None, "{body}");
    line
}

// Intent: the report says which device and which of the owner's machines ran the check, leaves out what
// is not known, and still publishes older records.
#[test]
fn the_comment_names_the_device_and_the_machine_that_ran_the_check() {
    for (platform, device, name, expected) in [
        (
            "ios",
            serde_json::json!({"deviceType": IPHONE, "runtime": IOS}),
            Some("mac-1"),
            "on iOS, iPhone 17 Pro, iOS 27.1, by mac-1",
        ),
        (
            "ios",
            serde_json::json!({"deviceType": IPHONE, "runtime": IOS}),
            None,
            "on iOS, iPhone 17 Pro, iOS 27.1",
        ),
        (
            "ios",
            serde_json::json!({"deviceType": IPHONE, "runtime": "unknown"}),
            Some("mac-1"),
            "on iOS, iPhone 17 Pro, by mac-1",
        ),
        (
            "android",
            serde_json::json!({"apiLevel": 35, "emulator": true}),
            Some("linux-1"),
            "on Android, API 35 emulator, by linux-1",
        ),
    ] {
        let body = posted_with(|pr| {
            pr["platform"] = platform.into();
            pr["testedDevice"] = device;
            if let Some(name) = name {
                pr["machine"] = name.into();
            }
        });
        assert_eq!(
            tested_line(&body),
            format!("Tested: commit `c0ffee0` {expected}")
        );
    }

    let older = posted_with(|pr| {
        let record = pr.as_object_mut().unwrap();
        record.remove("testedDevice");
        record.remove("machine");
        record.insert("testedOlderCommit".into(), true.into());
    });
    assert_eq!(
        tested_line(&older),
        "Tested: commit `c0ffee0` on iOS — this tested an older commit; the pull request moved on while the run was going"
    );
}

// Intent: host names and simulator names stay out of the comment, and masking a simulator's name does
// not take the model with it.
#[test]
fn a_simulator_name_stays_private_while_its_model_is_shown() {
    for simulator in ["iPhone 17 Pro", "qa-mac iPhone 17 Pro"] {
        let body = posted_with(|pr| {
            pr["device"] = simulator.into();
            pr["identityValues"] = serde_json::json!([simulator]);
            pr["planTitle"] = format!("Tasks on {simulator}").into();
            pr["testedDevice"] = serde_json::json!({"deviceType": IPHONE, "runtime": IOS});
            pr["machine"] = "mac-1".into();
        });
        assert_eq!(
            tested_line(&body),
            "Tested: commit `c0ffee0` on iOS, iPhone 17 Pro, iOS 27.1, by mac-1"
        );
        assert_eq!(body.matches("iPhone 17 Pro").count(), 1, "{body}");
        assert!(!body.contains("qa-mac"), "{body}");
    }
}

// Source: AI-799. (clip may be published, files the comment carries): a listed text in the clip keeps both files out;
// one seen only while QaReN signed in, before the clip starts, keeps out only the failing step's picture.
#[test]
fn a_listed_text_keeps_its_clip_and_the_failing_picture_out_of_the_comment() {
    for (publication, held, attached) in [
        (VideoPublication::WithheldPrivacy, true, &[][..]),
        (VideoPublication::Eligible, true, &["./media/video-published.mp4"][..]),
        (
            VideoPublication::Eligible,
            false,
            &["./screenshots/01.png#Failing step", "./media/video-published.mp4"][..],
        ),
    ] {
        let (_repo, runs, dir) = run_dir(false);
        let path = dir.join("pr.json");
        let mut pr: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        pr["videoPolicy"] = "strict".into();
        pr["videoPublication"] = serde_json::to_value(&publication).unwrap();
        pr["failingPictureHeld"] = held.into();
        pr["keepBlocksLocal"] = true.into();
        std::fs::write(&path, pr.to_string()).unwrap();
        let mut runner = Git(MockRunner::new());
        script_comment_and_label(&mut runner.0);

        publish(&mut runner, &runs, RUN, &machine());

        let comment = runner.0.calls.iter().find(|c| c.label == "gh-pr-comment").unwrap();
        for file in ["./screenshots/01.png#Failing step", "./media/video-published.mp4"] {
            assert_eq!(
                comment.args.contains(&file.to_string()),
                attached.contains(&file),
                "{publication:?} {held} {file}"
            );
        }
    }
}
