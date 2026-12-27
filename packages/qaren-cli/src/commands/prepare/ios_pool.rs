use super::*;

// `pool` = (pool root, device lock root): create a pool member under the creation lock instead of a temporary.
pub(super) fn allocate_ios(ctx: &mut Ctx, mut pool: Option<(&Path, &Path)>) -> Result<(), Failure> {
    ensure_running(ctx.runner, "allocate")?;
    let ios = ctx
        .record
        .scenario
        .ios
        .clone()
        .expect("validated ios scenario");
    if let Some((pool_root, _)) = pool {
        claim_pool_create_lock(ctx, pool_root)?;
        let cap = pool::default_cap(&ios);
        match scan_pool(ctx.runner, pool_root, &ios, true) {
            Err(f) => {
                release_pool_create_lock(ctx);
                return Err(f);
            }
            Ok(scan) if scan.present.len() as u32 >= cap => {
                release_pool_create_lock(ctx);
                ctx.notes.push((
                    "device_pool".to_string(),
                    pool_cap_fallback(&scan, cap, &[]),
                ));
                pool = None;
            }
            Ok(_) => {}
        }
    }
    let name = match pool {
        Some(_) => ios::pool_sim_name(&ctx.record.run_id),
        None => ios::sim_name(&ctx.record.run_id),
    };
    // The pending allocation is durable before the external create: a crash
    // mid-create leaves the run-scoped name as cleanup's recovery key.
    ctx.record.resources.ios_simulator = Some(IosSimResource {
        udid: String::new(),
        name: name.clone(),
        device_type: ios.device_type.clone(),
        runtime: ios.runtime.clone(),
        boot_authorized: true,
        owned_by_run: true,
        booted_proven_at: None,
    });
    ctx.save()?;
    ensure_running(ctx.runner, "allocate")?;
    let created = ctx
        .runner
        .run(&ios::create_spec(&name, &ios.device_type, &ios.runtime));
    if !created.ok() {
        return Err(Failure::new(
            "allocate",
            FailureCode::SimulatorCreateFailed,
            format!("simctl create {name}: {}", created.summary()),
            "check ios.device_type and ios.runtime against `xcrun simctl list`",
        ));
    }
    let udid = created.stdout.trim().to_string();
    if udid.len() != 36 {
        return Err(Failure::new(
            "allocate",
            FailureCode::SimulatorCreateFailed,
            format!("simctl create returned unexpected output: {udid:?}"),
            "inspect simctl output; the simulator may need manual deletion",
        ));
    }
    if let Some(sim) = &mut ctx.record.resources.ios_simulator {
        sim.udid = udid.clone();
    }
    ctx.save()?;
    if let Some((pool_root, lock_root)) = pool {
        enroll_pool_member(ctx, pool_root, lock_root, &ios)?;
    }

    ensure_running(ctx.runner, "allocate")?;
    let boot = ctx.runner.run(&ios::bootstatus_spec(
        &udid,
        ctx.record.scenario.deadlines.device_boot_seconds,
    ));
    if !boot.ok() {
        return Err(Failure::new(
            "allocate",
            FailureCode::SimulatorBootFailed,
            format!("simctl bootstatus {udid}: {}", boot.summary()),
            "run qaren cleanup for this run, then retry prepare",
        ));
    }
    stamp_booted(ctx);
    Ok(())
}

pub(super) const POOL_FALLBACK: &str = "fresh: ios.device_type or ios.runtime does not name exactly one installed simulator identifier, so this run uses a temporary simulator";
pub(super) const POOL_IDENTITY_FALLBACK: &str = "fresh: this prepare process's birth identity could not be proven, so it cannot hold a pool device lease and this run uses a temporary simulator";

