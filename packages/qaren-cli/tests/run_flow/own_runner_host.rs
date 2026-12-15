use super::*;

use qaren::adapters::ios::{RUNNER_HOST_BUNDLE_ID, RUNNER_TEST_HOST_BUNDLE_ID};

// AI-448: a `qaren pr` whose walk is refused after QaReN's own runner started. The run proved no runner host on its
// simulator before the core started, so the host that outlives the core and its driver is the run's own.
const DRIVER_PID: i32 = 9001;

fn hosts(bundles: &[&str]) -> CmdOutput {
    let mut rows = "PID\tStatus\tLabel\n1\t0\tcom.apple.SpringBoard\n".to_string();
    for (index, bundle) in bundles.iter().enumerate() {
        rows.push_str(&format!("{}\t0\tUIKitApplication:{bundle}[{index}a][rb-legacy]\n", 42 + index));
    }
    CmdOutput::success(&rows)
}

// A second runner driver the run cannot prove as its own (its process-group read fails).
const UNPROVEN_PID: i32 = 9002;

// `late`: announcements after the result line, which the wire refuses as a contract violation.
fn refused_stdout_then(drivers: &[i32], late: &[i32]) -> String {
    let result = serde_json::json!({"verdict": "REFUSED", "code": "BUSY_FOREIGN_FLOW", "message": "another automation driver holds the device"});
    let mut lines = String::new();
    for (index, pid) in drivers.iter().enumerate() {
        let resource = format!(r#"{{"kind":"runner_driver","pid":{pid}}}"#);
        lines.push_str(&envelope(2 + index as u64, "resource", &resource));
        lines.push('\n');
    }
    lines.push_str(&envelope(2 + drivers.len() as u64, "result", &result.to_string()));
    lines.push('\n');
    for (index, pid) in late.iter().enumerate() {
        let resource = format!(r#"{{"kind":"runner_driver","pid":{pid}}}"#);
        lines.push_str(&envelope(3 + (drivers.len() + index) as u64, "resource", &resource));
        lines.push('\n');
    }
    lines
}

struct Refused {
    receipt: qaren::receipt::Receipt,
    runner: PrRunner,
    wt: PathBuf,
    runs: PathBuf,
    _repo: common::TempRepo,
}

// `before_core` is the host probe before the core starts; `teardown_host` scripts the runner host leg.
fn refused_pr(driver: bool, before_core: CmdOutput, teardown_host: &dyn Fn(&mut MockRunner), worktree_removed: bool) -> Refused {
    refused_pr_with(driver, false, before_core, teardown_host, worktree_removed)
}

fn refused_pr_with(
    driver: bool,
    unproven: bool,
    before_core: CmdOutput,
    teardown_host: &dyn Fn(&mut MockRunner),
    worktree_removed: bool,
) -> Refused {
    refused_pr_late(driver, unproven, false, before_core, teardown_host, worktree_removed)
}

fn refused_pr_late(
    driver: bool,
    unproven: bool,
    late: bool,
    before_core: CmdOutput,
    teardown_host: &dyn Fn(&mut MockRunner),
    worktree_removed: bool,
) -> Refused {
    refused_pr_exit(driver, unproven, late, 4, before_core, teardown_host, worktree_removed)
}

// `exit`: the core's exit code; 4 agrees with its REFUSED result line, anything else is a mismatch the CLI reports
// as CORE_RESULT_MISSING after reading the whole wire.
#[allow(clippy::too_many_arguments)]
fn refused_pr_exit(
    driver: bool,
    unproven: bool,
    late: bool,
    exit: i32,
    before_core: CmdOutput,
    teardown_host: &dyn Fn(&mut MockRunner),
    worktree_removed: bool,
) -> Refused {
    let (repo, app) = app_repo();
    let runs = repo.join("runs");
    let wt = runs.join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: MockRunner::new(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_pr_preflight(mock, &repo, &wt);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, before_core);
    let mut announced = Vec::new();
    if driver {
        announced.push(DRIVER_PID);
    }
    if unproven {
        announced.push(UNPROVEN_PID);
    }
    let late_pids: &[i32] = if late { &[UNPROVEN_PID] } else { &[] };
    mock.expect_spawn_piped("walk.js", 9000, &refused_stdout_then(&announced, late_pids), Some(exit));
    script_core_identity(mock);
    if driver {
        mock.expect_run(&format!("ps -o pgid= -p {DRIVER_PID}"), CmdOutput::success(&format!("{DRIVER_PID}\n")));
        mock.expect_run(&format!("ps -p {DRIVER_PID} -o lstart="), CmdOutput::success(LSTART));
        mock.expect_run(
            &format!("ps -p {DRIVER_PID} -o command="),
            CmdOutput::success(&format!("xcodebuild test-without-building -destination id={UDID}")),
        );
    }
    if unproven {
        mock.expect_run(&format!("ps -o pgid= -p {UNPROVEN_PID}"), CmdOutput::failed(1, ""));
    }
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{PR_HEAD}\n")));
    mock.expect_run("git", CmdOutput::success(""));
    script_recorder_stop(mock);
    // Core group gone, then Metro (TERM, KILL, gone, port free).
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_pr_teardown_resources(mock, false);
    if driver {
        // The driver's graceful leg finds its group and its process gone, so it is retired.
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        mock.expect_run(&format!("ps -p {DRIVER_PID} -o lstart="), CmdOutput::success(""));
    }
    teardown_host(mock);
    if worktree_removed {
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
    }
    mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
    mock.expect_run("gh pr view https://github.com/o/r/pull/12", pr_view_json(PR_HEAD));
    let receipt = run(&mut runner, &pr_request(&repo, &app));
    Refused { receipt, runner, wt, runs, _repo: repo }
}

fn terminations(mock: &MockRunner) -> Vec<String> {
    mock.calls
        .iter()
        .filter(|call| call.label == "simctl-terminate")
        .map(|call| call.args[3].clone())
        .collect()
}

// The settle observation automatic teardown already makes: one probe, then three more after the host is still listed.
fn script_host_still_listed(mock: &mut MockRunner, bundles: &[&str]) {
    for _ in 0..4 {
        script_host_probe(mock, UDID, hosts(bundles));
    }
}

#[test]
fn refused_pr_stops_its_own_runner_host_then_releases_the_lease_and_the_pr_worktree() {
    let refused = refused_pr(
        true,
        hosts_absent(),
        &|mock| {
            script_host_still_listed(mock, &[RUNNER_HOST_BUNDLE_ID, RUNNER_TEST_HOST_BUNDLE_ID]);
            // The explicit cleanup's inventory, terminate, recheck before the second bundle, terminate, settle.
            script_host_probe(mock, UDID, hosts(&[RUNNER_HOST_BUNDLE_ID, RUNNER_TEST_HOST_BUNDLE_ID]));
            mock.expect_run(&format!("simctl terminate {UDID} {RUNNER_HOST_BUNDLE_ID}"), CmdOutput::success(""));
            script_host_probe(mock, UDID, hosts(&[RUNNER_TEST_HOST_BUNDLE_ID]));
            mock.expect_run(&format!("simctl terminate {UDID} {RUNNER_TEST_HOST_BUNDLE_ID}"), CmdOutput::success(""));
            script_host_probe(mock, UDID, hosts_absent());
        },
        true,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::CoreRefused);
    assert_eq!(receipt.cleanup["runner_driver"], "absent");
    assert_eq!(receipt.cleanup["runner_host"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(receipt.cleanup["pr_worktree"].starts_with("removed"), "{}", receipt.cleanup["pr_worktree"]);
    assert_eq!(
        terminations(&refused.runner.inner),
        [RUNNER_HOST_BUNDLE_ID, RUNNER_TEST_HOST_BUNDLE_ID]
    );
    assert!(!receipt.next_action.contains("qaren cleanup"), "{}", receipt.next_action);
    assert!(!refused.wt.exists());
    let stored = RunRecord::load(&refused.runs, &run_id()).unwrap();
    assert_eq!(stored.phase, Phase::Cleaned);
    assert!(stored.resources.runner_host_absent && stored.resources.lease.is_none());
    // The next run on the device takes the lease at once.
    qaren::lease::acquire(&mut MockRunner::new(), &refused.runs.parent().unwrap().join(".locks"), Platform::Ios, UDID, "next-run", None).unwrap();
}

// Without a recorded, retired driver nothing proves XCTest has stopped: the host is left as today, and so are the
// lease and the PR worktree (the three legs AI-448 reports), with the run's own cleanup as the next step.
#[test]
fn refused_pr_without_a_retired_driver_never_terminates_the_host() {
    let refused = refused_pr(
        false,
        hosts_absent(),
        &|mock| script_host_still_listed(mock, &[RUNNER_HOST_BUNDLE_ID]),
        false,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert!(terminations(&refused.runner.inner).is_empty());
    assert_eq!(
        receipt.cleanup["runner_host"],
        "unresolved: runner host remains; automation shutdown is unproven; left untouched"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: runner_host not proven gone"));
    assert_eq!(receipt.cleanup["pr_worktree"], "unresolved: producer cleanup is unproven; PR worktree retained");
    assert!(receipt.next_action.starts_with(&format!("qaren cleanup {} --json", run_id())), "{}", receipt.next_action);
    assert!(refused.wt.exists());
}

// A host already listed before the core started is not the run's: teardown never terminates it.
#[test]
fn refused_pr_never_terminates_a_host_it_did_not_prove_its_own() {
    let refused = refused_pr(
        true,
        hosts(&[RUNNER_HOST_BUNDLE_ID]),
        &|mock| script_host_probe(mock, UDID, hosts(&[RUNNER_HOST_BUNDLE_ID])),
        false,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert!(terminations(&refused.runner.inner).is_empty());
    assert_eq!(
        receipt.cleanup["runner_host"],
        "unresolved: runner host present without exact process ownership; left untouched"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: runner_host not proven gone"));
    assert!(refused.wt.exists());
}

// A foreign runner candidate beside the run's own host: the explicit cleanup's inventory refuses before any terminate.
#[test]
fn refused_pr_leaves_its_host_when_a_foreign_runner_is_listed() {
    let foreign = "com.example.uitests.xctrunner";
    let refused = refused_pr(
        true,
        hosts_absent(),
        &|mock| {
            script_host_still_listed(mock, &[RUNNER_HOST_BUNDLE_ID, foreign]);
            script_host_probe(mock, UDID, hosts(&[RUNNER_HOST_BUNDLE_ID, foreign]));
        },
        false,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert!(terminations(&refused.runner.inner).is_empty());
    assert_eq!(
        receipt.cleanup["runner_host"],
        "refused: runner host inventory includes a foreign runner candidate; left untouched"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: runner_host not proven gone"));
    assert!(refused.wt.exists());
}

// A terminate that does not complete keeps the lease and the worktree.
#[test]
fn refused_pr_keeps_the_lease_when_its_host_terminate_fails() {
    let refused = refused_pr(
        true,
        hosts_absent(),
        &|mock| {
            script_host_still_listed(mock, &[RUNNER_HOST_BUNDLE_ID]);
            script_host_probe(mock, UDID, hosts(&[RUNNER_HOST_BUNDLE_ID]));
            mock.expect_run(&format!("simctl terminate {UDID} {RUNNER_HOST_BUNDLE_ID}"), CmdOutput::failed(1, "refused"));
        },
        false,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert_eq!(terminations(&refused.runner.inner), [RUNNER_HOST_BUNDLE_ID]);
    assert_eq!(
        receipt.cleanup["runner_host"],
        "unresolved: runner host termination did not complete; lease retained"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: runner_host not proven gone"));
    let stored = RunRecord::load(&refused.runs, &run_id()).unwrap();
    assert!(!stored.resources.runner_host_absent);
    assert!(refused.wt.exists());
}

// A driver announced but not proven may still drive XCTest: teardown never terminates the host then, even though the
// recorded driver is retired.
#[test]
fn refused_pr_with_an_unproven_driver_announcement_never_terminates_the_host() {
    let refused = refused_pr_with(
        true,
        true,
        hosts_absent(),
        &|mock| script_host_still_listed(mock, &[RUNNER_HOST_BUNDLE_ID]),
        false,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert!(terminations(&refused.runner.inner).is_empty());
    assert_eq!(receipt.cleanup["runner_driver"], "absent");
    assert_eq!(
        receipt.cleanup["runner_host"],
        "unresolved: runner host remains; automation shutdown is unproven; left untouched"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: runner_host not proven gone"));
    let stored = RunRecord::load(&refused.runs, &run_id()).unwrap();
    assert!(stored.resources.runner_driver_unproven);
    assert!(refused.wt.exists());
    assert_unproven_driver_step(receipt);
}

// An announcement after the result line is refused by the wire, so the CLI cannot know every driver: the run records
// that, and teardown leaves the host as today.
#[test]
fn refused_pr_whose_wire_lost_an_announcement_never_terminates_the_host() {
    let refused = refused_pr_late(
        true,
        false,
        true,
        hosts_absent(),
        &|mock| script_host_still_listed(mock, &[RUNNER_HOST_BUNDLE_ID]),
        false,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::CoreResultMissing);
    assert!(terminations(&refused.runner.inner).is_empty());
    assert_eq!(
        receipt.cleanup["runner_host"],
        "unresolved: runner host remains; automation shutdown is unproven; left untouched"
    );
    let stored = RunRecord::load(&refused.runs, &run_id()).unwrap();
    assert!(stored.resources.runner_driver_unproven);
    assert!(refused.wt.exists());
    assert_unproven_driver_step(receipt);
}

// A held iOS check keeps its lease for inspection: its teardown only observes its own host, as today.
#[test]
fn a_held_check_never_terminates_its_own_runner_host() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let resource = format!(r#"{{"kind":"runner_driver","pid":{DRIVER_PID}}}"#);
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "resource", &resource),
        envelope(4, "result", HELD_FAIL)
    );
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(1));
    script_core_identity(&mut mock);
    mock.expect_run(&format!("ps -o pgid= -p {DRIVER_PID}"), CmdOutput::success(&format!("{DRIVER_PID}\n")));
    mock.expect_run(&format!("ps -p {DRIVER_PID} -o lstart="), CmdOutput::success(LSTART));
    mock.expect_run(
        &format!("ps -p {DRIVER_PID} -o command="),
        CmdOutput::success(&format!("xcodebuild test-without-building -destination id={UDID}")),
    );
    script_drift_status(&mut mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    script_app_process_record(&mut mock, UDID);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run(&format!("ps -p {DRIVER_PID} -o lstart="), CmdOutput::success(""));
    script_host_still_listed(&mut mock, &[RUNNER_HOST_BUNDLE_ID]);
    let receipt = run(&mut mock, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Fail, "{}", receipt.to_json());
    assert!(receipt.held.is_some());
    assert!(terminations(&mock).is_empty());
    assert_eq!(receipt.cleanup["runner_driver"], "absent");
    assert_eq!(
        receipt.cleanup["runner_host"],
        "unresolved: runner host remains; automation shutdown is unproven; left untouched"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("held: "));
}

// Beside an unproven driver no cleanup may terminate the host, so the receipt names the step that is left.
fn assert_unproven_driver_step(receipt: &qaren::receipt::Receipt) {
    let recovery = receipt.recovery.as_ref().expect("runner recovery");
    assert_eq!(recovery.reason, qaren::failure::RecoveryReason::HostCleanupFailed);
    assert_eq!(recovery.action, qaren::failure::RecoveryAction::RequestExactSimulatorShutdown);
    assert!(receipt.next_action.contains("Request shutdown of only this run's simulator"), "{}", receipt.next_action);
}

// A result line that disagrees with the exit code is CORE_RESULT_MISSING, but the CLI read the whole wire: every
// announcement arrived, so teardown still terminates the run's own host.
#[test]
fn refused_pr_whose_result_disagrees_with_its_exit_code_still_stops_its_own_host() {
    let refused = refused_pr_exit(
        true,
        false,
        false,
        1,
        hosts_absent(),
        &|mock| {
            script_host_still_listed(mock, &[RUNNER_HOST_BUNDLE_ID]);
            script_host_probe(mock, UDID, hosts(&[RUNNER_HOST_BUNDLE_ID]));
            mock.expect_run(&format!("simctl terminate {UDID} {RUNNER_HOST_BUNDLE_ID}"), CmdOutput::success(""));
            script_host_probe(mock, UDID, hosts_absent());
        },
        true,
    );
    let receipt = &refused.receipt;
    assert_eq!(refused.runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::CoreResultMissing);
    assert_eq!(terminations(&refused.runner.inner), [RUNNER_HOST_BUNDLE_ID]);
    assert_eq!(receipt.cleanup["runner_host"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!RunRecord::load(&refused.runs, &run_id()).unwrap().resources.runner_driver_unproven);
}
