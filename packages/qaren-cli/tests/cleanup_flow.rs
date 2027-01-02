mod common;

use common::owner_gone;
use qaren::commands::cleanup::cleanup;
use qaren::exec::Spawned;
use qaren::exec::{CmdOutput, MockRunner, RealRunner, Runner};
use qaren::failure::FailureCode;
use qaren::receipt::ReceiptResult;
use qaren::runrecord::{
    AdbServerResource, FarmResource, IosPhysicalResource, IosSimResource, MetroResource, Phase,
    RunRecord, RunnerProductObservation, TunnelResource,
};

const LSTART: &str = "Wed Aug 12 16:01:00 2026";

#[test]
fn interrupted_finite_build_retains_ownership_until_group_absence_is_proven() {
    use qaren::runrecord::BuildLockResource;
    for fault in ["pending", "unknown_group", "retirement_save"] {
        let pending = fault == "pending";
        let repo = common::temp_repo();
        let mut record = core_record(&repo);
        record.resources.core = None;
        record.resources.ios_simulator = Some(IosSimResource {
            udid: "selected-device".into(),
            name: "qaren-core-run".into(),
            device_type: "iPhone".into(),
            runtime: "iOS".into(),
            ..Default::default()
        });
        record.resources.begin_build().unwrap();
        if !pending {
            record
                .resources
                .record_build_spawned(5000, Some(common::identity(5000, LSTART)))
                .unwrap();
        }
        record.resources.build_lock = Some(BuildLockResource {
            lock_dir: repo.join("locks/native-build-ios"),
            holder: "qaren-core-run".into(),
        });
        std::fs::create_dir_all(&record.resources.build_lock.as_ref().unwrap().lock_dir).unwrap();
        qaren::buildplan::save_json(
            &repo.join("locks/native-build-ios/holder.json"),
            &qaren::buildplan::LockHolder {
                holder: "qaren-core-run".into(),
                run_id: "core-run".into(),
                identity: None,
                at: "now".into(),
                home: None,
                qaren_home: None,
                group: None,
            },
        )
        .unwrap();
        record.save(&repo).unwrap();
        let lease_dir = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        let build_lock_dir = record
            .resources
            .build_lock
            .as_ref()
            .unwrap()
            .lock_dir
            .clone();
        let blocked_save = RunRecord::run_dir(&repo, "core-run")
            .join(format!(".run.json.tmp.{}", std::process::id()));
        if fault == "retirement_save" {
            std::fs::create_dir(&blocked_save).unwrap();
        }
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        if !pending {
            mock.expect_run(
                "ps -A",
                if fault == "retirement_save" {
                    CmdOutput::success("1 1 S\n")
                } else {
                    CmdOutput::failed(1, "denied")
                },
            );
        }
        mock.expect_run(
            "simctl list",
            CmdOutput::success(
                r#"{"devices":{"rt":[{"udid":"selected-device","name":"qaren-core-run","state":"Booted"}]}}"#,
            ),
        );
        let receipt = cleanup(&mut mock, &repo, "core-run");
        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert!(receipt.cleanup["build_process"].starts_with("unresolved"));
        assert!(receipt.cleanup["build_lock"].contains("retained"));
        assert!(receipt.cleanup["simulator"].contains("retained"));
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved"));
        assert!(lease_dir.exists());
        assert!(build_lock_dir.exists());
        assert!(RunRecord::load(&repo, "core-run")
            .unwrap()
            .resources
            .build_process()
            .is_some());
        assert!(!mock.calls.iter().any(|c| c.label == "kill-group"));
        assert_eq!(mock.remaining(), 0);
        if fault == "retirement_save" {
            assert!(receipt.cleanup["build_process"].contains("could not be persisted"));
            std::fs::remove_dir(&blocked_save).unwrap();
        }
        if !pending {
            let mut recovery = MockRunner::new();
            owner_gone(&mut recovery);
            recovery.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
            recovery.expect_run("simctl list", CmdOutput::success("{\"devices\":{}}"));
            let receipt = cleanup(&mut recovery, &repo, "core-run");
            assert_eq!(receipt.result, ReceiptResult::Cleaned);
            assert_eq!(receipt.cleanup["build_process"], "absent");
            assert_eq!(receipt.cleanup["build_lock"], "removed");
            assert!(!lease_dir.exists());
            assert!(!repo.join("locks/native-build-ios").exists());
            assert!(RunRecord::load(&repo, "core-run")
                .unwrap()
                .resources
                .build_process()
                .is_none());
            assert_eq!(recovery.remaining(), 0);
        }
    }
}

fn core_record(repo: &std::path::Path) -> RunRecord {
    let mut record = common::base_record(
        repo,
        &common::ios_scenario_yaml(8791),
        "core-run",
        Phase::Walking,
    );
    record.resources.core = Some(qaren::runrecord::CoreResource {
        pgid: 9000,
        identity: Some(common::identity(9000, LSTART)),
    });
    record.resources.lease = Some(
        qaren::lease::acquire(
            &mut MockRunner::new(),
            &repo.join("locks"),
            qaren::scenario::Platform::Ios,
            "selected-device",
            "core-run",
            None,
        )
        .unwrap(),
    );
    record
}

const IPHONE_TEAM: &str = "ABCDE12345";
const IPHONE_UDID: &str = "00008130-0000000000000001";
const IPHONE_PRODUCTS: [&str; 2] = [
    "dev.qaren.runner.abcde12345",
    "dev.qaren.runner.abcde12345.uitests.xctrunner",
];

// A run on a physical iPhone whose core was killed hard after it put the runner on the phone, and
// the runtime whose Node entry removes the log.
fn killed_iphone_record(repo: &std::path::Path) -> RunRecord {
    let runtime = repo.join("run-runtime");
    std::fs::create_dir_all(runtime.join("runners")).unwrap();
    std::fs::write(runtime.join("runners/ios-physical-build.js"), "").unwrap();
    let mut record = core_record(repo);
    record.resources.ios_physical = Some(IosPhysicalResource {
        hardware_udid: IPHONE_UDID.into(),
        coredevice_id: "11111111-2222-3333-4444-555555555555".into(),
        team: IPHONE_TEAM.into(),
        runner_bundle_ids: IPHONE_PRODUCTS.map(str::to_string),
        runner_runtime: Some(runtime),
        pre_deploy: IPHONE_PRODUCTS
            .iter()
            .map(|bundle_id| RunnerProductObservation {
                bundle_id: bundle_id.to_string(),
                present: false,
                url_sha256: None,
            })
            .collect(),
        ..Default::default()
    });
    record
}

fn no_driver_on_this_mac(mock: &mut MockRunner) {
    mock.expect_run("ps -ww -axo", CmdOutput::success("    1 /sbin/launchd\n"));
}