// A short form becomes the one installed identifier it names; false keeps this run on the temporary path.
pub(super) fn resolve_pool_identifiers(runner: &mut dyn Runner, spec: &mut IosSpec) -> bool {
    const TYPE: &str = "com.apple.CoreSimulator.SimDeviceType.";
    const RUNTIME: &str = "com.apple.CoreSimulator.SimRuntime.";
    let device_type = match spec.device_type.starts_with(TYPE) {
        true => Some(spec.device_type.clone()),
        false => resolve_identifier(
            runner,
            &spec.device_type,
            TYPE,
            ios::list_devicetypes_spec(),
            ios::parse_devicetypes,
        ),
    };
    let Some(device_type) = device_type else {
        return false;
    };
    let runtime = match spec
        .runtime
        .strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")
        .is_some_and(|v| !v.is_empty())
    {
        true => Some(spec.runtime.clone()),
        false => resolve_identifier(
            runner,
            &spec.runtime,
            RUNTIME,
            ios::list_runtimes_spec(),
            ios::parse_available_runtimes,
        ),
    };
    let Some(runtime) = runtime else {
        return false;
    };
    spec.device_type = device_type;
    spec.runtime = runtime;
    true
}

fn resolve_identifier(
    runner: &mut dyn Runner,
    value: &str,
    prefix: &str,
    list: CmdSpec,
    parse: fn(&str) -> Vec<(String, String)>,
) -> Option<String> {
    let output = runner.run(&list);
    if !output.ok() {
        return None;
    }
    let mut found: Vec<String> = parse(&output.stdout)
        .into_iter()
        .filter(|(name, id)| {
            id == value || id.strip_prefix(prefix) == Some(value) || name.replace(' ', "") == value
        })
        .map(|(_, id)| id)
        .collect();
    found.sort();
    found.dedup();
    (found.len() == 1).then(|| found.remove(0))
}

// One strict inventory read: success, clean stderr and a bounded size, or no proof at all.
fn strict_inventory(runner: &mut dyn Runner) -> Result<String, String> {
    let output = runner.run(&ios::list_devices_spec());
    if !output.ok() || !output.stderr.is_empty() || output.stdout.len() >= 1024 * 1024 {
        return Err(format!("simctl list failed: {}", output.summary()));
    }
    Ok(output.stdout)
}

fn pool_inventory_failure(detail: String) -> Failure {
    Failure::new(
        "device",
        FailureCode::DeviceUnavailable,
        format!("the simulator inventory could not prove the QaReN pool: {detail}"),
        "check `xcrun simctl list devices -j`, then re-run prepare",
    )
}

#[derive(Default)]
pub(super) struct PoolScan {
    // Members whose simulator still exists, of any device type or runtime: the cap's count.
    pub(super) present: Vec<PoolMember>,
    // Present members proven to match the scenario, in UDID order.
    candidates: Vec<(PoolMember, ios::Simulator)>,
}

pub(super) fn scan_pool(
    runner: &mut dyn Runner,
    pool_root: &Path,
    spec: &IosSpec,
    prune: bool,
) -> Result<PoolScan, Failure> {
    let members = pool::load_all(pool_root)?;
    if members.is_empty() {
        return Ok(PoolScan::default());
    }
    let inventory = strict_inventory(runner).map_err(pool_inventory_failure)?;
    let present = pool::present(&members, &inventory);
    if prune {
        pool::prune(pool_root, &members, &present)?;
    }
    let candidates = present
        .iter()
        .filter_map(|m| pool::proven(m, &inventory, spec).map(|sim| (m.clone(), sim)))
        .collect();
    Ok(PoolScan {
        present,
        candidates,
    })
}

pub(super) fn pool_cap_fallback(scan: &PoolScan, cap: u32, occupied: &[String]) -> String {
    let reason = if scan.candidates.is_empty() {
        let members: Vec<String> = scan
            .present
            .iter()
            .map(|m| format!("{} ({}, {}, {})", m.udid, m.name, m.device_type, m.runtime))
            .collect();
        format!(
            "no member matches the scenario's device type and runtime: {}",
            members.join("; ")
        )
    } else if occupied.is_empty() {
        "no matching member is free".to_string()
    } else {
        format!("every matching member is occupied: {}", occupied.join("; "))
    };
    format!("fresh: the QaReN simulator pool is at ios.max_devices {cap} and {reason}, so this run uses a temporary simulator")
}

