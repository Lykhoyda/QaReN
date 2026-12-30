use super::*;

// Let the owned install use the remaining preparation budget before checking its receipt.
pub(super) fn install_cached_ios_app(
    ctx: &mut Ctx,
    udid: &str,
    artifact: &CachedArtifact,
    deadline: u64,
) -> Result<(), Failure> {
    let mut spec = ios::install_app_spec(udid, &artifact.path);
    spec.timeout_seconds = deadline.saturating_sub(ctx.runner.monotonic_ms()) / 1000;
    let mut attempts = 0;
    let mut last = None;
    loop {
        ensure_running(ctx.runner, "build")?;
        // A spent budget, before or during the proof, reports the install timeout below without touching the device.
        if remaining_budget(ctx, deadline)?.is_none() {
            break;
        }
        if let InstallTarget::BudgetSpent = prove_sim_booted_before_install(ctx, deadline)? {
            ctx.notes
                .push(("launch_ready_budget".into(), "spent".into()));
            break;
        }
        require_sim_custody(ctx)?;
        let Some(installed) = run_budgeted_attempt(ctx, &spec, deadline, &mut attempts)? else {
            break;
        };
        if !installed.timed_out {
            if installed.ok() {
                return Ok(());
            }
            if !ios::install_refusal_is_transient(&installed.stderr) {
                return Err(artifact_install_failure(
                    &ctx.record.run_id,
                    artifact,
                    installed.summary(),
                    ArtifactInstallFailure::InstallFailed,
                ));
            }
            ctx.runner.sleep(READY_TICK);
            last = Some(installed);
            continue;
        }
        if installed_bundle_matches(ctx, udid, artifact) {
            ctx.notes
                .push(("install_proof".into(), "container-hash".into()));
            return Ok(());
        }
        last = Some(installed);
    }
    let summary = match last {
        Some(output) => format!(
            "last of {attempts} attempts {}; preparation budget of {}s spent",
            output.summary(),
            ctx.record.scenario.deadlines.build_seconds
        ),
        None => "preparation budget spent before install".into(),
    };
    Err(artifact_install_failure(
        &ctx.record.run_id,
        artifact,
        summary,
        ArtifactInstallFailure::InstallTimeout,
    ))
}

const ANDROID_REUSE_CHECK_BUDGET_MS: u64 = 20_000;
// A restarting device leaves `adb devices` for a few seconds; one that stays away longer is gone.
const ANDROID_DEVICE_GONE_AFTER_MS: u64 = 30_000;

