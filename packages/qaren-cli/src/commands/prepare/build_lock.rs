use super::*;

pub(super) fn lock_holder_for(ctx: &mut Ctx) -> LockHolder {
    record_lock_holder(ctx.runner, &ctx.record)
}

pub(super) fn record_lock_holder(runner: &mut dyn Runner, record: &RunRecord) -> LockHolder {
    let (home, qaren_home) = crate::lease::holder_homes(runner);
    LockHolder {
        holder: android::holder(&record.run_id),
        run_id: record.run_id.clone(),
        identity: record.prepare.clone(),
        at: timefmt::iso8601_utc(runner.now_epoch_ms()),
        home,
        qaren_home,
        group: None,
    }
}

pub(crate) fn claim_build_lock(ctx: &mut Ctx, lock_root: &Path) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    wait_for_host_memory(ctx)?;
    let name = format!(
        "native-build-{}",
        platform_dir(ctx.record.scenario.platform)
    );
    let holder = lock_holder_for(ctx);
    if ctx.record.scenario.platform == Platform::Ios {
        return claim_ios_build_lock(ctx, lock_root, &name, holder);
    }
    // Persisted before the claim so an interrupted prepare leaves the intent
    // discoverable; a foreign holder at cleanup time proves the claim never
    // succeeded (only this run can write its own holder).
    ctx.record.resources.build_lock = Some(BuildLockResource {
        lock_dir: buildplan::lock_dir(lock_root, &name),
        holder: holder.holder.clone(),
    });
    ctx.save()?;
    // A dead CLI owner does not prove its finite build group has stopped.
    let policy = if ctx.record.scenario.platform == Platform::Ios {
        LockPolicy::Strict
    } else {
        LockPolicy::AdoptDead
    };
    match crate::lease::claim_reclaiming_orphan(ctx.runner, lock_root, &name, &holder, policy) {
        (LockOutcome::Claimed { adopted_stale }, orphan) => {
            if let Some(run_id) = orphan {
                ctx.notes.push((
                    "build_lock".to_string(),
                    crate::lease::orphan_note(&buildplan::lock_dir(lock_root, &name), &run_id),
                ));
            } else if adopted_stale {
                ctx.notes.push((
                    "build_lock".to_string(),
                    "adopted a stale lock whose recorded holder is dead".to_string(),
                ));
            }
            Ok(())
        }
        (
            LockOutcome::Contended {
                holder: existing,
                detail,
                ..
            },
            _,
        ) => Err(Failure::new(
            "plan",
            FailureCode::BuildContended,
            format!("a concurrent native build holds the serialization lock: {detail}"),
            format!(
                "native builds are serialized; {}",
                crate::lease::contended_advice(
                    &buildplan::lock_dir(lock_root, &name),
                    existing.as_ref()
                )
            ),
        )),
        (LockOutcome::Error(detail), _) => Err(Failure::new(
            "plan",
            FailureCode::RunRecordUpdateFailed,
            format!("cannot operate the build serialization lock: {detail}"),
            buildplan::LOCK_ROOT_ADVICE,
        )),
    }
}

const LOCK_POLL_MS: u64 = 1000;
const LOCK_PROGRESS_MS: u64 = 5000;
const HOLDER_IDLE_ADVISORY_MS: u64 = 120_000;

