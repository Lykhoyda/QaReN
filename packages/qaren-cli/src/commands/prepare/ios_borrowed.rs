use super::*;

fn borrowed_failure(detail: impl Into<String>) -> Failure {
    Failure::new(
        "device",
        FailureCode::DeviceUnavailable,
        detail.into(),
        "check the exact --device UUID, its power state and the scenario's ios.device_type and ios.runtime, then re-run",
    )
}

pub(super) fn borrowed_udid(scenario: &Scenario, args: &PrepareArgs) -> Result<Option<String>, Failure> {
    if args.new_device {
        if args.device.is_some() || args.boot_device {
            return Err(borrowed_failure(
                "--new creates a fresh simulator and cannot be combined with --device or --boot-device",
            ));
        }
        if scenario.platform != Platform::Ios {
            return Err(Failure::new(
                "validate",
                FailureCode::PlatformUnsupported,
                "--new creates only a fresh iOS simulator for prepare",
                "remove --new, or prepare an iOS scenario",
            ));
        }
    }
    let Some(device) = args.device.as_deref() else {
        return match args.boot_device {
            true => Err(borrowed_failure(
                "--boot-device requires --device with an exact iOS simulator UUID",
            )),
            false => Ok(None),
        };
    };
    if scenario.platform != Platform::Ios {
        return Err(Failure::new(
            "validate",
            FailureCode::PlatformUnsupported,
            "--device selects only an existing iOS simulator for prepare",
            "remove --device, or prepare an iOS scenario",
        ));
    }
    // Cooperative handoff carries no device-lease custody to the session that builds.
    if scenario.build.owner == BuildOwner::Qaren {
        return Err(Failure::new(
            "validate",
            FailureCode::ScenarioInvalid,
            "--device is not supported with build.owner: qaren",
            "remove --device to prepare on a temporary simulator, or use build.owner: cli",
        ));
    }
    ios::canonical_udid(device)
        .map(Some)
        .ok_or_else(|| borrowed_failure("--device must be an exact iOS simulator UUID"))
}

pub(super) fn observe_borrowed_ios(
    runner: &mut dyn Runner,
    scenario: &Scenario,
    udid: &str,
    deadline_ms: Option<u64>,
) -> Result<ios::Simulator, Failure> {
    let deadline = deadline_ms.unwrap_or_else(|| {
        runner
            .monotonic_ms()
            .saturating_add(scenario.deadlines.device_boot_seconds.saturating_mul(1000))
    });
    let inventory = ios::read_inventory(
        runner,
        ios::InventoryRead::device(deadline, &mut |runner| ensure_running(runner, "device")),
    )
    .map_err(|unavailable| match unavailable.last {
        // The caller's own preparation budget ran out, not the simulator service.
        ios::InventoryReadLast::DeadlineSpent if deadline_ms.is_some() => Failure::new(
            "build",
            FailureCode::ReadyDeadlineExceeded,
            format!(
                "preparation deadline spent while re-proving the selected simulator; {}",
                unavailable.detail()
            ),
            "re-run prepare",
        ),
        _ => unavailable.into_failure("device", FailureCode::SimulatorInventoryUnavailable),
    })?;
    let spec = scenario.ios.as_ref().expect("validated ios scenario");
    ios::parse_selected_sim_value(&inventory.value, udid)
        .filter(|sim| sim.device_type == spec.device_type && sim.runtime == spec.runtime)
        .ok_or_else(|| {
            borrowed_failure("selected UUID is not one available iOS simulator with the scenario's device type and runtime")
        })
}

// Returns whether the target needs booting; a Shutdown target without boot permission refuses.
pub(super) fn require_borrowed_power(sim: &ios::Simulator, boot_device: bool) -> Result<bool, Failure> {
    match sim.state {
        ios::SimState::Booted => Ok(false),
        ios::SimState::Shutdown if boot_device => Ok(true),
        ios::SimState::Shutdown => Err(Failure::new(
            "device",
            FailureCode::DeviceUnavailable,
            "selected simulator is Shutdown and booting it was not authorized",
            "boot it yourself or pass --boot-device, then re-run",
        )),
    }
}

pub(super) fn claim_borrowed_lease(
    runner: &mut dyn Runner,
    args: &PrepareArgs,
    udid: &str,
    run_id: &str,
    identity: Option<crate::runrecord::PidIdentity>,
    runtime_context: (&Path, &Path),
    recovered: &mut Option<String>,
) -> Result<crate::lease::Lease, Failure> {
    match crate::lease::try_acquire(
        runner,
        &args.lock_root,
        Platform::Ios,
        udid,
        run_id,
        identity.clone(),
    ) {
        Ok(lease) => Ok(lease),
        Err(busy) if busy.failure.code == FailureCode::DeviceBusy => {
            *recovered = Some(super::cleanup::reclaim_dead_holder_with_runtime(
                runner,
                &args.runs_root,
                &busy,
                Some(runtime_context),
            )?);
            crate::lease::acquire(
                runner,
                &args.lock_root,
                Platform::Ios,
                udid,
                run_id,
                identity,
            )
        }
        Err(busy) => Err(busy.failure),
    }
}

