use super::*;
use crate::candidate::Candidate;
use crate::runrecord::{BorrowedDeviceResource, Resources, RUN_SCHEMA};
use crate::scenario::{AndroidDeviceSpec, CandidateSpec, Scenario};

// `qaren cleanup --remove-runner --device <serial>`: stop and uninstall QaReN's two runner apps on
// one phone and nothing else, under the device lease and USB claim a check takes. Its run record
// lets `qaren cleanup <run-id>` finish what one attempt leaves behind.
pub fn remove_runner(
    runner: &mut dyn Runner,
    runs_root: &Path,
    lock_root: &Path,
    android_home: Option<&str>,
    serial: &str,
) -> Receipt {
    let mut run_id = None;
    match remove(
        runner,
        runs_root,
        lock_root,
        android_home,
        serial,
        &mut run_id,
    ) {
        Ok(receipt) => receipt,
        Err(failure) => {
            let target = run_id.unwrap_or_else(|| "remove-runner".to_string());
            let mut receipt = Receipt::new(
                "cleanup",
                &target,
                ReceiptResult::Refused,
                &failure.phase,
                timefmt::iso8601_utc(runner.now_epoch_ms()),
            );
            receipt.next_action = failure.next_action.to_string();
            receipt.failure = Some(failure);
            receipt.commands_executed = runner.commands_executed();
            receipt
        }
    }
}

fn remove(
    runner: &mut dyn Runner,
    runs_root: &Path,
    lock_root: &Path,
    android_home: Option<&str>,
    serial: &str,
    run_id_out: &mut Option<String>,
) -> Result<Receipt, Failure> {
    if !android::is_physical_serial(serial) || crate::scenario::is_emulator_serial(serial) {
        return Err(Failure::new(
            "device",
            FailureCode::DeviceUnavailable,
            format!("{serial:?} is not a USB phone serial; --remove-runner removes the runner apps from a phone only"),
            "pass the phone's serial from `adb devices` as --device; an emulator keeps the runner apps",
        ));
    }
    let started_ms = runner.now_epoch_ms();
    let mut server_started = None;
    let device =
        crate::run::borrow_android(runner, Some(serial), android_home, &mut server_started)?;
    let Some(borrowed) = device
        .android
        .clone()
        .filter(|a| a.physical && a.serial == serial)
    else {
        return Err(Failure::new(
            "device",
            FailureCode::DeviceUnavailable,
            format!("{serial} is not an attached USB phone"),
            "connect the phone over USB, then re-run",
        ));
    };
    let mut claim = crate::run::claim_run_dir(
        runs_root,
        &format!("remove-runner-{}", timefmt::compact_utc(started_ms)),
    )?;
    let run_id = claim.run_id.clone();
    *run_id_out = Some(run_id.clone());
    let Some(identity) = crate::runrecord::capture_pid_identity(runner, std::process::id() as i32)
    else {
        return Err(crate::lease::owner_unproven());
    };
    let lease = crate::lease::try_acquire(
        runner,
        lock_root,
        Platform::Android,
        &device.id,
        &run_id,
        Some(identity.clone()),
    )
    .map_err(|busy| busy.failure)?;
    let mut record = runner_removal_record(
        &run_id,
        started_ms,
        Some(identity),
        &device.name,
        &borrowed,
        android_home,
    );
    record.resources.lease = Some(lease.clone());
    if let Err(failure) = record.save(runs_root) {
        return Err(crate::lease::release_or_annotate(&lease, failure));
    }
    claim.record_owned = true;

    let mut outcomes: Vec<(String, Outcome)> = Vec::new();
    let claimed = crate::commands::prepare::claim_usb_device_for(
        runner,
        &mut record,
        runs_root,
        lock_root,
        &borrowed.serial,
    );
    let refusal = match claimed {
        Ok(_) => {
            // Only a held claim lets the release below address the phone.
            record.resources.android_runner_removal = true;
            match record.save(runs_root) {
                Ok(()) => None,
                Err(failure) => {
                    record.resources.android_runner_removal = false;
                    Some(failure)
                }
            }
        }
        Err(failure) => Some(failure),
    };
    outcomes.extend(release_borrowed_android(runner, &record));
    outcomes.extend(release_runner_packages(
        runner,
        &mut record,
        runs_root,
        &outcomes,
        false,
    ));
    release_borrowed_phone_claim(&mut record, runs_root, &mut outcomes);
    let unclean = unclean_legs(&outcomes);
    let lease_outcome = if unclean.is_empty() {
        release_lease_outcome(crate::lease::release(&lease))
    } else {
        retained_lease_outcome(&unclean, &run_id)
    };
    if lease_outcome.clean() {
        record.resources.lease = None;
    }
    outcomes.push(("device_lease".to_string(), lease_outcome));
    let mut receipt = finish_cleanup(
        runner,
        runs_root,
        &run_id,
        None,
        &mut record,
        outcomes,
        true,
    );
    if let Some(port) = server_started {
        let (key, note) = crate::run::adb_server_note(port);
        receipt.outcomes.insert(key, note);
    }
    if let Some(failure) = refusal {
        receipt.result = ReceiptResult::Refused;
        receipt.next_action = failure.next_action.to_string();
        receipt.failure = Some(failure);
    }
    Ok(receipt)
}