// Uses and spends this build admission's one memory allowance (`ctx.host_wait_ms`), outside the build budget.
fn wait_for_host_memory(ctx: &mut Ctx) -> Result<(), Failure> {
    use crate::host_capacity::{Pressure, Sample, MEMORY_POLL_MS, MEMORY_WAIT_MS};
    let start = ctx.runner.monotonic_ms();
    let previous_ms = ctx.host_wait_ms;
    let allowance_ms = MEMORY_WAIT_MS.saturating_sub(previous_ms);
    let os = ctx.runner.host_os();
    let mut host = crate::host_capacity::sample(ctx.runner, os);
    let mut waited = ctx.runner.monotonic_ms().saturating_sub(start);
    ctx.host_wait_ms = previous_ms.saturating_add(waited);
    if host.memory_unread() {
        ctx.notes.push((
            "host_wait".into(),
            format!(
                "host memory state unavailable before the build; waited {} s in total",
                ctx.host_wait_ms / 1000
            ),
        ));
        return Ok(());
    }
    if !host.build_memory_constrained(os) {
        if previous_ms > 0 {
            ctx.notes.push((
                "host_wait".into(),
                format!(
                    "waited {} s for host memory before the build; recovered: {}",
                    ctx.host_wait_ms / 1000,
                    host.summary()
                ),
            ));
        }
        return Ok(());
    }
    let code = |host: &Sample| match host.pressure {
        Some(Pressure::Critical) => "memory_critical",
        _ => "memory_low",
    };
    let mut next_poll = MEMORY_POLL_MS.min(allowance_ms);
    let mut fresh = true;
    let mut wanted = (host.pressure.is_some(), host.available_bytes.is_some());
    crate::progress::started("host-wait", false);
    crate::events::stage("host_wait", StageState::Running, Some(code(&host)), None);
    let end = |state: StageState, code: Option<&str>, waited: u64| {
        crate::events::stage("host_wait", state, code, Some(waited));
        crate::progress::finished("host-wait", state == StageState::Passed);
    };
    while host.build_memory_constrained(os) && waited < allowance_ms {
        // One-second sleeps, checked after the last one too, so a cancellation leaves the wait at once.
        loop {
            if let Err(f) = ensure_running(ctx.runner, "host_wait") {
                ctx.host_wait_ms = previous_ms.saturating_add(waited);
                end(StageState::Failed, Some("RUN_CANCELLED"), waited);
                return Err(f.with_recovery(RecoveryReason::RunCancelled));
            }
            if waited >= next_poll {
                break;
            }
            ctx.runner
                .sleep(Duration::from_millis(LOCK_POLL_MS.min(next_poll - waited)));
            waited = ctx.runner.monotonic_ms().saturating_sub(start);
        }
        next_poll = next_poll.saturating_add(MEMORY_POLL_MS).min(allowance_ms);
        // A final sample can overrun the allowance by at most 6 s (two 3 s probes).
        let next = crate::host_capacity::sample(ctx.runner, os);
        wanted.0 |= next.pressure.is_some();
        wanted.1 |= next.available_bytes.is_some();
        fresh =
            (!wanted.0 || next.pressure.is_some()) && (!wanted.1 || next.available_bytes.is_some());
        if fresh {
            host = next;
        }
        waited = ctx.runner.monotonic_ms().saturating_sub(start);
        crate::events::stage(
            "host_wait",
            StageState::Running,
            Some(code(&host)),
            Some(waited),
        );
    }
    ctx.host_wait_ms = previous_ms.saturating_add(waited);
    let seconds = ctx.host_wait_ms / 1000;
    if !host.build_memory_constrained(os) {
        end(StageState::Passed, None, waited);
        ctx.notes.push((
            "host_wait".into(),
            format!(
                "waited {seconds} s for host memory before the build; recovered: {}",
                host.summary()
            ),
        ));
        return Ok(());
    }
    // Only a complete critical reading at the end refuses; an incomplete one never does.
    if fresh && host.pressure == Some(Pressure::Critical) {
        end(StageState::Failed, Some("HOST_UNDER_PRESSURE"), waited);
        // Resources may already be owned, so the receipt's next action can become cleanup; the detail keeps the remedy.
        return Err(Failure::new(
            "host_wait",
            FailureCode::HostUnderPressure,
            format!(
                "host memory stayed constrained before the native build and its last reading was critical pressure ({}); waited {seconds} s, claimed no build slot and started no build; re-run once memory pressure clears",
                host.summary()
            ),
            "re-run once host memory pressure clears",
        ));
    }
    end(StageState::Passed, Some(code(&host)), waited);
    ctx.notes.push((
        "host_wait".into(),
        format!(
            "waited {seconds} s for host memory before the build; still constrained, built with the full build budget: {}{}",
            host.summary(),
            if fresh { "" } else { "; last reading unavailable" }
        ),
    ));
    Ok(())
}