// Before each device effect: the lease is still this run's and the recorded target is unchanged.
pub(super) fn reprove_borrowed_ios(
    ctx: &mut Ctx,
    boot_device: bool,
    deadline_ms: Option<u64>,
) -> Result<bool, Failure> {
    ensure_running(ctx.runner, "device")?;
    if !ctx.record.holds_device_lease() {
        return Err(borrowed_failure(
            "the device lease is no longer held by this run",
        ));
    }
    let recorded = ctx
        .record
        .resources
        .ios_simulator
        .clone()
        .expect("borrowed simulator recorded");
    let sim = observe_borrowed_ios(
        ctx.runner,
        &ctx.record.scenario,
        &recorded.udid,
        deadline_ms,
    )?;
    ensure_running(ctx.runner, "device")?;
    if sim.state == ios::SimState::Booted {
        stamp_booted(ctx);
    }
    require_borrowed_power(&sim, boot_device)
}

// A long build is no continuing authority: never install, launch or report Ready on a borrowed target that changed.
pub(super) fn reprove_borrowed_prepare(ctx: &mut Ctx, deadline_ms: Option<u64>) -> Result<(), Failure> {
    if ctx.record.scenario.platform == Platform::Ios && ctx.record.resources.device_borrowed {
        reprove_borrowed_ios(ctx, false, deadline_ms).map_err(|f| match f.code {
            FailureCode::ReadyDeadlineExceeded => launch_deadline_spent(&ctx.record.run_id),
            _ => f,
        })?;
    }
    Ok(())
}

pub(crate) fn stamp_booted(ctx: &mut Ctx) {
    let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
    if let Some(sim) = ctx.record.resources.ios_simulator.as_mut() {
        sim.booted_proven_at = Some(at);
    }
}

// A point-in-time check: a leased simulator still holds its lease; one the run created needs none.
pub(super) fn require_sim_custody(ctx: &Ctx) -> Result<(), Failure> {
    let resources = &ctx.record.resources;
    let owned = resources.lease.is_none()
        && resources
            .ios_simulator
            .as_ref()
            .is_some_and(|sim| sim.owned_by_run);
    if owned || ctx.record.holds_device_lease() {
        Ok(())
    } else {
        Err(borrowed_failure(
            "the device lease is no longer held by this run",
        ))
    }
}

// A created simulator keeps the scenario's identifiers, which may be short forms; its UUID is its identity.
fn same_simulator(recorded: &IosSimResource, observed: &ios::Simulator) -> bool {
    recorded.owned_by_run
        || (observed.device_type == recorded.device_type && observed.runtime == recorded.runtime)
}

pub(super) enum InstallTarget {
    Booted,
    BudgetSpent,
}

fn device_not_booted(reason: String, remedy: &str) -> Failure {
    Failure::new(
        "install",
        FailureCode::DeviceNotBooted,
        format!("{reason}; {remedy}"),
        remedy,
    )
}

