use super::*;

pub(super) fn allocate_android(ctx: &mut Ctx, android_home: Option<&str>) -> Result<(), Failure> {
    ensure_running(ctx.runner, "allocate")?;
    let android = ctx
        .record
        .scenario
        .android
        .clone()
        .expect("validated android scenario");
    let holder = android::holder(&ctx.record.run_id);

    let status = ctx.runner.run(&android::farm_status_spec(
        &android.ssh_host,
        &android.farm_path,
    ));
    if !status.ok() {
        return Err(Failure::new(
            "allocate",
            FailureCode::FarmUnreachable,
            format!(
                "ssh {} android-farm status: {}",
                android.ssh_host,
                status.summary()
            ),
            "check Tailscale/ssh access to the farm host, then re-run prepare",
        ));
    }
    let slot_status =
        android::parse_slot_status(&status.stdout, android.slot).ok_or_else(|| {
            Failure::new(
                "allocate",
                FailureCode::FarmStartFailed,
                format!(
                    "farm status has no parseable line for slot {}",
                    android.slot
                ),
                "inspect `android-farm status` output on the farm host",
            )
        })?;
    if slot_status.lease != "free" {
        return Err(Failure::new(
            "allocate",
            FailureCode::FarmSlotLeased,
            format!(
                "slot {} is leased by {:?} (state {})",
                android.slot,
                android::lease_holder_token(&slot_status.lease),
                slot_status.state
            ),
            "pick the other slot in the scenario or wait for the lease to clear",
        ));
    }
    if slot_status.state != "down" {
        return Err(Failure::new(
            "allocate",
            FailureCode::FarmSlotLeased,
            format!(
                "slot {} has no lease but its emulator state is {:?}; refusing to adopt a foreign emulator",
                android.slot, slot_status.state
            ),
            "investigate the farm host; the slot emulator is running without a lease",
        ));
    }

    // The tunnel binds the farm-advertised adb port on this host; a listener
    // already there (a local emulator on 5555 in particular) would be adopted
    // as the leased device. Refuse before claiming the lease.
    check_tunnel_port_free(ctx.runner, slot_status.adb_port)?;

    // The pending lease is durable before the remote command runs at all: a
    // crash inside `farm start` must still leave the claim discoverable.
    ctx.record.resources.farm = Some(FarmResource {
        ssh_host: android.ssh_host.clone(),
        farm_path: android.farm_path.clone(),
        slot: android.slot,
        holder: holder.clone(),
        avd: slot_status.avd.clone(),
        remote_serial: slot_status.serial.clone(),
        adb_port: slot_status.adb_port,
    });
    ctx.save()?;
    ensure_running(ctx.runner, "allocate")?;
    let started = ctx.runner.run(&android::farm_start_spec(
        &android.ssh_host,
        &android.farm_path,
        android.slot,
        &holder,
        ctx.record.scenario.deadlines.device_boot_seconds,
    ));
    let started_ok = started.ok()
        && android::parse_started(&started.stdout, android.slot).is_some_and(|s| {
            s.serial == slot_status.serial
                && s.adb_port == slot_status.adb_port
                && s.lease == holder
        });
    if !started_ok {
        return Err(Failure::new(
            "allocate",
            FailureCode::FarmStartFailed,
            format!(
                "android-farm start slot {} did not echo the requested lease/serial/port: {}",
                android.slot,
                started.summary()
            ),
            "run qaren cleanup for this run, then retry prepare",
        ));
    }

    let tunnel_log = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id)
        .join("logs")
        .join("tunnel.log");
    let tunnel_spec = android::tunnel_spec(&android.ssh_host, slot_status.adb_port);
    ensure_running(ctx.runner, "allocate")?;
    let spawned = ctx
        .runner
        .spawn_group(&tunnel_spec.held(), &tunnel_log)
        .map_err(|e| {
            Failure::new(
                "allocate",
                FailureCode::TunnelFailed,
                format!("cannot spawn ssh tunnel: {e}"),
                "run qaren cleanup for this run, then retry prepare",
            )
        })?;
    let identity = capture_pid_identity(ctx.runner, spawned.pid);
    ctx.record.resources.tunnel = Some(TunnelResource {
        spawned: spawned.clone(),
        identity: identity.clone(),
        local_port: slot_status.adb_port,
        log: tunnel_log.clone(),
    });
    ctx.save()?;
    // Only now, as for Metro: a tunnel that ran before the save would outlive a killed qaren with no record to name it.
    let Some(tunnel_identity) = identity.filter(|id| ctx.runner.start_held(id.pid).is_ok()) else {
        return Err(Failure::new(
            "allocate",
            FailureCode::TunnelFailed,
            "ssh tunnel exited immediately".to_string(),
            format!(
                "inspect {} and run qaren cleanup for this run",
                tunnel_log.display()
            ),
        )
        .with_log(&tunnel_log));
    };
    wait_for_local_listener(
        ctx,
        slot_status.adb_port,
        spawned.pgid,
        &tunnel_identity,
        &tunnel_log,
        30,
        FailureCode::TunnelFailed,
    )?;

    let adb = android::adb_path(android_home.expect("prereqs checked ANDROID_HOME"));
    ctx.record.resources.adb_path = Some(adb.clone());
    ctx.save()?;

    // The emulator guest only trusts the farm host's adb key; a run-scoped adb
    // server authenticates with it and keeps the Mac's global server out of play.
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    let key = ctx
        .runner
        .run_private(&android::fetch_adbkey_spec(&android.ssh_host), &[]);
    if key.timed_out() || key.exit_code() != Some(0) || key.stdout().trim().is_empty() {
        return Err(Failure::new(
            "allocate",
            FailureCode::AdbServerFailed,
            format!("cannot fetch the farm host adb key: {}", key.summary()),
            "check ~/.android/adbkey on the farm host, run qaren cleanup, then retry",
        ));
    }
    let vendor_key = run_dir.join("nuc-adbkey");
    // Record ownership before the write so a partial key is still cleanable.
    ctx.record.resources.adb_vendor_key = Some(vendor_key.clone());
    ctx.save()?;
    ensure_running(ctx.runner, "allocate")?;
    if let Err(e) = write_private_file(&vendor_key, key.stdout()) {
        return Err(Failure::new(
            "allocate",
            FailureCode::AdbServerFailed,
            format!("cannot write {}: {e}", vendor_key.display()),
            "check .qaren permissions, run qaren cleanup, then retry",
        ));
    }

    let server_port = android.adb_server_port;
    let serial = android::local_serial(slot_status.adb_port);
    let server_log = run_dir.join("logs").join("adb-server.log");
    let server_spec = android::adb_server_spec(&adb, server_port, &serial, &vendor_key);
    ensure_running(ctx.runner, "allocate")?;
    let server = ctx
        .runner
        .spawn_group(&server_spec.held(), &server_log)
        .map_err(|e| {
            Failure::new(
                "allocate",
                FailureCode::AdbServerFailed,
                format!("cannot spawn the private adb server: {e}"),
                "run qaren cleanup for this run, then retry prepare",
            )
        })?;
    let server_identity = capture_pid_identity(ctx.runner, server.pid);
    let server_pgid = server.pgid;
    ctx.record.resources.adb_server = Some(crate::runrecord::AdbServerResource {
        spawned: server,
        identity: server_identity.clone(),
        server_port,
        log: server_log.clone(),
    });
    ctx.save()?;
    // Only now, as for Metro: the record above has to name this server before it runs.
    let Some(server_identity) = server_identity.filter(|id| ctx.runner.start_held(id.pid).is_ok())
    else {
        return Err(Failure::new(
            "allocate",
            FailureCode::AdbServerFailed,
            "the private adb server exited immediately".to_string(),
            format!(
                "inspect {} and run qaren cleanup for this run",
                server_log.display()
            ),
        )
        .with_log(&server_log));
    };
    wait_for_local_listener(
        ctx,
        server_port,
        server_pgid,
        &server_identity,
        &server_log,
        20,
        FailureCode::AdbServerFailed,
    )?;

    ensure_running(ctx.runner, "allocate")?;
    let connect = ctx
        .runner
        .run(&android::adb_connect_spec(&adb, server_port, &serial));
    let connected = connect.ok()
        && (connect.stdout.contains("connected to")
            || connect.stdout.contains("already connected"));
    if !connected {
        return Err(Failure::new(
            "allocate",
            FailureCode::AdbConnectFailed,
            format!("adb connect {serial}: {}", connect.summary()),
            "run qaren cleanup for this run, then retry prepare",
        ));
    }
    let state = ctx
        .runner
        .run(&android::adb_get_state_spec(&adb, server_port, &serial));
    if !state.ok() || state.stdout.trim() != "device" {
        return Err(Failure::new(
            "allocate",
            FailureCode::AdbConnectFailed,
            format!("adb -s {serial} get-state: {}", state.summary()),
            "run qaren cleanup for this run, then retry prepare",
        ));
    }
    ctx.record.resources.adb_local_serial = Some(serial);
    ctx.save()?;
    Ok(())
}