pub(super) fn claim_ios_build_lock(
    ctx: &mut Ctx,
    lock_root: &Path,
    name: &str,
    holder: LockHolder,
) -> Result<(), Failure> {
    let deadline = ctx.runner.monotonic_ms().saturating_add(
        ctx.record
            .scenario
            .deadlines
            .build_seconds
            .saturating_mul(1000),
    );
    claim_waiting_build_lock(ctx, lock_root, name, holder, deadline, false)?;
    learn_build_limit(ctx);
    // Waiting for the lock is not work: the window starts at the claim.
    let window = build_ceiling_seconds(build_limit_seconds(ctx));
    ctx.build_deadline_ms = Some(
        ctx.runner
            .monotonic_ms()
            .saturating_add(window.saturating_mul(1000)),
    );
    Ok(())
}

pub(super) fn claim_build_slot(ctx: &mut Ctx) -> Result<(), Failure> {
    let lock_root = ctx
        .record
        .resources
        .build_lock
        .as_ref()
        .and_then(|lock| lock.lock_dir.parent())
        .map(Path::to_path_buf)
        .ok_or_else(|| {
            Failure::new(
                "build",
                FailureCode::RunRecordInvalid,
                "a native build needs its platform lock before the machine slot",
                "retain the run for cleanup",
            )
        })?;
    // Bounded by itself from its own start; the time it takes stays inside the build window.
    let deadline = ctx.runner.monotonic_ms().saturating_add(
        ctx.record
            .scenario
            .deadlines
            .build_seconds
            .saturating_mul(1000),
    );
    let holder = lock_holder_for(ctx);
    claim_waiting_build_lock(ctx, &lock_root, "native-build-slot", holder, deadline, true)
}