// Read-only, in the claim's order: a dead holder whose run never reached ready is reclaimed, and its cleanup shuts the member down only if its stop is armed; the member must then be Shutdown.
pub(super) fn dry_run_pool_member(
    runner: &mut dyn Runner,
    scan: &PoolScan,
    lock_root: &Path,
    runs_root: &Path,
) -> Option<(ios::Simulator, Option<String>)> {
    scan.candidates.iter().find_map(|(member, sim)| {
        let Some(holder) = buildplan::read_holder(&buildplan::lock_dir(
            lock_root,
            &crate::lease::lock_name(Platform::Ios, &member.udid),
        )) else {
            return (sim.state == ios::SimState::Shutdown).then(|| (sim.clone(), None));
        };
        let liveness = holder
            .identity
            .as_ref()
            .map(|i| probe_pid_identity(runner, i));
        if !matches!(
            liveness,
            Some(PidLiveness::Dead | PidLiveness::AliveForeign)
        ) || ready_holder(runs_root, Some(&holder), liveness).is_some()
        {
            return None;
        }
        let record = RunRecord::load(runs_root, &holder.run_id).ok()?;
        let mut sim = sim.clone();
        if record.resources.borrowed_ios_stop() == crate::runrecord::BorrowedIosStop::Pending {
            sim.state = ios::SimState::Shutdown;
        }
        (sim.state == ios::SimState::Shutdown).then(|| (sim, Some(holder.run_id)))
    })
}

pub(super) enum PoolClaim {
    Claimed(crate::lease::Lease, ios::Simulator),
    Occupied(Vec<String>),
}