fn iphone_holds_no_runner(mock: &mut MockRunner) {
    for bundle_id in IPHONE_PRODUCTS {
        mock.expect_run(
            &format!("--bundle-id {bundle_id}"),
            CmdOutput::success(r#"{"result":{"apps":[]}}"#),
        );
    }
}

// A recorded run whose config names a Node of its own.
fn name_a_configured_node(repo: &std::path::Path) {
    std::fs::write(
        repo.join("scenario.yaml"),
        "appId: com.example\nnodePath: /opt/configured/node\n",
    )
    .unwrap();
}

// Approved plan row R7: a hard-killed core leaves XCTest's session log, which holds screen text.
#[test]
fn cleanup_after_a_killed_iphone_core_removes_the_leftover_xctest_log() {
    for (line, leg) in [
        (r#"{"v":1,"status":"removed"}"#, "removed"),
        (r#"{"v":1,"status":"absent"}"#, "absent"),
    ] {
        let repo = common::temp_repo();
        name_a_configured_node(&repo);
        killed_iphone_record(&repo).save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        no_driver_on_this_mac(&mut mock);
        mock.expect_run("--remove-results", CmdOutput::success(line));
        iphone_holds_no_runner(&mut mock);

        let receipt = cleanup(&mut mock, &repo, "core-run");

        assert_eq!(
            receipt.result,
            ReceiptResult::Cleaned,
            "{:?}",
            receipt.cleanup
        );
        assert_eq!(receipt.cleanup["iphone_runner_log"], leg);
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert_eq!(mock.remaining(), 0);
        let removal = mock
            .calls
            .iter()
            .find(|call| call.label == "iphone-runner-log")
            .unwrap();
        assert_eq!(removal.program, "node");
        // The runtime that ran the check owns the folder; a later QaReN version has another one.
        assert_eq!(
            removal.args,
            [
                repo.join("run-runtime/runners/ios-physical-build.js")
                    .to_string_lossy()
                    .as_ref(),
                "--remove-results",
                "--team",
                IPHONE_TEAM,
            ]
        );
    }
}

// A cleanup with other overrides than the killed run would look in another folder, find no log there
// and release the iPhone while the log stays.
#[test]
fn cleanup_looks_for_the_xctest_log_in_the_folder_the_run_used() {
    let repo = common::temp_repo();
    let mut record = killed_iphone_record(&repo);
    let phone = record.resources.ios_physical.as_mut().unwrap();
    phone.native_runner_root = Some("/runs/own-runners".into());
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    no_driver_on_this_mac(&mut mock);
    mock.expect_run(
        "--remove-results",
        CmdOutput::success(r#"{"v":1,"status":"removed"}"#),
    );
    iphone_holds_no_runner(&mut mock);

    cleanup(&mut mock, &repo, "core-run");

    let removal = mock
        .calls
        .iter()
        .find(|call| call.label == "iphone-runner-log")
        .unwrap();
    assert_eq!(
        removal.env,
        [(
            "QAREN_NATIVE_RUNNER_ROOT".to_string(),
            "/runs/own-runners".to_string()
        )]
    );
    // The run had no QAREN_ROOT, so the cleaning shell's own must not reach the removal.
    assert_eq!(removal.unset, ["QAREN_ROOT"]);
}

#[test]
fn an_xctest_log_that_stays_is_named_keeps_the_lease_and_is_retried() {
    for (output, why) in [
        (
            CmdOutput {
                exit_code: Some(1),
                ..CmdOutput::success(
                    r#"{"v":1,"status":"unresolved","detail":"Logs is a symlink"}"#,
                )
            },
            "Logs is a symlink",
        ),
        (
            CmdOutput::failed(9, "/Users/someone/private/path: boom"),
            "its removal in Node exited with code 9",
        ),
        (
            CmdOutput {
                exit_code: None,
                ..CmdOutput::failed(1, "cannot spawn /Users/someone/bin/node")
            },
            "Node could not start or was stopped",
        ),
        (
            CmdOutput {
                exit_code: None,
                timed_out: true,
                ..CmdOutput::success("")
            },
            "its removal did not finish within 60 s",
        ),
        // A success that does not say what happened to the log is no proof.
        (
            CmdOutput::success(r#"{"v":1,"status":"built"}"#),
            "its removal in Node gave no usable result",
        ),
    ] {
        let repo = common::temp_repo();
        let record = killed_iphone_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        no_driver_on_this_mac(&mut mock);
        let unanswered = !output.stdout.contains("\"detail\"") && !output.timed_out;
        mock.expect_run("--remove-results", output);
        if unanswered {
            mock.expect_run("node --version", CmdOutput::success("v24.1.0\n"));
        }
        iphone_holds_no_runner(&mut mock);

        let receipt = cleanup(&mut mock, &repo, "core-run");

        let leg = &receipt.cleanup["iphone_runner_log"];
        assert!(leg.starts_with("unresolved"), "{leg}");
        assert!(leg.contains(why), "{leg}");
        assert!(leg.contains("qaren cleanup core-run"), "{leg}");
        // A Node that is new enough is not the cause, so it is not named.
        assert!(!leg.contains("put Node 24"), "{leg}");
        assert!(!leg.contains("/Users/"), "{leg}");
        assert_eq!(receipt.cleanup["iphone_runner"], "absent");
        assert_ne!(receipt.result, ReceiptResult::Cleaned);
        assert!(lock.exists());

        // The phone's products are already retired, so the retry is for the log alone.
        let mut retry = MockRunner::new();
        owner_gone(&mut retry);
        no_driver_on_this_mac(&mut retry);
        retry.expect_run(
            "--remove-results",
            CmdOutput::success(r#"{"v":1,"status":"removed"}"#),
        );
        let receipt = cleanup(&mut retry, &repo, "core-run");
        assert_eq!(receipt.cleanup["iphone_runner_log"], "removed");
        assert_eq!(receipt.result, ReceiptResult::Cleaned);
        assert_eq!(retry.remaining(), 0);
        assert!(!lock.exists());
    }
}

// Intent: cleanup's helpers need Node 24, so a helper that fails on an older Node on PATH names the step a check names.
#[test]
fn a_cleanup_helper_that_fails_on_an_old_node_names_the_node_step() {
    const STEP: &str = "put Node 24 or newer on PATH; if PATH must keep an older Node, set QAREN_NODE to the path of Node 24; nodePath in the config is not used";
    let repo = common::temp_repo();
    killed_iphone_record(&repo).save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    no_driver_on_this_mac(&mut mock);
    mock.expect_run("--remove-results", CmdOutput::failed(1, "SyntaxError"));
    mock.expect_run("node --version", CmdOutput::success("v18.20.0\n"));
    iphone_holds_no_runner(&mut mock);
    let receipt = cleanup(&mut mock, &repo, "core-run");
    let leg = &receipt.cleanup["iphone_runner_log"];
    assert!(leg.contains(STEP), "{leg}");
    assert_eq!(mock.remaining(), 0);

    let repo = common::temp_repo();
    let mut record = borrowed_ios_record(&repo);
    record.resources.arm_borrowed_ios_stop().unwrap();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run(
        "fresh-install-preflight.js",
        CmdOutput::failed(1, "SyntaxError"),
    );
    mock.expect_run("node --version", CmdOutput::success("v18.20.0\n"));
    let receipt = cleanup(&mut mock, &repo, "borrowed-ios-run");
    let leg = &receipt.cleanup["simulator"];
    assert!(leg.contains(STEP), "{leg}");
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn an_xctest_log_stays_while_the_core_is_not_proven_gone() {
    let repo = common::temp_repo();
    killed_iphone_record(&repo).save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::failed(1, "denied"));

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert!(receipt.cleanup["core"].starts_with("unresolved"));
    assert!(
        receipt.cleanup["iphone_runner_log"].starts_with("unresolved"),
        "{:?}",
        receipt.cleanup
    );
    assert!(!mock.calls.iter().any(|c| c.label == "iphone-runner-log"));
}

// A core and qaren killed together leave no record of the xcodebuild the core started.
#[test]
fn an_xctest_log_stays_while_an_unrecorded_driver_still_drives_the_iphone() {
    let driver = format!(
        "  4242 /usr/bin/xcodebuild test-without-building -destination id={IPHONE_UDID}\n"
    );
    for (processes, reads, why) in [
        (
            CmdOutput::success(&driver),
            10,
            "an xcodebuild on this Mac still drives the iPhone",
        ),
        (
            CmdOutput::failed(1, "denied"),
            1,
            "this Mac's processes could not be read",
        ),
    ] {
        let repo = common::temp_repo();
        let record = killed_iphone_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        for _ in 0..reads {
            mock.expect_run("ps -ww -axo", processes.clone());
        }
        iphone_holds_no_runner(&mut mock);

        let receipt = cleanup(&mut mock, &repo, "core-run");

        let leg = &receipt.cleanup["iphone_runner_log"];
        assert!(leg.starts_with("unresolved"), "{leg}");
        assert!(leg.contains(why), "{leg}");
        assert_eq!(mock.remaining(), 0);
        assert!(!mock.calls.iter().any(|c| c.label == "iphone-runner-log"));
        assert!(lock.exists());
    }
}

// A driver that is just ending is waited for, so an ordinary stop does not keep the lease.
#[test]
fn an_xctest_log_is_removed_once_the_ending_driver_is_gone() {
    let repo = common::temp_repo();
    killed_iphone_record(&repo).save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run(
        "ps -ww -axo",
        CmdOutput::success(&format!(
            "  4242 /usr/bin/xcodebuild test-without-building -destination id={IPHONE_UDID}\n"
        )),
    );
    no_driver_on_this_mac(&mut mock);
    mock.expect_run(
        "--remove-results",
        CmdOutput::success(r#"{"v":1,"status":"removed"}"#),
    );
    iphone_holds_no_runner(&mut mock);

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_eq!(receipt.cleanup["iphone_runner_log"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
}

fn write_original_core_record(repo: &std::path::Path, core: serde_json::Value) -> RunRecord {
    let record = core_record(repo);
    record.save(repo).unwrap();
    let mut stored = serde_json::to_value(&record).unwrap();
    stored["resources"]["core"] = core;
    std::fs::write(
        RunRecord::path(repo, "core-run"),
        serde_json::to_vec(&stored).unwrap(),
    )
    .unwrap();
    record
}

#[test]
fn original_schema_core_identity_loads_in_status_and_recovers_via_owned_group_cleanup() {
    let repo = common::temp_repo();
    let record = write_original_core_record(
        &repo,
        serde_json::json!({
            "pid": 9000, "started_at": "Wed Aug 12 16:01:00 2026", "command": "node /runtime/qa/walk.js"
        }),
    );
    let lock = record.resources.lease.unwrap().lock_dir;
    let original = std::fs::read(RunRecord::path(&repo, "core-run")).unwrap();
    let status = qaren::commands::status::status(&mut MockRunner::new(), &repo, "core-run");
    assert_eq!(status.phase, "walking");
    assert_eq!(status.failure.unwrap().code, FailureCode::Interrupted);
    assert_eq!(
        std::fs::read(RunRecord::path(&repo, "core-run")).unwrap(),
        original
    );
    assert!(lock.exists());

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run(
        "ps -A",
        CmdOutput::success("1 1 S\n9000 9000 S\n9001 9000 S\n"),
    );
    mock.expect_run("ps -p 9000 -o lstart=", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 9000 -o stat=", CmdOutput::success("S"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -TERM -- -9000", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -KILL -- -9000", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt = cleanup(&mut mock, &repo, "core-run");
    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.failure
    );
    assert_eq!(receipt.cleanup["core"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    let stored = RunRecord::load(&repo, "core-run").unwrap();
    assert!(stored.resources.core.is_none());
    assert!(stored.resources.lease.is_none());
    assert_eq!(stored.resources.core_cleanup.unwrap().pgid, 9000);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn original_schema_core_never_adopts_reused_or_unknown_process_ownership() {
    for (inventory, birth, stat) in [
        (
            CmdOutput::success("1 1 S\n9000 9000 S\n"),
            Some(CmdOutput::success("Thu Aug 13 16:01:07 2026")),
            None,
        ),
        (
            CmdOutput::success("1 1 S\n9001 9000 S\n"),
            Some(CmdOutput::failed(1, "")),
            None,
        ),
        (
            CmdOutput::success("1 1 S\n9000 9000 S\n"),
            Some(CmdOutput::failed(1, "ps denied")),
            None,
        ),
        (
            CmdOutput::success("1 1 S\n9000 9000 S\n"),
            Some(CmdOutput {
                timed_out: true,
                ..CmdOutput::success(LSTART)
            }),
            None,
        ),
        (
            CmdOutput::success("1 1 S\n9000 9000 S\n"),
            Some(CmdOutput::success(LSTART)),
            Some(CmdOutput::failed(1, "stat denied")),
        ),
        (CmdOutput::failed(1, "inventory denied"), None, None),
    ] {
        let repo = common::temp_repo();
        let record = write_original_core_record(
            &repo,
            serde_json::json!({
                "pid": 9000, "started_at": "Wed Aug 12 16:01:00 2026", "command": "node /runtime/qa/walk.js"
            }),
        );
        let lease = record.resources.lease.unwrap();
        let mut mock = MockRunner::new();
        let settles = birth.is_some();
        let settled_inventory = inventory.clone();
        owner_gone(&mut mock);
        mock.expect_run("ps -A", inventory);
        if let Some(birth) = birth {
            mock.expect_run("ps -p 9000 -o lstart=", birth);
        }
        if let Some(stat) = stat {
            mock.expect_run("ps -p 9000 -o stat=", stat);
        }
        if settles {
            mock.expect_run("ps -A", settled_inventory);
        }
        let started = mock.now_epoch_ms();
        let receipt = cleanup(&mut mock, &repo, "core-run");
        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert!(receipt.cleanup["core"].starts_with("unresolved"));
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: core"));
        assert!(mock.calls.iter().all(|spec| spec.label != "kill-group"));
        assert_eq!(mock.now_epoch_ms() - started, if settles { 300 } else { 0 });
        assert_eq!(
            mock.calls
                .iter()
                .filter(|spec| spec.label == "ps-groups")
                .count(),
            if settles { 2 } else { 1 }
        );
        assert_eq!(mock.remaining(), 0);
        assert!(lease.lock_dir.exists());
        let stored = RunRecord::load(&repo, "core-run").unwrap();
        let core = stored.resources.core.unwrap();
        assert_eq!(core.pgid, 9000);
        assert_eq!(core.identity.unwrap().started_at, LSTART);
        assert_eq!(stored.resources.lease.unwrap().wire(), lease.wire());
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(RunRecord::path(&repo, "core-run")).unwrap())
                .unwrap();
        assert_eq!(json["schema"], "qaren-run/1");
        assert_eq!(json["resources"]["core"]["pgid"], 9000);
        assert_eq!(json["resources"]["core"]["identity"]["pid"], 9000);
        assert!(json["resources"]["core"].get("pid").is_none());

        let mut retry = MockRunner::new();
        owner_gone(&mut retry);
        retry.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        assert_eq!(
            cleanup(&mut retry, &repo, "core-run").result,
            ReceiptResult::Cleaned
        );
        assert!(retry.calls.iter().all(|spec| spec.label != "kill-group"));
        assert!(!lease.lock_dir.exists());
    }
}

#[test]
fn original_schema_core_invalid_group_ids_refuse_without_probing_or_signaling() {
    for pid in [-9000, 0, 1] {
        let repo = common::temp_repo();
        let record = write_original_core_record(
            &repo,
            serde_json::json!({
                "pid": pid, "started_at": "Wed Aug 12 16:01:00 2026", "command": "node /runtime/qa/walk.js"
            }),
        );
        let lock = record.resources.lease.unwrap().lock_dir;
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup(&mut mock, &repo, "core-run");
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert!(receipt.cleanup["core"].starts_with("refused"));
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: core"));
        assert_eq!(mock.calls.len(), 1);
        assert_eq!(mock.calls[0].rendered(), "ps -p 999 -o lstart=");
        assert!(lock.exists());
    }
}

#[test]
fn ambiguous_same_schema_core_shapes_do_not_guess_ownership_or_rewrite_the_record() {
    for core in [
        serde_json::json!({"pid":9000,"started_at":LSTART,"command":"node walk.js","pgid":9001}),
        serde_json::json!({"pgid":9001,"identity":null,"pid":9000,"started_at":LSTART,"command":"node walk.js"}),
        serde_json::json!({"pid":"9000","started_at":LSTART,"command":"node walk.js"}),
        serde_json::json!({"pid":9000,"command":"node walk.js"}),
        serde_json::json!({"pid":2147483648_i64,"started_at":LSTART,"command":"node walk.js"}),
    ] {
        let repo = common::temp_repo();
        let record = write_original_core_record(&repo, core);
        let lock = record.resources.lease.unwrap().lock_dir;
        let path = RunRecord::path(&repo, "core-run");
        let before = std::fs::read(&path).unwrap();
        let mut mock = MockRunner::new();
        let receipt = cleanup(&mut mock, &repo, "core-run");
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(receipt.failure.unwrap().code, FailureCode::RunRecordInvalid);
        assert!(mock.calls.is_empty());
        assert!(lock.exists());
        assert_eq!(std::fs::read(path).unwrap(), before);
    }
}

#[test]
fn core_group_settles_absent_in_one_cleanup_without_signaling_a_dead_leader() {
    let repo = common::temp_repo();
    let record = core_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n9001 9000 S\n"));
    mock.expect_run("ps -p 9000 -o lstart=", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let started = mock.now_epoch_ms();

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert_eq!(receipt.cleanup["core"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    let stored = RunRecord::load(&repo, "core-run").unwrap();
    assert_eq!(stored.phase, Phase::Cleaned);
    assert!(stored.resources.core.is_none());
    assert!(stored.resources.lease.is_none());
    let evidence = stored.resources.core_cleanup.as_ref().unwrap();
    assert_eq!(evidence.run_id, "core-run");
    assert_eq!(evidence.pgid, 9000);
    assert_eq!(
        evidence.outcome,
        qaren::runrecord::GroupCleanupResult::Absent
    );
    assert_eq!(
        serde_json::to_value(receipt.core_cleanup).unwrap(),
        serde_json::to_value(stored.resources.core_cleanup).unwrap()
    );
    assert_eq!(mock.now_epoch_ms() - started, 300);
    assert_eq!(mock.calls.len(), 4);
    assert_eq!(mock.calls[0].rendered(), "ps -p 999 -o lstart=");
    assert_eq!(mock.calls[3].label, "ps-groups");
    assert_eq!(mock.calls[3].timeout_seconds, 10);
    assert!(mock.calls.iter().all(|spec| spec.label != "kill-group"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn core_group_settle_retains_ownership_when_still_present_or_inventory_unknown() {
    for after in [
        CmdOutput::success("1 1 S\n9001 9000 S\n"),
        CmdOutput::failed(1, "inventory denied"),
        CmdOutput::success("1 1 S\nmalformed"),
        CmdOutput::success(""),
        CmdOutput {
            timed_out: true,
            ..CmdOutput::success("1 1 S\n")
        },
    ] {
        let repo = common::temp_repo();
        let record = core_record(&repo);
        let lease = record.resources.lease.as_ref().unwrap().clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n9001 9000 S\n"));
        mock.expect_run("ps -p 9000 -o lstart=", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", after);
        let started = mock.now_epoch_ms();

        let receipt = cleanup(&mut mock, &repo, "core-run");

        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert!(receipt.cleanup["core"].starts_with("unresolved"));
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: core"));
        let stored = RunRecord::load(&repo, "core-run").unwrap();
        assert_eq!(stored.resources.core.as_ref().unwrap().pgid, 9000);
        assert_eq!(
            stored.resources.lease.as_ref().unwrap().wire(),
            lease.wire()
        );
        assert!(lease.lock_dir.exists());
        assert_eq!(
            stored.resources.core_cleanup.as_ref().unwrap().outcome,
            qaren::runrecord::GroupCleanupResult::Unresolved
        );
        assert_eq!(
            serde_json::to_value(receipt.core_cleanup).unwrap(),
            serde_json::to_value(stored.resources.core_cleanup).unwrap()
        );
        assert_eq!(mock.now_epoch_ms() - started, 300);
        assert_eq!(mock.calls.len(), 4);
        assert_eq!(mock.calls[0].rendered(), "ps -p 999 -o lstart=");
        assert_eq!(mock.calls[3].label, "ps-groups");
        assert_eq!(mock.calls[3].timeout_seconds, 10);
        assert!(mock.calls.iter().all(|spec| spec.label != "kill-group"));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn core_group_inventory_reads_a_process_whose_state_ps_cannot_report() {
    let repo = common::temp_repo();
    let record = core_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run(
        "ps -A",
        CmdOutput::success("1 1 S\n715 54753 ?\n725 34131 ?+\n726 34131 ?E\n"),
    );
    let receipt = cleanup(&mut mock, &repo, "core-run");
    assert_eq!(receipt.cleanup["core"], "absent");
    assert!(!lock.exists());

    let repo = common::temp_repo();
    let record = core_record(&repo);
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n9001 9000 ?\n"));
    mock.expect_run("ps -p 9000 -o lstart=", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n9001 9000 ?\n"));
    let receipt = cleanup(&mut mock, &repo, "core-run");
    assert_eq!(
        receipt.cleanup["core"],
        "unresolved: process group remains but its leader ownership is unproven"
    );
    assert_eq!(mock.remaining(), 0);
}

// The bug: one row whose group Linux no longer names, for a process that ends or replaces itself, made the whole
// list unknown, so cleanup kept the lease of a group that was gone.
#[test]
#[cfg(target_os = "linux")]
fn a_row_without_a_group_counts_only_for_the_group_the_kernel_still_names() {
    use std::os::unix::process::CommandExt;
    // A group of its own: the one this test inherits can be 1, which cleanup refuses.
    let child = TestProcesses {
        owner: std::process::Command::new("sleep")
            .arg("60")
            .process_group(0)
            .spawn()
            .unwrap(),
        groups: Vec::new(),
    };
    let mut ended = std::process::Command::new("true").spawn().unwrap();
    ended.wait().unwrap();
    let (living, ended) = (child.owner.id() as i32, ended.id() as i32);
    for (pid, recorded, told) in [
        (ended, ended, "absent"),
        (living, ended, "absent"),
        (
            living,
            living,
            "unresolved: process group remains but its leader ownership is unproven",
        ),
    ] {
        let repo = common::temp_repo();
        let mut record = core_record(&repo);
        let core = record.resources.core.as_mut().unwrap();
        core.pgid = recorded;
        core.identity = None;
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        // As procps prints group -1.
        let list = CmdOutput::success(&format!("1 1 Ss\n{pid} 4294967295 S+\n"));
        mock.expect_run("ps -A", list.clone());
        if told != "absent" {
            mock.expect_run("ps -A", list);
        }
        let receipt = cleanup(&mut mock, &repo, "core-run");
        assert_eq!(receipt.cleanup["core"], told, "{pid} {recorded}");
        assert_eq!(lock.exists(), told != "absent", "{pid} {recorded}");
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn core_group_unknown_initial_inventory_is_not_retried() {
    for inventory in [
        CmdOutput::failed(1, "inventory denied"),
        CmdOutput::success("1 1 S\nmalformed"),
        CmdOutput::success(""),
        CmdOutput {
            timed_out: true,
            ..CmdOutput::success("1 1 S\n")
        },
    ] {
        let repo = common::temp_repo();
        let record = core_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        mock.expect_run("ps -A", inventory);
        let started = mock.now_epoch_ms();

        let receipt = cleanup(&mut mock, &repo, "core-run");

        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert_eq!(
            receipt.cleanup["core"],
            "unresolved: process-group inventory is unknown"
        );
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: core"));
        let stored = RunRecord::load(&repo, "core-run").unwrap();
        assert!(stored.resources.core.is_some());
        assert!(stored.resources.lease.is_some());
        assert!(lock.exists());
        assert_eq!(
            stored.resources.core_cleanup.unwrap().outcome,
            qaren::runrecord::GroupCleanupResult::Unresolved
        );
        assert_eq!(mock.now_epoch_ms(), started);
        assert_eq!(mock.calls.len(), 2);
        assert_eq!(mock.calls[0].rendered(), "ps -p 999 -o lstart=");
        assert_eq!(mock.calls[1].label, "ps-groups");
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn core_group_cleanup_requires_positive_inventory_after_kill_not_just_leader_exit() {
    for (after, clean) in [
        (CmdOutput::success("1 1 S\n"), true),
        (CmdOutput::success("1 1 S\n9001 9000 S\n"), false),
        (CmdOutput::failed(1, "denied"), false),
        (CmdOutput::success("1 1 S\nmalformed"), false),
    ] {
        let repo = common::temp_repo();
        let record = core_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        mock.expect_run(
            "ps -A",
            CmdOutput::success("1 1 S\n9000 9000 S\n9001 9000 S\n"),
        );
        mock.expect_run("ps -p 9000", CmdOutput::success(LSTART));
        mock.expect_run("ps -p 9000", CmdOutput::success("S"));
        mock.expect_run("lstart=", CmdOutput::success(LSTART));
        mock.expect_run("stat=", CmdOutput::success("S"));
        mock.expect_run("/bin/kill -TERM -- -9000", CmdOutput::success(""));
        mock.expect_run("lstart=", CmdOutput::success(LSTART));
        mock.expect_run("stat=", CmdOutput::success("S"));
        mock.expect_run("/bin/kill -KILL -- -9000", CmdOutput::success(""));
        mock.expect_run("ps -A", after);
        let receipt = cleanup(&mut mock, &repo, "core-run");
        assert_eq!(receipt.result == ReceiptResult::Cleaned, clean);
        let record = RunRecord::load(&repo, "core-run").unwrap();
        assert_eq!(record.resources.core.is_none(), clean);
        assert_eq!(!lock.exists(), clean);
        assert_eq!(
            record.resources.core_cleanup.as_ref().unwrap().outcome,
            if clean {
                qaren::runrecord::GroupCleanupResult::Removed
            } else {
                qaren::runrecord::GroupCleanupResult::Unresolved
            }
        );
        assert_eq!(
            serde_json::to_value(receipt.core_cleanup).unwrap(),
            serde_json::to_value(record.resources.core_cleanup).unwrap()
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn core_cleanup_evidence_save_failure_retains_resource_and_lease_until_retry() {
    let repo = common::temp_repo();
    let record = core_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let blocked =
        RunRecord::run_dir(&repo, "core-run").join(format!(".run.json.tmp.{}", std::process::id()));
    std::fs::create_dir(&blocked).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n9001 9000 S\n"));
    mock.expect_run("ps -p 9000 -o lstart=", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt = cleanup(&mut mock, &repo, "core-run");
    assert_ne!(receipt.result, ReceiptResult::Cleaned);
    assert!(receipt.cleanup["core"].contains("could not be persisted"));
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained: core"));
    let record = RunRecord::load(&repo, "core-run").unwrap();
    assert!(record.resources.core.is_some());
    assert!(record.resources.core_cleanup.is_none());
    assert!(receipt.core_cleanup.is_none());
    assert!(lock.exists());
    assert!(mock.calls.iter().all(|spec| spec.label != "kill-group"));
    assert_eq!(mock.remaining(), 0);
    std::fs::remove_dir(blocked).unwrap();
    let mut retry = MockRunner::new();
    owner_gone(&mut retry);
    retry.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    assert_eq!(
        cleanup(&mut retry, &repo, "core-run").result,
        ReceiptResult::Cleaned
    );
    assert!(!lock.exists());
}

#[test]
fn a_live_owner_keeps_its_core_and_no_signal_is_sent() {
    let mut owner = MockRunner::new();
    owner.expect_run(
        "ps -p 999 -o lstart=",
        CmdOutput::success("Wed Aug 12 15:00:00 2026"),
    );
    owner.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));
    assert_core_kept_for(owner, |_| {}, true);
}

#[test]
fn an_unknown_owner_keeps_its_core() {
    let mut owner = MockRunner::new();
    owner.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
    assert_core_kept_for(owner, |_| {}, false);
}

#[test]
fn a_record_without_owner_identity_keeps_its_core() {
    assert_core_kept_for(MockRunner::new(), |record| record.prepare = None, false);
}

fn assert_core_kept_for(mut mock: MockRunner, edit: impl FnOnce(&mut RunRecord), live_owner: bool) {
    let repo = common::temp_repo();
    let mut record = core_record(&repo);
    edit(&mut record);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();

    let before = std::fs::read(RunRecord::run_dir(&repo, "core-run").join("run.json")).unwrap();
    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_eq!(
        receipt.cleanup["core"],
        "refused: the run's qaren process is alive or unproven gone"
    );
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(!mock
        .calls
        .iter()
        .any(|spec| spec.rendered().contains("/bin/kill")));
    assert!(!mock.calls.iter().any(|spec| spec.label == "ps-groups"));
    if live_owner {
        assert_live_owner_refusal(&receipt, &record, &mock, &repo, &before);
    } else if record.prepare.is_some() {
        assert_eq!(receipt.cleanup.len(), 1, "{:?}", receipt.cleanup);
        let path = RunRecord::run_dir(&repo, "core-run").join("run.json");
        assert_eq!(std::fs::read(path).unwrap(), before);
    } else {
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
    }
    assert!(lock.exists());
    let stored = RunRecord::load(&repo, "core-run").unwrap();
    assert_eq!(stored.resources.core.unwrap().pgid, 9000);
    assert!(stored.resources.core_cleanup.is_none());
    assert_eq!(mock.remaining(), 0);
}

fn waits_for_owner(run_id: &str, pid: i32) -> String {
    format!("run {run_id} is still going in its qaren process {pid}: wait until it ends, or end it with Ctrl+C in its terminal; if you cannot reach that terminal, use `kill {pid}` only right after `ps -p {pid} -o pid=,lstart=,command=` still shows the run's qaren, started Wed Aug 12 15:00:00 2026; then run qaren cleanup {run_id} --json")
}

fn assert_live_owner_refusal(
    receipt: &qaren::receipt::Receipt,
    record: &RunRecord,
    mock: &MockRunner,
    repo: &std::path::Path,
    before: &[u8],
) {
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.phase, record.phase.as_str());
    assert_eq!(
        receipt.cleanup,
        std::collections::BTreeMap::from([(
            "core".to_string(),
            "refused: the run's qaren process is alive or unproven gone".to_string(),
        )])
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::OwnershipUnproven);
    assert_eq!(failure.detail, "not proven ours or unresolved: core (refused: the run's qaren process is alive or unproven gone)");
    assert_eq!(receipt.next_action, waits_for_owner("core-run", 999));
    assert_eq!(failure.next_action, receipt.next_action);
    assert!(!receipt.outcomes.contains_key("record_saved"));
    let scenario = receipt.scenario.as_ref().unwrap();
    assert_eq!(scenario.name, record.scenario.name);
    assert_eq!(scenario.platform, "ios");
    assert_eq!(scenario.path, record.scenario_path);
    assert_eq!(scenario.sha256, record.scenario_sha256);
    assert_eq!(
        serde_json::to_value(&receipt.candidate).unwrap(),
        serde_json::to_value(Some(&record.candidate)).unwrap()
    );
    let device = receipt.device.as_ref().unwrap();
    assert_eq!(
        device.ios_udid,
        record
            .resources
            .ios_simulator
            .as_ref()
            .map(|s| s.udid.clone())
    );
    assert_eq!(
        device.ios_name,
        record
            .resources
            .ios_simulator
            .as_ref()
            .map(|s| s.name.clone())
    );
    assert_eq!(
        device.ios_device_type,
        record
            .resources
            .ios_simulator
            .as_ref()
            .map(|s| s.device_type.clone())
    );
    assert_eq!(
        device.ios_runtime,
        record
            .resources
            .ios_simulator
            .as_ref()
            .map(|s| s.runtime.clone())
    );
    assert_eq!(
        serde_json::to_value(&receipt.build).unwrap(),
        serde_json::to_value(&record.build).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&receipt.core_cleanup).unwrap(),
        serde_json::to_value(&record.resources.core_cleanup).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&receipt.fresh_install).unwrap(),
        serde_json::to_value(&record.resources.fresh_install).unwrap()
    );
    assert_eq!(mock.calls.len(), 2);
    assert_eq!(mock.calls[0].rendered(), "ps -p 999 -o lstart=");
    assert_eq!(mock.calls[1].rendered(), "ps -p 999 -o stat=");
    assert_eq!(receipt.commands_executed, 2);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        std::fs::read(RunRecord::run_dir(repo, "core-run").join("run.json")).unwrap(),
        before
    );
    assert!(record.resources.lease.as_ref().unwrap().lock_dir.exists());
}

#[test]
fn a_live_walking_owner_refuses_the_whole_cleanup_without_commands_or_save() {
    let repo = common::temp_repo();
    let mut record = core_record(&repo);
    let siblings = ios_ready_record(&repo);
    record.resources.ios_simulator = siblings.resources.ios_simulator;
    record.resources.metro = siblings.resources.metro;
    record.save(&repo).unwrap();
    let before = std::fs::read(RunRecord::run_dir(&repo, "core-run").join("run.json")).unwrap();
    let mut mock = MockRunner::new();
    mock.expect_run(
        "ps -p 999 -o lstart=",
        CmdOutput::success("Wed Aug 12 15:00:00 2026"),
    );
    mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_live_owner_refusal(&receipt, &record, &mock, &repo, &before);
}

#[test]
fn an_unknown_borrowed_ios_owner_refuses_all_cleanup() {
    assert_borrowed_ios_owner_refusal_with_metro(true);
}

#[test]
fn a_borrowed_ios_record_without_owner_identity_refuses_all_cleanup() {
    assert_borrowed_ios_owner_refusal_with_metro(false);
}

fn assert_borrowed_ios_owner_refusal_with_metro(with_owner: bool) {
    let repo = common::temp_repo();
    let mut record = core_record(&repo);
    record.resources.metro = ios_ready_record(&repo).resources.metro;
    if !with_owner {
        record.prepare = None;
    }
    record.resources.ios_simulator = Some(IosSimResource {
        udid: "1DC408C4-51DA-4C4F-ACA1-39881C916FDD".into(),
        name: "borrowed".into(),
        device_type: "dt".into(),
        runtime: "rt".into(),
        ..Default::default()
    });
    record.resources.device_borrowed = true;
    record.resources.runner_host = Some(qaren::runrecord::RunnerHostResource {
        udid: "1DC408C4-51DA-4C4F-ACA1-39881C916FDD".into(),
        bundle_ids: vec!["dev.lykhoyda.rndevagent.fastrunner".into()],
    });
    record.save(&repo).unwrap();
    let before = std::fs::read(RunRecord::run_dir(&repo, "core-run").join("run.json")).unwrap();
    let mut mock = MockRunner::new();
    if with_owner {
        mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
    }
    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(receipt.cleanup["simulator"].starts_with("refused:"));
    assert_eq!(mock.calls.len(), usize::from(with_owner));
    assert_eq!(mock.remaining(), 0);
    let stored = RunRecord::load(&repo, "core-run").unwrap();
    assert_eq!(stored.resources.core.unwrap().pgid, 9000);
    assert!(stored.resources.core_cleanup.is_none());
    assert_eq!(stored.history.len(), record.history.len());
    assert_eq!(
        std::fs::read(RunRecord::run_dir(&repo, "core-run").join("run.json")).unwrap(),
        before
    );
    assert!(record.resources.lease.as_ref().unwrap().lock_dir.exists());
}

#[test]
fn a_reused_owner_pid_counts_as_gone() {
    let repo = common::temp_repo();
    let record = core_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    mock.expect_run(
        "ps -p 999 -o lstart=",
        CmdOutput::success("Thu Aug 13 09:00:07 2026"),
    );
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n9001 9000 S\n"));
    mock.expect_run("ps -p 9000 -o lstart=", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_eq!(receipt.cleanup["core"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert_eq!(mock.remaining(), 0);
}

struct TestProcesses {
    owner: std::process::Child,
    groups: Vec<qaren::runrecord::PidIdentity>,
}

impl Drop for TestProcesses {
    fn drop(&mut self) {
        let _ = self.owner.kill();
        let _ = self.owner.wait();
        for core in &self.groups {
            let live = qaren::runrecord::probe_pid_identity(&mut RealRunner::new(), core);
            if live == qaren::runrecord::PidLiveness::AliveMatching {
                let _ = std::process::Command::new("/bin/kill")
                    .args(["-KILL", "--", &format!("-{}", core.pid)])
                    .status();
            }
        }
    }
}

fn process_exists(pid: i32) -> bool {
    std::process::Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap()
        .success()
}

// A run of real processes: a live owner, its core and its Metro.
struct RealRun {
    processes: TestProcesses,
    repo: common::TempRepo,
    record: RunRecord,
    core_pid: i32,
    metro_pid: i32,
}

fn real_run() -> RealRun {
    let mut processes = TestProcesses {
        owner: std::process::Command::new("sleep")
            .arg("120")
            .spawn()
            .unwrap(),
        groups: Vec::new(),
    };
    let owner_pid = processes.owner.id() as i32;
    let prepare = qaren::runrecord::capture_pid_identity(&mut RealRunner::new(), owner_pid);
    assert!(prepare.is_some());

    let core_identity = spawn_test_group(&mut processes);
    let core_pid = core_identity.pid;
    let metro_identity = spawn_test_group(&mut processes);
    let metro_pid = metro_identity.pid;
    let metro_port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();

    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::ios_scenario_yaml(8791),
        "core-run",
        Phase::Walking,
    );
    record.prepare = prepare;
    record.resources.core = Some(qaren::runrecord::CoreResource {
        pgid: core_pid,
        identity: Some(core_identity),
    });
    record.resources.metro = Some(MetroResource {
        port: metro_port,
        endpoint: format!("http://127.0.0.1:{metro_port}"),
        spawned: Spawned {
            pid: metro_pid,
            pgid: metro_pid,
        },
        identity: Some(metro_identity),
        log: repo.join("metro.log"),
    });
    record.save(&repo.join("runs")).unwrap();
    RealRun {
        processes,
        repo,
        record,
        core_pid,
        metro_pid,
    }
}

impl RealRun {
    fn saved(&self) -> Vec<u8> {
        std::fs::read(RunRecord::path(&self.repo.join("runs"), "core-run")).unwrap()
    }

    fn end_owner(&mut self) {
        self.processes.owner.kill().unwrap();
        self.processes.owner.wait().unwrap();
    }

    // 2.6.0 and older record only their local time, here as `zone` shows it.
    fn record_as_older(&mut self, zone: Option<&str>) {
        let core = self.record.resources.core.as_mut().unwrap();
        let metro = self.record.resources.metro.as_mut().unwrap();
        for identity in [&mut self.record.prepare, &mut core.identity, &mut metro.identity] {
            let identity = identity.as_mut().unwrap();
            let mut ps = std::process::Command::new("ps");
            ps.args(["-p", &identity.pid.to_string(), "-o", "lstart="])
                .env("LC_ALL", "C");
            if let Some(zone) = zone {
                ps.env("TZ", zone);
            }
            let started = String::from_utf8(ps.output().unwrap().stdout).unwrap();
            assert!(!started.trim().is_empty());
            identity.started_at = started.trim().to_string();
            identity.started_utc = None;
        }
        self.record.save(&self.repo.join("runs")).unwrap();
    }

    fn cleanup_in_zone(&self, zone: Option<&str>) -> serde_json::Value {
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_qaren"));
        command
            .args(["cleanup", "core-run", "--json"])
            .env("QAREN_HOME", &*self.repo)
            .env("QAREN_LOCK_ROOT", self.repo.join("locks"))
            // A Mac has German and prints its dates in another order. Where it is missing, ps answers as in C.
            .env("LC_ALL", "de_DE.UTF-8");
        if let Some(zone) = zone {
            command.env("TZ", zone);
        }
        let out = command.output().unwrap();
        serde_json::from_slice(&out.stdout)
            .unwrap_or_else(|error| panic!("{error}: {}", String::from_utf8_lossy(&out.stderr)))
    }

    fn assert_kept(&self, receipt: &serde_json::Value, before: &[u8]) {
        assert_eq!(receipt["result"], "refused", "{receipt}");
        assert_eq!(
            receipt["cleanup"]["core"],
            "refused: the run's qaren process is alive or unproven gone"
        );
        assert!(process_exists(self.core_pid));
        assert!(process_exists(self.metro_pid));
        assert_eq!(self.saved(), before);
    }
}

#[test]
fn a_live_owner_keeps_a_real_core_group_alive_until_the_owner_is_gone() {
    let mut run = real_run();
    let runs = run.repo.join("runs");
    let before = run.saved();

    let receipt = cleanup(&mut RealRunner::new(), &runs, "core-run");
    run.assert_kept(&serde_json::to_value(&receipt).unwrap(), &before);
    // The look the next step asks for before `kill` shows the start time it names, in every time zone.
    let (_, after_kill) = receipt.next_action.split_once("`kill ").unwrap();
    let look = after_kill.split('`').nth(2).unwrap();
    let started = after_kill.split_once("started ").unwrap().1.split_once(';').unwrap().0;
    let shown = std::process::Command::new("sh").args(["-c", look]).env("TZ", "WEST12").output().unwrap();
    let shown = String::from_utf8(shown.stdout).unwrap();
    assert!(shown.contains(started) && shown.contains("sleep 120"), "{look}: {shown}");

    run.end_owner();
    let receipt = cleanup(&mut RealRunner::new(), &runs, "core-run");
    assert_eq!(receipt.cleanup["core"], "removed", "{:?}", receipt.cleanup);
    assert_eq!(receipt.cleanup["metro"], "removed", "{:?}", receipt.cleanup);
    assert!(!process_exists(run.core_pid));
    assert!(!process_exists(run.metro_pid));
}

const OWNER_REFUSAL: &str = "refused: the run's qaren process is alive or unproven gone";

// Gives the run the lock that cleanup reports as `leg`, claimed as a run claims it, and no core.
fn hold_only(record: &mut RunRecord, repo: &std::path::Path, leg: &str) -> std::path::PathBuf {
    let lock_root = repo.join("locks");
    record.resources.core = None;
    if leg == "device_lease" {
        let lease = qaren::lease::acquire(
            &mut MockRunner::new(),
            &lock_root,
            qaren::scenario::Platform::Ios,
            "selected-device",
            &record.run_id,
            None,
        )
        .unwrap();
        let lock_dir = lease.lock_dir.clone();
        record.resources.lease = Some(lease);
        return lock_dir;
    }
    claim_build_lock(record, repo, "native-build-ios")
}

fn claim_build_lock(record: &mut RunRecord, repo: &std::path::Path, name: &str) -> std::path::PathBuf {
    let lock_root = repo.join("locks");
    let holder = qaren::buildplan::LockHolder {
        holder: format!("qaren-{}", record.run_id),
        run_id: record.run_id.clone(),
        identity: None,
        at: "2026-08-12T16:00:00Z".into(),
        home: None,
        qaren_home: None,
        group: None,
    };
    assert!(matches!(
        qaren::buildplan::claim_lock(
            &mut MockRunner::new(),
            &lock_root,
            name,
            &holder,
            qaren::buildplan::LockPolicy::Strict,
        ),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    let lock_dir = qaren::buildplan::lock_dir(&lock_root, name);
    record.resources.build_lock = Some(qaren::runrecord::BuildLockResource {
        lock_dir: lock_dir.clone(),
        holder: holder.holder,
    });
    lock_dir
}

// Until its core starts, a check on an emulator holds only its lease; before and after its build slot, a prepare holds
// only its build lock. A Metro may already run then.
#[test]
fn a_live_run_that_holds_only_one_lock_keeps_it_and_its_metro() {
    for leg in ["device_lease", "build_lock"] {
        let mut run = real_run();
        let lock = hold_only(&mut run.record, &run.repo, leg);
        run.record.save(&run.repo.join("runs")).unwrap();
        let before = run.saved();

        let receipt = run.cleanup_in_zone(None);
        assert_eq!(receipt["result"], "refused", "{receipt}");
        assert_eq!(receipt["cleanup"][leg], OWNER_REFUSAL, "{receipt}");
        assert_eq!(receipt["failure"]["code"], "OWNERSHIP_UNPROVEN");
        assert!(lock.exists());
        assert!(process_exists(run.metro_pid));
        assert_eq!(run.saved(), before);

        run.end_owner();
        let receipt = run.cleanup_in_zone(None);
        assert_eq!(receipt["result"], "cleaned", "{receipt}");
        assert_eq!(receipt["cleanup"][leg], "removed", "{receipt}");
        assert_eq!(receipt["cleanup"]["metro"], "removed", "{receipt}");
        assert!(!lock.exists());
        assert!(!process_exists(run.metro_pid));
    }
}

// A prepare on a warm start takes no build lock, so its phone claim, its farm lease or the simulator it created can be
// all it holds, and a prepare that just started holds nothing.
#[test]
fn a_live_prepare_keeps_whatever_it_holds_and_cleanup_says_to_wait_for_it_or_end_it() {
    for (leg, owner) in ["usb_device_claim", "farm_lease", "simulator", "metro", "run"]
        .into_iter()
        .flat_map(|leg| ["alive", "unreadable"].map(|owner| (leg, owner)))
    {
        let repo = common::temp_repo();
        let scenario = match leg {
            "usb_device_claim" | "farm_lease" => common::android_scenario_yaml(8792),
            _ => common::ios_scenario_yaml(8791),
        };
        let mut record = common::base_record(&repo, &scenario, "core-run", Phase::Created);
        match leg {
            "usb_device_claim" => {
                let lock = claim_build_lock(&mut record, &repo, "usb-R5CT123ABC");
                let claimed = record.resources.build_lock.take().unwrap();
                record.resources.usb_device = Some(qaren::runrecord::UsbDeviceResource {
                    serial: "R5CT123ABC".into(),
                    lock_dir: lock,
                    holder: claimed.holder,
                });
            }
            "farm_lease" => {
                record.resources.farm = Some(FarmResource {
                    ssh_host: "farm-host".into(),
                    farm_path: "bin/android-farm".into(),
                    slot: 1,
                    holder: "qaren-core-run".into(),
                    avd: "farm-1".into(),
                    remote_serial: "emulator-5554".into(),
                    adb_port: 5555,
                })
            }
            "simulator" => {
                record.resources.ios_simulator = Some(IosSimResource {
                    udid: "AAAA-1111".into(),
                    name: "qaren-core-run".into(),
                    owned_by_run: true,
                    boot_authorized: true,
                    ..Default::default()
                })
            }
            "metro" => record.resources.metro = ios_ready_record(&repo).resources.metro,
            _ => {}
        }
        record.save(&repo).unwrap();
        let before = std::fs::read(RunRecord::path(&repo, "core-run")).unwrap();
        // Nothing but the question about the owner is scripted, so a command that frees something fails the test.
        let mut mock = MockRunner::new();
        if owner == "alive" {
            mock.expect_run(
                "ps -p 999 -o lstart=",
                CmdOutput::success("Wed Aug 12 15:00:00 2026"),
            );
            mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));
        } else {
            mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
        }

        let receipt = cleanup(&mut mock, &repo, "core-run");

        let case = format!("{leg}, owner {owner}: {:?}", receipt.cleanup);
        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let only = std::collections::BTreeMap::from([(leg.to_string(), OWNER_REFUSAL.to_string())]);
        assert_eq!(receipt.cleanup, only, "{case}");
        assert_eq!(std::fs::read(RunRecord::path(&repo, "core-run")).unwrap(), before, "{case}");
        if let Some(claim) = &record.resources.usb_device {
            assert!(claim.lock_dir.exists(), "{case}");
        }
        let next = if owner == "alive" {
            waits_for_owner("core-run", 999)
        } else {
            "qaren could not tell whether process 999 is still run core-run, so it left the run alone: look with `ps -p 999 -o pid=,lstart=,command=`; if it shows the run's qaren, started Wed Aug 12 15:00:00 2026, wait until it ends or end it; then run qaren cleanup core-run --json again".to_string()
        };
        assert_eq!(receipt.next_action, next, "{case}");
        assert_eq!(receipt.failure.unwrap().next_action, next, "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
    }
}

// A run can save its next resource after cleanup read its record. The question about its qaren comes after that read, so
// the newer record is put in place there.
#[test]
fn a_lock_saved_while_cleanup_asks_about_the_owner_stays_in_the_record_or_is_freed() {
    for alive in [true, false] {
        let repo = common::temp_repo();
        let mut record = common::base_record(
            &repo,
            &common::android_scenario_yaml(8792),
            "core-run",
            Phase::Created,
        );
        record.save(&repo).unwrap();
        let path = RunRecord::path(&repo, "core-run");
        let lock = claim_build_lock(&mut record, &repo, "native-build-android");
        let newer = serde_json::to_vec_pretty(&record).unwrap();
        let mut runner = common::IosBuildRunner::default();
        if alive {
            runner.inner.expect_run(
                "ps -p 999 -o lstart=",
                CmdOutput::success("Wed Aug 12 15:00:00 2026"),
            );
            runner.inner.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));
        } else {
            owner_gone(&mut runner.inner);
        }
        let (run, runs) = (record, repo.to_path_buf());
        runner.observe = Some(Box::new(move |spec| {
            if spec.rendered().contains("ps -p 999 -o lstart=") {
                run.save(&runs).unwrap();
            }
        }));

        let receipt = cleanup(&mut runner, &repo, "core-run");

        let case = format!("alive {alive}: {:?}", receipt.cleanup);
        if alive {
            assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
            assert_eq!(std::fs::read(&path).unwrap(), newer, "{case}");
            assert!(lock.exists(), "{case}");
        } else {
            assert_eq!(receipt.result, ReceiptResult::Cleaned, "{case}");
            assert_eq!(receipt.cleanup["build_lock"], "removed", "{case}");
            assert!(!lock.exists(), "{case}");
        }
        assert_eq!(runner.inner.remaining(), 0, "{case}");
    }
}

#[test]
fn a_lock_held_alone_is_freed_only_when_the_owner_is_proven_gone() {
    for leg in ["device_lease", "build_lock"] {
        for (owner, freed) in [
            ("unreadable", false),
            ("unrecorded", false),
            ("replaced", true),
            ("ended", true),
        ] {
            let repo = common::temp_repo();
            let mut record = common::base_record(
                &repo,
                &common::ios_scenario_yaml(8791),
                "core-run",
                Phase::Building,
            );
            let lock = hold_only(&mut record, &repo, leg);
            let mut mock = MockRunner::new();
            let start = match owner {
                "unrecorded" => {
                    record.prepare = None;
                    None
                }
                "unreadable" => Some(CmdOutput::failed(1, "ps denied")),
                "replaced" => Some(CmdOutput::success("Thu Aug 13 09:00:07 2026")),
                _ => Some(CmdOutput::success("")),
            };
            if let Some(start) = start {
                mock.expect_run("ps -p 999 -o lstart=", start);
            }
            record.save(&repo).unwrap();

            let receipt = cleanup(&mut mock, &repo, "core-run");

            let case = format!("{leg}, owner {owner}: {:?}", receipt.cleanup);
            let expected = if freed { "removed" } else { OWNER_REFUSAL };
            assert_eq!(receipt.cleanup[leg], expected, "{case}");
            assert_eq!(receipt.result == ReceiptResult::Cleaned, freed, "{case}");
            assert_eq!(lock.exists(), !freed, "{case}");
            let stored = RunRecord::load(&repo, "core-run").unwrap().resources;
            assert_eq!(
                stored.lease.is_some(),
                leg == "device_lease" && !freed,
                "{case}"
            );
            assert_eq!(mock.remaining(), 0, "{case}");
        }
    }
}

// The two ends of the world's clocks (POSIX signs are reversed): at least one differs from the zone of this test.
const FAR_ZONES: [&str; 2] = ["EAST-14", "WEST12"];

// Cleanup under another time zone took a live run for a dead one.
#[test]
fn cleanup_in_another_time_zone_knows_the_processes_of_a_run() {
    let mut run = real_run();
    let before = run.saved();
    for zone in FAR_ZONES {
        let receipt = run.cleanup_in_zone(Some(zone));
        run.assert_kept(&receipt, &before);
    }
    run.end_owner();
    let receipt = run.cleanup_in_zone(Some(FAR_ZONES[0]));
    assert_eq!(receipt["cleanup"]["core"], "removed", "{receipt}");
    assert_eq!(receipt["cleanup"]["metro"], "removed", "{receipt}");
    assert!(!process_exists(run.core_pid));
    assert!(!process_exists(run.metro_pid));
}

// Another program can get the number of an older run's dead process and have started whole hours apart from it, which
// is also how the run's own process looks from another time zone.
#[test]
fn an_older_runs_unclear_processes_get_no_signal_and_cleanup_says_what_frees_its_locks() {
    let mut run = real_run();
    let lock_root = run.repo.join("locks");
    let holder = qaren::buildplan::LockHolder {
        holder: "qaren-core-run".into(),
        run_id: "core-run".into(),
        identity: None,
        at: "2026-08-12T16:00:00Z".into(),
        home: None,
        qaren_home: None,
        group: None,
    };
    let slot = lock_root.join("native-build-slot");
    assert!(matches!(
        qaren::buildplan::claim_lock(
            &mut RealRunner::new(),
            &lock_root,
            "native-build-slot",
            &holder,
            qaren::buildplan::LockPolicy::Strict,
        ),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    run.record.resources.build_slot = Some(qaren::runrecord::BuildSlotResource {
        lock: qaren::runrecord::BuildLockResource {
            lock_dir: slot.clone(),
            holder: holder.holder.clone(),
        },
        work: qaren::runrecord::BuildSlotWork::Finite,
    });
    // No one lives at UTC-12, so this differs from the time of this test in every zone.
    run.record_as_older(Some("WEST12"));

    let receipt = run.cleanup_in_zone(None);
    assert_eq!(receipt["result"], "refused", "{receipt}");
    assert!(slot.exists());
    let mut pids = [run.processes.owner.id() as i32, run.core_pid, run.metro_pid];
    pids.sort_unstable();
    let listed = pids.map(|pid| pid.to_string()).join(",");
    let next = receipt["next_action"].as_str().unwrap();
    assert!(next.contains(&format!("`ps -p {listed} -o pid=,lstart=,command=`")), "{next}");
    assert!(next.contains("`qaren cleanup core-run` in the time zone and system language the run started in"), "{next}");
    assert!(next.contains("once that program has ended"), "{next}");
    assert_eq!(receipt["failure"]["next_action"], receipt["next_action"]);

    // The number of the run's qaren is free again: its lock goes, and what has the other two numbers stays untouched.
    run.end_owner();
    let receipt = run.cleanup_in_zone(None);
    assert_eq!(receipt["cleanup"]["build_slot"], "removed", "{receipt}");
    assert!(!slot.exists());
    assert!(process_exists(run.core_pid));
    assert!(process_exists(run.metro_pid));
}

fn spawn_test_group(processes: &mut TestProcesses) -> qaren::runrecord::PidIdentity {
    let spawned = std::process::Command::new("sh")
        .args([
            "-c",
            "perl -e 'setpgrp(0,0); exec q(sleep), 120' </dev/null >/dev/null 2>&1 & echo $!",
        ])
        .output()
        .unwrap();
    let pid: i32 = String::from_utf8(spawned.stdout)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let identity = qaren::runrecord::capture_pid_identity(&mut RealRunner::new(), pid).unwrap();
    processes.groups.push(identity.clone());
    let leads_group = || {
        std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "pgid="])
            .output()
            .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).trim() == pid.to_string())
    };
    for _ in 0..100 {
        if leads_group() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(leads_group());
    identity
}

fn ios_ready_record(repo: &std::path::Path) -> RunRecord {
    let mut record = common::base_record(
        repo,
        &common::ios_scenario_yaml(8791),
        "iosrun1",
        Phase::Ready,
    );
    record.resources.ios_simulator = Some(IosSimResource {
        udid: "AAAA-1111".to_string(),
        name: "qaren-iosrun1".to_string(),
        device_type: "dt".to_string(),
        runtime: "rt".to_string(),
        ..Default::default()
    });
    record.resources.metro = Some(MetroResource {
        port: 8791,
        endpoint: "http://127.0.0.1:8791".to_string(),
        spawned: Spawned {
            pid: 5000,
            pgid: 5000,
        },
        identity: Some(common::identity(5000, LSTART)),
        log: repo.join("build.log"),
    });
    record
}

fn free_port() -> CmdOutput {
    CmdOutput {
        exit_code: Some(1),
        ..Default::default()
    }
}

fn sim_list_json(name: &str, state: &str) -> String {
    format!(r#"{{"devices":{{"rt":[{{"udid":"AAAA-1111","name":"{name}","state":"{state}"}}]}}}}"#)
}

#[test]
fn ios_happy_cleanup_then_idempotent_rerun() {
    let repo = common::temp_repo();
    ios_ready_record(&repo).save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    // metro group: leader alive+matching, port owned by a child of the group
    // -> TERM, KILL, leader gone, port free
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("5000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run(
        "lsof",
        CmdOutput {
            exit_code: Some(1),
            ..Default::default()
        },
    );
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    // simulator: present with matching name, booted -> shutdown + delete
    mock.expect_run(
        "simctl list",
        CmdOutput::success(&sim_list_json("qaren-iosrun1", "Booted")),
    );
    mock.expect_run("simctl shutdown AAAA-1111", CmdOutput::success(""));
    mock.expect_run("simctl delete AAAA-1111", CmdOutput::success(""));

    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert_eq!(receipt.cleanup.get("metro").unwrap(), "removed");
    assert_eq!(
        receipt.cleanup.get("simulator").unwrap(),
        "removed (reclaimed bytes unknown)"
    );
    assert_eq!(mock.remaining(), 0);

    let reloaded = RunRecord::load(&repo, "iosrun1").unwrap();
    assert_eq!(reloaded.phase, Phase::Cleaned);

    // Second run: everything already gone -> cleaned again, no kill attempted.
    let mut mock2 = MockRunner::new();
    owner_gone(&mut mock2);
    mock2.expect_run("ps", CmdOutput::failed(1, ""));
    mock2.expect_run(
        "lsof",
        CmdOutput {
            exit_code: Some(1),
            ..Default::default()
        },
    );
    mock2.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock2.expect_run(
        "simctl list",
        CmdOutput::success(r#"{"devices":{"rt":[]}}"#),
    );
    let receipt2 = cleanup(&mut mock2, &repo, "iosrun1");
    assert_eq!(receipt2.result, ReceiptResult::Cleaned);
    assert_eq!(receipt2.cleanup.get("metro").unwrap(), "absent");
    assert_eq!(receipt2.cleanup.get("simulator").unwrap(), "absent");
    assert!(
        !mock2.calls.iter().any(|c| c.program.contains("kill")),
        "idempotent rerun must not kill"
    );
}

#[test]
fn refuses_foreign_named_simulator() {
    let repo = common::temp_repo();
    let mut record = ios_ready_record(&repo);
    record.resources.metro = None;
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run(
        "simctl list",
        CmdOutput::success(&sim_list_json("Someone-Elses-Sim", "Booted")),
    );
    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(receipt
        .cleanup
        .get("simulator")
        .unwrap()
        .starts_with("refused"));
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::OwnershipUnproven
    );
    assert_eq!(
        mock.calls.len(),
        2,
        "after the owner question, the list probe must be the only command against a foreign sim"
    );
    let reloaded = RunRecord::load(&repo, "iosrun1").unwrap();
    assert_ne!(reloaded.phase, Phase::Cleaned);
}

#[test]
fn port_group_equality_cannot_override_unproven_leader_identity() {
    for birth in [Some("Thu Aug 13 09:00:00 2026"), Some(""), None] {
        let repo = common::temp_repo();
        let mut record = ios_ready_record(&repo);
        record.resources.ios_simulator = None;
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        mock.expect_run(
            "ps",
            match birth {
                Some(value) => CmdOutput::success(value),
                None => CmdOutput::failed(1, "denied"),
            },
        );
        mock.expect_run("lsof", CmdOutput::success("6001\n"));
        mock.expect_run("ps", CmdOutput::success("5000\n"));
        let receipt = cleanup(&mut mock, &repo, "iosrun1");
        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert!(receipt.cleanup["metro"].starts_with("unresolved"));
        assert!(RunRecord::load(&repo, "iosrun1")
            .unwrap()
            .resources
            .metro
            .is_some());
        assert!(!mock.calls.iter().any(|c| c.label == "kill-group"));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn refuses_corrupt_pgid() {
    let repo = common::temp_repo();
    let mut record = ios_ready_record(&repo);
    record.resources.ios_simulator = None;
    if let Some(metro) = &mut record.resources.metro {
        metro.spawned.pgid = 1;
    }
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(receipt.cleanup.get("metro").unwrap().contains("pgid"));
    assert_eq!(mock.calls.len(), 1);
}

#[test]
fn android_cleanup_stops_only_own_lease() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun1",
        Phase::Ready,
    );
    record.resources.farm = Some(FarmResource {
        ssh_host: "nuc".to_string(),
        farm_path: "bin/android-farm".to_string(),
        slot: 1,
        holder: "qaren-androidrun1".to_string(),
        avd: "Pixel_10a".to_string(),
        remote_serial: "emulator-5554".to_string(),
        adb_port: 5555,
    });
    record.resources.tunnel = Some(TunnelResource {
        spawned: Spawned {
            pid: 7000,
            pgid: 7000,
        },
        identity: Some(common::identity(7000, LSTART)),
        local_port: 5555,
        log: repo.join("tunnel.log"),
    });
    record.resources.adb_local_serial = Some("127.0.0.1:5555".to_string());
    record.resources.adb_path = Some(repo.join("adb"));
    let run_dir = RunRecord::run_dir(&repo, "androidrun1");
    std::fs::create_dir_all(&run_dir).unwrap();
    let vendor_key = run_dir.join("nuc-adbkey");
    std::fs::write(&vendor_key, "FAKEKEY").unwrap();
    record.resources.adb_server = Some(AdbServerResource {
        spawned: Spawned {
            pid: 7100,
            pgid: 7100,
        },
        identity: Some(common::identity(7100, LSTART)),
        server_port: 15037,
        log: repo.join("adb-server.log"),
    });
    record.resources.adb_vendor_key = Some(vendor_key.clone());
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    // adb connection: server identity alive -> disconnect through it
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run(
        "disconnect 127.0.0.1:5555",
        CmdOutput::success("disconnected 127.0.0.1:5555\n"),
    );
    // adb server group: alive matching, port owned by the group -> TERM/KILL
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run("lsof", CmdOutput::success("7100\n"));
    mock.expect_run("ps", CmdOutput::success("7100\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run(
        "lsof",
        CmdOutput {
            exit_code: Some(1),
            ..Default::default()
        },
    );
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    // tunnel: alive matching, port owned by the group -> TERM/KILL -> dead, port free
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run("lsof", CmdOutput::success("7000\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run(
        "lsof",
        CmdOutput {
            exit_code: Some(1),
            ..Default::default()
        },
    );
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    // farm: lease is ours -> stop
    mock.expect_run("~/bin/android-farm status", CmdOutput::success(
        "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=qaren-androidrun1 claimed_at=x state=device\nslot=2 avd=Pixel_10_Pro serial=emulator-5556 adb_port=5557 lease=free state=down\n",
    ));
    mock.expect_run(
        "~/bin/android-farm stop 1",
        CmdOutput::success("stopped slot=1 serial=emulator-5554\n"),
    );

    let receipt = cleanup(&mut mock, &repo, "androidrun1");
    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "cleanup: {:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup.get("farm_lease").unwrap(), "removed");
    assert_eq!(receipt.cleanup.get("adb_server").unwrap(), "removed");
    assert_eq!(receipt.cleanup.get("adb_vendor_key").unwrap(), "removed");
    assert!(
        !vendor_key.exists(),
        "the fetched vendor key must be deleted"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn tunnel_cleanup_retains_group_when_identity_missing_despite_port_match() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun4",
        Phase::Failed,
    );
    record.resources.tunnel = Some(TunnelResource {
        spawned: Spawned {
            pid: 7000,
            pgid: 7000,
        },
        identity: None,
        local_port: 5555,
        log: repo.join("tunnel.log"),
    });
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("lsof", CmdOutput::success("7050\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n"));
    let receipt = cleanup(&mut mock, &repo, "androidrun4");
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(receipt.cleanup["tunnel"].starts_with("unresolved"));
    assert!(RunRecord::load(&repo, "androidrun4")
        .unwrap()
        .resources
        .tunnel
        .is_some());
    assert!(!mock.calls.iter().any(|c| c.label == "kill-group"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn tunnel_cleanup_leaves_foreign_listener_on_local_port() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun5",
        Phase::Failed,
    );
    record.resources.tunnel = Some(TunnelResource {
        spawned: Spawned {
            pid: 7000,
            pgid: 7000,
        },
        identity: None,
        local_port: 5555,
        log: repo.join("tunnel.log"),
    });
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("lsof", CmdOutput::success("8123\n"));
    mock.expect_run("ps", CmdOutput::success("9999\n")); // foreign pgid
    let receipt = cleanup(&mut mock, &repo, "androidrun5");
    // Without a recorded identity, a foreign listener proves nothing about the
    // spawned group; the honest answer is unresolved, never absent.
    assert!(receipt
        .cleanup
        .get("tunnel")
        .unwrap()
        .starts_with("unresolved"));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(
        !mock.calls.iter().any(|c| c.program.contains("kill")),
        "a foreign listener on the tunnel port must never be killed"
    );
    assert_eq!(
        mock.remaining(),
        0,
        "the port ownership probe must run before judging the group"
    );
}

#[test]
fn identity_missing_with_free_port_is_unresolved_not_absent() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun6",
        Phase::Failed,
    );
    record.resources.tunnel = Some(TunnelResource {
        spawned: Spawned {
            pid: 7000,
            pgid: 7000,
        },
        identity: None,
        local_port: 5555,
        log: repo.join("tunnel.log"),
    });
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    // A free port does not prove a just-spawned, not-yet-bound group is gone.
    mock.expect_run(
        "lsof",
        CmdOutput {
            exit_code: Some(1),
            ..Default::default()
        },
    );
    let receipt = cleanup(&mut mock, &repo, "androidrun6");
    assert!(receipt
        .cleanup
        .get("tunnel")
        .unwrap()
        .starts_with("unresolved"));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(!mock.calls.iter().any(|c| c.program.contains("kill")));
}

#[test]
fn cleanup_retains_farm_lease_when_tunnel_unproven() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun7",
        Phase::Failed,
    );
    record.resources.tunnel = Some(TunnelResource {
        spawned: Spawned {
            pid: 7000,
            pgid: 7000,
        },
        identity: None,
        local_port: 5555,
        log: repo.join("tunnel.log"),
    });
    record.resources.farm = Some(FarmResource {
        ssh_host: "nuc".to_string(),
        farm_path: "bin/android-farm".to_string(),
        slot: 1,
        holder: "qaren-androidrun7".to_string(),
        avd: "Pixel_10a".to_string(),
        remote_serial: "emulator-5554".to_string(),
        adb_port: 5555,
    });
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    // Tunnel port probe is inconclusive -> tunnel unresolved -> the lease must
    // be retained: releasing it would let the next lease share a port with a
    // possibly-live foreign forward.
    mock.expect_run("lsof", CmdOutput::failed(2, "lsof: internal error"));
    // The port-keyed lease gate re-probes and is equally inconclusive.
    mock.expect_run("lsof", CmdOutput::failed(2, "lsof: internal error"));
    let receipt = cleanup(&mut mock, &repo, "androidrun7");
    assert!(receipt
        .cleanup
        .get("tunnel")
        .unwrap()
        .starts_with("unresolved"));
    assert!(
        receipt
            .cleanup
            .get("farm_lease")
            .unwrap()
            .starts_with("refused"),
        "farm lease must be retained while the tunnel is unproven: {:?}",
        receipt.cleanup
    );
    assert!(
        !mock.calls.iter().any(|c| c.program == "ssh"),
        "no farm command may run while the tunnel is unproven"
    );
    let reloaded = RunRecord::load(&repo, "androidrun7").unwrap();
    assert_ne!(reloaded.phase, Phase::Cleaned);
}

fn tunnel_and_farm_record(repo: &std::path::Path, run_id: &str) -> RunRecord {
    let mut record = common::base_record(
        repo,
        &common::android_scenario_yaml(8792),
        run_id,
        Phase::Failed,
    );
    record.resources.tunnel = Some(TunnelResource {
        spawned: Spawned {
            pid: 7000,
            pgid: 7000,
        },
        identity: None,
        local_port: 5555,
        log: repo.join("tunnel.log"),
    });
    record.resources.farm = Some(FarmResource {
        ssh_host: "nuc".to_string(),
        farm_path: "bin/android-farm".to_string(),
        slot: 1,
        holder: format!("qaren-{run_id}"),
        avd: "Pixel_10a".to_string(),
        remote_serial: "emulator-5554".to_string(),
        adb_port: 5555,
    });
    record
}

fn farm_status_leased_by(run_id: &str) -> CmdOutput {
    CmdOutput::success(&format!(
        "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=qaren-{run_id} claimed_at=x state=device\n"
    ))
}

#[test]
fn farm_lease_is_released_when_unresolved_tunnel_port_is_proven_free() {
    let repo = common::temp_repo();
    tunnel_and_farm_record(&repo, "androidrun20")
        .save(&repo)
        .unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    // No identity and a free port: the group stays unresolved (never guessed
    // absent), but the forwarded port is positively free.
    mock.expect_run("lsof", free_port());
    mock.expect_run("lsof", free_port()); // port-keyed lease gate
    mock.expect_run(
        "~/bin/android-farm status",
        farm_status_leased_by("androidrun20"),
    );
    mock.expect_run(
        "~/bin/android-farm stop 1",
        CmdOutput::success("stopped slot=1 serial=emulator-5554\n"),
    );

    let receipt = cleanup(&mut mock, &repo, "androidrun20");
    assert!(receipt
        .cleanup
        .get("tunnel")
        .unwrap()
        .starts_with("unresolved"));
    assert_eq!(
        receipt.cleanup.get("farm_lease").unwrap(),
        "removed",
        "a provably free forwarded port cannot expose the next lease: {:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CleanupIncomplete
    );
    assert_eq!(mock.remaining(), 0);
    let reloaded = RunRecord::load(&repo, "androidrun20").unwrap();
    assert_ne!(reloaded.phase, Phase::Cleaned);
}

#[test]
fn farm_lease_is_released_after_the_recorded_group_owning_the_port_is_killed() {
    let repo = common::temp_repo();
    let mut record = tunnel_and_farm_record(&repo, "androidrun21");
    record.resources.tunnel.as_mut().unwrap().identity = Some(common::identity(7000, LSTART));
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("7050\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n")); // listener is in our group
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run(
        "~/bin/android-farm status",
        farm_status_leased_by("androidrun21"),
    );
    mock.expect_run(
        "~/bin/android-farm stop 1",
        CmdOutput::success("stopped slot=1 serial=emulator-5554\n"),
    );

    let receipt = cleanup(&mut mock, &repo, "androidrun21");
    assert_eq!(receipt.cleanup.get("tunnel").unwrap(), "removed");
    assert_eq!(receipt.cleanup.get("farm_lease").unwrap(), "removed");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert_eq!(
        mock.calls.iter().filter(|c| c.program == "lsof").count(),
        2,
        "a clean tunnel outcome already proves the port; no extra probe"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn farm_lease_is_retained_when_the_tunnel_port_has_a_foreign_owner() {
    let repo = common::temp_repo();
    tunnel_and_farm_record(&repo, "androidrun22")
        .save(&repo)
        .unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("lsof", CmdOutput::success("8123\n"));
    mock.expect_run("ps", CmdOutput::success("9999\n")); // foreign pgid
    mock.expect_run("lsof", CmdOutput::success("8123\n")); // lease gate: still occupied

    let receipt = cleanup(&mut mock, &repo, "androidrun22");
    assert!(receipt
        .cleanup
        .get("tunnel")
        .unwrap()
        .starts_with("unresolved"));
    assert!(
        receipt
            .cleanup
            .get("farm_lease")
            .unwrap()
            .starts_with("refused"),
        "an occupied forwarded port must keep the slot held: {:?}",
        receipt.cleanup
    );
    assert!(
        !mock.calls.iter().any(|c| c.program == "ssh"),
        "no farm command may run while the forwarded port is occupied"
    );
    assert!(!mock.calls.iter().any(|c| c.program.contains("kill")));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn post_kill_indeterminate_port_probe_is_unresolved() {
    let repo = common::temp_repo();
    let mut record = ios_ready_record(&repo);
    record.resources.ios_simulator = None;
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("5000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, "")); // leader gone
    mock.expect_run(
        "lsof",
        CmdOutput {
            timed_out: true,
            ..Default::default()
        },
    ); // post-kill port probe times out: survival cannot be excluded
    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    assert!(receipt
        .cleanup
        .get("metro")
        .unwrap()
        .starts_with("unresolved"));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let reloaded = RunRecord::load(&repo, "iosrun1").unwrap();
    assert_ne!(reloaded.phase, Phase::Cleaned);
}

#[test]
fn cleanup_recovers_pending_simulator_by_run_scoped_name() {
    let repo = common::temp_repo();
    let mut record = ios_ready_record(&repo);
    record.resources.metro = None;
    // A crash between the pending-allocation save and the udid fill leaves an
    // empty udid; the run-scoped name is the recovery key.
    record.resources.ios_simulator.as_mut().unwrap().udid = String::new();
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run(
        "simctl list",
        CmdOutput::success(&sim_list_json("qaren-iosrun1", "Booted")),
    );
    mock.expect_run("simctl shutdown AAAA-1111", CmdOutput::success(""));
    mock.expect_run("simctl delete AAAA-1111", CmdOutput::success(""));
    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    assert_eq!(
        receipt.cleanup.get("simulator").unwrap(),
        "removed (reclaimed bytes unknown)"
    );
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
}

#[test]
fn cleanup_pending_simulator_absent_when_create_never_ran() {
    let repo = common::temp_repo();
    let mut record = ios_ready_record(&repo);
    record.resources.metro = None;
    record.resources.ios_simulator.as_mut().unwrap().udid = String::new();
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run(
        "simctl list",
        CmdOutput::success(r#"{"devices":{"rt":[{"udid":"BBBB-2222","name":"Someone-Elses-Sim","state":"Booted"}]}}"#),
    );
    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    assert_eq!(receipt.cleanup.get("simulator").unwrap(), "absent");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert_eq!(
        mock.calls.len(),
        2,
        "a foreign-named simulator must never be touched during name recovery"
    );
}

#[test]
fn cleanup_save_failure_downgrades_cleaned_to_failed() {
    use std::os::unix::fs::PermissionsExt;
    let repo = common::temp_repo();
    let mut record = ios_ready_record(&repo);
    record.resources.ios_simulator = None;
    record.save(&repo).unwrap();

    let run_dir = RunRecord::run_dir(&repo, "iosrun1");
    std::fs::set_permissions(&run_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
    // Environments that bypass mode bits (root, permissive ACLs) cannot
    // exercise this failure path; skip rather than flake.
    if std::fs::write(run_dir.join(".mode-probe"), b"x").is_ok() {
        let _ = std::fs::remove_file(run_dir.join(".mode-probe"));
        std::fs::set_permissions(&run_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        eprintln!("skipping: filesystem does not enforce directory modes here");
        return;
    }

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run(
        "lsof",
        CmdOutput {
            exit_code: Some(1),
            ..Default::default()
        },
    );
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    std::fs::set_permissions(&run_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "an unpersisted cleaned phase must not report cleaned"
    );
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunRecordUpdateFailed
    );
    assert!(receipt
        .failure
        .as_ref()
        .unwrap()
        .next_action
        .contains("cleanup"));
}

#[test]
fn android_cleanup_refuses_foreign_lease() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun2",
        Phase::Ready,
    );
    record.resources.farm = Some(FarmResource {
        ssh_host: "nuc".to_string(),
        farm_path: "bin/android-farm".to_string(),
        slot: 1,
        holder: "qaren-androidrun2".to_string(),
        avd: "Pixel_10a".to_string(),
        remote_serial: "emulator-5554".to_string(),
        adb_port: 5555,
    });
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ssh", CmdOutput::success(
        "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=someone-else state=device\n",
    ));
    let receipt = cleanup(&mut mock, &repo, "androidrun2");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(receipt
        .cleanup
        .get("farm_lease")
        .unwrap()
        .contains("someone-else"));
    assert_eq!(
        mock.calls.len(),
        2,
        "must not issue farm stop for a foreign lease"
    );
}

#[test]
fn android_cleanup_unreachable_farm_is_unresolved_not_cleaned() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun3",
        Phase::Ready,
    );
    record.resources.farm = Some(FarmResource {
        ssh_host: "nuc".to_string(),
        farm_path: "bin/android-farm".to_string(),
        slot: 1,
        holder: "qaren-androidrun3".to_string(),
        avd: "Pixel_10a".to_string(),
        remote_serial: "emulator-5554".to_string(),
        adb_port: 5555,
    });
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run(
        "ssh",
        CmdOutput::failed(255, "ssh: connect to host nuc: timed out"),
    );
    let receipt = cleanup(&mut mock, &repo, "androidrun3");
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CleanupIncomplete
    );
    let reloaded = RunRecord::load(&repo, "androidrun3").unwrap();
    assert_ne!(reloaded.phase, Phase::Cleaned);
}

#[test]
fn cleanup_without_record_is_refused() {
    let repo = common::temp_repo();
    let mut mock = MockRunner::new();
    let receipt = cleanup(&mut mock, &repo, "no-such-run");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunRecordUnavailable
    );
    assert!(mock.calls.is_empty(), "no probes may run without a record");
}

#[test]
fn cleanup_rejects_traversal_run_id() {
    let repo = common::temp_repo();
    let mut mock = MockRunner::new();
    let receipt = cleanup(&mut mock, &repo, "../escape");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunRecordInvalid
    );
}

#[test]
fn vendor_key_is_deleted_even_when_the_adb_server_never_spawned() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8792),
        "androidrun6",
        Phase::Failed,
    );
    let run_dir = RunRecord::run_dir(&repo, "androidrun6");
    std::fs::create_dir_all(&run_dir).unwrap();
    let vendor_key = run_dir.join("nuc-adbkey");
    std::fs::write(&vendor_key, "FAKEKEY").unwrap();
    record.resources.adb_vendor_key = Some(vendor_key.clone());
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    let receipt = cleanup(&mut mock, &repo, "androidrun6");
    assert_eq!(receipt.cleanup.get("adb_vendor_key").unwrap(), "removed");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert!(
        !vendor_key.exists(),
        "the fetched vendor key must not survive a run that died before the server spawned"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn cleanup_retains_the_device_lease_until_the_metro_group_is_proven_gone() {
    let repo = common::temp_repo();
    let lock_root = repo.join(".locks");
    let mut holder = MockRunner::new();
    let lease = qaren::lease::acquire(
        &mut holder,
        &lock_root,
        qaren::scenario::Platform::Ios,
        "AAAA-1111",
        "iosrun1",
        Some(common::identity(4242, LSTART)),
    )
    .unwrap();
    let lock_dir = lease.lock_dir.clone();
    let mut record = ios_ready_record(&repo);
    record.resources.device_borrowed = true;
    record.resources.lease = Some(lease);
    record.save(&repo).unwrap();

    // Metro group: alive, TERM, KILL, and the leader survives both -> unresolved.
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("5000\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));

    let receipt = cleanup(&mut mock, &repo, "iosrun1");
    assert_ne!(receipt.result, ReceiptResult::Cleaned);
    assert!(receipt.cleanup["metro"].starts_with("unresolved"));
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert!(
        receipt.cleanup["device_lease"].starts_with("unresolved: retained: metro"),
        "{}",
        receipt.cleanup["device_lease"]
    );
    assert!(
        lock_dir.exists(),
        "the lease survives an unresolved Metro leg"
    );
    assert_eq!(mock.remaining(), 0);

    // Metro leader dead and the port free -> the lease is released.
    let mut mock2 = MockRunner::new();
    owner_gone(&mut mock2);
    mock2.expect_run("ps", CmdOutput::failed(1, ""));
    mock2.expect_run(
        "lsof",
        CmdOutput {
            exit_code: Some(1),
            ..Default::default()
        },
    );
    mock2.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt2 = cleanup(&mut mock2, &repo, "iosrun1");
    assert_eq!(
        receipt2.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt2.failure
    );
    assert_eq!(receipt2.cleanup["metro"], "absent");
    assert_eq!(receipt2.cleanup["device_lease"], "removed");
    assert!(!lock_dir.exists());
    assert_eq!(mock2.remaining(), 0);
}

#[test]
fn a_dead_owners_runner_host_must_exit_naturally_before_the_lease_is_released() {
    const UDID: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    const HOSTS: [&str; 2] = [
        "dev.lykhoyda.rndevagent.fastrunner",
        "dev.lykhoyda.rndevagent.fastrunner.uitests.xctrunner",
    ];
    let repo = common::temp_repo();
    let mut record = core_record(&repo);
    record.resources.device_borrowed = true;
    record.resources.ios_simulator = Some(IosSimResource {
        udid: UDID.to_string(),
        name: "borrowed".to_string(),
        device_type: "dt".to_string(),
        runtime: "rt".to_string(),
        ..Default::default()
    });
    record.resources.runner_host = Some(qaren::runrecord::RunnerHostResource {
        udid: UDID.to_string(),
        bundle_ids: HOSTS.iter().map(|b| b.to_string()).collect(),
    });
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let inventory = format!(
        r#"{{"devices":{{"com.apple.CoreSimulator.SimRuntime.iOS-26-5":[{{"udid":"{UDID}","name":"borrowed","state":"Booted","isAvailable":true,"deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"}}]}}}}"#
    );
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("simctl list devices -j", CmdOutput::success(&inventory));
    mock.expect_run(
        "launchctl list",
        CmdOutput::success(&format!(
            "PID Status Label\n42 0 UIKitApplication:{}[abc]\n",
            HOSTS[0]
        )),
    );
    mock.expect_run("simctl list devices -j", CmdOutput::success(&inventory));
    mock.expect_run(
        "launchctl list",
        CmdOutput::success("PID Status Label\n1 0 com.apple.SpringBoard\n"),
    );

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup["runner_host"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert!(mock
        .calls
        .iter()
        .all(|spec| spec.label != "simctl-terminate"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_transient_runner_host_read_releases_the_lease_on_the_first_cleanup() {
    const UDID: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    let repo = common::temp_repo();
    let mut record = core_record(&repo);
    record.resources.device_borrowed = true;
    record.resources.ios_simulator = Some(IosSimResource {
        udid: UDID.into(),
        name: "borrowed".into(),
        device_type: "dt".into(),
        runtime: "rt".into(),
        ..Default::default()
    });
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let inventory = serde_json::json!({"devices":{
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0":[{
            "udid": UDID, "name":"borrowed", "state":"Booted", "isAvailable":true,
            "deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"
        }]
    }})
    .to_string();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("simctl list devices -j", CmdOutput::success(&inventory));
    mock.expect_run(
        "launchctl list",
        CmdOutput::failed(1, "temporarily unavailable"),
    );
    mock.expect_run("simctl list devices -j", CmdOutput::success(&inventory));
    mock.expect_run(
        "launchctl list",
        CmdOutput::success("PID Status Label\n1 0 com.apple.SpringBoard\n"),
    );
    let receipt = cleanup(&mut mock, &repo, "core-run");
    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup["runner_host"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert_eq!(mock.remaining(), 0);
}

fn driver_record(repo: &std::path::Path) -> RunRecord {
    let mut record = core_record(repo);
    record
        .resources
        .runner_drivers
        .push(qaren::runrecord::RunnerDriverResource {
            pgid: 7000,
            identity: common::identity(7000, LSTART),
        });
    record
}

#[test]
fn a_dead_owner_s_recorded_runner_driver_group_is_signaled_and_the_lease_released() {
    let repo = common::temp_repo();
    let record = driver_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n7000 7000 S\n"));
    mock.expect_run(
        "ps -A",
        CmdOutput::success("1 1 S\n7000 7000 S\n7001 7000 S\n"),
    );
    mock.expect_run("ps -p 7000", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 7000", CmdOutput::success("S"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -INT -- 7000", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("lstart=", CmdOutput::success(""));

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert_eq!(receipt.cleanup["core"], "absent");
    assert_eq!(receipt.cleanup["runner_driver"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert!(!lock.exists());
    let stored = RunRecord::load(&repo, "core-run").unwrap();
    assert!(stored.resources.runner_drivers.is_empty());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_runner_driver_whose_leader_is_not_the_recorded_process_is_never_signaled() {
    let repo = common::temp_repo();
    let record = driver_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n7000 7000 S\n"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n7000 7000 S\n"));
    mock.expect_run("ps -p 7000", CmdOutput::success("Thu Aug 13 09:00:00 2026"));
    mock.expect_run("ps -p 7000", CmdOutput::success("Thu Aug 13 09:00:00 2026"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n7000 7000 S\n"));

    let receipt = cleanup(&mut mock, &repo, "core-run");

    assert!(receipt.cleanup["runner_driver"].starts_with("unresolved"));
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved"));
    assert!(lock.exists());
    assert!(mock.calls.iter().all(|spec| spec.label != "kill-group"));
    let stored = RunRecord::load(&repo, "core-run").unwrap();
    assert_eq!(stored.resources.runner_drivers.len(), 1);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn an_unproven_owner_keeps_its_runner_driver_without_signaling() {
    let repo = common::temp_repo();
    let mut record = driver_record(&repo);
    record.resources.core = None;
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "denied"));
    let receipt = cleanup(&mut mock, &repo, "core-run");
    assert_eq!(receipt.cleanup["core"], OWNER_REFUSAL);
    assert!(mock.calls.iter().all(|spec| spec.label != "kill-group"));
    let stored = RunRecord::load(&repo, "core-run").unwrap();
    assert_eq!(stored.resources.runner_drivers.len(), 1);
}

const BORROWED: &str = "emulator-5554";
const ADB_CLIENT_41: &str = "Android Debug Bridge version 1.0.41\nVersion 36.0.0-13206524\n";
// Real `adb forward --list` bytes end with a blank line.
const RUNNER_FORWARD: &str =
    "emulator-5554 tcp:41234 tcp:22089\nemulator-5556 tcp:41299 tcp:22089\n\n";
// `dumpsys activity processes <runner>` on an API 37 emulator, runner instrumenting and stopped.
const RUNNER_PROCESSES: &str = include_str!("fixtures/android-runner-processes-running.txt");
const NO_RUNNER_PROCESS: &str = include_str!("fixtures/android-runner-processes-stopped.txt");

// A `qaren check` run on a borrowed emulator whose qaren process died mid-walk.
fn borrowed_record(repo: &std::path::Path) -> RunRecord {
    let mut record = common::base_record(
        repo,
        &format!(
            "schema: qaren/1\nname: check\nplatform: android\ncandidate:\n  project_root: test-app\n  app_id: com.rndevagent.testapp\n  revision: HEAD\n  dev_client_scheme: rndatest\nmetro:\n  port: 8791\nandroid_emulator:\n  serial: {BORROWED}\n  avd: Pixel_9_API_37\n"
        ),
        "borrowed-run",
        Phase::Walking,
    );
    record.resources.core = Some(qaren::runrecord::CoreResource {
        pgid: 9000,
        identity: Some(common::identity(9000, LSTART)),
    });
    record.resources.lease = Some(
        qaren::lease::acquire(
            &mut MockRunner::new(),
            &repo.join("locks"),
            qaren::scenario::Platform::Android,
            BORROWED,
            "borrowed-run",
            None,
        )
        .unwrap(),
    );
    record.resources.android_emulator = Some(qaren::runrecord::BorrowedEmulatorResource {
        serial: BORROWED.to_string(),
        avd: "Pixel_9_API_37".to_string(),
        server_port: 5037,
        api_level: 37,
        abi: "x86_64".to_string(),
    });
    record.resources.adb_path = Some(repo.join("sdk/platform-tools/adb"));
    record.resources.adb_local_serial = Some(BORROWED.to_string());
    record.resources.adb_reverse_port = Some(8791);
    record.resources.app_install = Some(qaren::runrecord::AppInstallResource {
        app_id: "com.rndevagent.testapp".to_string(),
        serial: BORROWED.to_string(),
        server_port: 5037,
        artifact: qaren::buildplan::CachedArtifact {
            path: repo.join("app-debug.apk"),
            sha256: "a".repeat(64),
            kind: qaren::buildplan::ArtifactKind::Apk,
        },
        via: "adb-install".to_string(),
        installed_at: "2026-08-12T16:00:00Z".to_string(),
        removal: None,
    });
    record
}

// The dead owner, its core group gone, then the borrowed server's version matching the recorded adb.
fn borrowed_mock() -> MockRunner {
    let mut mock = MockRunner::new();
    mock.adb_servers.push((5037, 41));
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock
}

fn adb_commands(mock: &MockRunner) -> Vec<String> {
    mock.calls
        .iter()
        .filter(|c| c.program.ends_with("/adb"))
        .map(|c| c.args.join(" "))
        .collect()
}

fn assert_no_owned_server_legs(receipt: &qaren::receipt::Receipt) {
    for leg in [
        "adb_server",
        "adb_connection",
        "app_install",
        "adb_vendor_key",
        "farm_lease",
    ] {
        assert!(
            !receipt.cleanup.contains_key(leg),
            "{leg}: {:?}",
            receipt.cleanup
        );
    }
}

#[test]
fn android_borrowed_cleanup_removes_reverse_and_releases_runner() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run(
        &format!("-s {BORROWED} reverse localabstract:qaren-reverse-guard-8791 tcp:8791"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        &format!("-s {BORROWED} reverse --remove tcp:8791"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        &format!("-s {BORROWED} reverse --remove localabstract:qaren-reverse-guard-8791"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        &format!("-s {BORROWED} reverse --list"),
        CmdOutput::success("host-19 tcp:8081 tcp:8081\n"),
    );
    mock.expect_run("forward --list", CmdOutput::success(RUNNER_FORWARD));
    mock.expect_run("activity processes", CmdOutput::success(RUNNER_PROCESSES));
    mock.expect_run(
        &format!("-s {BORROWED} forward --remove tcp:41234"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        "am force-stop dev.lykhoyda.qaren.androidrunner.test",
        CmdOutput::success(""),
    );
    mock.expect_run(
        "am force-stop dev.lykhoyda.qaren.androidrunner",
        CmdOutput::success(""),
    );
    mock.expect_run(
        "forward --list",
        CmdOutput::success("emulator-5556 tcp:41299 tcp:22089\n\n"),
    );
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup["adb_reverse"], "removed");
    assert_eq!(receipt.cleanup["android_runner"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_no_owned_server_legs(&receipt);
    assert!(!lock.exists());
    assert_eq!(mock.remaining(), 0);
    for call in mock
        .calls
        .iter()
        .filter(|c| c.program.ends_with("/adb") && c.label != "adb-version")
    {
        assert!(call.env.contains(&(
            "ADB_SERVER_SOCKET".to_string(),
            "tcp:127.0.0.1:5037".to_string()
        )));
        let rendered = call.rendered();
        assert!(
            !rendered.contains("uninstall")
                && !rendered.contains("kill-server")
                && !rendered.contains("emu kill")
        );
    }
    assert!(!adb_commands(&mock).iter().any(|c| c.contains("41299")));
    // A quiet device runs today's specs, budgets and order, and is never probed for liveness.
    assert_eq!(
        adb_budgets(&mock),
        [
            ("adb-version", 20),
            ("adb-reverse-guard", 30),
            ("adb-reverse-remove", 30),
            ("adb-reverse-guard-remove", 30),
            ("adb-reverse-list", 20),
            ("adb-forward-list", 20),
            ("adb-dumpsys-runner-processes", 20),
            ("adb-forward-remove", 20),
            ("adb-force-stop", 20),
            ("adb-force-stop", 20),
            ("adb-forward-list", 20),
            ("adb-dumpsys-runner-processes", 20),
        ]
    );
}

fn adb_budgets(mock: &MockRunner) -> Vec<(&str, u64)> {
    mock.calls
        .iter()
        .filter(|c| c.program.ends_with("/adb"))
        .map(|c| (c.label.as_str(), c.timeout_seconds))
        .collect()
}

fn timed_out_after(duration_ms: u64) -> CmdOutput {
    CmdOutput {
        timed_out: true,
        duration_ms,
        ..Default::default()
    }
}

fn answered_after(duration_ms: u64) -> CmdOutput {
    CmdOutput {
        duration_ms,
        ..CmdOutput::success("")
    }
}

// A slow device: the absence read times out once, the device still answers, the retry reads it.
#[test]
fn android_borrowed_cleanup_retries_a_slow_read_with_twice_the_budget() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", timed_out_after(20_051));
    mock.expect_run(&format!("-s {BORROWED} shell true"), answered_after(11_482));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup["android_runner"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        adb_budgets(&mock)[6..],
        [
            ("adb-dumpsys-runner-processes", 20),
            ("adb-shell-true", 40),
            ("adb-dumpsys-runner-processes", 40),
        ]
    );
}

#[test]
fn android_borrowed_cleanup_names_every_attempt_when_a_slow_device_outlasts_the_ladder() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", timed_out_after(20_051));
    mock.expect_run("shell true", answered_after(9_939));
    mock.expect_run("activity processes", timed_out_after(40_012));
    mock.expect_run("shell true", answered_after(11_482));
    mock.expect_run("activity processes", timed_out_after(60_009));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.cleanup["android_runner"],
        "unresolved: dumpsys activity processes: timed out after 3 attempts (20 s: 20051 ms; 40 s: 40012 ms; 60 s: 60009 ms); the device answered adb shell true in 9939 ms and 11482 ms between attempts, so it is slow, not gone; recommended budget for the next run: 60 s; slow-device allowance used: 121442 of 240000 ms"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(lock.exists());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CleanupIncomplete
    );
    assert_eq!(
        receipt.next_action,
        "re-run qaren cleanup borrowed-run --json"
    );
}

// A stalled device is refused after one attempt and one 40 s probe, however the probe fails.
#[test]
fn android_borrowed_cleanup_refuses_an_unresponsive_device_after_one_probe() {
    for (probe, expected) in [
        (
            timed_out_after(40_004),
            "adb shell true timed out after 40004 ms, so the device is unresponsive; slow-device allowance used: 40004 of 240000 ms",
        ),
        (
            CmdOutput {
                duration_ms: 300,
                ..CmdOutput::failed(1, "adb: device offline")
            },
            "adb shell true failed (exit=1 adb: device offline) after 300 ms, so the device is unresponsive; slow-device allowance used: 300 of 240000 ms",
        ),
    ] {
        let repo = common::temp_repo();
        let record = borrowed_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = borrowed_mock();
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        common::script_reverse_removed(&mut mock);
        mock.expect_run("forward --list", CmdOutput::success("\n"));
        mock.expect_run("activity processes", timed_out_after(20_050));
        mock.expect_run("shell true", probe);

        let receipt = cleanup(&mut mock, &repo, "borrowed-run");

        assert_eq!(
            receipt.cleanup["android_runner"],
            format!("unresolved: dumpsys activity processes: timed out after 1 attempt (20 s: 20050 ms); {expected}")
        );
        assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
        assert!(lock.exists());
        assert_eq!(mock.remaining(), 0);
    }
}

// A device that answered once and then stalled: the refusal keeps the earlier answer.
#[test]
fn android_borrowed_cleanup_keeps_earlier_answers_when_the_device_then_stalls() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", timed_out_after(20_051));
    mock.expect_run("shell true", answered_after(9_939));
    mock.expect_run("activity processes", timed_out_after(40_012));
    mock.expect_run("shell true", timed_out_after(40_004));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.cleanup["android_runner"],
        "unresolved: dumpsys activity processes: timed out after 2 attempts (20 s: 20051 ms; 40 s: 40012 ms); the device answered adb shell true in 9939 ms between attempts; adb shell true timed out after 40004 ms, so the device is unresponsive; slow-device allowance used: 89955 of 240000 ms"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
    assert_eq!(mock.remaining(), 0);
}

const DUMP_TIMEOUT: &str = include_str!("fixtures/android-dumpsys-dump-timeout.txt");

fn answered_with(stdout: &str, duration_ms: u64) -> CmdOutput {
    CmdOutput {
        duration_ms,
        ..CmdOutput::success(stdout)
    }
}

// Device acceptance at a 320-loop starve: the retry answered in budget with dumpsys's own timeout
// banner. The banner is a timeout, so the ladder retries again with the service given 60 s.
#[test]
fn android_borrowed_cleanup_retries_a_dumpsys_timeout_banner() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("dumpsys -t 20 activity processes", timed_out_after(20_016));
    mock.expect_run("shell true", answered_after(15_625));
    mock.expect_run(
        "dumpsys -t 40 activity processes",
        answered_with(DUMP_TIMEOUT, 27_781),
    );
    mock.expect_run("shell true", answered_after(14_969));
    mock.expect_run(
        "dumpsys -t 60 activity processes",
        answered_with(NO_RUNNER_PROCESS, 18_256),
    );

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup["android_runner"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert_eq!(mock.remaining(), 0);
}

// Device acceptance at a 384-loop starve: two timeouts, then a banner on the last attempt. The
// refusal names every attempt, the banner, both liveness answers and the next-run budget.
#[test]
fn android_borrowed_cleanup_names_a_banner_on_the_last_attempt() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", timed_out_after(20_051));
    mock.expect_run("shell true", answered_after(17_191));
    mock.expect_run("activity processes", timed_out_after(40_051));
    mock.expect_run("shell true", answered_after(14_969));
    mock.expect_run("activity processes", answered_with(DUMP_TIMEOUT, 27_226));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.cleanup["android_runner"],
        "unresolved: dumpsys activity processes: timed out after 3 attempts (20 s: 20051 ms; 40 s: 40051 ms; 60 s: 27226 ms, service dump timed out); the device answered adb shell true in 17191 ms and 14969 ms between attempts, so it is slow, not gone; recommended budget for the next run: 60 s; slow-device allowance used: 99437 of 240000 ms"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
    assert!(lock.exists());
    assert_eq!(mock.remaining(), 0);
}

// A retry that answers but cannot be read still names the attempts before it.
#[test]
fn android_borrowed_cleanup_keeps_the_ladder_when_a_retry_is_unreadable() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", timed_out_after(20_016));
    mock.expect_run("shell true", answered_after(15_625));
    mock.expect_run(
        "activity processes",
        answered_with("Can't find service: activity\n", 300),
    );

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.cleanup["android_runner"],
        "unresolved: dumpsys activity processes: unrecognised output on the last of 2 attempts (20 s: 20016 ms; 40 s: 300 ms); the device answered adb shell true in 15625 ms between attempts; slow-device allowance used: 15925 of 240000 ms"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
    assert_eq!(mock.remaining(), 0);
}

// Device acceptance at a 384-loop starve: force-stop retries spent most of the allowance and left
// the final proof read short of its retry. Force-stop now runs once, as before this change, even
// when it times out, so the whole allowance stays with the read-back, which here needs all three
// attempts to prove the runner gone.
#[test]
fn android_borrowed_cleanup_keeps_the_allowance_for_the_proof_read() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success(RUNNER_FORWARD));
    mock.expect_run("activity processes", timed_out_after(20_051));
    mock.expect_run("shell true", answered_after(11_845));
    mock.expect_run(
        "activity processes",
        answered_with(RUNNER_PROCESSES, 26_026),
    );
    mock.expect_run("forward --remove tcp:41234", CmdOutput::success(""));
    mock.expect_run(
        "am force-stop dev.lykhoyda.qaren.androidrunner.test",
        timed_out_after(20_051),
    );
    mock.expect_run(
        "am force-stop dev.lykhoyda.qaren.androidrunner",
        timed_out_after(20_051),
    );
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", timed_out_after(20_051));
    mock.expect_run("shell true", answered_after(12_000));
    mock.expect_run("activity processes", timed_out_after(40_051));
    mock.expect_run("shell true", answered_after(12_000));
    mock.expect_run(
        "activity processes",
        answered_with(NO_RUNNER_PROCESS, 30_000),
    );

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.cleanup["android_runner"], "removed",
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert_eq!(mock.remaining(), 0);
    let force_stops: Vec<u64> = mock
        .calls
        .iter()
        .filter(|c| c.label == "adb-force-stop")
        .map(|c| c.timeout_seconds)
        .collect();
    assert_eq!(force_stops, [20, 20]);
}

// A runner that survives its force-stops is named by the read-back alone, as before this change.
#[test]
fn android_borrowed_cleanup_runs_each_force_stop_once() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(RUNNER_PROCESSES));
    mock.expect_run("am force-stop", timed_out_after(20_051));
    mock.expect_run("am force-stop", CmdOutput::success(""));
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(RUNNER_PROCESSES));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.cleanup["android_runner"],
        "unresolved: the runner remains after force-stop (forward gone, instrumentation running)"
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
    assert_eq!(mock.remaining(), 0);
    assert!(mock.calls.iter().all(|c| c.label != "adb-shell-true"));
}

// A retried removal that answers "not found" took effect the first time: the mapping is absent.
#[test]
fn android_borrowed_cleanup_retried_reverse_removal_not_found_is_absent() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run(
        "reverse localabstract:qaren-reverse-guard-8791 tcp:8791",
        CmdOutput::success(""),
    );
    mock.expect_run("reverse --remove tcp:8791", timed_out_after(30_020));
    mock.expect_run("shell true", answered_after(8_700));
    mock.expect_run(
        "reverse --remove tcp:8791",
        CmdOutput::failed(1, "adb: error: listener 'tcp:8791' not found"),
    );
    mock.expect_run(
        "reverse --remove localabstract:qaren-reverse-guard-8791",
        CmdOutput::success(""),
    );
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(receipt.cleanup["adb_reverse"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        adb_budgets(&mock)[2..5],
        [
            ("adb-reverse-remove", 30),
            ("adb-shell-true", 40),
            ("adb-reverse-remove", 60),
        ]
    );
}

// Retries and probes share one 240 s allowance per cleanup; once it cannot cover the next
// probe and retry, a later step runs its first attempt only and says so.
#[test]
fn android_borrowed_cleanup_caps_slow_device_retries_across_the_invocation() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    // 240 s - (20 + 60) - (20 + 90) leaves 50 s, short of the 40 s probe plus a 40 s retry.
    mock.expect_run(
        "reverse localabstract:qaren-reverse-guard-8791 tcp:8791",
        CmdOutput::success(""),
    );
    mock.expect_run("reverse --remove tcp:8791", timed_out_after(30_000));
    mock.expect_run("shell true", answered_after(20_000));
    mock.expect_run("reverse --remove tcp:8791", timed_out_after(60_000));
    mock.expect_run("shell true", answered_after(20_000));
    mock.expect_run("reverse --remove tcp:8791", timed_out_after(90_000));
    mock.expect_run("forward --list", timed_out_after(20_000));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert!(
        receipt.cleanup["adb_reverse"].ends_with(
            "recommended budget for the next run: 90 s; slow-device allowance used: 190000 of 240000 ms"
        ),
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(
        receipt.cleanup["android_runner"],
        "unresolved: adb forward --list: timed out after 1 attempt (20 s: 20000 ms); no retry: this cleanup's 240 s for slow-device retries is spent; slow-device allowance used: 190000 of 240000 ms"
    );
    assert!(lock.exists());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        adb_budgets(&mock)[1..],
        [
            ("adb-reverse-guard", 30),
            ("adb-reverse-remove", 30),
            ("adb-shell-true", 40),
            ("adb-reverse-remove", 60),
            ("adb-shell-true", 40),
            ("adb-reverse-remove", 90),
            ("adb-forward-list", 20),
        ]
    );
}

// The two halves of an adb reverse mapping, as adb's server and the device's daemon hold them. The
// server forgets a mapping when it is asked to remove it, before the device hears of the removal,
// and ends itself when the device opens a host port that none of its remaining mappings name.
struct ReversingAdb {
    mock: MockRunner,
    server: std::collections::BTreeMap<String, String>,
    device: std::collections::BTreeMap<String, String>,
    ended: bool,
    device_answers_removals: bool,
    device_takes_mappings: bool,
}

impl ReversingAdb {
    fn with_metro_mapping(mock: MockRunner) -> Self {
        let mapping =
            std::collections::BTreeMap::from([("tcp:8791".to_string(), "tcp:8791".to_string())]);
        ReversingAdb {
            mock,
            server: mapping.clone(),
            device: mapping,
            ended: false,
            device_answers_removals: true,
            device_takes_mappings: true,
        }
    }

    // The app's dev client keeps dialing the stopped Metro.
    fn app_reconnects(&mut self) {
        if let Some(target) = self.device.get("tcp:8791") {
            self.ended |= !self.server.values().any(|known| known == target);
        }
    }

    fn reverse(&mut self, args: &[&str]) -> CmdOutput {
        if self.ended {
            return CmdOutput::failed(1, "* cannot start server on remote host");
        }
        match args {
            ["--list"] => CmdOutput::success(
                &self
                    .device
                    .iter()
                    .map(|(remote, local)| format!("host-19 {remote} {local}\n"))
                    .collect::<String>(),
            ),
            ["--remove", remote] => {
                self.server.remove(*remote);
                self.app_reconnects();
                if self.ended {
                    CmdOutput::failed(
                        1,
                        "adb: error: protocol fault (couldn't read status): Success",
                    )
                } else if !self.device_answers_removals {
                    timed_out_after(30_000)
                } else if self.device.remove(*remote).is_none() {
                    CmdOutput::failed(1, &format!("adb: error: listener '{remote}' not found"))
                } else {
                    CmdOutput::success("")
                }
            }
            [remote, local] => {
                self.server.insert(remote.to_string(), local.to_string());
                if !self.device_takes_mappings {
                    return CmdOutput::failed(1, "adb: error: cannot bind listener");
                }
                self.device.insert(remote.to_string(), local.to_string());
                CmdOutput::success("")
            }
            other => panic!("unexpected adb reverse {other:?}"),
        }
    }
}

impl Runner for ReversingAdb {
    fn execute(&mut self, spec: &qaren::exec::CmdSpec, interruptible: bool) -> CmdOutput {
        let args: Vec<&str> = spec.args.iter().map(String::as_str).collect();
        match args.as_slice() {
            ["-s", _, "reverse", rest @ ..] => self.reverse(rest),
            _ => self.mock.execute(spec, interruptible),
        }
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.mock.adb_server_version(port)
    }
    fn spawn_group_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<Spawned> {
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: std::time::Duration) {
        self.mock.sleep(duration)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.mock.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
}

fn script_borrowed_release_around_reverse(mock: &mut MockRunner) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));
}

// Bug: an app that redialed Metro while its mapping was being removed ended the adb server, and the
// finished run kept its device lease.
#[test]
fn an_app_redialing_metro_during_borrowed_cleanup_does_not_end_the_adb_server() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    script_borrowed_release_around_reverse(&mut mock);
    let mut adb = ReversingAdb::with_metro_mapping(mock);

    let receipt = cleanup(&mut adb, &repo, "borrowed-run");

    assert!(!adb.ended, "{:?}", receipt.cleanup);
    assert_eq!(receipt.cleanup["adb_reverse"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert!(!lock.exists());
    assert!(adb.device.is_empty(), "{:?}", adb.device);
    assert_eq!(adb.mock.remaining(), 0);
}

// The same bug on a server the run started itself.
#[test]
fn an_app_redialing_metro_does_not_end_the_runs_own_adb_server() {
    let repo = common::temp_repo();
    let mut record = common::base_record(
        &repo,
        &common::android_scenario_yaml(8791),
        "androidrun1",
        Phase::Failed,
    );
    record.resources.adb_path = Some(repo.join("adb"));
    record.resources.adb_local_serial = Some("127.0.0.1:5555".to_string());
    record.resources.adb_reverse_port = Some(8791);
    record.resources.adb_server = Some(AdbServerResource {
        spawned: Spawned {
            pid: 7100,
            pgid: 7100,
        },
        identity: Some(common::identity(7100, LSTART)),
        server_port: 15037,
        log: repo.join("adb-server.log"),
    });
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    for _ in ["reverse mapping", "connection"] {
        mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
        mock.expect_run("ps", CmdOutput::success("S\n"));
    }
    mock.expect_run(
        "disconnect 127.0.0.1:5555",
        CmdOutput::success("disconnected 127.0.0.1:5555\n"),
    );
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let mut adb = ReversingAdb::with_metro_mapping(mock);

    let receipt = cleanup(&mut adb, &repo, "androidrun1");

    assert!(!adb.ended, "{:?}", receipt.cleanup);
    assert_eq!(receipt.cleanup["adb_reverse"], "removed");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert!(adb.device.is_empty(), "{:?}", adb.device);
    assert_eq!(adb.mock.remaining(), 0);
}

// A removal the device never answered leaves its side of the mapping open to the app, so the guard
// has to stay up until a later cleanup finishes the removal.
#[test]
fn an_unanswered_mapping_removal_keeps_the_adb_server_safe_until_the_next_cleanup() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("shell true", timed_out_after(40_000));
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));
    let mut adb = ReversingAdb::with_metro_mapping(mock);
    adb.device_answers_removals = false;

    let receipt = cleanup(&mut adb, &repo, "borrowed-run");
    adb.app_reconnects();

    assert!(!adb.ended, "{:?}", receipt.cleanup);
    assert!(
        receipt.cleanup["adb_reverse"]
            .starts_with("unresolved: adb reverse --remove tcp:8791: timed out"),
        "{:?}",
        receipt.cleanup
    );
    assert!(lock.exists());
    assert_eq!(adb.mock.remaining(), 0);

    adb.device_answers_removals = true;
    owner_gone(&mut adb.mock);
    script_borrowed_release_around_reverse(&mut adb.mock);

    let receipt = cleanup(&mut adb, &repo, "borrowed-run");

    assert!(!adb.ended, "{:?}", receipt.cleanup);
    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    assert!(!lock.exists());
    assert!(adb.device.is_empty(), "{:?}", adb.device);
    assert_eq!(adb.mock.remaining(), 0);
}

// Without its protection the removal could end a server other runs share, so it is not tried.
#[test]
fn a_mapping_that_cannot_be_removed_safely_stays_and_keeps_the_lease() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    script_borrowed_release_around_reverse(&mut mock);
    let mut adb = ReversingAdb::with_metro_mapping(mock);
    adb.device_takes_mappings = false;

    let receipt = cleanup(&mut adb, &repo, "borrowed-run");
    adb.app_reconnects();

    assert!(!adb.ended, "{:?}", receipt.cleanup);
    assert!(
        receipt.cleanup["adb_reverse"].starts_with("unresolved")
            && receipt.cleanup["adb_reverse"].contains("cannot bind listener"),
        "{:?}",
        receipt.cleanup
    );
    assert!(receipt.cleanup["device_lease"].contains("adb_reverse"));
    assert!(lock.exists());
    assert!(adb.device.contains_key("tcp:8791"));
    assert_eq!(adb.mock.remaining(), 0);
}

const PHONE: &str = "0A1B2C3D";

// The same dead run on a borrowed phone: it also holds the `usb-<serial>` claim prepare's route takes.
fn phone_record(repo: &std::path::Path) -> RunRecord {
    let mut record = borrowed_record(repo);
    qaren::lease::release(record.resources.lease.as_ref().unwrap());
    record.resources.lease = Some(
        qaren::lease::acquire(
            &mut MockRunner::new(),
            &repo.join("locks"),
            qaren::scenario::Platform::Android,
            PHONE,
            "borrowed-run",
            None,
        )
        .unwrap(),
    );
    record.scenario.android_emulator = None;
    record.scenario.android_device = Some(qaren::scenario::AndroidDeviceSpec {
        serial: PHONE.to_string(),
        model: "Test_Phone_5".to_string(),
    });
    record.resources.android_emulator = None;
    record.resources.android_device = Some(qaren::runrecord::BorrowedDeviceResource {
        serial: PHONE.to_string(),
        model: "Test_Phone_5".to_string(),
        server_port: 5037,
        api_level: 30,
        abi: "arm64-v8a".to_string(),
    });
    record.resources.adb_local_serial = Some(PHONE.to_string());
    let lock_dir = repo.join("locks").join(format!("usb-{PHONE}"));
    std::fs::create_dir_all(&lock_dir).unwrap();
    std::fs::write(
        lock_dir.join("holder.json"),
        r#"{"holder":"qaren-borrowed-run","run_id":"borrowed-run","at":"2026-08-12T16:00:00Z"}"#,
    )
    .unwrap();
    record.resources.usb_device = Some(qaren::runrecord::UsbDeviceResource {
        serial: PHONE.to_string(),
        lock_dir,
        holder: "qaren-borrowed-run".to_string(),
    });
    record
}

fn script_phone_reverse_and_stopped_runner(mock: &mut MockRunner) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run(
        &format!("-s {PHONE} reverse localabstract:qaren-reverse-guard-8791 tcp:8791"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        &format!("-s {PHONE} reverse --remove tcp:8791"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        &format!("-s {PHONE} reverse --remove localabstract:qaren-reverse-guard-8791"),
        CmdOutput::success(""),
    );
    mock.expect_run(
        &format!("-s {PHONE} reverse --list"),
        CmdOutput::success(""),
    );
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run(
        "dumpsys -t 20 activity processes",
        CmdOutput::success(NO_RUNNER_PROCESS),
    );
}

#[test]
fn android_cleanup_runner_reads_use_the_borrowed_targets_api_level() {
    for physical in [false, true] {
        for api_level in [25, 34] {
            let repo = common::temp_repo();
            let mut record = if physical {
                phone_record(&repo)
            } else {
                borrowed_record(&repo)
            };
            if let Some(phone) = record.resources.android_device.as_mut() {
                phone.api_level = api_level;
            }
            if let Some(emulator) = record.resources.android_emulator.as_mut() {
                emulator.api_level = api_level;
            }
            record.resources.adb_reverse_port = None;
            let lease = record.resources.lease.as_ref().unwrap().lock_dir.clone();
            let claim = record
                .resources
                .usb_device
                .as_ref()
                .map(|d| d.lock_dir.clone());
            record.save(&repo).unwrap();
            let mut mock = borrowed_mock();
            mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
            mock.expect_run("forward --list", CmdOutput::success("\n"));
            let dump = if api_level == 34 {
                "dumpsys -t 20 activity processes"
            } else {
                "dumpsys activity processes"
            };
            mock.expect_run(dump, CmdOutput::success(RUNNER_PROCESSES));
            for package in qaren::adapters::android::RUNNER_PACKAGES {
                mock.expect_run(
                    &format!("am force-stop {package}"),
                    CmdOutput::success(""),
                );
            }
            mock.expect_run("forward --list", CmdOutput::success("\n"));
            mock.expect_run(dump, CmdOutput::success(NO_RUNNER_PROCESS));
            if physical {
                for package in qaren::adapters::android::RUNNER_PACKAGES {
                    mock.expect_run(
                        &format!("uninstall {package}"),
                        CmdOutput::success("Success\n"),
                    );
                    mock.expect_run(
                        &format!("pm list packages {package}"),
                        CmdOutput::success(""),
                    );
                }
            }

            let receipt = cleanup(&mut mock, &repo, "borrowed-run");

            assert_eq!(
                receipt.result,
                ReceiptResult::Cleaned,
                "{:?}",
                receipt.cleanup
            );
            assert_eq!(receipt.cleanup["android_runner"], "removed");
            assert!(!lease.exists());
            assert!(claim.is_none_or(|path| !path.exists()));
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn android_phone_cleanup_retains_pre_walk_resources_until_owner_is_proven_gone() {
    for owner in ["live", "unknown", "missing"] {
        let repo = common::temp_repo();
        let mut record = phone_record(&repo);
        record.resources.core = None;
        record.resources.app_install = None;
        record.resources.adb_reverse_port = None;
        let lease = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        let claim = record
            .resources
            .usb_device
            .as_ref()
            .unwrap()
            .lock_dir
            .clone();
        if owner == "missing" {
            record.prepare = None;
        }
        record.save(&repo).unwrap();
        let record_path = RunRecord::run_dir(&repo, "borrowed-run").join("run.json");
        let before = std::fs::read(&record_path).unwrap();
        let mut mock = MockRunner::new();
        if owner == "live" {
            mock.expect_run(
                "ps -p 999 -o lstart=",
                CmdOutput::success("Wed Aug 12 15:00:00 2026"),
            );
            mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));
        } else if owner == "unknown" {
            mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
        }

        let receipt = cleanup(&mut mock, &repo, "borrowed-run");

        assert_eq!(receipt.result, ReceiptResult::Refused, "{owner}");
        assert!(
            receipt.cleanup["android_device"].starts_with("refused:"),
            "{owner}"
        );
        assert!(adb_commands(&mock).is_empty(), "{owner}");
        assert!(
            mock.calls.iter().all(|call| call.program.ends_with("ps")),
            "{owner}"
        );
        assert!(claim.exists() && lease.exists(), "{owner}");
        assert_eq!(std::fs::read(record_path).unwrap(), before, "{owner}");
        assert_eq!(mock.remaining(), 0, "{owner}");
    }
}

#[test]
fn android_phone_cleanup_removes_its_runner_apps_and_releases_the_claim_before_the_lease() {
    let repo = common::temp_repo();
    let record = phone_record(&repo);
    let lease = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    let claim = record
        .resources
        .usb_device
        .as_ref()
        .unwrap()
        .lock_dir
        .clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    script_phone_reverse_and_stopped_runner(&mut mock);
    for package in qaren::adapters::android::RUNNER_PACKAGES {
        mock.expect_run(
            &format!("-s {PHONE} uninstall {package}"),
            CmdOutput::success("Success\n"),
        );
        mock.expect_run(
            &format!("-s {PHONE} shell pm list packages {package}"),
            CmdOutput::success(""),
        );
    }

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{:?}",
        receipt.cleanup
    );
    for (leg, outcome) in [
        ("adb_reverse", "removed"),
        ("android_runner", "absent"),
        ("android_runner_packages", "removed"),
        ("usb_device_claim", "removed"),
        ("device_lease", "removed"),
    ] {
        assert_eq!(receipt.cleanup[leg], outcome, "{leg}");
    }
    assert_no_owned_server_legs(&receipt);
    assert_eq!(mock.remaining(), 0);
    assert!(!claim.exists() && !lease.exists());
    let adb = adb_commands(&mock);
    assert!(adb
        .iter()
        .all(|c| c.contains(PHONE) || c == "version" || c == "forward --list"));
    // The app under test and the host's server stay.
    assert!(adb
        .iter()
        .all(|c| !c.contains("uninstall com.rndevagent.testapp")
            && !c.contains("kill-server")
            && !c.contains("start-server")));
}

#[test]
fn a_kept_runner_pair_is_never_uninstalled_by_a_retry_that_releases_only_the_claim_and_lease() {
    for case in ["claim release pending", "completion saved"] {
        let repo = common::temp_repo();
        let mut record = phone_record(&repo);
        record.resources.android_runner_packages_kept = true;
        record.resources.android_cleanup_complete = case == "completion saved";
        let lease = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        let claim = record.resources.usb_device.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = borrowed_mock();
        if case == "claim release pending" {
            script_phone_reverse_and_stopped_runner(&mut mock);
        }

        let receipt = cleanup(&mut mock, &repo, "borrowed-run");

        assert_eq!(receipt.result, ReceiptResult::Cleaned, "{case}: {:?}", receipt.cleanup);
        if case == "claim release pending" {
            assert_eq!(receipt.cleanup["android_runner_packages"], "kept", "{case}");
        } else {
            assert!(adb_commands(&mock).is_empty(), "{case}: {:?}", adb_commands(&mock));
        }
        assert_eq!(receipt.cleanup["usb_device_claim"], "removed", "{case}");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
        assert!(!claim.exists() && !lease.exists(), "{case}");
        assert!(
            adb_commands(&mock).iter().all(|c| !c.contains("uninstall") && !c.contains("pm list")),
            "{case}"
        );
        assert_eq!(mock.remaining(), 0, "{case}");
    }
}

#[test]
fn android_phone_cleanup_keeps_claim_and_lease_while_a_runner_app_remains_or_no_server_answers() {
    let repo = common::temp_repo();
    let record = phone_record(&repo);
    let lease = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    let claim = record
        .resources
        .usb_device
        .as_ref()
        .unwrap()
        .lock_dir
        .clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    script_phone_reverse_and_stopped_runner(&mut mock);
    let first = qaren::adapters::android::RUNNER_PACKAGES[0];
    mock.expect_run(
        &format!("uninstall {first}"),
        CmdOutput::failed(1, "Failure [DELETE_FAILED_INTERNAL_ERROR]"),
    );
    mock.expect_run(
        &format!("pm list packages {first}"),
        CmdOutput::success(&format!("package:{first}\n")),
    );

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    // An app that stays is incomplete cleanup, not unproven ownership: a later cleanup can finish.
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CleanupIncomplete
    );
    assert!(receipt.cleanup["android_runner_packages"].contains("still installed"));
    assert!(receipt.cleanup["usb_device_claim"].contains("retaining the exclusive claim"));
    assert_ne!(receipt.cleanup["device_lease"], "removed");
    assert!(claim.exists() && lease.exists());
    assert_eq!(mock.remaining(), 0);
    // Cleaned implies the packages are gone, so a later cleanup still addresses the phone.
    assert_ne!(
        RunRecord::load(&repo, "borrowed-run").unwrap().phase,
        Phase::Cleaned
    );

    // No server answers: cleanup starts none, sends nothing and keeps both locks, as incomplete.
    let repo = common::temp_repo();
    let record = phone_record(&repo);
    let claim = record
        .resources
        .usb_device
        .as_ref()
        .unwrap()
        .lock_dir
        .clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt = cleanup(&mut mock, &repo, "borrowed-run");
    assert!(adb_commands(&mock).is_empty(), "{:?}", adb_commands(&mock));
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CleanupIncomplete
    );
    assert!(receipt.cleanup["android_runner_packages"].contains("not proven stopped"));
    assert!(receipt.cleanup["usb_device_claim"].contains("retaining the exclusive claim"));
    assert!(claim.exists());
}

#[test]
fn android_phone_cleanup_never_addresses_a_phone_whose_lease_or_serial_is_not_this_runs() {
    for case in ["foreign lease", "recorded serial is not the phone"] {
        let repo = common::temp_repo();
        let mut record = phone_record(&repo);
        if case == "foreign lease" {
            qaren::lease::release(record.resources.lease.as_ref().unwrap());
            record.resources.lease = Some(
                qaren::lease::acquire(
                    &mut MockRunner::new(),
                    &repo.join("locks"),
                    qaren::scenario::Platform::Android,
                    PHONE,
                    "other-run",
                    None,
                )
                .unwrap(),
            );
        } else {
            record.resources.adb_local_serial = Some("9Z8Y7X6W".to_string());
        }
        let claim = record
            .resources
            .usb_device
            .as_ref()
            .unwrap()
            .lock_dir
            .clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        mock.adb_servers.push((5037, 41));
        owner_gone(&mut mock);
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

        let receipt = cleanup(&mut mock, &repo, "borrowed-run");

        assert!(
            adb_commands(&mock).is_empty(),
            "{case}: {:?}",
            adb_commands(&mock)
        );
        for leg in [
            "adb_reverse",
            "android_runner",
            "android_runner_packages",
            "usb_device_claim",
        ] {
            assert!(
                receipt.cleanup[leg].starts_with("refused"),
                "{case}: {leg} = {}",
                receipt.cleanup[leg]
            );
        }
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::OwnershipUnproven,
            "{case}"
        );
        assert!(claim.exists(), "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
    }
}

#[test]
fn android_phone_cleanup_requires_its_usb_claim_even_while_holding_the_lease() {
    for case in [
        "absent",
        "foreign holder",
        "foreign run",
        "unreadable",
        "unrecorded",
        "wrong serial",
    ] {
        for with_recorder in [false, true] {
            let repo = common::temp_repo();
            let mut record = phone_record(&repo);
            let usb = record.resources.usb_device.as_ref().unwrap().clone();
            let holder_path = usb.lock_dir.join("holder.json");
            match case {
                "absent" => std::fs::remove_dir_all(&usb.lock_dir).unwrap(),
                "foreign holder" | "foreign run" => {
                    let mut holder = qaren::buildplan::read_holder(&usb.lock_dir).unwrap();
                    if case == "foreign holder" {
                        holder.holder = "later-handoff".into();
                    } else {
                        holder.run_id = "later-handoff".into();
                    }
                    std::fs::write(&holder_path, serde_json::to_vec(&holder).unwrap()).unwrap();
                }
                "unreadable" => std::fs::write(&holder_path, "invalid json").unwrap(),
                "unrecorded" => record.resources.usb_device = None,
                "wrong serial" => {
                    record.resources.usb_device.as_mut().unwrap().serial = "other-phone".into()
                }
                _ => unreachable!(),
            }
            let holder_before = std::fs::read(&holder_path).ok();
            if with_recorder {
                record.resources.recorder = Some(qaren::runrecord::RecorderResource {
                    pid: None,
                    birth: None,
                    pulled_sha256: None,
                    kind: qaren::runrecord::RecorderKind::AndroidEmulator,
                    device: PHONE.into(),
                    output: "/data/local/tmp/qaren-borrowed-run.mp4".into(),
                });
            }
            let lease = record.resources.lease.as_ref().unwrap().clone();
            record.save(&repo).unwrap();
            let mut mock = borrowed_mock();

            let receipt = cleanup(&mut mock, &repo, "borrowed-run");

            let label = format!("{case}, recorder={with_recorder}");
            assert!(
                adb_commands(&mock).is_empty(),
                "{label}: {:?}",
                adb_commands(&mock)
            );
            assert_eq!(
                receipt.failure.as_ref().unwrap().code,
                FailureCode::OwnershipUnproven,
                "{label}"
            );
            for leg in ["adb_reverse", "android_runner", "android_runner_packages"]
                .into_iter()
                .chain(with_recorder.then_some("recorder"))
            {
                assert!(
                    receipt.cleanup[leg].starts_with("refused:"),
                    "{label}: {leg}"
                );
            }
            assert!(lease.lock_dir.exists(), "{label}");
            assert_eq!(std::fs::read(&holder_path).ok(), holder_before, "{label}");
            assert_eq!(
                RunRecord::load(&repo, "borrowed-run")
                    .unwrap()
                    .resources
                    .recorder
                    .is_some(),
                with_recorder,
                "{label}"
            );
            assert_eq!(mock.remaining(), 0, "{label}");
        }
    }
}

#[test]
fn android_borrowed_cleanup_absent_reverse_is_absent() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removal(
        &mut mock,
        CmdOutput::failed(1, "adb: error: listener 'tcp:8791' not found"),
    );
    // A walk that never started a runner leaves nothing to release, and must not hold the lease.
    // Real adb prints a lone newline for an empty forward list.
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(receipt.cleanup["adb_reverse"], "absent");
    assert_eq!(receipt.cleanup["android_runner"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(receipt.result, ReceiptResult::Cleaned);
    assert!(!adb_commands(&mock).iter().any(|c| c.contains("force-stop")));
    assert!(!lock.exists());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_borrowed_cleanup_refuses_without_the_runs_lease() {
    for with_recorder in [false, true] {
        for foreign in [true, false] {
            let repo = common::temp_repo();
            let mut record = borrowed_record(&repo);
            if foreign {
                // A second run now holds the emulator's lease.
                record.resources.lease.as_mut().unwrap().holder = "another-run-holder".to_string();
            } else {
                let lease = record.resources.lease.take().unwrap();
                assert_eq!(
                    qaren::lease::release(&lease),
                    qaren::buildplan::ReleaseOutcome::Removed
                );
            }
            if with_recorder {
                record.resources.recorder = Some(qaren::runrecord::RecorderResource {
                    pid: None,
                    birth: None,
                    pulled_sha256: None,
                    kind: qaren::runrecord::RecorderKind::AndroidEmulator,
                    device: BORROWED.into(),
                    output: "/data/local/tmp/qaren-borrowed-run.mp4".into(),
                });
            }
            record.save(&repo).unwrap();
            let mut mock = borrowed_mock();

            let receipt = cleanup(&mut mock, &repo, "borrowed-run");

            for leg in ["adb_reverse", "android_runner"]
                .into_iter()
                .chain(with_recorder.then_some("recorder"))
            {
                assert_eq!(
                    receipt.cleanup[leg], "refused: the device lease is not held by this run",
                    "{leg}"
                );
            }
            assert_eq!(receipt.result, ReceiptResult::Refused);
            assert!(adb_commands(&mock).is_empty(), "{:?}", adb_commands(&mock));
            assert_no_owned_server_legs(&receipt);
            if foreign {
                assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
            }
            assert_eq!(
                RunRecord::load(&repo, "borrowed-run")
                    .unwrap()
                    .resources
                    .recorder
                    .is_some(),
                with_recorder
            );
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn android_phone_cleanup_recovers_interrupted_claim_releases_without_device_commands() {
    for released in ["neither", "usb", "both"] {
        let repo = common::temp_repo();
        let mut record = phone_record(&repo);
        record.resources.core = None;
        record.resources.android_cleanup_complete = true;
        record.phase = Phase::Failed;
        let lease = record.resources.lease.as_ref().unwrap().clone();
        let usb = record.resources.usb_device.as_ref().unwrap().clone();
        record.save(&repo).unwrap();
        if released != "neither" {
            std::fs::remove_dir_all(&usb.lock_dir).unwrap();
        }
        if released == "both" {
            qaren::lease::release(&lease);
        }
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);

        let receipt = cleanup(&mut mock, &repo, "borrowed-run");

        assert_eq!(
            receipt.result,
            ReceiptResult::Cleaned,
            "{released}: {:?}",
            receipt.cleanup
        );
        assert!(adb_commands(&mock).is_empty(), "{released}");
        assert!(!lease.lock_dir.exists(), "{released}");
        assert!(!usb.lock_dir.exists(), "{released}");
        let saved = RunRecord::load(&repo, "borrowed-run").unwrap();
        assert!(saved.resources.android_cleanup_complete);
        assert!(saved.resources.lease.is_none());
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn android_phone_cleanup_retains_claims_when_completion_cannot_be_saved() {
    let repo = common::temp_repo();
    let mut record = phone_record(&repo);
    record.resources.core = None;
    let lease = record.resources.lease.as_ref().unwrap().clone();
    let usb = record.resources.usb_device.as_ref().unwrap().clone();
    record.save(&repo).unwrap();
    let blocked_save = RunRecord::run_dir(&repo, "borrowed-run")
        .join(format!(".run.json.tmp.{}", std::process::id()));
    std::fs::create_dir(&blocked_save).unwrap();
    let mut mock = MockRunner::new();
    mock.adb_servers.push((5037, 41));
    owner_gone(&mut mock);
    script_phone_reverse_and_stopped_runner(&mut mock);
    for package in qaren::adapters::android::RUNNER_PACKAGES {
        mock.expect_run(
            &format!("-s {PHONE} uninstall {package}"),
            CmdOutput::success("Success\n"),
        );
        mock.expect_run(
            &format!("-s {PHONE} shell pm list packages {package}"),
            CmdOutput::success(""),
        );
    }

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_ne!(receipt.result, ReceiptResult::Cleaned);
    assert!(receipt.cleanup["usb_device_claim"].contains("could not be persisted"));
    assert!(lease.lock_dir.exists());
    assert!(usb.lock_dir.exists());
    let saved = RunRecord::load(&repo, "borrowed-run").unwrap();
    assert!(!saved.resources.android_cleanup_complete);
    assert!(saved.resources.lease.is_some());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_borrowed_repeat_cleanup_requires_completion_and_no_lease() {
    for phone in [false, true] {
        for case in [
            "cleaned",
            "cleaned with a foreign lease",
            "walking without a lease",
            "failed with proven cleanup",
            "failed without proven cleanup",
            "failed with a foreign lease",
        ] {
            if !phone && case.starts_with("failed") {
                continue;
            }
            let repo = common::temp_repo();
            let mut record = if phone {
                phone_record(&repo)
            } else {
                borrowed_record(&repo)
            };
            if case.ends_with("a foreign lease") {
                record.resources.lease.as_mut().unwrap().holder = "another-run-holder".to_string();
            } else {
                qaren::lease::release(&record.resources.lease.take().unwrap());
            }
            if case.starts_with("failed") {
                record.phase = Phase::Failed;
                record.resources.android_cleanup_complete = case == "failed with proven cleanup";
            } else if case != "walking without a lease" {
                record.phase = Phase::Cleaned;
            }
            let completed = case == "cleaned" || case == "failed with proven cleanup";
            if completed {
                if let Some(claim) = &record.resources.usb_device {
                    std::fs::remove_dir_all(&claim.lock_dir).unwrap();
                }
            }
            record.save(&repo).unwrap();
            let mut mock = borrowed_mock();

            let receipt = cleanup(&mut mock, &repo, "borrowed-run");

            let label = format!("phone={phone} {case}");
            assert!(
                adb_commands(&mock).is_empty(),
                "{label}: {:?}",
                adb_commands(&mock)
            );
            assert_eq!(mock.remaining(), 0, "{label}");
            if completed {
                assert_eq!(
                    receipt.result,
                    ReceiptResult::Cleaned,
                    "{label}: {:?}",
                    receipt.cleanup
                );
                for leg in ["adb_reverse", "android_runner", "android_runner_packages"] {
                    assert!(!receipt.cleanup.contains_key(leg), "{label}: {leg}");
                }
                if phone {
                    assert_eq!(receipt.cleanup["usb_device_claim"], "absent", "{label}");
                }
            } else {
                assert_eq!(
                    receipt.cleanup["adb_reverse"],
                    "refused: the device lease is not held by this run",
                    "{label}"
                );
                assert_eq!(
                    receipt.failure.as_ref().unwrap().code,
                    FailureCode::OwnershipUnproven,
                    "{label}"
                );
            }
        }
    }
}

#[test]
fn android_borrowed_cleanup_waits_for_a_live_owner() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    mock.adb_servers.push((5037, 41));
    mock.expect_run(
        "ps -p 999 -o lstart=",
        CmdOutput::success("Wed Aug 12 15:00:00 2026"),
    );
    mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert_eq!(
        receipt.cleanup["core"],
        "refused: the run's qaren process is alive or unproven gone"
    );
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(adb_commands(&mock).is_empty());
    assert!(lock.exists());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_borrowed_runner_release_unverified_retains_the_lease() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(&mut mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(RUNNER_PROCESSES));
    mock.expect_run("am force-stop", CmdOutput::success(""));
    mock.expect_run("am force-stop", CmdOutput::success(""));
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(RUNNER_PROCESSES));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert!(
        receipt.cleanup["android_runner"].starts_with("unresolved"),
        "{:?}",
        receipt.cleanup
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained"));
    assert!(receipt.cleanup["device_lease"].contains("android_runner"));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(lock.exists());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_borrowed_cleanup_never_runs_an_adb_the_borrowed_server_would_not_accept() {
    for with_recorder in [false, true] {
        for server in [Some(40), None] {
            let repo = common::temp_repo();
            let mut record = borrowed_record(&repo);
            let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
            if with_recorder {
                record.resources.recorder = Some(qaren::runrecord::RecorderResource {
                    pid: None,
                    birth: None,
                    pulled_sha256: None,
                    kind: qaren::runrecord::RecorderKind::AndroidEmulator,
                    device: BORROWED.into(),
                    output: "/data/local/tmp/qaren-borrowed-run.mp4".into(),
                });
            }
            record.save(&repo).unwrap();
            let mut mock = MockRunner::new();
            owner_gone(&mut mock);
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
            if let Some(version) = server {
                mock.adb_servers.push((5037, version));
                mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
                if with_recorder {
                    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
                }
            }

            let receipt = cleanup(&mut mock, &repo, "borrowed-run");

            for leg in ["adb_reverse", "android_runner"]
                .into_iter()
                .chain(with_recorder.then_some("recorder"))
            {
                assert!(
                    receipt.cleanup[leg].starts_with("unresolved"),
                    "{leg}: {:?}",
                    receipt.cleanup
                );
            }
            assert!(adb_commands(&mock).iter().all(|c| c == "version"));
            assert!(lock.exists());
            assert_eq!(
                RunRecord::load(&repo, "borrowed-run")
                    .unwrap()
                    .resources
                    .recorder
                    .is_some(),
                with_recorder
            );
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn android_borrowed_remove_app_is_refused() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();

    let receipt = qaren::commands::cleanup::cleanup_with(
        &mut mock,
        &repo,
        "borrowed-run",
        Some(&format!("borrowed-run/{BORROWED}/com.rndevagent.testapp")),
    );

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::AppRemovalNotConfirmed);
    assert!(failure
        .detail
        .contains("a borrowed emulator keeps the app; uninstall it yourself"));
    assert!(receipt.next_action.contains("uninstall"));
    assert!(!receipt.next_action.contains("--confirm-remove-app"));
    assert!(mock.calls.is_empty());
}

#[test]
fn android_borrowed_reverse_still_listed_after_removal_is_unresolved() {
    for listed in [
        "host-19 tcp:8791 tcp:8791\n",
        "host-19 localabstract:qaren-reverse-guard-8791 tcp:8791\n",
    ] {
        let repo = common::temp_repo();
        let record = borrowed_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = borrowed_mock();
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        common::script_reverse_removal(&mut mock, CmdOutput::success(""));
        mock.expect_run("reverse --list", CmdOutput::success(listed));
        mock.expect_run("forward --list", CmdOutput::success("\n"));
        mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));

        let receipt = cleanup(&mut mock, &repo, "borrowed-run");

        assert!(
            receipt.cleanup["adb_reverse"].starts_with("unresolved"),
            "{listed}: {:?}",
            receipt.cleanup
        );
        assert!(receipt.cleanup["device_lease"].contains("adb_reverse"));
        assert!(lock.exists());
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn android_borrowed_runner_unrecognised_process_dump_is_not_absent() {
    // This image answers `dumpsys activity instrumentation` with an error and exit 0, runner up or not.
    let unsupported = include_str!("fixtures/android-dumpsys-unsupported.txt");
    for (dump, ok) in [(unsupported, true), ("", true), ("denied", false)] {
        let repo = common::temp_repo();
        let record = borrowed_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = borrowed_mock();
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        common::script_reverse_removal(
            &mut mock,
            CmdOutput::failed(1, "adb: error: listener 'tcp:8791' not found"),
        );
        mock.expect_run("forward --list", CmdOutput::success("\n"));
        mock.expect_run(
            "activity processes dev.lykhoyda.qaren.androidrunner",
            if ok {
                CmdOutput::success(dump)
            } else {
                CmdOutput::failed(1, dump)
            },
        );

        let receipt = cleanup(&mut mock, &repo, "borrowed-run");

        assert!(
            receipt.cleanup["android_runner"].starts_with("unresolved"),
            "{dump:?}: {:?}",
            receipt.cleanup
        );
        assert!(receipt.cleanup["device_lease"].contains("android_runner"));
        assert!(lock.exists());
        assert!(!adb_commands(&mock).iter().any(|c| c.contains("force-stop")));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn android_borrowed_runner_forward_that_cannot_be_parsed_is_not_absent() {
    let repo = common::temp_repo();
    let record = borrowed_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = borrowed_mock();
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removal(
        &mut mock,
        CmdOutput::failed(1, "adb: error: listener 'tcp:8791' not found"),
    );
    let odd = "emulator-5554 localabstract:runner tcp:22089\n";
    mock.expect_run("forward --list", CmdOutput::success(odd));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));
    mock.expect_run("am force-stop", CmdOutput::success(""));
    mock.expect_run("am force-stop", CmdOutput::success(""));
    mock.expect_run("forward --list", CmdOutput::success(odd));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));

    let receipt = cleanup(&mut mock, &repo, "borrowed-run");

    assert!(receipt.cleanup["android_runner"].starts_with("unresolved"));
    assert!(lock.exists());
    assert_eq!(mock.remaining(), 0);
}

fn script_borrowed_recorder_release(mock: &mut MockRunner) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(mock);
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));
}

#[test]
fn dead_owner_android_recorder_is_reclaimed_before_borrowed_release_and_keeps_lease_on_failure() {
    use qaren::runrecord::{RecorderKind, RecorderResource};
    for (phone, failure) in [false, true].into_iter().flat_map(|phone| {
        ["none", "pull", "rm", "changed", "probe"].map(|failure| (phone, failure))
    }) {
        let repo = common::temp_repo();
        let mut record = if phone {
            phone_record(&repo)
        } else {
            borrowed_record(&repo)
        };
        let claim = record
            .resources
            .usb_device
            .as_ref()
            .map(|usb| usb.lock_dir.clone());
        record.resources.core = None;
        let media = RunRecord::run_dir(&repo, &record.run_id).join("media");
        std::fs::create_dir_all(&media).unwrap();
        // The scripted successful pull supplies these bytes, without prior completion evidence.
        std::fs::write(media.join("raw.mp4"), "complete recording").unwrap();
        let path = format!("/data/local/tmp/qaren-{}.mp4", record.run_id);
        record.resources.recorder = Some(RecorderResource {
            pid: Some(7100),
            birth: Some(common::identity(7100, LSTART)),
            pulled_sha256: None,
            kind: RecorderKind::AndroidEmulator,
            device: if phone { PHONE } else { BORROWED }.into(),
            output: path.clone().into(),
        });
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        mock.adb_servers.push((5037, 41));
        owner_gone(&mut mock);
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("shell pkill -INT -f", CmdOutput::success(""));
        mock.expect_run(
            "shell pgrep -f",
            if failure == "probe" {
                CmdOutput::failed(2, "unknown")
            } else {
                CmdOutput::failed(1, "")
            },
        );
        if failure != "probe" {
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
            mock.expect_run(
                "pull",
                if failure == "pull" {
                    CmdOutput::failed(1, "Permission denied")
                } else {
                    CmdOutput::success("")
                },
            );
            if failure != "pull" {
                mock.expect_run(
                    "shell rm -f",
                    if matches!(failure, "rm" | "changed") {
                        CmdOutput::failed(1, "Permission denied")
                    } else {
                        CmdOutput::success("")
                    },
                );
            } else {
                mock.expect_run("shell [ -e", CmdOutput::success(""));
            }
        }
        script_borrowed_recorder_release(&mut mock);
        if phone {
            for package in qaren::adapters::android::RUNNER_PACKAGES {
                mock.expect_run(
                    &format!("uninstall {package}"),
                    CmdOutput::success("Success\n"),
                );
                mock.expect_run(
                    &format!("pm list packages {package}"),
                    CmdOutput::success(""),
                );
            }
        }
        let receipt = cleanup(&mut mock, &repo, "borrowed-run");
        assert_eq!(mock.remaining(), 0, "{failure}");
        let position = |label: &str| {
            mock.calls
                .iter()
                .position(|call| call.label == label)
                .unwrap()
        };
        assert!(position("adb-device-pkill") < position("adb-reverse-remove"));
        if failure == "none" {
            assert!(position("adb-rm") < position("adb-reverse-remove"));
            assert_eq!(receipt.cleanup["recorder"], "removed");
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert!(!lock.exists());
            if let Some(claim) = &claim {
                assert!(!claim.exists());
                assert_eq!(receipt.cleanup["usb_device_claim"], "removed");
            }
            assert!(RunRecord::load(&repo, "borrowed-run")
                .unwrap()
                .resources
                .recorder
                .is_none());
        } else {
            assert!(
                receipt.cleanup["recorder"].starts_with("unresolved:"),
                "{failure}: {:?}",
                receipt.cleanup
            );
            assert!(receipt.cleanup["device_lease"].contains("recorder"));
            assert!(lock.exists());
            if let Some(claim) = &claim {
                assert!(claim.exists());
                assert!(
                    receipt.cleanup["usb_device_claim"].contains("retaining the exclusive claim")
                );
            }
            assert!(RunRecord::load(&repo, "borrowed-run")
                .unwrap()
                .resources
                .recorder
                .is_some());
            if failure == "pull" {
                assert!(receipt.cleanup["recorder"].contains(&path));
                assert!(!mock.calls.iter().any(|call| call.label == "adb-rm"));
            }
            if failure == "changed" {
                // A partial/replaced file is not the successfully pulled recording.
                std::fs::write(media.join("raw.mp4"), "partial recording").unwrap();
            }
            let mut retry = MockRunner::new();
            retry.adb_servers.push((5037, 41));
            owner_gone(&mut retry);
            retry.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
            retry.expect_run("shell pkill -INT -f", CmdOutput::failed(1, ""));
            retry.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
            retry.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
            if failure != "rm" {
                retry.expect_run("pull", CmdOutput::success(""));
            }
            retry.expect_run("shell rm -f", CmdOutput::success(""));
            script_borrowed_recorder_release(&mut retry);
            if phone {
                for package in qaren::adapters::android::RUNNER_PACKAGES {
                    retry.expect_run(
                        &format!("uninstall {package}"),
                        CmdOutput::success("Success\n"),
                    );
                    retry.expect_run(
                        &format!("pm list packages {package}"),
                        CmdOutput::success(""),
                    );
                }
            }
            let recovered = cleanup(&mut retry, &repo, "borrowed-run");
            assert_eq!(recovered.cleanup["recorder"], "removed");
            assert_eq!(recovered.cleanup["device_lease"], "removed");
            assert!(!lock.exists());
            if let Some(claim) = &claim {
                assert!(!claim.exists());
                assert_eq!(recovered.cleanup["usb_device_claim"], "removed");
            }
            assert_eq!(retry.remaining(), 0);
        }
    }
}

// Model successful pull/rm at the device boundary, then interrupt only local retirement.
struct RecorderRetirementRunner {
    mock: MockRunner,
    record_path: std::path::PathBuf,
    device_media: bool,
    interrupt: Option<bool>,
}

impl qaren::exec::Runner for RecorderRetirementRunner {
    fn execute(&mut self, spec: &qaren::exec::CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.label == "adb-pull" {
            self.mock.calls.push(spec.clone());
            let raw = spec.args.last().unwrap();
            if !self.device_media {
                return CmdOutput::failed(1, "remote file does not exist");
            }
            std::fs::write(raw, "complete recording").unwrap();
            return CmdOutput::success("");
        }
        let output = if spec.label == "adb-rm" {
            self.mock.calls.push(spec.clone());
            CmdOutput::success("")
        } else {
            self.mock.execute(spec, interruptible)
        };
        if spec.label == "adb-rm" && output.ok() {
            self.device_media = false;
            if let Some(crash) = self.interrupt.take() {
                if crash {
                    panic!("interrupted after successful device rm");
                }
                std::fs::create_dir(
                    self.record_path
                        .parent()
                        .unwrap()
                        .join(format!(".run.json.tmp.{}", std::process::id())),
                )
                .unwrap();
            }
        }
        output
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.mock.adb_server_absent(port)
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.mock.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.mock.adb_server_devices(port)
    }
    fn spawn_group_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::Spawned> {
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.mock.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.mock.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
}

#[test]
fn android_recorder_cleanup_recovers_after_device_rm_before_retirement_is_saved() {
    for crash in [true, false] {
        let repo = common::temp_repo();
        let mut record = borrowed_record(&repo);
        record.resources.core = None;
        record.resources.recorder = Some(qaren::runrecord::RecorderResource {
            pid: None,
            birth: None,
            pulled_sha256: None,
            kind: qaren::runrecord::RecorderKind::AndroidEmulator,
            device: BORROWED.into(),
            output: "/data/local/tmp/qaren-borrowed-run.mp4".into(),
        });
        record.save(&repo).unwrap();
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        let mut mock = MockRunner::new();
        mock.adb_servers.push((5037, 41));
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("shell pkill -INT", CmdOutput::success(""));
        mock.expect_run("shell pgrep", CmdOutput::failed(1, ""));
        let mut runner = RecorderRetirementRunner {
            mock,
            record_path: RunRecord::path(&repo, &record.run_id),
            device_media: true,
            interrupt: Some(crash),
        };
        let stopped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            qaren::record::stop(&mut runner, &mut record, &repo)
        }));
        if crash {
            assert!(stopped.is_err());
        } else {
            assert_eq!(
                stopped.unwrap(),
                qaren::commands::cleanup::Outcome::Unresolved(
                    "recorder retirement was not persisted".into()
                )
            );
            std::fs::remove_dir(
                runner
                    .record_path
                    .parent()
                    .unwrap()
                    .join(format!(".run.json.tmp.{}", std::process::id())),
            )
            .unwrap();
        }
        assert!(!runner.device_media);
        assert!(lock.exists());
        assert!(RunRecord::load(&repo, "borrowed-run")
            .unwrap()
            .resources
            .recorder
            .is_some());
        assert_eq!(runner.mock.remaining(), 0);
        runner.mock.calls.clear();
        owner_gone(&mut runner.mock);
        runner
            .mock
            .expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        runner
            .mock
            .expect_run("shell pkill -INT", CmdOutput::failed(1, ""));
        runner
            .mock
            .expect_run("shell pgrep", CmdOutput::failed(1, ""));
        script_borrowed_recorder_release(&mut runner.mock);
        let receipt = cleanup(&mut runner, &repo, "borrowed-run");
        assert_eq!(
            receipt.cleanup["recorder"], "removed",
            "{crash}: {:?}",
            receipt.cleanup
        );
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert!(!lock.exists());
        assert!(!runner.mock.calls.iter().any(|c| c.label == "adb-pull"));
        assert_eq!(runner.mock.remaining(), 0);
        assert_eq!(
            std::fs::read(runner.record_path.parent().unwrap().join("media/raw.mp4")).unwrap(),
            b"complete recording"
        );
    }
}

const BORROWED_IOS_UDID: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
const BORROWED_IOS_OTHER_UDID: &str = "76709EFC-0104-4A66-8908-F4F85A76F025";
const BORROWED_IOS_RUNTIME: &str = "com.apple.CoreSimulator.SimRuntime.iOS-26-5";
const BORROWED_IOS_TYPE: &str = "com.apple.CoreSimulator.SimDeviceType.iPhone-17";

fn borrowed_ios_inventory(state: &str) -> String {
    serde_json::json!({
        "devices": {
            BORROWED_IOS_RUNTIME: [
                {
                    "udid": BORROWED_IOS_UDID,
                    "name": "qa-company-app",
                    "state": state,
                    "isAvailable": true,
                    "deviceTypeIdentifier": BORROWED_IOS_TYPE
                },
                {
                    "udid": BORROWED_IOS_OTHER_UDID,
                    "name": "other",
                    "state": "Booted",
                    "isAvailable": true,
                    "deviceTypeIdentifier": BORROWED_IOS_TYPE
                }
            ]
        }
    })
    .to_string()
}

fn borrowed_ios_record(repo: &std::path::Path) -> RunRecord {
    let mut record = common::base_record(
        repo,
        &common::ios_scenario_yaml(8791),
        "borrowed-ios-run",
        Phase::Ready,
    );
    record.scenario.ios = Some(qaren::scenario::IosSpec {
        device_type: BORROWED_IOS_TYPE.into(),
        runtime: BORROWED_IOS_RUNTIME.into(),
        max_devices: None,
        physical: false,
    });
    record.resources.device_borrowed = true;
    record.resources.ios_simulator = Some(IosSimResource {
        udid: BORROWED_IOS_UDID.into(),
        name: "qa-company-app".into(),
        device_type: BORROWED_IOS_TYPE.into(),
        runtime: BORROWED_IOS_RUNTIME.into(),
        ..Default::default()
    });
    record.resources.lease = Some(
        qaren::lease::acquire(
            &mut MockRunner::new(),
            &repo.join("locks"),
            qaren::scenario::Platform::Ios,
            BORROWED_IOS_UDID,
            "borrowed-ios-run",
            None,
        )
        .unwrap(),
    );
    record
}

fn script_borrowed_ios_admission(mock: &mut MockRunner, status: &str) {
    let exit_code = if status == "clear" { Some(0) } else { Some(4) };
    mock.expect_run(
        &format!("fresh-install-preflight.js --platform ios --device {BORROWED_IOS_UDID}"),
        CmdOutput {
            exit_code,
            stdout: serde_json::json!({
                "v": 1,
                "platform": "ios",
                "deviceId": BORROWED_IOS_UDID,
                "status": status
            })
            .to_string(),
            ..Default::default()
        },
    );
}

#[test]
fn pending_borrowed_ios_stop_refuses_build_cleanup_without_owner_death_or_save() {
    for owner_case in ["alive", "unknown", "missing"] {
        let repo = common::temp_repo();
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        record.resources.begin_build().unwrap();
        record
            .resources
            .record_build_spawned(5000, Some(common::identity(5000, LSTART)))
            .unwrap();
        if owner_case == "missing" {
            record.prepare = None;
        }
        record.save(&repo).unwrap();
        let before = std::fs::read(RunRecord::path(&repo, "borrowed-ios-run")).unwrap();
        let mut mock = MockRunner::new();
        match owner_case {
            "alive" => {
                mock.expect_run(
                    "ps -p 999 -o lstart=",
                    CmdOutput::success("Wed Aug 12 15:00:00 2026"),
                );
                mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));
            }
            "unknown" => {
                mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
            }
            _ => {}
        }
        let receipt = cleanup(&mut mock, &repo, "borrowed-ios-run");
        assert_eq!(receipt.result, ReceiptResult::Refused, "{owner_case}");
        assert_eq!(
            std::fs::read(RunRecord::path(&repo, "borrowed-ios-run")).unwrap(),
            before,
            "{owner_case}"
        );
        let stored = RunRecord::load(&repo, "borrowed-ios-run").unwrap();
        assert!(stored.resources.build_process().is_some());
        assert!(stored.resources.lease.as_ref().unwrap().lock_dir.exists());
        assert!(!receipt.outcomes.contains_key("record_saved"));
        assert_eq!(
            mock.calls.len(),
            match owner_case {
                "alive" => 2,
                "unknown" => 1,
                _ => 0,
            }
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn borrowed_ios_stop_in_cleanup_enforces_owner_lease_quiescence_admission_and_idempotence() {
    use qaren::commands::cleanup::cleanup_with_runtime;
    use qaren::runrecord::BorrowedIosStop;
    let node = std::path::Path::new("/usr/local/bin/node");
    let runtime = std::path::Path::new("/runtime");

    // 1. Default NotArmed borrowed record keeps simulator and releases lease without admission or shutdown.
    {
        let repo = common::temp_repo();
        let record = borrowed_ios_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup(&mut mock, &repo, "borrowed-ios-run");
        assert_eq!(receipt.result, ReceiptResult::Cleaned);
        assert_eq!(receipt.cleanup["simulator"], "kept");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert!(!lock.exists());
        assert_eq!(mock.calls.len(), 1);
    }

    // A stop made without a runtime context starts `node` from PATH, not the Node the recorded config names.
    {
        let repo = common::temp_repo();
        name_a_configured_node(&repo);
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        script_borrowed_ios_admission(&mut mock, "clear");
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&borrowed_ios_inventory("Shutdown")),
        );
        let receipt = cleanup(&mut mock, &repo, "borrowed-ios-run");
        assert_eq!(receipt.result, ReceiptResult::Cleaned);
        let admission = mock
            .calls
            .iter()
            .find(|call| call.label == "fresh-install-admission")
            .unwrap();
        assert_eq!(admission.program, "node");
    }

    // 2. Completed record never re-runs admission or shutdown even if the simulator is later Booted.
    {
        let repo = common::temp_repo();
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        record
            .resources
            .complete_borrowed_ios_stop(BORROWED_IOS_UDID)
            .unwrap();
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup_with_runtime(
            &mut mock,
            &repo,
            "borrowed-ios-run",
            None,
            Some((node, runtime)),
        );
        assert_eq!(receipt.result, ReceiptResult::Cleaned);
        assert_eq!(receipt.cleanup["simulator"], "absent");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert!(!lock.exists());
        assert_eq!(mock.calls.len(), 1);
    }

    // 3. Live or unknown owner refuses without touching the simulator or releasing the lease.
    for owner_case in ["alive", "unknown_ps", "missing_prepare"] {
        let repo = common::temp_repo();
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        if owner_case == "missing_prepare" {
            record.prepare = None;
        }
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        match owner_case {
            "alive" => {
                mock.expect_run(
                    "ps -p 999 -o lstart=",
                    CmdOutput::success("Wed Aug 12 15:00:00 2026\n"),
                );
                mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S\n"));
            }
            "unknown_ps" => {
                mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
            }
            "missing_prepare" => {}
            _ => unreachable!(),
        }
        let receipt = cleanup_with_runtime(
            &mut mock,
            &repo,
            "borrowed-ios-run",
            None,
            Some((node, runtime)),
        );
        assert_eq!(receipt.result, ReceiptResult::Refused, "{owner_case}");
        if owner_case != "alive" {
            assert!(
                receipt.cleanup["simulator"].starts_with("refused:"),
                "{owner_case}: {:?}",
                receipt.cleanup
            );
        }
        assert!(lock.exists(), "{owner_case}");
        assert_eq!(
            RunRecord::load(&repo, "borrowed-ios-run")
                .unwrap()
                .resources
                .borrowed_ios_stop(),
            BorrowedIosStop::Pending,
            "{owner_case}"
        );
        assert!(!mock.calls.iter().any(|c| matches!(
            c.label.as_str(),
            "fresh-install-admission" | "simctl-shutdown"
        )));
        assert_eq!(mock.remaining(), 0, "{owner_case}");
    }

    // 4. Missing or foreign lease refuses without calling admission or shutdown.
    for lease_case in ["missing_lock", "foreign_holder"] {
        let repo = common::temp_repo();
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        if lease_case == "missing_lock" {
            std::fs::remove_dir_all(&lock).unwrap();
        } else {
            qaren::buildplan::save_json(
                &lock.join("holder.json"),
                &qaren::buildplan::LockHolder {
                    holder: "qaren-other".into(),
                    run_id: "other-run".into(),
                    identity: None,
                    at: "now".into(),
                    home: None,
                    qaren_home: None,
                    group: None,
                },
            )
            .unwrap();
        }
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup_with_runtime(
            &mut mock,
            &repo,
            "borrowed-ios-run",
            None,
            Some((node, runtime)),
        );
        assert_eq!(receipt.result, ReceiptResult::Refused, "{lease_case}");
        assert!(receipt.cleanup["simulator"].starts_with("refused:"));
        assert_eq!(
            RunRecord::load(&repo, "borrowed-ios-run")
                .unwrap()
                .resources
                .borrowed_ios_stop(),
            BorrowedIosStop::Pending
        );
        assert!(!mock.calls.iter().any(|c| matches!(
            c.label.as_str(),
            "fresh-install-admission" | "simctl-shutdown"
        )));
        assert_eq!(mock.remaining(), 0);
    }

    // 5. Surviving build, core, driver, host, or recorder retains pending stop and lease without shutting down.
    for blocker in [
        "build_pending",
        "core_alive",
        "runner_driver_unproven",
        "runner_host_present",
        "recorder_unproven",
    ] {
        let repo = common::temp_repo();
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        let mut mock = MockRunner::new();
        match blocker {
            "build_pending" => {
                record.resources.begin_build().unwrap();
                owner_gone(&mut mock);
            }
            "core_alive" => {
                record.phase = Phase::Walking;
                record.resources.core = Some(qaren::runrecord::CoreResource {
                    pgid: 9000,
                    identity: Some(common::identity(9000, LSTART)),
                });
                owner_gone(&mut mock);
                mock.expect_run("ps -A", CmdOutput::failed(1, "inventory denied"));
            }
            "runner_driver_unproven" => {
                record
                    .resources
                    .runner_drivers
                    .push(qaren::runrecord::RunnerDriverResource {
                        pgid: 7000,
                        identity: common::identity(7000, LSTART),
                    });
                owner_gone(&mut mock);
                mock.expect_run("ps -A", CmdOutput::failed(1, "inventory denied"));
            }
            "recorder_unproven" => {
                record.resources.recorder = Some(qaren::runrecord::RecorderResource {
                    pid: None,
                    birth: None,
                    pulled_sha256: None,
                    kind: qaren::runrecord::RecorderKind::IosSimulator,
                    device: BORROWED_IOS_UDID.into(),
                    output: repo.join("clip.mov"),
                });
                owner_gone(&mut mock);
            }
            "runner_host_present" => {
                owner_gone(&mut mock);
                record.phase = Phase::Walking;
                record.resources.core_cleanup = Some(qaren::runrecord::CoreCleanupEvidence {
                    run_id: "borrowed-ios-run".into(),
                    pgid: 9000,
                    at: "2026-08-12T16:05:00Z".into(),
                    outcome: qaren::runrecord::GroupCleanupResult::Absent,
                });
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&borrowed_ios_inventory("Booted")),
                );
                mock.expect_run(
                    &format!("simctl spawn {BORROWED_IOS_UDID} launchctl list"),
                    CmdOutput::success(
                        "PID Status Label\n42 0 UIKitApplication:dev.lykhoyda.rndevagent.fastrunner[abc][rb-legacy]\n",
                    ),
                );
            }
            _ => unreachable!(),
        }
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let receipt = cleanup_with_runtime(
            &mut mock,
            &repo,
            "borrowed-ios-run",
            None,
            Some((node, runtime)),
        );
        assert_eq!(
            receipt.result,
            if blocker == "core_alive" {
                ReceiptResult::Refused
            } else {
                ReceiptResult::Failed
            },
            "{blocker}"
        );
        assert!(
            receipt.cleanup["simulator"].starts_with("unresolved:"),
            "{blocker}: {}",
            receipt.cleanup["simulator"]
        );
        assert!(
            receipt.cleanup["device_lease"].starts_with("unresolved: retained:"),
            "{blocker}: {}",
            receipt.cleanup["device_lease"]
        );
        assert!(lock.exists(), "{blocker}");
        assert_eq!(
            RunRecord::load(&repo, "borrowed-ios-run")
                .unwrap()
                .resources
                .borrowed_ios_stop(),
            BorrowedIosStop::Pending,
            "{blocker}"
        );
        assert!(!mock.calls.iter().any(|c| matches!(
            c.label.as_str(),
            "fresh-install-admission" | "simctl-shutdown"
        )));
        assert_eq!(mock.remaining(), 0, "{blocker}");
    }

    // Missing candidate directory or runtime context stays unresolved and issues no shutdown.
    for gap in ["missing_directory", "empty_runtime"] {
        let repo = common::temp_repo();
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        if gap == "missing_directory" {
            record.candidate.project_root = repo.join("missing-app");
        }
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let runtime_context = if gap == "empty_runtime" {
            Some((std::path::Path::new(""), runtime))
        } else {
            Some((node, runtime))
        };
        let receipt =
            cleanup_with_runtime(&mut mock, &repo, "borrowed-ios-run", None, runtime_context);
        assert_eq!(receipt.result, ReceiptResult::Failed, "{gap}");
        assert!(
            receipt.cleanup["simulator"].starts_with("unresolved:"),
            "{gap}: {}",
            receipt.cleanup["simulator"]
        );
        assert!(lock.exists(), "{gap}");
        assert_eq!(
            RunRecord::load(&repo, "borrowed-ios-run")
                .unwrap()
                .resources
                .borrowed_ios_stop(),
            BorrowedIosStop::Pending,
            "{gap}"
        );
        assert!(!mock.calls.iter().any(|c| matches!(
            c.label.as_str(),
            "fresh-install-admission" | "simctl-shutdown"
        )));
        assert_eq!(mock.remaining(), 0, "{gap}");
    }

    // 6. Strict admission failure, shutdown failure, readback failure, or save failure retains pending + lease + pr_worktree, then recovers cleanly on retry.
    for fault in [
        "admission_busy",
        "admission_unknown",
        "shutdown_failed",
        "readback_booted",
        "save_failed",
    ] {
        let repo = common::temp_repo();
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        let wt = RunRecord::run_dir(&repo, "borrowed-ios-run").join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        record.resources.pr_worktree = Some(qaren::runrecord::PrWorktreeResource {
            repo_root: repo.to_path_buf(),
            path: wt.clone(),
        });
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let blocked_save = RunRecord::run_dir(&repo, "borrowed-ios-run")
            .join(format!(".run.json.tmp.{}", std::process::id()));

        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        match fault {
            "admission_busy" | "admission_unknown" => {
                script_borrowed_ios_admission(&mut mock, fault.trim_start_matches("admission_"));
            }
            "shutdown_failed" => {
                script_borrowed_ios_admission(&mut mock, "clear");
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&borrowed_ios_inventory("Booted")),
                );
                mock.expect_run(
                    &format!("simctl shutdown {BORROWED_IOS_UDID}"),
                    CmdOutput::failed(1, "shutdown failed"),
                );
            }
            "readback_booted" => {
                script_borrowed_ios_admission(&mut mock, "clear");
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&borrowed_ios_inventory("Booted")),
                );
                mock.expect_run(
                    &format!("simctl shutdown {BORROWED_IOS_UDID}"),
                    CmdOutput::success(""),
                );
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&borrowed_ios_inventory("Booted")),
                );
            }
            "save_failed" => {
                std::fs::create_dir(&blocked_save).unwrap();
                script_borrowed_ios_admission(&mut mock, "clear");
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&borrowed_ios_inventory("Booted")),
                );
                mock.expect_run(
                    &format!("simctl shutdown {BORROWED_IOS_UDID}"),
                    CmdOutput::success(""),
                );
                mock.expect_run(
                    "simctl list devices -j",
                    CmdOutput::success(&borrowed_ios_inventory("Shutdown")),
                );
            }
            _ => unreachable!(),
        }
        let receipt = cleanup_with_runtime(
            &mut mock,
            &repo,
            "borrowed-ios-run",
            None,
            Some((node, runtime)),
        );
        assert_eq!(receipt.result, ReceiptResult::Failed, "{fault}");
        assert!(
            receipt.cleanup["simulator"].starts_with("unresolved:"),
            "{fault}: {}",
            receipt.cleanup["simulator"]
        );
        assert!(
            receipt.cleanup["device_lease"].starts_with("unresolved: retained: simulator"),
            "{fault}: {}",
            receipt.cleanup["device_lease"]
        );
        assert!(
            receipt.cleanup["pr_worktree"].starts_with("unresolved:")
                && receipt.cleanup["pr_worktree"].contains("retained"),
            "{fault}: {}",
            receipt.cleanup["pr_worktree"]
        );
        assert!(lock.exists(), "{fault}");
        assert!(wt.exists(), "{fault}");
        assert_eq!(
            RunRecord::load(&repo, "borrowed-ios-run")
                .unwrap()
                .resources
                .borrowed_ios_stop(),
            BorrowedIosStop::Pending,
            "{fault}"
        );
        assert_eq!(mock.remaining(), 0, "{fault}");
        if fault == "save_failed" {
            std::fs::remove_dir(&blocked_save).unwrap();
        }

        // Retry succeeds (testing both Booted -> ShutDown and AlreadyShutdown recovery).
        let mut retry = MockRunner::new();
        owner_gone(&mut retry);
        script_borrowed_ios_admission(&mut retry, "clear");
        let already_shutdown = fault == "save_failed";
        retry.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&borrowed_ios_inventory(if already_shutdown {
                "Shutdown"
            } else {
                "Booted"
            })),
        );
        if !already_shutdown {
            retry.expect_run(
                &format!("simctl shutdown {BORROWED_IOS_UDID}"),
                CmdOutput::success(""),
            );
            retry.expect_run(
                "simctl list devices -j",
                CmdOutput::success(&borrowed_ios_inventory("Shutdown")),
            );
        }
        std::fs::remove_dir_all(&wt).unwrap();
        retry.expect_run("worktree prune", CmdOutput::success(""));
        let recovered = cleanup_with_runtime(
            &mut retry,
            &repo,
            "borrowed-ios-run",
            None,
            Some((node, runtime)),
        );
        assert_eq!(
            recovered.result,
            ReceiptResult::Cleaned,
            "{fault}: {:?}",
            recovered.failure
        );
        assert_eq!(
            recovered.cleanup["simulator"],
            if already_shutdown {
                "absent"
            } else {
                "removed"
            },
            "{fault}"
        );
        assert_eq!(recovered.cleanup["device_lease"], "removed", "{fault}");
        assert_eq!(recovered.cleanup["pr_worktree"], "absent", "{fault}");
        assert!(!lock.exists(), "{fault}");
        let stored = RunRecord::load(&repo, "borrowed-ios-run").unwrap();
        assert_eq!(
            stored.resources.borrowed_ios_stop(),
            BorrowedIosStop::Completed
        );
        assert!(stored.resources.lease.is_none());
        assert!(stored.resources.pr_worktree.is_none());
        assert_eq!(retry.remaining(), 0, "{fault}");
    }
}