fn claim_waiting_build_lock(
    ctx: &mut Ctx,
    lock_root: &Path,
    name: &str,
    mut holder: LockHolder,
    mut deadline: u64,
    slot: bool,
) -> Result<(), Failure> {
    if holder.identity.is_none() {
        return Err(Failure::new(
            "build_lock",
            FailureCode::PrereqMissing,
            "this run's process identity could not be observed, so it cannot hold the native-build lock",
            "Restore process identity observation, then re-run prepare.",
        )
        .with_recovery(RecoveryReason::IdentityUnavailable));
    }
    if slot {
        if let Some(slot) = &ctx.record.resources.build_slot {
            holder.holder = slot.lock.holder.clone();
        } else {
            let identity = holder.identity.as_ref().expect("identity checked");
            let nonce = crate::lease::fresh_token(&format!(
                "{}\0{}\0{}\0{}\0{}",
                ctx.record.run_id,
                ctx.runs_root.display(),
                identity.pid,
                ctx.runner.now_epoch_ms(),
                identity.started_at,
            ));
            holder.holder = format!("qaren-{}-{nonce}", ctx.record.run_id);
            ctx.record.resources.build_slot = Some(BuildSlotResource {
                lock: BuildLockResource {
                    lock_dir: buildplan::lock_dir(lock_root, name),
                    holder: holder.holder.clone(),
                },
                work: BuildSlotWork::Finite,
            });
        }
    } else {
        ctx.record.resources.build_lock = Some(BuildLockResource {
            lock_dir: buildplan::lock_dir(lock_root, name),
            holder: holder.holder.clone(),
        });
    }
    ctx.save()
        .map_err(|f| f.with_recovery(RecoveryReason::PersistenceFailed))?;
    let start = ctx.runner.monotonic_ms();
    let mut wait = LockWait {
        name: name.into(),
        deadline_ms: Some(deadline),
        ..Default::default()
    };
    let mut memory_checked_ms: Option<u64> = None;
    loop {
        if let Err(f) = ensure_running(ctx.runner, "build_lock_wait") {
            wait.finish(ctx, start, StageState::Failed, Some("RUN_CANCELLED"));
            return Err(f.with_recovery(RecoveryReason::RunCancelled));
        }
        // Budget expiry before the claim starts no new work.
        if ctx.runner.monotonic_ms() >= deadline {
            wait.finish(ctx, start, StageState::Failed, Some("BUILD_CONTENDED"));
            return Err(wait.refusal(name, ctx.record.scenario.deadlines.build_seconds));
        }
        // A queued build rechecks memory at most every poll interval, within the one allowance.
        let recheck_due = memory_checked_ms.is_none_or(|at| {
            ctx.runner.monotonic_ms().saturating_sub(at) >= crate::host_capacity::MEMORY_POLL_MS
        });
        if wait.waiting && recheck_due && ctx.host_wait_ms < crate::host_capacity::MEMORY_WAIT_MS {
            let memory_before_ms = ctx.host_wait_ms;
            let result = wait_for_host_memory(ctx);
            memory_checked_ms = Some(ctx.runner.monotonic_ms());
            // The memory wait stays outside the budget: move this wait's deadline, the iOS
            // build window it may run inside, and the shared iOS deadline; Android's slot keeps its own.
            let used = ctx.host_wait_ms - memory_before_ms;
            deadline = deadline.saturating_add(used);
            wait.deadline_ms = Some(deadline);
            ctx.runner.extend_deadline(used);
            // The build window has its own end (the slot wait has its own bound): move it by the same time.
            ctx.build_deadline_ms = ctx
                .build_deadline_ms
                .map(|window| window.saturating_add(used));
            if let Err(f) = result {
                wait.finish(ctx, start, StageState::Failed, Some(&f.code_str()));
                return Err(f);
            }
        }
        holder.at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
        let (outcome, orphan) = crate::lease::claim_reclaiming_build_orphan(
            ctx.runner,
            lock_root,
            name,
            &holder,
            Some(deadline),
        );
        match outcome {
            LockOutcome::Claimed { .. } => {
                if let Some(run_id) = orphan {
                    ctx.notes.push((
                        "build_lock".to_string(),
                        crate::lease::orphan_note(&buildplan::lock_dir(lock_root, name), &run_id),
                    ));
                }
                wait.finish(ctx, start, StageState::Passed, None);
                return Ok(());
            }
            LockOutcome::Contended {
                holder: existing,
                liveness,
                ..
            } => {
                wait.observe(ctx, existing.as_ref(), liveness, start);
                let remaining = deadline.saturating_sub(ctx.runner.monotonic_ms());
                ctx.runner
                    .sleep(Duration::from_millis(LOCK_POLL_MS.min(remaining)));
            }
            LockOutcome::Error(detail) => {
                wait.finish(
                    ctx,
                    start,
                    StageState::Failed,
                    Some("RUN_RECORD_UPDATE_FAILED"),
                );
                return Err(Failure::new(
                    "plan",
                    FailureCode::RunRecordUpdateFailed,
                    if slot {
                        crate::native_build_slot::public_detail("cannot claim", &ctx.record.run_id)
                    } else {
                        format!("cannot operate the build serialization lock: {detail}")
                    },
                    buildplan::LOCK_ROOT_ADVICE,
                ));
            }
        }
    }
}

#[derive(Default)]
struct LockWait {
    name: String,
    deadline_ms: Option<u64>,
    observed: BuildLockObservation,
    waiting: bool,
    holder_token: Option<String>,
    reported_ms: u64,
    idle_since_ms: Option<u64>,
    advised: bool,
}