fn installed_apk_reuse(
    ctx: &mut Ctx,
    artifact: &CachedArtifact,
    adb: &Path,
    server_port: u16,
    serial: &str,
    deadline: u64,
    decision: BuildDecision,
) -> Result<Result<(), &'static str>, Failure> {
    if ctx.record.resources.fresh_install.is_some() {
        return Ok(Err("fresh-install"));
    }
    if decision != BuildDecision::Reuse {
        return Ok(Err("fresh-build"));
    }
    let app_id = &ctx.record.candidate.app_id;
    if app_id.is_empty()
        || !app_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_'))
    {
        return Ok(Err("app id"));
    }

    let check_deadline = deadline.min(
        ctx.runner
            .monotonic_ms()
            .saturating_add(ANDROID_REUSE_CHECK_BUDGET_MS),
    );
    let mut started = None;
    let mut probe = |mut spec: CmdSpec| {
        ensure_running(ctx.runner, "build")?;
        let now = ctx.runner.monotonic_ms();
        let left = check_deadline.saturating_sub(now) / 1000;
        if left == 0 {
            return Ok(None);
        }
        spec.timeout_seconds = spec.timeout_seconds.min(left);
        started.get_or_insert(now);
        let out = ctx.runner.run(&spec);
        ensure_running(ctx.runner, "build")?;
        Ok::<_, Failure>((ctx.runner.monotonic_ms() <= check_deadline).then_some(out))
    };
    let result = (|| {
        let Some(path_read) = probe(android::install_reuse_path_spec(
            adb,
            server_port,
            serial,
            app_id,
            10,
        ))?
        else {
            return Ok(Err("budget"));
        };
        use android::InstalledBaseApk::*;
        let path = match android::installed_base_apk(&path_read) {
            Single(path) => path,
            NotInstalled => return Ok(Err("not-installed")),
            Multiple => return Ok(Err("multiple-apks")),
            Unrecognised => return Ok(Err("path-unrecognised")),
            Unreadable => return Ok(Err("unreadable: pm path")),
        };
        let Some(hash_read) = probe(android::sha256sum_spec(adb, server_port, serial, &path))?
        else {
            return Ok(Err("budget"));
        };
        let Some(hash) = hash_read
            .ok()
            .then(|| android::parse_sha256sum(&hash_read.stdout, &path))
            .flatten()
        else {
            return Ok(Err("unreadable: sha256sum"));
        };
        if hash != artifact.sha256 {
            return Ok(Err("sha256-differs"));
        }
        let Some(user_read) = probe(android::devmenu_current_user_spec(adb, server_port, serial))?
        else {
            return Ok(Err("budget"));
        };
        let user = user_read.stdout.trim();
        if !user_read.ok() || user.is_empty() || !user.bytes().all(|b| b.is_ascii_digit()) {
            return Ok(Err("unreadable: am get-current-user"));
        }
        if user != "0" {
            return Ok(Err("user"));
        }
        // A replace install would stop the app before the dev-client launch.
        let Some(stop) = probe(android::force_stop_spec(adb, server_port, serial, app_id))? else {
            return Ok(Err("budget"));
        };
        if !stop.ok() {
            return Ok(Err("unreadable: am force-stop"));
        }
        let Some(pid) = probe(android::devmenu_pidof_spec(
            adb,
            server_port,
            serial,
            app_id,
        ))?
        else {
            return Ok(Err("budget"));
        };
        Ok(match android::devmenu_process_read(&pid) {
            android::ProcessRead::Absent => Ok(()),
            android::ProcessRead::Running => Err("app-running"),
            android::ProcessRead::Unreadable => Err("unreadable: pidof"),
        })
    })();
    if let Some(started) = started {
        ctx.notes.push((
            "install_reuse_check_ms".into(),
            ctx.runner
                .monotonic_ms()
                .saturating_sub(started)
                .to_string(),
        ));
    }
    result
}