// A simulator data directory holding a dummy log store and one sibling that must survive.
fn log_store_fixture(repo: &std::path::Path) -> std::path::PathBuf {
    let data = repo
        .join("CoreSimulator/Devices")
        .join(BORROWED_IOS_UDID)
        .join("data");
    for file in [
        "var/db/diagnostics/Persist/0.tracev3",
        "var/db/uuidtext/00/x",
    ] {
        let path = data.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "dummy").unwrap();
    }
    data
}

fn inventory_with_data(state: &str, data: Option<&std::path::Path>) -> String {
    let mut inventory: serde_json::Value =
        serde_json::from_str(&borrowed_ios_inventory(state)).unwrap();
    if let Some(data) = data {
        inventory["devices"][BORROWED_IOS_RUNTIME][0]["dataPath"] = data.to_str().unwrap().into();
    }
    inventory.to_string()
}

fn pool_ios_record(repo: &std::path::Path) -> RunRecord {
    let mut record = borrowed_ios_record(repo);
    record.resources.pool_member = true;
    record.resources.arm_borrowed_ios_stop().unwrap();
    record
}

fn stored_stop(repo: &std::path::Path) -> qaren::runrecord::BorrowedIosStop {
    RunRecord::load(repo, "borrowed-ios-run")
        .unwrap()
        .resources
        .borrowed_ios_stop()
}