impl LockWait {
    fn observe(
        &mut self,
        ctx: &mut Ctx,
        existing: Option<&LockHolder>,
        liveness: Option<PidLiveness>,
        start: u64,
    ) {
        let token = existing.map(|held| held.holder.clone());
        let transition = self.waiting && token != self.holder_token;
        let facts = existing.map(|held| {
            crate::lease::holder_facts_until(ctx.runner, held, liveness, self.deadline_ms)
        });
        let alive = facts.and_then(|f| f.alive);
        let build_process = facts.and_then(|f| f.build_process);
        let now = ctx.runner.monotonic_ms();
        if transition {
            self.idle_since_ms = None;
            self.advised = false;
        }
        if alive == Some(true) && build_process == Some(false) {
            self.idle_since_ms.get_or_insert(now);
        } else {
            self.idle_since_ms = None;
        }
        self.observed = BuildLockObservation {
            lock: Some(self.name.clone()),
            holder: existing
                .map(|held| held.run_id.clone())
                .filter(|run_id| crate::runrecord::validate_run_id(run_id).is_ok()),
            waited_s: now.saturating_sub(start) / 1000,
            holder_alive: alive,
            holder_build_process: build_process,
            hold_s: facts.and_then(|f| f.hold_s),
            no_build_observed_s: self
                .idle_since_ms
                .map_or(0, |since| now.saturating_sub(since) / 1000),
            observation: if existing.is_some() {
                LockObservation::Observed
            } else {
                LockObservation::Unreadable
            },
        };
        let idle = !self.advised
            && self
                .idle_since_ms
                .is_some_and(|since| now.saturating_sub(since) >= HOLDER_IDLE_ADVISORY_MS);
        let code = if idle {
            "holder_idle_after_build"
        } else {
            match alive {
                Some(true) => "holder_alive",
                Some(false) => "holder_dead",
                None => "holder_unknown",
            }
        };
        if !self.waiting {
            self.waiting = true;
            crate::progress::started("build-lock-wait", false);
            crate::events::build_lock_wait(
                StageState::Running,
                Some(code),
                Some(now.saturating_sub(start)),
                &self.name,
                self.observed.holder.as_deref(),
                self.observed.hold_s.map(|s| s.saturating_mul(1000)),
            );
            self.reported_ms = now;
        } else if transition || idle || now.saturating_sub(self.reported_ms) >= LOCK_PROGRESS_MS {
            crate::events::build_lock_wait(
                StageState::Running,
                Some(code),
                Some(now.saturating_sub(start)),
                &self.name,
                self.observed.holder.as_deref(),
                self.observed.hold_s.map(|s| s.saturating_mul(1000)),
            );
            self.reported_ms = now;
        }
        if idle {
            self.advised = true;
            ctx.notes.push((
                "build_lock".to_string(),
                format!(
                    "holder_idle_after_build: run {} is alive and has shown no build process for {} s; it is never taken while alive",
                    self.observed.holder.as_deref().unwrap_or("unknown"),
                    self.observed.no_build_observed_s
                ),
            ));
        }
        self.holder_token = token;
        ctx.record.build_lock = Some(self.observed.clone());
    }

    fn finish(&mut self, ctx: &mut Ctx, start: u64, state: StageState, code: Option<&str>) {
        let elapsed = ctx.runner.monotonic_ms().saturating_sub(start);
        self.observed.lock = Some(self.name.clone());
        self.observed.waited_s = elapsed / 1000;
        ctx.record.build_lock_waits.push(self.observed.clone());
        if self.waiting
            || ctx
                .record
                .build_lock
                .as_ref()
                .is_none_or(|seen| seen.observation == LockObservation::None)
        {
            ctx.record.build_lock = Some(self.observed.clone());
        }
        if self.waiting {
            crate::events::build_lock_wait(
                state,
                code,
                Some(elapsed),
                &self.name,
                self.observed.holder.as_deref(),
                self.observed.hold_s.map(|s| s.saturating_mul(1000)),
            );
            crate::progress::finished("build-lock-wait", state == StageState::Passed);
        }
    }