// The run owns recovery: one missing acknowledgement may be retried after the
// package manager answers steadily. A package-manager verdict is terminal.
pub(super) fn install_cached_android_apk(
    ctx: &mut Ctx,
    fingerprint: &str,
    artifact: &CachedArtifact,
    adb: &Path,
    server_port: u16,
    serial: &str,
    deadline: u64,
    decision: BuildDecision,
) -> Result<&'static str, Failure> {
    ensure_running(ctx.runner, "build")?;
    if ctx.record.resources.borrowed_android().is_some() {
        match installed_apk_reuse(ctx, artifact, adb, server_port, serial, deadline, decision)? {
            Ok(()) => {
                ctx.notes
                    .push(("install_reuse".into(), "sha256-match".into()));
                return Ok("installed-identical");
            }
            Err(reason) => ctx
                .notes
                .push(("install_reuse".into(), format!("no ({reason})"))),
        }
    }
    let spec = android::adb_install_spec(adb, server_port, serial, &artifact.path);
    let first = ctx.runner.run(&spec);
    let wait_started = ctx.runner.monotonic_ms();
    if first.ok() && first.stdout.contains("Success") {
        return Ok("adb-install");
    }
    ensure_running(ctx.runner, "build")?;
    if android::install_verdict(&first) {
        if let Some(code) = android::apk_file_rejection(&first) {
            return Err(reject_apk_file(ctx, fingerprint, artifact, code));
        }
        let failure = apk_install_failure(
            ctx,
            artifact,
            "the device's package manager refused the install".into(),
            ArtifactInstallFailure::InstallFailed,
        );
        return Err(other_signer_hint(ctx, failure, &first));
    }

    let borrowed = ctx.record.resources.borrowed_android();
    let wait_deadline = wait_started.saturating_add(180_000);
    let mut consecutive = 0;
    let mut missing_since = None;
    loop {
        ensure_running(ctx.runner, "build")?;
        let left = wait_deadline.saturating_sub(ctx.runner.monotonic_ms());
        // Commands have whole-second budgets; spend a subsecond remainder
        // without starting a probe that could overrun the wait.
        if left < 1000 {
            if left > 0 {
                ensure_running(ctx.runner, "build")?;
                ctx.runner.sleep(Duration::from_millis(left));
                ensure_running(ctx.runner, "build")?;
            }
            return Err(apk_install_failure(
                ctx,
                artifact,
                "the first install failed; the device's package manager did not answer for 180 s; no second install was tried".into(),
                ArtifactInstallFailure::InstallFailed,
            ));
        }
        let probe = ctx.runner.run(&android::pm_path_spec(
            adb,
            server_port,
            serial,
            "android",
            30.min(left / 1000),
        ));
        ensure_running(ctx.runner, "build")?;
        if probe.ok()
            && probe
                .stdout
                .lines()
                .any(|line| line.trim().starts_with("package:"))
        {
            consecutive += 1;
        } else {
            consecutive = 0;
        }
        if consecutive == 3 {
            break;
        }
        let left = wait_deadline.saturating_sub(ctx.runner.monotonic_ms());
        if consecutive > 0 || left < 1000 {
            missing_since = None;
        } else if let Some(device) = &borrowed {
            let listed =
                android::serial_listed(ctx.runner, adb, server_port, serial, 20.min(left / 1000));
            ensure_running(ctx.runner, "build")?;
            let now = ctx.runner.monotonic_ms();
            if listed == Some(false) {
                if now.saturating_sub(*missing_since.get_or_insert(now))
                    >= ANDROID_DEVICE_GONE_AFTER_MS
                {
                    return Err(device_gone(ctx, device));
                }
            } else {
                missing_since = None;
            }
        }
        ensure_running(ctx.runner, "build")?;
        let pause = 5_000.min(wait_deadline.saturating_sub(ctx.runner.monotonic_ms()));
        ctx.runner.sleep(Duration::from_millis(pause));
    }

    // The device stopped answering between the attempts and may have restarted: read its lock again.
    if borrowed.is_some() {
        wake_and_unlock(ctx, adb, server_port, serial)?;
    }
    ensure_running(ctx.runner, "build")?;
    let left = deadline.saturating_sub(ctx.runner.monotonic_ms());
    if left < 1000 {
        return Err(apk_install_failure(
            ctx,
            artifact,
            "the first install failed; the package manager answered, but the preparation budget was spent; no second install was tried".into(),
            ArtifactInstallFailure::InstallTimeout,
        ));
    }
    let recovery_wait_ms = ctx.runner.monotonic_ms().saturating_sub(wait_started);
    let mut retry = spec;
    retry.timeout_seconds = 300.min(left / 1000);
    let second = ctx.runner.run(&retry);
    if !second.ok() || !second.stdout.contains("Success") {
        ensure_running(ctx.runner, "build")?;
        if let Some(code) = android::apk_file_rejection(&second) {
            return Err(reject_apk_file(ctx, fingerprint, artifact, code));
        }
        if let Some(device) = borrowed.filter(|_| !android::install_verdict(&second)) {
            let listed = android::serial_listed(ctx.runner, adb, server_port, serial, 20);
            ensure_running(ctx.runner, "build")?;
            if listed == Some(false) {
                return Err(device_gone(ctx, &device));
            }
        }
        let failure = apk_install_failure(
            ctx,
            artifact,
            "the install failed twice; the package manager answered between the attempts".into(),
            if second.timed_out {
                ArtifactInstallFailure::InstallTimeout
            } else {
                ArtifactInstallFailure::InstallFailed
            },
        );
        return Err(other_signer_hint(ctx, failure, &second));
    }
    ctx.notes.push(("install_attempts".into(), "2".into()));
    ctx.notes.push((
        "install_recovery_wait_ms".into(),
        recovery_wait_ms.to_string(),
    ));
    Ok("adb-install")
}

// The APK to install is the one the native cache names, not Gradle's own output.
// A supplied APK (`--app`) is never in the native cache, so nothing withdraws or reuses it from there.
pub(crate) fn apk_is_stored(ctx: &Ctx) -> bool {
    ctx.record.build.as_ref().is_some_and(|plan| {
        !plan.is_supplied() && plan.decision == BuildDecision::Reuse
            || plan.artifact.as_ref().is_some_and(|apk| {
                apk.path
                    .starts_with(buildplan::cache_dir(&ctx.record.candidate.repo_root))
            })
    })
}