fn cleanup_pool(mock: &mut MockRunner, repo: &std::path::Path) -> qaren::receipt::Receipt {
    qaren::commands::cleanup::cleanup_with_runtime(
        mock,
        repo,
        "borrowed-ios-run",
        None,
        Some((
            std::path::Path::new("/usr/local/bin/node"),
            std::path::Path::new("/runtime"),
        )),
    )
}

// Admission, then the shutdown's own reads: Booted, shutdown, Shutdown; or Shutdown alone.
fn script_pool_shutdown(mock: &mut MockRunner, booted: bool, data: &std::path::Path) {
    script_borrowed_ios_admission(mock, "clear");
    if booted {
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory_with_data("Booted", Some(data))),
        );
        mock.expect_run(
            &format!("simctl shutdown {BORROWED_IOS_UDID}"),
            CmdOutput::success(""),
        );
    }
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory_with_data("Shutdown", Some(data))),
    );
}

#[test]
fn pool_member_cleanup_removes_its_log_store_after_the_proven_shutdown() {
    for booted in [true, false] {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let record = pool_ios_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        script_pool_shutdown(&mut mock, booted, &data);
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
        );
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Cleaned, "{booted}: {:?}", receipt.cleanup);
        assert_eq!(
            receipt.cleanup["simulator"],
            if booted { "removed" } else { "absent" }
        );
        assert_eq!(receipt.cleanup["simulator_log"], "removed");
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        assert!(!lock.exists());
        assert!(!data.join("var/db/diagnostics").exists());
        assert!(data.join("var/db/uuidtext/00/x").is_file());
        assert_eq!(
            stored_stop(&repo),
            qaren::runrecord::BorrowedIosStop::Completed
        );
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "simctl-shutdown")
                .count(),
            usize::from(booted)
        );
        assert_eq!(mock.remaining(), 0, "{booted}");
    }
}

