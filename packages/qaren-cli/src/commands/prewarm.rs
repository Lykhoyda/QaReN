use crate::adapters::pnpm;
use crate::buildplan::{self, DepsPrewarm, PREWARM_SCHEMA};
use crate::candidate::{self, Candidate};
use crate::exec::{CmdOutput, CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::receipt::{Receipt, ReceiptResult};
use crate::redact::redact_secrets;
use crate::scenario::Scenario;
use crate::timefmt;
use std::path::{Path, PathBuf};

pub struct PrewarmArgs {
    pub scenario_path: PathBuf,
}

// The prewarm record lets require-prewarm prepares run offline without persisting credentials. Prewarm holds the
// checkout's install lock under the host lock root while pnpm writes its node_modules.
pub fn prewarm(runner: &mut dyn Runner, args: &PrewarmArgs, lock_root: &Path) -> Receipt {
    let started_ms = runner.now_epoch_ms();
    crate::package_manager::restrict_from_scenario(runner, &args.scenario_path);
    let mut receipt = match prewarm_validated(runner, args, lock_root, started_ms) {
        Ok(receipt) => receipt,
        Err(err) => {
            let (failure, cand) = *err;
            let mut receipt = Receipt::new(
                "prewarm",
                "none",
                if failure.code.is_refusal() {
                    ReceiptResult::Refused
                } else {
                    ReceiptResult::Failed
                },
                &failure.phase.clone(),
                timefmt::iso8601_utc(runner.now_epoch_ms()),
            );
            receipt.candidate = cand;
            receipt.next_action = failure.next_action.to_string();
            receipt.failure = Some(failure);
            receipt.commands_executed = runner.commands_executed();
            receipt
        }
    };
    if let Some(left) = runner.left_running() {
        receipt.outcomes.insert("left_running".to_string(), left);
    }
    receipt
}

// Prewarm fills pnpm's store; an npm app installs from its own lockfile at check time instead.
// A setup QaReN does not support, found while validating the app: phase validate, like every manager refusal.
pub(crate) fn require_pnpm(cand: &Candidate) -> Result<(), Failure> {
    let manager = cand.manager();
    if manager == crate::package_manager::Manager::Pnpm {
        return Ok(());
    }
    Err(Failure::new(
        "validate",
        FailureCode::PackageManagerUnsupported,
        format!(
            "prewarm and deps.policy=require-prewarm fill pnpm's store, and this app installs with {}",
            manager.name()
        ),
        "remove deps.policy=require-prewarm from the scenario; QaReN installs an npm app from its lockfile during the check",
    ))
}

type PrewarmError = Box<(Failure, Option<Candidate>)>;

fn prewarm_validated(
    runner: &mut dyn Runner,
    args: &PrewarmArgs,
    lock_root: &Path,
    started_ms: u64,
) -> Result<Receipt, PrewarmError> {
    let (scenario, _raw) = Scenario::load(&args.scenario_path).map_err(|f| Box::new((f, None)))?;
    let scenario_dir = args
        .scenario_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let cand =
        candidate::resolve(runner, &scenario, &scenario_dir).map_err(|f| Box::new((f, None)))?;
    require_pnpm(&cand).map_err(|f| Box::new((f, Some(cand.clone()))))?;
    // pnpm fetch and install write the checkout's node_modules, so prewarm holds its install lock while they run.
    let (mut lock, note) =
        crate::commands::prepare::claim_prewarm_install_lock(runner, &cand.project_root, lock_root)
            .map_err(|f| Box::new((f, Some(cand.clone()))))?;
    let prewarmed = prewarm_locked(runner, &scenario, cand.clone(), started_ms, note, &mut lock);
    let released = crate::commands::prepare::release_prewarm_install_lock(&lock);
    match (prewarmed, released) {
        (Err(error), _) => Err(error),
        (Ok(_), Err(failure)) => Err(Box::new((failure, Some(cand)))),
        (Ok(receipt), Ok(())) => Ok(receipt),
    }
}

// The fetch comes first, so it is the step that misses a login QaReN hides from pnpm.
fn step_failure(runner: &mut dyn Runner, step: &str, output: &CmdOutput, fix: &str) -> Failure {
    let fix = match crate::package_manager::hidden_login_advice(runner) {
        Some(advice) => format!("{fix}. {advice}"),
        None => fix.to_string(),
    };
    pnpm::deps_failure(
        runner,
        format!("{step}: {}", redact_secrets(&output.summary())),
        &fix,
    )
}

fn prewarm_locked(
    runner: &mut dyn Runner,
    scenario: &Scenario,
    cand: Candidate,
    started_ms: u64,
    lock_note: Option<String>,
    lock: &mut crate::commands::prepare::PrewarmInstallLock,
) -> Result<Receipt, PrewarmError> {
    // `pnpm fetch` populates the store for every locked package regardless of
    // the current node_modules state — the guarantee a later --offline
    // install actually depends on. The install then proves the layout links.
    let fetch = crate::commands::prepare::run_prewarm_install(
        runner,
        &CmdSpec::new(
            "pnpm-fetch",
            "pnpm",
            &["fetch"],
            scenario.deadlines.install_deps_seconds,
        )
        .cwd(&cand.project_root)
        .env("CI", "1"),
        lock,
    )
    .map_err(|f| Box::new((f, Some(cand.clone()))))?;
    if !fetch.ok() {
        let fix = "fix the dependency fetch (credentials/registry access), then re-run prewarm";
        return Err(Box::new((
            step_failure(runner, "pnpm fetch", &fetch, fix),
            Some(cand),
        )));
    }
    let install = crate::commands::prepare::run_prewarm_install(
        runner,
        &CmdSpec::new(
            "pnpm-install",
            "pnpm",
            &["install", "--frozen-lockfile"],
            scenario.deadlines.install_deps_seconds,
        )
        .cwd(&cand.project_root)
        .registry_auth_env(&scenario.deps.registry_auth_env)
        // CI turns interactive install prompts into failures.
        .env("CI", "1"),
        lock,
    )
    .map_err(|f| Box::new((f, Some(cand.clone()))))?;
    if !install.ok() {
        let fix = if scenario.deps.registry_auth_env.is_empty() {
            "fix the dependency install (credentials/registry access), then re-run prewarm"
        } else {
            "dependency output was withheld; check the declared registry auth environment names and registry setup, then re-run prewarm"
        };
        return Err(Box::new((
            step_failure(runner, "pnpm install --frozen-lockfile", &install, fix),
            Some(cand),
        )));
    }

    // The install ran arbitrary lifecycle scripts; the receipt may only claim
    // the pre-install candidate if the checkout provably did not move.
    let unchanged = candidate::verify_unchanged_with(
        runner,
        &cand,
        scenario.build.owner == crate::scenario::BuildOwner::Qaren,
    );
    if let Err(check) = unchanged {
        let failure = match check {
            candidate::CandidateCheck::Unreadable(_) => Failure::candidate_unavailable("deps"),
            candidate::CandidateCheck::Drifted(detail) => Failure::new(
                "deps",
                FailureCode::CandidateDrifted,
                format!(
                    "the checkout changed while prewarming; the record would not describe a provable candidate: {detail}"
                ),
                "re-run prewarm on a stable checkout",
            ),
        };
        return Err(Box::new((failure, Some(cand))));
    }

    let Some(lockfile_sha256) = cand.lockfile_sha256.clone() else {
        return Err(Box::new((
            Failure::new(
                "deps",
                FailureCode::CandidatePathInvalid,
                "the candidate has no lockfile hash to bind the prewarm to".to_string(),
                "ensure pnpm-lock.yaml exists in the project, then re-run prewarm",
            ),
            Some(cand),
        )));
    };
    // The record must describe the lockfile the install actually satisfied; a
    // mutation during the install leaves nothing provable to bind.
    let Ok(lockfile_now) = candidate::lockfile_sha256(&cand.project_root) else {
        return Err(Box::new((
            Failure::candidate_unavailable("deps"),
            Some(cand),
        )));
    };
    if lockfile_now.as_ref() != Some(&lockfile_sha256) {
        return Err(Box::new((
            Failure::new(
                "deps",
                FailureCode::CandidateDrifted,
                "pnpm-lock.yaml changed while prewarming; the record would not describe the installed state"
                    .to_string(),
                "re-run prewarm on a stable checkout",
            ),
            Some(cand),
        )));
    }
    let record = DepsPrewarm {
        schema: PREWARM_SCHEMA.to_string(),
        worktree_root: cand.repo_root.clone(),
        project_root: cand.project_root.clone(),
        lockfile_sha256,
        at: timefmt::iso8601_utc(runner.now_epoch_ms()),
    };
    let path = buildplan::prewarm_path(&cand.repo_root);
    buildplan::save_json(&path, &record).map_err(|e| {
        Box::new((
            Failure::new(
                "deps",
                FailureCode::RunRecordUpdateFailed,
                format!("cannot persist the prewarm record {}: {e}", path.display()),
                "check .qaren directory permissions, then re-run prewarm",
            ),
            Some(cand.clone()),
        ))
    })?;

    let now = runner.now_epoch_ms();
    let mut receipt = Receipt::new(
        "prewarm",
        "none",
        ReceiptResult::Prewarmed,
        "prewarmed",
        timefmt::iso8601_utc(now),
    );
    receipt.candidate = Some(cand);
    receipt.artifacts.insert("prewarm_record".to_string(), path);
    receipt
        .timings_ms
        .insert("total".to_string(), now.saturating_sub(started_ms));
    if let Some(note) = lock_note {
        receipt.outcomes.insert("deps_install_lock".to_string(), note);
    }
    receipt.commands_executed = runner.commands_executed();
    receipt.next_action =
        "prepare with deps.policy: require-prewarm will now run offline".to_string();
    Ok(receipt)
}