// buildplan::decide reuses only a complete fingerprint, and a pull request's cache goes with the run's worktree.
fn next_run_words(ctx: &Ctx) -> &'static str {
    if supplied_apk(ctx).is_some() {
        "the next run with --app installs the named file again"
    } else if ctx.verb == "check"
        && apk_is_stored(ctx)
        && ctx.plan_fingerprint.as_ref().is_some_and(|fp| fp.complete)
    {
        "the build is stored and the next run reuses it"
    } else {
        "the next run builds the app again"
    }
}

fn apk_install_failure(
    ctx: &Ctx,
    artifact: &CachedArtifact,
    summary: String,
    cause: ArtifactInstallFailure,
) -> Failure {
    if ctx.record.resources.borrowed_android().is_none() {
        return artifact_install_failure(&ctx.record.run_id, artifact, summary, cause);
    }
    let client = if supplied_apk(ctx).is_some() {
        "supplied"
    } else if apk_is_stored(ctx) {
        "cached"
    } else {
        "built"
    };
    let summary = match supplied_apk(ctx) {
        Some(named) => format!(
            "{summary}; this is QaReN's verified copy of {}, the file named with --app, which QaReN left in place",
            named.display()
        ),
        None => summary,
    };
    let next_run = format!("{};", next_run_words(ctx));
    install_failure(
        &ctx.record.run_id,
        artifact,
        client,
        &next_run,
        summary,
        cause,
    )
}

// The file named with `--app` when this run installs a copy of it.
fn supplied_apk<'a>(ctx: &'a Ctx) -> Option<&'a Path> {
    ctx.record
        .build
        .as_ref()
        .filter(|plan| plan.is_supplied())
        .and_then(|plan| plan.supplied_path.as_deref())
}

fn device_gone(ctx: &Ctx, device: &crate::runrecord::BorrowedAndroid) -> Failure {
    let mut problem = android::device_gone(&device.serial, device.physical);
    problem.2 = format!("{}; {}", problem.2, next_run_words(ctx));
    crate::run::device_refusal(problem)
}

// No device takes this file, so a stored copy would be reused and refused on every later run.
fn reject_apk_file(
    ctx: &mut Ctx,
    fingerprint: &str,
    artifact: &CachedArtifact,
    code: &str,
) -> Failure {
    let mut failure = apk_install_failure(
        ctx,
        artifact,
        format!("the device's package manager rejected the APK itself ({code})"),
        ArtifactInstallFailure::InstallFailed,
    );
    let repo_root = &ctx.record.candidate.repo_root;
    let app_id = &ctx.record.candidate.app_id;
    let advice = if !apk_is_stored(ctx) {
        next_run_words(ctx).to_string()
    } else {
        match buildplan::withdraw_android_apk(repo_root, app_id, fingerprint, &artifact.sha256) {
            Ok(true) => {
                "QaReN removed this APK from its native cache, so the next run builds the app again"
                    .to_string()
            }
            Ok(false) => {
                "another run has stored a newer build since, which the next run uses".to_string()
            }
            Err(e) => format!(
                "QaReN could not remove this APK from its native cache ({:?}); make {} writable for this user, or remove it, before the next run",
                e.kind(),
                buildplan::cache_dir(repo_root).display()
            ),
        }
    };
    failure.next_action = OutputText::from_output(&format!(
        "qaren cleanup {} --json; {advice}; if that build is rejected too, check the app's signing and ABI settings",
        ctx.record.run_id
    ));
    failure
}

// check and pr only: prepare rejects --fresh-install, so its text stays.
fn other_signer_hint(ctx: &Ctx, mut failure: Failure, install: &crate::exec::CmdOutput) -> Failure {
    if ctx.record.resources.borrowed_android().is_some()
        && [&install.stdout, &install.stderr]
            .iter()
            .any(|out| out.contains("INSTALL_FAILED_UPDATE_INCOMPATIBLE"))
    {
        failure.next_action = crate::redact::OutputText::from_output(&format!(
            "the device already has {} from another signer; re-run with --fresh-install to replace it (this deletes that app's data on the device)",
            ctx.record.candidate.app_id
        ));
    }
    failure
}