#[test]
fn pool_member_log_store_removal_failure_keeps_the_stop_pending_until_a_retry_removes_it() {
    let repo = common::temp_repo();
    let data = log_store_fixture(&repo);
    let store = data.join("var/db/diagnostics");
    std::fs::remove_dir_all(&store).unwrap();
    std::fs::write(&store, "dummy").unwrap();
    let record = pool_ios_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    script_pool_shutdown(&mut mock, true, &data);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
    );
    let receipt = cleanup_pool(&mut mock, &repo);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.cleanup["simulator"],
        "unresolved: simulator shut down but its log store was not removed; stop stays pending"
    );
    assert!(
        receipt.cleanup["simulator_log"]
            .starts_with("unresolved: simulator log store could not be removed: "),
        "{}",
        receipt.cleanup["simulator_log"]
    );
    assert!(receipt.cleanup["device_lease"].starts_with("unresolved: retained:"));
    assert!(lock.exists());
    assert_eq!(stored_stop(&repo), qaren::runrecord::BorrowedIosStop::Pending);
    assert_eq!(mock.remaining(), 0);

    std::fs::remove_file(&store).unwrap();
    std::fs::create_dir_all(store.join("Persist")).unwrap();
    std::fs::write(store.join("Persist/0.tracev3"), "dummy").unwrap();
    let mut retry = MockRunner::new();
    owner_gone(&mut retry);
    script_pool_shutdown(&mut retry, false, &data);
    retry.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
    );
    let recovered = cleanup_pool(&mut retry, &repo);
    assert_eq!(recovered.result, ReceiptResult::Cleaned, "{:?}", recovered.cleanup);
    assert_eq!(recovered.cleanup["simulator"], "absent");
    assert_eq!(recovered.cleanup["simulator_log"], "removed");
    assert_eq!(recovered.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert!(!store.exists());
    assert_eq!(retry.remaining(), 0);
}