pub(crate) fn claim_usb_device(
    ctx: &mut Ctx,
    lock_root: &Path,
    serial: &str,
) -> Result<(), Failure> {
    let note = claim_usb_device_for(ctx.runner, &mut ctx.record, &ctx.runs_root, lock_root, serial)?;
    ctx.notes.extend(note.map(|note| ("usb_device_lock".to_string(), note)));
    Ok(())
}

// Returns the note for an orphaned claim it released first.
pub(crate) fn claim_usb_device_for(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    lock_root: &Path,
    serial: &str,
) -> Result<Option<String>, Failure> {
    let holder = record_lock_holder(runner, record);
    let lock_name = android::usb_lock_name(serial);
    let lock_dir = buildplan::lock_dir(lock_root, &lock_name);
    // Persist-before-claim: an interrupted claim stays discoverable, and a
    // foreign holder at cleanup proves this run never owned the device.
    record.resources.usb_device = Some(UsbDeviceResource {
        serial: serial.to_string(),
        lock_dir: lock_dir.clone(),
        holder: holder.holder.clone(),
    });
    record.save(runs_root)?;
    match crate::lease::claim_reclaiming_orphan(
        runner,
        lock_root,
        &lock_name,
        &holder,
        LockPolicy::Strict,
    ) {
        (LockOutcome::Claimed { .. }, orphan) => {
            Ok(orphan.map(|run_id| crate::lease::orphan_note(&lock_dir, &run_id)))
        }
        (
            LockOutcome::Contended {
                holder: existing,
                detail,
                ..
            },
            _,
        ) => {
            let described = existing
                .as_ref()
                .map(|h| format!(" (held for run {})", h.run_id))
                .unwrap_or_default();
            Err(Failure::new(
                "allocate",
                FailureCode::DeviceClaimContended,
                format!(
                    "physical device {serial} is exclusively claimed elsewhere{described}: {detail}"
                ),
                crate::lease::contended_advice(&lock_dir, existing.as_ref()),
            ))
        }
        (LockOutcome::Error(detail), _) => Err(Failure::new(
            "allocate",
            FailureCode::RunRecordUpdateFailed,
            format!("cannot operate the device claim lock: {detail}"),
            buildplan::LOCK_ROOT_ADVICE,
        )),
    }
}