    fn refusal(&self, name: &str, budget_s: u64) -> Failure {
        let seen = &self.observed;
        let holder = seen.holder.as_deref().unwrap_or("unknown");
        let alive = crate::lease::yes_no(seen.holder_alive);
        let build = match seen.holder_build_process {
            Some(true) => "build process running".to_string(),
            Some(false) if seen.no_build_observed_s > 0 => format!(
                "no build process for {}",
                crate::lease::rough_duration(seen.no_build_observed_s)
            ),
            Some(false) => "no build process".to_string(),
            None => "build process unknown".to_string(),
        };
        let held = seen
            .hold_s
            .map_or("unknown".to_string(), crate::lease::rough_duration);
        Failure::new(
            "build_lock_wait",
            FailureCode::BuildContended,
            format!(
                "{name} is held by run {holder} (alive: {alive}; {build}; held {held}); waited {} s of the {budget_s} s build budget",
                seen.waited_s
            ),
            format!(
                "BUILD_CONTENDED: {name} is held by run {holder} (alive: {alive}; {build}); waited {} s of the budget. Next: wait for that run or re-run once later; if the holder is dead, run its qaren cleanup from its home (its resources only).",
                seen.waited_s
            ),
        )
        .with_recovery(RecoveryReason::BudgetExhausted)
    }
}

// Releases only once the build group is proven gone; an unresolved release stops the run and is never reported free.
pub(super) fn release_ios_build_lock(ctx: &mut Ctx) -> Result<(), Failure> {
    let unresolved = |ctx: &Ctx, reason: &str| {
        Failure::new(
            "build_lock",
            FailureCode::RunRecordUpdateFailed,
            format!("the native-build lock could not be released: {reason}"),
            format!(
                "Restore writable run storage and process observation, then run qaren cleanup {} --json and prepare again; keep unproven resources.",
                ctx.record.run_id
            ),
        )
        .with_recovery(RecoveryReason::OwnershipUnresolved)
    };
    let Some(lock) = ctx.record.resources.build_lock.clone() else {
        return Ok(());
    };
    if !ctx.record.resources.can_release_build_ownership() {
        ctx.notes.push((
            "build_lock_release".into(),
            "retained: the build group is not proven gone".into(),
        ));
        return Err(unresolved(ctx, "the build group is not proven gone"));
    }
    match buildplan::release_lock(&lock.lock_dir, &lock.holder, &ctx.record.run_id) {
        buildplan::ReleaseOutcome::Removed
        | buildplan::ReleaseOutcome::Absent
        | buildplan::ReleaseOutcome::Foreign(_) => {
            ctx.record.resources.build_lock = None;
            ctx.build_deadline_ms = None;
            if let Err(f) = ctx.save() {
                ctx.record.resources.build_lock = Some(lock);
                ctx.notes.push((
                    "build_lock_release".into(),
                    "retained: lock release could not be persisted".into(),
                ));
                return Err(f.with_recovery(RecoveryReason::PersistenceFailed));
            }
            Ok(())
        }
        buildplan::ReleaseOutcome::Refused(reason)
        | buildplan::ReleaseOutcome::Unresolved(reason) => {
            ctx.notes.push((
                "build_lock_release".into(),
                "retained: lock release was refused or unresolved".into(),
            ));
            Err(unresolved(ctx, &reason))
        }
    }
}

pub(crate) fn release_build_lock(ctx: &mut Ctx) {
    if !ctx.record.resources.can_release_build_ownership() {
        return;
    }
    let Some(lock) = ctx.record.resources.build_lock.clone() else {
        return;
    };
    let outcome = buildplan::release_lock(&lock.lock_dir, &lock.holder, &ctx.record.run_id);
    match outcome {
        buildplan::ReleaseOutcome::Removed
        | buildplan::ReleaseOutcome::Absent
        | buildplan::ReleaseOutcome::Foreign(_) => {
            ctx.record.resources.build_lock = None;
        }
        buildplan::ReleaseOutcome::Refused(reason)
        | buildplan::ReleaseOutcome::Unresolved(reason) => {
            ctx.notes.push(("build_lock_release".to_string(), reason));
        }
    }
}