pub(super) fn installed_bundle_matches(ctx: &mut Ctx, udid: &str, artifact: &CachedArtifact) -> bool {
    let container = ctx
        .runner
        .run(&ios::app_container_spec(udid, &ctx.record.candidate.app_id));
    container.ok()
        && crate::buildplan::hash_artifact(Path::new(container.stdout.trim()))
            .is_ok_and(|sha256| sha256 == artifact.sha256)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ArtifactInstallFailure {
    ArtifactInvalid,
    InstallTimeout,
    InstallFailed,
}

impl ArtifactInstallFailure {
    fn as_str(self) -> &'static str {
        match self {
            Self::ArtifactInvalid => "artifact-invalid",
            Self::InstallTimeout => "install-timeout",
            Self::InstallFailed => "install-failed",
        }
    }
}

pub(super) fn artifact_install_failure(
    run_id: &str,
    artifact: &CachedArtifact,
    summary: String,
    cause: ArtifactInstallFailure,
) -> Failure {
    let keep = "keep the cached artifact,";
    install_failure(run_id, artifact, "cached", keep, summary, cause)
}

fn install_failure(
    run_id: &str,
    artifact: &CachedArtifact,
    client: &str,
    artifact_words: &str,
    summary: String,
    cause: ArtifactInstallFailure,
) -> Failure {
    Failure::new(
        "build",
        FailureCode::ArtifactInstallFailed,
        format!(
            "{client} dev client {} failed to install ({}): {summary}",
            artifact.path.display(),
            cause.as_str()
        ),
        match (cause, artifact.kind) {
            (ArtifactInstallFailure::ArtifactInvalid, ArtifactKind::AppBundle) => format!(
                "delete the machine store entry {} to force a rebuild, then qaren cleanup {run_id} --json and re-run prepare",
                artifact.path.parent().and_then(Path::parent).unwrap_or(&artifact.path).display()
            ),
            (ArtifactInstallFailure::ArtifactInvalid, ArtifactKind::Apk) => format!(
                "delete the cached artifact to force a rebuild, then qaren cleanup {run_id} --json and re-run prepare"
            ),
            (ArtifactInstallFailure::InstallTimeout, _) => format!(
                "the install timed out; {artifact_words} run qaren cleanup {run_id} --json, and inspect the target device, package service, and transport state"
            ),
            (ArtifactInstallFailure::InstallFailed, _) => format!(
                "the install failed after artifact verification; {artifact_words} run qaren cleanup {run_id} --json, and inspect the target device, package service, and transport state"
            ),
        },
    )
}

pub(super) fn wake_and_unlock(ctx: &mut Ctx, adb: &Path, port: u16, serial: &str) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    let refuses = |s: &android::LockState| s.showing == Some(true) || s.awake == Some(false);
    let (mut state, _) =
        crate::run::settled_lock_state(ctx.runner, adb, port, serial, "build", |_| false)?;
    let wake = state.awake != Some(true);
    let dismiss = state.showing == Some(true);
    if wake {
        ctx.runner.run(&android::wake_spec(adb, port, serial));
    }
    if dismiss {
        ctx.runner
            .run(&android::dismiss_keyguard_spec(adb, port, serial));
    }
    if wake || dismiss {
        (state, _) =
            crate::run::settled_lock_state(ctx.runner, adb, port, serial, "build", refuses)?;
    }
    let sent = match (wake, dismiss) {
        (true, true) => "woke the device once and dismissed its keyguard once",
        (true, false) => "woke the device once",
        (false, true) => "dismissed the keyguard once",
        (false, false) => "",
    };
    if refuses(&state) {
        return Err(crate::run::device_refusal(android::device_locked(
            serial,
            &state,
            &format!("QaReN {sent} and read this back"),
        )));
    }
    let note = match sent {
        "" if state.unknown() => "unknown before install; proceeding",
        "" => return Ok(()),
        sent => sent,
    };
    ctx.notes.push((
        "device_lock".into(),
        format!("{note} ({})", state.describe()),
    ));
    Ok(())
}