#[test]
fn pool_member_log_store_is_kept_unless_the_last_read_proves_shutdown_and_names_its_path() {
    for case in ["booted_again", "list_failed", "no_data_path"] {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let record = pool_ios_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        script_pool_shutdown(&mut mock, case == "booted_again", &data);
        let last = match case {
            "booted_again" => CmdOutput::success(&inventory_with_data("Booted", Some(&data))),
            "list_failed" => CmdOutput {
                exit_code: Some(1),
                stdout: inventory_with_data("Shutdown", Some(&data)),
                ..Default::default()
            },
            "no_data_path" => CmdOutput::success(&inventory_with_data("Shutdown", None)),
            _ => unreachable!(),
        };
        mock.expect_run("simctl list devices -j", last);
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Failed, "{case}");
        assert_eq!(
            receipt.cleanup["simulator"],
            if case == "no_data_path" {
                "unresolved: simctl list did not name the simulator's data path; log store retained"
            } else {
                "unresolved: simulator not proven Shutdown before log store removal; simulator retained"
            },
            "{case}"
        );
        assert_eq!(
            receipt.cleanup["simulator_log"], "unresolved: log store retained",
            "{case}"
        );
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file(), "{case}");
        assert!(lock.exists(), "{case}");
        assert_eq!(
            stored_stop(&repo),
            qaren::runrecord::BorrowedIosStop::Pending,
            "{case}"
        );
        assert_eq!(mock.remaining(), 0, "{case}");
    }
}