pub(super) fn allocate_usb(
    ctx: &mut Ctx,
    android_home: Option<&str>,
    lock_root: &Path,
) -> Result<(), Failure> {
    ensure_running(ctx.runner, "allocate")?;
    let usb = ctx
        .record
        .scenario
        .android_usb
        .clone()
        .expect("validated usb scenario");
    claim_usb_device(ctx, lock_root, &usb.serial)?;
    let usb_adb_server_port = usb
        .adb_server_port
        .expect("validated qaren-owned usb scenario");

    let adb = android::adb_path(android_home.expect("prereqs checked ANDROID_HOME"));
    ctx.record.resources.adb_path = Some(adb.clone());
    ctx.save()?;

    let Some(home) = std::env::var_os("HOME") else {
        return Err(Failure::new(
            "allocate",
            FailureCode::PrereqMissing,
            "HOME is not set; the host adb key cannot be located".to_string(),
            "run qaren in a normal user environment, then retry prepare",
        ));
    };
    let host_key = PathBuf::from(home).join(".android").join("adbkey");
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    let server_log = run_dir.join("logs").join("adb-server.log");
    let server_spec =
        android::usb_adb_server_spec(&adb, usb_adb_server_port, &usb.serial, &host_key);
    ensure_running(ctx.runner, "allocate")?;
    let server = ctx
        .runner
        .spawn_group(&server_spec.held(), &server_log)
        .map_err(|e| {
            Failure::new(
                "allocate",
                FailureCode::AdbServerFailed,
                format!("cannot spawn the run-scoped adb server: {e}"),
                "run qaren cleanup for this run, then retry prepare",
            )
        })?;
    let server_identity = capture_pid_identity(ctx.runner, server.pid);
    let server_pgid = server.pgid;
    ctx.record.resources.adb_server = Some(crate::runrecord::AdbServerResource {
        spawned: server,
        identity: server_identity.clone(),
        server_port: usb_adb_server_port,
        log: server_log.clone(),
    });
    ctx.save()?;
    // Only now, as for Metro: the record above has to name this server before it runs.
    let Some(server_identity) = server_identity.filter(|id| ctx.runner.start_held(id.pid).is_ok())
    else {
        return Err(Failure::new(
            "allocate",
            FailureCode::AdbServerFailed,
            "the run-scoped adb server exited immediately".to_string(),
            format!(
                "inspect {} and run qaren cleanup for this run",
                server_log.display()
            ),
        )
        .with_log(&server_log));
    };
    wait_for_local_listener(
        ctx,
        usb_adb_server_port,
        server_pgid,
        &server_identity,
        &server_log,
        20,
        FailureCode::AdbServerFailed,
    )?;

    let state = ctx.runner.run(&android::adb_get_state_spec(
        &adb,
        usb_adb_server_port,
        &usb.serial,
    ));
    if !state.ok() || state.stdout.trim() != "device" {
        return Err(Failure::new(
            "allocate",
            FailureCode::DeviceUnavailable,
            format!(
                "physical device {} is not online through the run-scoped server: {}",
                usb.serial,
                state.summary()
            ),
            "connect and authorize the device for this host (check `unauthorized`/`offline` on the phone screen), run qaren cleanup for this run, then retry",
        ));
    }
    ctx.record.resources.adb_local_serial = Some(usb.serial.clone());
    ctx.save()?;
    Ok(())
}