// Before every install attempt: the simulator is still this run's and Booted, or re-booted under its custody when allowed.
pub(super) fn prove_sim_booted_before_install(ctx: &mut Ctx, deadline: u64) -> Result<InstallTarget, Failure> {
    ensure_running(ctx.runner, "install")?;
    require_sim_custody(ctx)?;
    let recorded = ctx
        .record
        .resources
        .ios_simulator
        .clone()
        .expect("ios allocated");
    let inventory = match ios::read_inventory(
        ctx.runner,
        ios::InventoryRead::device(deadline, &mut |runner| ensure_running(runner, "install")),
    ) {
        Ok(inventory) => inventory,
        Err(unavailable) if matches!(unavailable.last, ios::InventoryReadLast::DeadlineSpent) => {
            return Ok(InstallTarget::BudgetSpent)
        }
        Err(unavailable) => {
            return Err(
                unavailable.into_failure("install", FailureCode::SimulatorInventoryUnavailable)
            )
        }
    };
    require_sim_custody(ctx)?;
    let sim = ios::parse_selected_sim_value(&inventory.value, &recorded.udid)
        .filter(|sim| same_simulator(&recorded, sim))
        .ok_or_else(|| {
            borrowed_failure("selected UUID is not one available iOS simulator with the scenario's device type and runtime")
        })?;
    if sim.state == ios::SimState::Booted {
        stamp_booted(ctx);
        return Ok(InstallTarget::Booted);
    }
    if ctx.verb == "prepare" && ctx.record.resources.device_borrowed {
        require_borrowed_power(&sim, recorded.boot_authorized)?;
    }
    let shutdown_ms = ctx.runner.now_epoch_ms();
    let shutdown_at = timefmt::iso8601_utc(shutdown_ms);
    let observed = match recorded.booted_proven_at.as_deref() {
        Some(booted_at) => {
            let later = timefmt::parse_iso8601_utc(booted_at)
                .map(|booted_ms| format!(", {} min later", shutdown_ms.saturating_sub(booted_ms) / 60_000))
                .unwrap_or_default();
            format!("the simulator was observed Booted at {booted_at} and Shutdown at {shutdown_at}{later}, before install")
        }
        None => format!("the simulator was observed Shutdown at {shutdown_at} before install (proof time unknown)"),
    };
    if !recorded.boot_authorized {
        return Err(device_not_booted(
            format!("{observed}; booting it was not authorised for this run"),
            "boot it and re-run, or pass --boot-device",
        ));
    }
    let boot_ms = ctx
        .record
        .scenario
        .deadlines
        .device_boot_seconds
        .saturating_mul(1000);
    let needed_ms = boot_ms.saturating_add(ios::INVENTORY_READ_TIMEOUT.as_millis() as u64);
    let remaining_ms = deadline.saturating_sub(ctx.runner.monotonic_ms());
    if remaining_ms < needed_ms {
        return Err(device_not_booted(
            format!(
                "{observed}; insufficient remaining budget to re-boot ({} s left, {} s needed)",
                remaining_ms / 1000,
                needed_ms / 1000
            ),
            "boot it and re-run",
        ));
    }
    require_sim_custody(ctx)?;
    boot_borrowed_ios(ctx, true)?;
    require_sim_custody(ctx)?;
    let history = format!(
        "re-booted under this run's custody: observed Booted at {}, Shutdown at {shutdown_at}",
        recorded
            .booted_proven_at
            .as_deref()
            .unwrap_or("an unknown time")
    );
    let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
    ctx.record.push_history(at, &history);
    ctx.notes.push(("device_reboot".into(), history));
    ctx.save()?;
    if deadline.saturating_sub(ctx.runner.monotonic_ms()) < 1000 {
        return Ok(InstallTarget::BudgetSpent);
    }
    Ok(InstallTarget::Booted)
}

// Boots (only when asked) and re-proves the recorded borrowed simulator Booted with unchanged identity.
pub(crate) fn boot_borrowed_ios(ctx: &mut Ctx, needs_boot: bool) -> Result<(), Failure> {
    let failed = |detail| {
        Failure::new(
            "boot_device",
            FailureCode::SimulatorBootFailed,
            detail,
            "check the selected simulator's health and inventory, then re-run",
        )
    };
    let Some(sim) = ctx.record.resources.ios_simulator.clone() else {
        return Err(failed(
            "selected simulator lacks recorded runtime and device type",
        ));
    };
    if needs_boot {
        let output = ctx.runner.run(&ios::bootstatus_spec(
            &sim.udid,
            ctx.record.scenario.deadlines.device_boot_seconds,
        ));
        ensure_running(ctx.runner, "boot_device")?;
        if !output.ok() {
            return Err(failed(
                "bootstatus did not complete successfully for the selected simulator",
            ));
        }
    }
    let inventory = ios::read_inventory(
        ctx.runner,
        ios::InventoryRead::after_effect(&mut |runner| ensure_running(runner, "boot_device")),
    )
    .map_err(|unavailable| {
        unavailable.into_failure("boot_device", FailureCode::SimulatorBootFailed)
    })?;
    let observed = ios::parse_selected_sim_value(&inventory.value, &sim.udid);
    if observed.as_ref().is_some_and(|observed| {
        observed.state == ios::SimState::Booted && same_simulator(&sim, observed)
    }) {
        ctx.notes
            .push(("inventory_attempts".into(), inventory.attempts.to_string()));
        ctx.notes.push((
            "inventory_latency_ms".into(),
            inventory.latency_ms.to_string(),
        ));
        stamp_booted(ctx);
        return Ok(());
    }
    let state = observed.map_or("unknown", |observed| match observed.state {
        ios::SimState::Booted => "Booted",
        ios::SimState::Shutdown => "Shutdown",
    });
    Err(failed(&format!("inventory did not prove the exact selected simulator Booted with unchanged runtime and device type; state seen: {state}; read latency {:.1} s", inventory.latency_ms as f64 / 1000.0)))
}