#[test]
fn pool_member_log_leg_covers_a_completed_stop_a_failed_save_and_an_unarmed_stop() {
    // A completed stop cleaned up again touches nothing.
    {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let mut record = pool_ios_record(&repo);
        record
            .resources
            .complete_borrowed_ios_stop(BORROWED_IOS_UDID)
            .unwrap();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Cleaned);
        assert_eq!(receipt.cleanup["simulator"], "absent");
        assert_eq!(receipt.cleanup["simulator_log"], "absent");
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file());
        assert!(!mock.calls.iter().any(|c| c.label.starts_with("simctl")));
        assert_eq!(mock.remaining(), 0);
    }
    // A failed save after the removal: the store is gone, the stop and the lease stay.
    {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let record = pool_ios_record(&repo);
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let blocked_save = RunRecord::run_dir(&repo, "borrowed-ios-run")
            .join(format!(".run.json.tmp.{}", std::process::id()));
        std::fs::create_dir(&blocked_save).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        script_pool_shutdown(&mut mock, false, &data);
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
        );
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Failed);
        assert!(
            receipt.cleanup["simulator"]
                .starts_with("unresolved: simulator stop completed but the run record could not be persisted"),
            "{}",
            receipt.cleanup["simulator"]
        );
        assert_eq!(receipt.cleanup["simulator_log"], "removed");
        assert!(lock.exists());
        assert!(!data.join("var/db/diagnostics").exists());
        assert_eq!(mock.remaining(), 0);
        std::fs::remove_dir(&blocked_save).unwrap();
    }
    // A prepare that failed before arming its stop never booted the member.
    {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let mut record = borrowed_ios_record(&repo);
        record.resources.pool_member = true;
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Cleaned);
        assert_eq!(receipt.cleanup["simulator"], "kept");
        assert_eq!(receipt.cleanup["simulator_log"], "kept");
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file());
        assert!(!mock.calls.iter().any(|c| c.label.starts_with("simctl")));
        assert_eq!(mock.remaining(), 0);
    }
}

// A borrowed simulator whose run asked for its log store's removal with --shutdown-device-on-exit.
fn owed_ios_record(repo: &std::path::Path) -> RunRecord {
    let mut record = borrowed_ios_record(repo);
    record.resources.clear_log_on_stop = true;
    record.resources.arm_borrowed_ios_stop().unwrap();
    record
}

fn stored_log_cleared(repo: &std::path::Path) -> bool {
    RunRecord::load(repo, "borrowed-ios-run")
        .unwrap()
        .resources
        .simulator_log_cleared
}