// A dead holder's run that reached ready still owns the session its agents attach to.
fn ready_holder(
    runs_root: &Path,
    holder: Option<&buildplan::LockHolder>,
    liveness: Option<PidLiveness>,
) -> Option<String> {
    let holder = holder?;
    if !matches!(
        liveness,
        Some(PidLiveness::Dead | PidLiveness::AliveForeign)
    ) {
        return None;
    }
    let record = RunRecord::load(runs_root, &holder.run_id).ok()?;
    matches!(
        record.state(),
        RunState::Ready
            | RunState::HandedOff
            | RunState::Walking
            | RunState::Ended {
                walked: None,
                cleanup: Cleanup::Held(_)
            }
    )
    .then(|| holder.run_id.clone())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn claim_pool_member(
    runner: &mut dyn Runner,
    args: &PrepareArgs,
    scan: &PoolScan,
    spec: &IosSpec,
    run_id: &str,
    identity: Option<crate::runrecord::PidIdentity>,
    runtime_context: (&Path, &Path),
    recovered: &mut Option<String>,
    log_skipped: &mut Vec<String>,
) -> Result<PoolClaim, Failure> {
    let mut occupied = Vec::new();
    for (member, _) in &scan.candidates {
        let udid = member.udid.as_str();
        let lease = match crate::lease::try_acquire(
            runner,
            &args.lock_root,
            Platform::Ios,
            udid,
            run_id,
            identity.clone(),
        ) {
            Ok(lease) => lease,
            Err(busy) if busy.failure.code == FailureCode::DeviceBusy => {
                if let Some(holder) =
                    ready_holder(&args.runs_root, busy.holder.as_ref(), busy.liveness)
                {
                    occupied.push(format!(
                        "{udid} is held by run {holder}, which reached ready; release it with `qaren cleanup {holder}`"
                    ));
                    continue;
                }
                let reclaimed = super::cleanup::reclaim_dead_holder_with_runtime(
                    runner,
                    &args.runs_root,
                    &busy,
                    Some(runtime_context),
                )
                .and_then(|earlier| {
                    crate::lease::acquire(
                        runner,
                        &args.lock_root,
                        Platform::Ios,
                        udid,
                        run_id,
                        identity.clone(),
                    )
                    .map(|lease| (earlier, lease))
                });
                match reclaimed {
                    Ok((earlier, lease)) => {
                        *recovered = Some(earlier);
                        lease
                    }
                    Err(f) => {
                        occupied.push(format!("{udid}: {}", f.detail));
                        continue;
                    }
                }
            }
            Err(busy) => return Err(busy.failure),
        };
        let inventory = match strict_inventory(runner) {
            Ok(inventory) => inventory,
            Err(detail) => {
                return Err(crate::lease::release_or_annotate(
                    &lease,
                    pool_inventory_failure(detail),
                ))
            }
        };
        let skipped = match pool::proven(member, &inventory, spec) {
            // Proven Shutdown under the lease: the store goes before any boot, or the member is passed over.
            Some(sim) if sim.state == ios::SimState::Shutdown => {
                let detail = match ios::parse_sim_data_path(&inventory, udid)
                    .map(|data| super::cleanup::remove_simulator_log_store(&data, udid))
                {
                    Some(super::cleanup::Outcome::Removed | super::cleanup::Outcome::Absent) => {
                        return Ok(PoolClaim::Claimed(lease, sim))
                    }
                    Some(outcome) => outcome.render(),
                    None => "simctl list did not name its data path".to_string(),
                };
                let skipped =
                    format!("{udid}: its log store could not be removed before reuse ({detail})");
                log_skipped.push(skipped.clone());
                skipped
            }
            // Up without QaReN custody: a person, another lock root or a run that left it booted.
            Some(_) => format!(
                "{udid} is Booted with no QaReN run holding it; once nothing uses it, shut it down with `xcrun simctl shutdown {udid}`"
            ),
            None => format!("{udid} no longer matches its pool record under the lease"),
        };
        match crate::lease::release(&lease) {
            buildplan::ReleaseOutcome::Removed
            | buildplan::ReleaseOutcome::Absent
            | buildplan::ReleaseOutcome::Foreign(_) => occupied.push(skipped),
            _ => {
                return Err(crate::lease::release_or_annotate(
                    &lease,
                    Failure::new(
                        "lease",
                        FailureCode::DeviceBusy,
                        skipped,
                        "resolve the pool simulator's state, then re-run prepare",
                    ),
                ))
            }
        }
    }
    Ok(PoolClaim::Occupied(occupied))
}

// Power changes need a durable pending stop: cleanup returns the member Shutdown.
pub(super) fn arm_pool_stop(ctx: &mut Ctx) -> Result<(), Failure> {
    ensure_running(ctx.runner, "deps")?;
    let prev = ctx.record.resources.borrowed_ios_stop();
    ctx.record.resources.arm_borrowed_ios_stop()?;
    if let Err(f) = ctx.save() {
        ctx.record.resources.revert_borrowed_ios_stop(prev);
        return Err(f);
    }
    Ok(())
}

// Uninstall clears the app container and privacy grants; the keychain is device-wide. Erase stays with --new.
pub(super) fn reset_pool_member(ctx: &mut Ctx) -> Result<(), Failure> {
    let udid = ctx
        .record
        .resources
        .ios_simulator
        .clone()
        .expect("claimed pool member")
        .udid;
    let app_id = ctx.record.candidate.app_id.clone();
    crate::run::reset_app(ctx, &udid, &app_id, None)?;
    let spec = ios::keychain_reset_spec(&udid);
    ensure_running(ctx.runner, "fresh_install")?;
    if !ctx.runner.run(&spec).ok() {
        return Err(Failure::new(
            "fresh_install",
            FailureCode::AppResetFailed,
            format!(
                "{} did not complete successfully on the pool simulator",
                spec.label
            ),
            format!(
                "inspect the simulator's health, run qaren cleanup {} --json, then re-run prepare",
                ctx.record.run_id
            ),
        ));
    }
    ensure_running(ctx.runner, "fresh_install")
}

fn claim_pool_create_lock(ctx: &mut Ctx, pool_root: &Path) -> Result<(), Failure> {
    let name = pool::creation_lock_name();
    let holder = lock_holder_for(ctx);
    ctx.record.resources.pool_create_lock = Some(BuildLockResource {
        lock_dir: buildplan::lock_dir(pool_root, name),
        holder: holder.holder.clone(),
    });
    ctx.save()?;
    ensure_running(ctx.runner, "allocate")?;
    match buildplan::claim_lock(ctx.runner, pool_root, name, &holder, LockPolicy::Strict) {
        LockOutcome::Claimed { .. } => Ok(()),
        LockOutcome::Contended {
            holder: existing,
            detail,
            ..
        } => {
            // Only this run can write its own holder, so contention proves the claim never succeeded.
            ctx.record.resources.pool_create_lock = None;
            ctx.save()?;
            let (held, next) = match existing {
                Some(h) => (
                    format!(
                        " (held for run {}; if it is no longer creating, recover with {})",
                        h.run_id,
                        crate::lease::cleanup_command(&h.run_id, &h)
                    ),
                    format!(
                        "re-run once run {} finishes creating, or clean it up with {}",
                        h.run_id,
                        crate::lease::cleanup_command(&h.run_id, &h)
                    ),
                ),
                None => (
                    String::new(),
                    "re-run once the creating run finishes, or clean it up with `qaren cleanup <its-run-id>`".to_string(),
                ),
            };
            Err(Failure::new(
                "allocate",
                FailureCode::DeviceBusy,
                format!("another prepare is creating a QaReN pool simulator{held}: {detail}"),
                next,
            ))
        }
        LockOutcome::Error(detail) => Err(Failure::new(
            "allocate",
            FailureCode::RunRecordUpdateFailed,
            format!("cannot operate the pool creation lock: {detail}"),
            "fix the ~/.qaren/pool directory permissions, then re-run prepare",
        )),
    }
}

fn release_pool_create_lock(ctx: &mut Ctx) {
    let Some(lock) = ctx.record.resources.pool_create_lock.clone() else {
        return;
    };
    match buildplan::release_lock(&lock.lock_dir, &lock.holder, &ctx.record.run_id) {
        buildplan::ReleaseOutcome::Removed
        | buildplan::ReleaseOutcome::Absent
        | buildplan::ReleaseOutcome::Foreign(_) => {
            ctx.record.resources.pool_create_lock = None;
            let _ = ctx.save();
        }
        buildplan::ReleaseOutcome::Refused(reason)
        | buildplan::ReleaseOutcome::Unresolved(reason) => {
            ctx.notes
                .push(("pool_create_lock_release".to_string(), reason));
        }
    }
}

// Each step is durable before the next: lease, then the pool record, then borrowed custody with an armed stop.
fn enroll_pool_member(
    ctx: &mut Ctx,
    pool_root: &Path,
    lock_root: &Path,
    ios: &IosSpec,
) -> Result<(), Failure> {
    ensure_running(ctx.runner, "allocate")?;
    let sim = ctx
        .record
        .resources
        .ios_simulator
        .clone()
        .expect("created simulator recorded");
    let lease = crate::lease::acquire(
        ctx.runner,
        lock_root,
        Platform::Ios,
        &sim.udid,
        &ctx.record.run_id,
        ctx.record.prepare.clone(),
    )?;
    ctx.record.resources.lease = Some(lease);
    ctx.save()?;
    pool::write(
        pool_root,
        &PoolMember {
            schema: pool::POOL_SCHEMA.to_string(),
            udid: sim.udid.clone(),
            name: sim.name.clone(),
            device_type: ios.device_type.clone(),
            runtime: ios.runtime.clone(),
            created_by_run: ctx.record.run_id.clone(),
            created_at: timefmt::iso8601_utc(ctx.runner.now_epoch_ms()),
        },
    )?;
    let prev = ctx.record.resources.borrowed_ios_stop();
    ctx.record.resources.device_borrowed = true;
    ctx.record.resources.pool_member = true;
    let armed = ctx
        .record
        .resources
        .arm_borrowed_ios_stop()
        .and_then(|_| ctx.save());
    if let Err(f) = armed {
        ctx.record.resources.device_borrowed = false;
        ctx.record.resources.pool_member = false;
        ctx.record.resources.revert_borrowed_ios_stop(prev);
        return Err(f);
    }
    release_pool_create_lock(ctx);
    ctx.notes
        .push(("device_pool".to_string(), format!("created {}", sim.udid)));
    Ok(())
}