fn runner_removal_record(
    run_id: &str,
    started_ms: u64,
    identity: Option<PidIdentity>,
    model: &str,
    borrowed: &crate::runrecord::BorrowedAndroid,
    android_home: Option<&str>,
) -> RunRecord {
    let [_, runner_app] = android::RUNNER_PACKAGES;
    let scenario = Scenario {
        schema: "qaren/1".to_string(),
        name: "remove-runner".to_string(),
        platform: Platform::Android,
        candidate: CandidateSpec {
            project_root: String::new(),
            app_id: runner_app.to_string(),
            revision: String::new(),
            worktree: None,
            dev_client_scheme: None,
        },
        metro: None,
        ios: None,
        android: None,
        android_usb: None,
        android_emulator: None,
        android_device: Some(AndroidDeviceSpec {
            serial: borrowed.serial.clone(),
            model: model.to_string(),
        }),
        build: Default::default(),
        deps: Default::default(),
        deadlines: Default::default(),
    };
    let mut resources = Resources::default();
    resources.device_borrowed = true;
    resources.adb_path = android_home.map(android::adb_path);
    resources.adb_local_serial = Some(borrowed.serial.clone());
    resources.android_device = Some(BorrowedDeviceResource {
        serial: borrowed.serial.clone(),
        model: model.to_string(),
        server_port: borrowed.server_port,
        api_level: borrowed.api_level,
        abi: borrowed.abi.clone(),
    });
    RunRecord {
        schema: RUN_SCHEMA.to_string(),
        run_id: run_id.to_string(),
        created_at: timefmt::iso8601_utc(started_ms),
        machine: None,
        scenario,
        scenario_path: std::path::PathBuf::new(),
        scenario_sha256: crate::candidate::sha256_hex(b""),
        plan_sha256: None,
        plan_marker_lines: None,
        candidate: Candidate {
            repo_root: std::path::PathBuf::new(),
            project_root: std::path::PathBuf::new(),
            app_root: None,
            app_id: runner_app.to_string(),
            git_sha: String::new(),
            git_dirty: false,
            lockfile_sha256: None,
            worktree_fingerprint: None,
            package_manager: None,
        },
        phase: Phase::Created,
        substage: None,
        prepare: identity,
        build: None,
        handoff: None,
        resources,
        failure: None,
        history: Vec::new(),
        terminal: None,
        held: None,
        build_lock: None,
        build_lock_waits: Vec::new(),
        runtime_version: None,
        metro_bind: None,
        play_protect: None,
        app_process: None,
        mock: None,
        continuation: None,
        pace_ms: None,
    }
}