#[test]
fn the_owner_alive_return_reports_each_records_log_leg_without_touching_the_store() {
    // The leg comes from the record alone: no command, no save, the store untouched.
    let records: [(&str, fn(&std::path::Path) -> RunRecord, &str); 7] = [
        ("pending_owed", owed_ios_record, "unresolved: log store retained with the simulator"),
        (
            "pending_not_owed",
            |repo| {
                let mut record = borrowed_ios_record(repo);
                record.resources.arm_borrowed_ios_stop().unwrap();
                record
            },
            "kept",
        ),
        (
            "completed_cleared",
            |repo| {
                let mut record = owed_ios_record(repo);
                record
                    .resources
                    .complete_borrowed_ios_stop(BORROWED_IOS_UDID)
                    .unwrap();
                record.resources.simulator_log_cleared = true;
                record
            },
            "absent",
        ),
        (
            "completed_not_cleared",
            |repo| {
                let mut record = borrowed_ios_record(repo);
                record.resources.arm_borrowed_ios_stop().unwrap();
                record
                    .resources
                    .complete_borrowed_ios_stop(BORROWED_IOS_UDID)
                    .unwrap();
                record
            },
            "kept",
        ),
        ("pool_pending", pool_ios_record, "unresolved: log store retained with the simulator"),
        (
            "pool_not_armed",
            |repo| {
                let mut record = borrowed_ios_record(repo);
                record.resources.pool_member = true;
                record
            },
            "kept",
        ),
        (
            "pool_completed",
            |repo| {
                let mut record = pool_ios_record(repo);
                record
                    .resources
                    .complete_borrowed_ios_stop(BORROWED_IOS_UDID)
                    .unwrap();
                record
            },
            "absent",
        ),
    ];
    for (name, build, leg) in records {
        for owner_case in ["alive", "unknown_ps"] {
            let repo = common::temp_repo();
            let data = log_store_fixture(&repo);
            build(&repo).save(&repo).unwrap();
            let before = std::fs::read(RunRecord::path(&repo, "borrowed-ios-run")).unwrap();
            let mut mock = MockRunner::new();
            if owner_case == "alive" {
                mock.expect_run(
                    "ps -p 999 -o lstart=",
                    CmdOutput::success("Wed Aug 12 15:00:00 2026\n"),
                );
                mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S\n"));
            } else {
                mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
            }
            let receipt = cleanup_pool(&mut mock, &repo);
            assert_eq!(receipt.result, ReceiptResult::Refused, "{name} {owner_case}");
            assert_eq!(receipt.cleanup["simulator_log"], leg, "{name} {owner_case}");
            assert_eq!(
                std::fs::read(RunRecord::path(&repo, "borrowed-ios-run")).unwrap(),
                before,
                "{name} {owner_case}"
            );
            assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file());
            assert!(!mock.calls.iter().any(|c| c.label.starts_with("simctl")));
            assert_eq!(mock.remaining(), 0, "{name} {owner_case}");
        }
    }
}

#[test]
fn every_guard_before_the_shutdown_leaves_an_owed_log_store_with_the_simulator() {
    for (owed, guard) in [false, true].into_iter().flat_map(|owed| {
        ["lease_not_held", "recorder_unproven", "identity_mismatch"].map(move |g| (owed, g))
    }) {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let mut record = if owed {
            owed_ios_record(&repo)
        } else {
            pool_ios_record(&repo)
        };
        match guard {
            "lease_not_held" => {
                std::fs::remove_dir_all(&record.resources.lease.as_ref().unwrap().lock_dir)
                    .unwrap();
            }
            "recorder_unproven" => {
                record.resources.recorder = Some(qaren::runrecord::RecorderResource {
                    pid: None,
                    birth: None,
                    pulled_sha256: None,
                    kind: qaren::runrecord::RecorderKind::IosSimulator,
                    device: BORROWED_IOS_UDID.into(),
                    output: repo.join("clip.mov"),
                });
            }
            // A non-canonical identity with an armed stop is refused at load; this is the next identity guard.
            "identity_mismatch" => {
                record.scenario.ios.as_mut().unwrap().runtime =
                    "com.apple.CoreSimulator.SimRuntime.iOS-26-4".into();
            }
            _ => unreachable!(),
        }
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup_pool(&mut mock, &repo);
        let simulator = receipt.cleanup.get("simulator").cloned().unwrap_or_default();
        assert!(
            simulator.starts_with("refused:") || simulator.starts_with("unresolved:"),
            "{guard}: {:?} {:?}",
            receipt.cleanup,
            receipt.failure
        );
        assert_eq!(
            receipt.cleanup["simulator_log"], "unresolved: log store retained with the simulator",
            "{guard}"
        );
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file(), "{guard}");
        assert!(!mock.calls.iter().any(|c| c.label.starts_with("simctl")), "{guard}");
        assert_eq!(stored_stop(&repo), qaren::runrecord::BorrowedIosStop::Pending, "{guard}");
        assert_eq!(mock.remaining(), 0, "{guard}");
    }
}

#[test]
fn a_borrowed_log_store_is_kept_without_a_recorded_removal_request() {
    // --device with no stop armed.
    {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let record = borrowed_ios_record(&repo);
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Cleaned);
        assert_eq!(receipt.cleanup["simulator"], "kept");
        assert_eq!(receipt.cleanup["simulator_log"], "kept");
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file());
        assert_eq!(mock.remaining(), 0);
    }
    // A pending stop on a record of an older QaReN: no pool_member and no clear_log_on_stop key.
    {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let mut record = borrowed_ios_record(&repo);
        record.resources.arm_borrowed_ios_stop().unwrap();
        record.save(&repo).unwrap();
        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(RunRecord::path(&repo, "borrowed-ios-run")).unwrap())
                .unwrap();
        for key in ["pool_member", "clear_log_on_stop", "simulator_log_cleared"] {
            assert!(stored["resources"].get(key).is_none(), "{key}");
        }
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        script_pool_shutdown(&mut mock, true, &data);
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Cleaned, "{:?}", receipt.cleanup);
        assert_eq!(receipt.cleanup["simulator"], "removed");
        assert_eq!(receipt.cleanup["simulator_log"], "kept");
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file());
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "simctl-list")
                .count(),
            2
        );
        assert_eq!(
            stored_stop(&repo),
            qaren::runrecord::BorrowedIosStop::Completed
        );
        assert!(!stored_log_cleared(&repo));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn a_requested_borrowed_log_store_removal_follows_the_proven_shutdown() {
    for (pool, booted) in [(false, true), (false, false), (true, true)] {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let sibling = repo.join("CoreSimulator/Devices/OTHER/data/var/db/diagnostics/0.tracev3");
        std::fs::create_dir_all(sibling.parent().unwrap()).unwrap();
        std::fs::write(&sibling, "dummy").unwrap();
        let record = if pool {
            pool_ios_record(&repo)
        } else {
            owed_ios_record(&repo)
        };
        let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        script_pool_shutdown(&mut mock, booted, &data);
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
        );
        let receipt = cleanup_pool(&mut mock, &repo);
        let case = format!("pool={pool} booted={booted}");
        assert_eq!(receipt.result, ReceiptResult::Cleaned, "{case}: {:?}", receipt.cleanup);
        assert_eq!(
            receipt.cleanup["simulator"],
            if booted { "removed" } else { "absent" },
            "{case}"
        );
        assert_eq!(receipt.cleanup["simulator_log"], "removed", "{case}");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
        assert!(!lock.exists(), "{case}");
        assert!(!data.join("var/db/diagnostics").exists(), "{case}");
        assert!(data.join("var/db/uuidtext/00/x").is_file(), "{case}");
        assert!(sibling.is_file(), "{case}");
        assert_eq!(
            stored_stop(&repo),
            qaren::runrecord::BorrowedIosStop::Completed,
            "{case}"
        );
        // A pool member's record stays as before: neither new key is written.
        assert_eq!(stored_log_cleared(&repo), !pool, "{case}");
        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(RunRecord::path(&repo, "borrowed-ios-run")).unwrap())
                .unwrap();
        assert_eq!(stored["resources"].get("clear_log_on_stop").is_some(), !pool, "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
    }
}

#[test]
fn a_failed_requested_removal_keeps_the_stop_pending_until_a_retry_removes_it() {
    let repo = common::temp_repo();
    let data = log_store_fixture(&repo);
    let store = data.join("var/db/diagnostics");
    std::fs::remove_dir_all(&store).unwrap();
    std::fs::write(&store, "dummy").unwrap();
    let record = owed_ios_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    script_pool_shutdown(&mut mock, true, &data);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
    );
    let receipt = cleanup_pool(&mut mock, &repo);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.cleanup["simulator"],
        "unresolved: simulator shut down but its log store was not removed; stop stays pending"
    );
    assert!(
        receipt.cleanup["simulator_log"]
            .starts_with("unresolved: simulator log store could not be removed: "),
        "{}",
        receipt.cleanup["simulator_log"]
    );
    assert!(lock.exists());
    assert_eq!(stored_stop(&repo), qaren::runrecord::BorrowedIosStop::Pending);
    assert!(!stored_log_cleared(&repo));
    assert_eq!(mock.remaining(), 0);

    std::fs::remove_file(&store).unwrap();
    std::fs::create_dir_all(store.join("Persist")).unwrap();
    std::fs::write(store.join("Persist/0.tracev3"), "dummy").unwrap();
    let mut retry = MockRunner::new();
    owner_gone(&mut retry);
    script_pool_shutdown(&mut retry, false, &data);
    retry.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
    );
    let recovered = cleanup_pool(&mut retry, &repo);
    assert_eq!(recovered.result, ReceiptResult::Cleaned, "{:?}", recovered.cleanup);
    assert_eq!(recovered.cleanup["simulator"], "absent");
    assert_eq!(recovered.cleanup["simulator_log"], "removed");
    assert!(!lock.exists());
    assert!(!store.exists());
    assert_eq!(stored_stop(&repo), qaren::runrecord::BorrowedIosStop::Completed);
    assert!(stored_log_cleared(&repo));
    assert_eq!(retry.remaining(), 0);
}

#[test]
fn a_requested_removal_needs_a_last_read_that_proves_shutdown_and_names_the_path() {
    for case in ["booted_again", "list_failed", "no_data_path"] {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        owed_ios_record(&repo).save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        script_pool_shutdown(&mut mock, case == "booted_again", &data);
        let last = match case {
            "booted_again" => CmdOutput::success(&inventory_with_data("Booted", Some(&data))),
            "list_failed" => CmdOutput {
                exit_code: Some(1),
                stdout: inventory_with_data("Shutdown", Some(&data)),
                ..Default::default()
            },
            "no_data_path" => CmdOutput::success(&inventory_with_data("Shutdown", None)),
            _ => unreachable!(),
        };
        mock.expect_run("simctl list devices -j", last);
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Failed, "{case}");
        assert!(receipt.cleanup["simulator"].starts_with("unresolved:"), "{case}");
        assert_eq!(
            receipt.cleanup["simulator_log"], "unresolved: log store retained",
            "{case}"
        );
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file(), "{case}");
        assert_eq!(
            stored_stop(&repo),
            qaren::runrecord::BorrowedIosStop::Pending,
            "{case}"
        );
        assert!(!stored_log_cleared(&repo), "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
    }
}

#[test]
fn a_completed_borrowed_stop_reports_its_recorded_log_leg_without_a_new_removal() {
    for (name, owed, cleared, pool, leg) in [
        ("cleared", true, true, false, "absent"),
        ("not_cleared", false, false, false, "kept"),
        ("pool", false, false, true, "absent"),
    ] {
        let repo = common::temp_repo();
        let data = log_store_fixture(&repo);
        let mut record = borrowed_ios_record(&repo);
        record.resources.pool_member = pool;
        record.resources.clear_log_on_stop = owed;
        record.resources.arm_borrowed_ios_stop().unwrap();
        record
            .resources
            .complete_borrowed_ios_stop(BORROWED_IOS_UDID)
            .unwrap();
        record.resources.simulator_log_cleared = cleared;
        record.save(&repo).unwrap();
        let mut mock = MockRunner::new();
        owner_gone(&mut mock);
        let receipt = cleanup_pool(&mut mock, &repo);
        assert_eq!(receipt.result, ReceiptResult::Cleaned, "{name}");
        assert_eq!(receipt.cleanup["simulator"], "absent", "{name}");
        assert_eq!(receipt.cleanup["simulator_log"], leg, "{name}");
        assert!(data.join("var/db/diagnostics/Persist/0.tracev3").is_file(), "{name}");
        assert!(!mock.calls.iter().any(|c| c.label.starts_with("simctl")), "{name}");
        assert_eq!(mock.remaining(), 0, "{name}");
    }
}

// Every save fails while `blocked` exists; the first clock read after the store is gone lifts it,
// so the completion save fails and the cleanup's final save writes the reverted record.
struct LiftBlockAfterRemoval {
    mock: MockRunner,
    blocked: std::path::PathBuf,
    store: std::path::PathBuf,
}

impl Runner for LiftBlockAfterRemoval {
    fn env_var(&self, name: &str) -> Option<String> {
        self.mock.env_var(name)
    }
    fn execute(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        interruptible: bool,
    ) -> CmdOutput {
        self.mock.execute(spec, interruptible)
    }
    fn execute_private(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.mock.execute_private(spec, input, interruptible)
    }
    fn spawn_group_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<Spawned> {
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.mock.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        if !self.store.exists() && self.blocked.exists() {
            std::fs::remove_dir(&self.blocked).unwrap();
        }
        self.mock.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
}

#[test]
fn a_failed_save_after_a_requested_removal_reverts_the_record_and_the_retry_completes_it() {
    let repo = common::temp_repo();
    let data = log_store_fixture(&repo);
    let record = owed_ios_record(&repo);
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    record.save(&repo).unwrap();
    let blocked_save = RunRecord::run_dir(&repo, "borrowed-ios-run")
        .join(format!(".run.json.tmp.{}", std::process::id()));
    std::fs::create_dir(&blocked_save).unwrap();
    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    script_pool_shutdown(&mut mock, false, &data);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
    );
    let mut runner = LiftBlockAfterRemoval {
        mock,
        blocked: blocked_save.clone(),
        store: data.join("var/db/diagnostics"),
    };
    let receipt = qaren::commands::cleanup::cleanup_with_runtime(
        &mut runner,
        &repo,
        "borrowed-ios-run",
        None,
        Some((
            std::path::Path::new("/usr/local/bin/node"),
            std::path::Path::new("/runtime"),
        )),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(
        receipt.cleanup["simulator"]
            .starts_with("unresolved: simulator stop completed but the run record could not be persisted"),
        "{}",
        receipt.cleanup["simulator"]
    );
    assert_eq!(receipt.cleanup["simulator_log"], "removed");
    assert!(lock.exists());
    assert!(!data.join("var/db/diagnostics").exists());
    assert_eq!(runner.mock.remaining(), 0);
    // The cleanup's final save landed after the block was lifted: the stored record is the reverted one.
    assert!(!blocked_save.exists());
    assert_eq!(stored_stop(&repo), qaren::runrecord::BorrowedIosStop::Pending);
    assert!(!stored_log_cleared(&repo));

    let mut retry = MockRunner::new();
    owner_gone(&mut retry);
    script_pool_shutdown(&mut retry, false, &data);
    retry.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory_with_data("Shutdown", Some(&data))),
    );
    let recovered = cleanup_pool(&mut retry, &repo);
    assert_eq!(recovered.result, ReceiptResult::Cleaned, "{:?}", recovered.cleanup);
    assert_eq!(recovered.cleanup["simulator"], "absent");
    assert_eq!(recovered.cleanup["simulator_log"], "absent");
    assert!(!lock.exists());
    assert_eq!(stored_stop(&repo), qaren::runrecord::BorrowedIosStop::Completed);
    assert!(stored_log_cleared(&repo));
    assert_eq!(retry.remaining(), 0);
}

#[test]
fn crashed_pool_creation_deletes_the_owned_simulator_and_releases_the_creation_lock() {
    let repo = common::temp_repo();
    let run_id = "pool-crash-run";
    let mut record = common::base_record(
        &repo,
        &common::ios_scenario_yaml(8791),
        run_id,
        Phase::Failed,
    );
    let name = format!("qaren-pool-{run_id}");
    record.resources.ios_simulator = Some(IosSimResource {
        udid: BORROWED_IOS_UDID.into(),
        name: name.clone(),
        device_type: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro".into(),
        runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-4".into(),
        ..Default::default()
    });
    let lease = qaren::lease::acquire(
        &mut MockRunner::new(),
        &repo.join("locks"),
        qaren::scenario::Platform::Ios,
        BORROWED_IOS_UDID,
        run_id,
        None,
    )
    .unwrap();
    record.resources.lease = Some(lease.clone());
    let holder = qaren::buildplan::LockHolder {
        holder: format!("qaren-{run_id}"),
        run_id: run_id.into(),
        identity: None,
        at: "2026-10-22T00:00:00Z".into(),
        home: None,
        qaren_home: None,
        group: None,
    };
    let pool_root = repo.join(".pool");
    assert!(matches!(
        qaren::buildplan::claim_lock(
            &mut MockRunner::new(),
            &pool_root,
            "create-ios",
            &holder,
            qaren::buildplan::LockPolicy::Strict,
        ),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    record.resources.pool_create_lock = Some(qaren::runrecord::BuildLockResource {
        lock_dir: pool_root.join("create-ios"),
        holder: holder.holder.clone(),
    });
    record.save(&repo).unwrap();
    let inventory =
        serde_json::json!({"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-4": [{
            "udid": BORROWED_IOS_UDID, "name": name, "state": "Shutdown", "isAvailable": true,
            "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
        }]}})
        .to_string();

    let mut mock = MockRunner::new();
    owner_gone(&mut mock);
    mock.expect_run("simctl list devices -j", CmdOutput::success(&inventory));
    mock.expect_run(
        &format!("simctl delete {BORROWED_IOS_UDID}"),
        CmdOutput::success(""),
    );
    let receipt = cleanup(&mut mock, &repo, run_id);

    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{}",
        receipt.to_json()
    );
    assert!(receipt.cleanup["simulator"].starts_with("removed"));
    assert_eq!(receipt.cleanup["pool_create_lock"], "removed");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    assert!(!pool_root.join("create-ios").exists());
    assert!(!lease.lock_dir.exists());
}

#[test]
fn cleanup_never_releases_the_pool_creation_lock_of_a_live_creator() {
    // Lock claimed before the pending simulator is recorded, and after it.
    for pending_simulator in [false, true] {
        let repo = common::temp_repo();
        let run_id = "pool-creating-run";
        let mut record = common::base_record(
            &repo,
            &common::ios_scenario_yaml(8791),
            run_id,
            Phase::DepsInstalled,
        );
        if pending_simulator {
            record.resources.ios_simulator = Some(IosSimResource {
                udid: String::new(),
                name: format!("qaren-pool-{run_id}"),
                device_type: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro".into(),
                runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-4".into(),
                ..Default::default()
            });
        }
        let holder = qaren::buildplan::LockHolder {
            holder: format!("qaren-{run_id}"),
            run_id: run_id.into(),
            identity: None,
            at: "2026-10-27T00:00:00Z".into(),
            home: None,
            qaren_home: None,
            group: None,
        };
        let pool_root = repo.join(".pool");
        assert!(matches!(
            qaren::buildplan::claim_lock(
                &mut MockRunner::new(),
                &pool_root,
                "create-ios",
                &holder,
                qaren::buildplan::LockPolicy::Strict,
            ),
            qaren::buildplan::LockOutcome::Claimed { .. }
        ));
        record.resources.pool_create_lock = Some(qaren::runrecord::BuildLockResource {
            lock_dir: pool_root.join("create-ios"),
            holder: holder.holder.clone(),
        });
        record.save(&repo).unwrap();
        let before = std::fs::read(RunRecord::path(&repo, run_id)).unwrap();

        let mut mock = MockRunner::new();
        mock.expect_run(
            "ps -p 999 -o lstart=",
            CmdOutput::success("Wed Aug 12 15:00:00 2026"),
        );
        mock.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));
        let receipt = cleanup(&mut mock, &repo, run_id);

        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "pending_simulator={pending_simulator}: {}",
            receipt.to_json()
        );
        assert_eq!(mock.remaining(), 0, "pending_simulator={pending_simulator}");
        assert!(
            !mock.calls.iter().any(|c| c.rendered().contains("simctl")),
            "pending_simulator={pending_simulator}"
        );
        assert_eq!(
            qaren::buildplan::read_holder(&pool_root.join("create-ios"))
                .unwrap()
                .run_id,
            run_id,
            "pending_simulator={pending_simulator}"
        );
        assert_eq!(
            std::fs::read(RunRecord::path(&repo, run_id)).unwrap(),
            before,
            "pending_simulator={pending_simulator}"
        );
    }
}

// Two runs in different QaReN homes can share a run id. Cleaning the one whose claim lost never releases the lock
// the other holds, because each claim's holder carries its own random part.
#[test]
fn cleanup_of_a_run_never_releases_an_install_lock_another_run_with_the_same_id_holds() {
    use qaren::runrecord::BuildLockResource;
    let repo = common::temp_repo();
    let mut record = common::base_record(&repo, &common::ios_scenario_yaml(8791), "deps-run", Phase::Failed);
    let lock_dir = repo.join("locks/deps-install-0123456789abcdef");
    record.resources.build_lock = Some(BuildLockResource {
        lock_dir: lock_dir.clone(),
        holder: "deps-install-deps-run-aaaaaaaaaaaa".into(),
    });
    std::fs::create_dir_all(&lock_dir).unwrap();
    let winner = qaren::buildplan::LockHolder {
        holder: "deps-install-deps-run-bbbbbbbbbbbb".into(),
        run_id: "deps-run".into(),
        identity: None,
        at: "now".into(),
        home: None,
        qaren_home: Some(repo.join("other-home")),
        group: None,
    };
    qaren::buildplan::save_json(&lock_dir.join("holder.json"), &winner).unwrap();
    record.save(&repo).unwrap();

    let mut mock = MockRunner::new();
    mock.expect_run("ps -p 999 -o lstart=", CmdOutput::success(""));
    let receipt = cleanup(&mut mock, &repo, "deps-run");
    assert!(lock_dir.is_dir(), "{:?}", receipt.cleanup);
    assert_eq!(qaren::buildplan::read_holder(&lock_dir).unwrap().holder, winner.holder);
    assert_eq!(mock.remaining(), 0);
}

// An npm install's lock is the run's build lock while the install runs. Cleanup leaves the run alone while
// its qaren process is alive, keeps the lock while the installer group is not proven gone, and releases it once it is.
#[test]
fn an_interrupted_dependency_install_keeps_its_install_lock_until_the_installer_group_is_gone() {
    use qaren::runrecord::BuildLockResource;
    let repo = common::temp_repo();
    let mut record = common::base_record(&repo, &common::ios_scenario_yaml(8791), "deps-run", Phase::Created);
    record.resources.begin_build().unwrap();
    record
        .resources
        .record_build_spawned(5000, Some(common::identity(5000, LSTART)))
        .unwrap();
    let lock_dir = repo.join("locks/deps-install-0123456789abcdef");
    let holder = "deps-install-deps-run-0123456789ab";
    record.resources.build_lock = Some(BuildLockResource {
        lock_dir: lock_dir.clone(),
        holder: holder.into(),
    });
    std::fs::create_dir_all(&lock_dir).unwrap();
    qaren::buildplan::save_json(
        &lock_dir.join("holder.json"),
        &qaren::buildplan::LockHolder {
            holder: holder.into(),
            run_id: "deps-run".into(),
            identity: None,
            at: "now".into(),
            home: None,
            qaren_home: None,
            group: Some(5000),
        },
    )
    .unwrap();
    record.save(&repo).unwrap();
    let saved = std::fs::read(RunRecord::path(&repo, "deps-run")).unwrap();

    let mut live = MockRunner::new();
    live.expect_run("ps -p 999 -o lstart=", CmdOutput::success("Wed Aug 12 15:00:00 2026"));
    live.expect_run("ps -p 999 -o stat=", CmdOutput::success("S"));
    let receipt = cleanup(&mut live, &repo, "deps-run");
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.cleanup["build_lock"],
        "refused: the run's qaren process is alive or unproven gone"
    );
    assert!(!live.calls.iter().any(|c| c.program == "kill" || c.rendered().contains("ps -A")));
    assert_eq!(std::fs::read(RunRecord::path(&repo, "deps-run")).unwrap(), saved);
    assert!(lock_dir.exists());
    assert_eq!(live.remaining(), 0);

    let mut mock = MockRunner::new();
    mock.expect_run("ps -p 999 -o lstart=", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::failed(1, "denied"));
    let receipt = cleanup(&mut mock, &repo, "deps-run");
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.cleanup["build_lock"],
        "unresolved: build process cleanup is unproven; build lock retained"
    );
    assert!(lock_dir.exists());
    assert_eq!(mock.remaining(), 0);

    let mut recovery = MockRunner::new();
    recovery.expect_run("ps -p 999 -o lstart=", CmdOutput::success(""));
    recovery.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt = cleanup(&mut recovery, &repo, "deps-run");
    assert_eq!(receipt.result, ReceiptResult::Cleaned, "{:?}", receipt.cleanup);
    assert_eq!(receipt.cleanup["build_lock"], "removed");
    assert!(!lock_dir.exists());
    assert_eq!(recovery.remaining(), 0);
}

// A qaren that cannot be proven gone may still be waiting for its installer, so an install lock stops the whole cleanup
// before the installer's group is looked at, and so does any recorded qaren. Only without one does another build lock
// keep itself and the lease while the group is settled.
#[test]
fn an_unproven_owner_stops_the_whole_cleanup_when_recorded_or_during_a_dependency_install() {
    for (lock_name, installing) in [("deps-install-0123456789abcdef", true), ("native-build-ios", false)] {
        for owner in ["unreadable", "unrecorded"] {
            let repo = common::temp_repo();
            let mut record = common::base_record(&repo, &common::ios_scenario_yaml(8791), "core-run", Phase::Created);
            let lease = hold_only(&mut record, &repo, "device_lease");
            let lock = claim_build_lock(&mut record, &repo, lock_name);
            record.resources.begin_build().unwrap();
            record
                .resources
                .record_build_spawned(5000, Some(common::identity(5000, LSTART)))
                .unwrap();
            let mut mock = MockRunner::new();
            let stopped = installing || owner == "unreadable";
            if owner == "unreadable" {
                mock.expect_run("ps -p 999 -o lstart=", CmdOutput::failed(1, "ps denied"));
            } else {
                record.prepare = None;
            }
            if !stopped {
                mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
            }
            record.save(&repo).unwrap();
            let before = std::fs::read(RunRecord::path(&repo, "core-run")).unwrap();

            let receipt = cleanup(&mut mock, &repo, "core-run");

            let case = format!("{lock_name}, owner {owner}: {:?}", receipt.cleanup);
            assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
            assert!(lock.exists() && lease.exists(), "{case}");
            let after = std::fs::read(RunRecord::path(&repo, "core-run")).unwrap();
            assert_eq!(after == before, stopped, "{case}");
            let expected: &[(&str, &str)] = match (installing, owner) {
                (true, _) => &[("build_lock", OWNER_REFUSAL)],
                (false, "unreadable") => &[("device_lease", OWNER_REFUSAL)],
                _ => &[("build_process", "absent"), ("device_lease", OWNER_REFUSAL), ("build_lock", OWNER_REFUSAL)],
            };
            let expected = expected.iter().map(|(leg, outcome)| (leg.to_string(), outcome.to_string()));
            assert_eq!(receipt.cleanup, expected.collect(), "{case}");
            assert_eq!(mock.remaining(), 0, "{case}");
        }
    }
}
