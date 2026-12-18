// Retires QaReN's runner products from a borrowed physical iPhone, and XCTest's log of the run from
// this Mac. The app under test is never touched here, and a product the phone already held before
// the run is never uninstalled.
use super::*;
use crate::adapters::ios_device::{self, AppRead};
use crate::runrecord::IosPhysicalResource;

// After the driver's exit the runner app on the phone stops within seconds; longer is not QaReN's to end.
const RUNNER_EXIT_READS: usize = 10;

fn unresolved(reason: &str, run_id: &str) -> Outcome {
    Outcome::Unresolved(format!(
        "{reason}; qaren cleanup {run_id} retries once the iPhone is connected and unlocked"
    ))
}

#[derive(serde::Deserialize)]
struct LogRemovalLine {
    status: String,
    #[serde(default)]
    detail: Option<String>,
}

// XCTest writes a session log holding the text of the fields it queried. The core removes it when it
// stops the runner; a core that was killed hard could not. Call it before `retire`, whose outcome
// decides whether the run still owes this.
pub(crate) fn remove_runner_log(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    producers_gone: bool,
    node: &Path,
    runtime_dir: &Path,
) -> Option<Outcome> {
    let phone = record
        .resources
        .ios_physical
        .clone()
        .filter(IosPhysicalResource::cleanup_owed)?;
    // Without the pre-deploy reading the core never started, so XCTest logged nothing for this run.
    if phone.pre_deploy.is_empty() {
        return Some(Outcome::Absent);
    }
    let removed = if producers_gone {
        let mut cleanup_runner = crate::exec::CleanupRunner(runner);
        run_log_removal(&mut cleanup_runner, &phone, node, runtime_dir)
    } else {
        Err("QaReN's runner driver is not proven gone, so XCTest's log stays on this Mac".into())
    };
    if let Some(phone) = record.resources.ios_physical.as_mut() {
        phone.runner_log_owed = removed.is_err();
    }
    Some(removed.unwrap_or_else(|reason| {
        Outcome::Unresolved(format!(
            "{reason}; qaren cleanup {} retries the removal",
            record.run_id
        ))
    }))
}

fn run_log_removal(
    runner: &mut dyn Runner,
    phone: &IosPhysicalResource,
    node: &Path,
    runtime_dir: &Path,
) -> Result<Outcome, String> {
    let out = runner.run(&crate::core::iphone_runner_log_spec(
        node,
        phone.runner_runtime.as_deref(),
        runtime_dir,
        &phone.team,
    ));
    let line = serde_json::from_str::<LogRemovalLine>(out.stdout.trim()).ok();
    match line {
        Some(line) if out.ok() && line.status == "removed" => Ok(Outcome::Removed),
        Some(line) if out.ok() && line.status == "absent" => Ok(Outcome::Absent),
        Some(LogRemovalLine {
            detail: Some(detail),
            ..
        }) => Err(format!(
            "XCTest's log in QaReN's iPhone runner folder stays on this Mac: {detail}"
        )),
        _ => Err(
            "XCTest's log may still be on this Mac: its removal ended without a result".to_string(),
        ),
    }
}

// `producers_gone`: the core and the runner driver are proven gone, so nothing of this run can
// still be starting the runner.
pub(crate) fn retire(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    producers_gone: bool,
) -> Option<Outcome> {
    let phone = record
        .resources
        .ios_physical
        .clone()
        .filter(|phone| !phone.retired)?;
    let run_id = record.run_id.clone();
    // A cancelled run still retires what it put on the phone: these reads and the uninstall ignore
    // the cancellation that would otherwise refuse every command.
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    // The pre-deploy reading is saved before the core that deploys the runner starts, so without it
    // this run put nothing on the phone and the phone is not read again.
    if phone.pre_deploy.is_empty() {
        if let Some(phone) = record.resources.ios_physical.as_mut() {
            phone.retired = true;
        }
        return Some(Outcome::Absent);
    }
    if !producers_gone {
        return Some(unresolved(
            "QaReN's runner driver is not proven gone, so its runner stays on the iPhone",
            &run_id,
        ));
    }
    let outcome = match retire_products(runner, &phone) {
        Ok(outcome) => outcome,
        Err(reason) => return Some(unresolved(reason, &run_id)),
    };
    if let Some(phone) = record.resources.ios_physical.as_mut() {
        phone.retired = true;
    }
    Some(outcome)
}

fn read_products(
    runner: &mut dyn Runner,
    phone: &IosPhysicalResource,
) -> Result<Vec<(String, Option<String>)>, &'static str> {
    phone
        .runner_bundle_ids
        .iter()
        .map(
            |bundle_id| match ios_device::read_app(runner, &phone.coredevice_id, bundle_id) {
                AppRead::Present(product) => Ok((bundle_id.clone(), Some(product.url))),
                AppRead::Absent => Ok((bundle_id.clone(), None)),
                AppRead::Unreadable => Err("the iPhone's apps could not be read"),
            },
        )
        .collect()
}

fn retire_products(
    runner: &mut dyn Runner,
    phone: &IosPhysicalResource,
) -> Result<Outcome, &'static str> {
    let products = read_products(runner, phone)?;
    let urls: Vec<&String> = products
        .iter()
        .filter_map(|(_, url)| url.as_ref())
        .collect();
    if !urls.is_empty() {
        let mut reads = 0;
        loop {
            let processes = ios_device::read_processes(runner, &phone.coredevice_id)
                .ok_or("the iPhone's running processes could not be read")?;
            let running = processes
                .iter()
                .any(|p| urls.iter().any(|url| ios_device::runs_inside(p, url)));
            if !running {
                break;
            }
            reads += 1;
            if reads >= RUNNER_EXIT_READS {
                return Err("QaReN's runner is still running on the iPhone");
            }
            runner.sleep(Duration::from_secs(1));
        }
    }
    let mut removed = false;
    let mut kept = false;
    for (bundle_id, url) in &products {
        let installed_before = phone
            .pre_deploy
            .iter()
            .find(|seen| &seen.bundle_id == bundle_id)
            .map(|seen| seen.present)
            .ok_or("the run record has no pre-run reading of QaReN's runner")?;
        if url.is_none() {
            continue;
        }
        if installed_before {
            kept = true;
            continue;
        }
        ios_device::uninstall(runner, &phone.coredevice_id, bundle_id);
        match ios_device::read_app(runner, &phone.coredevice_id, bundle_id) {
            AppRead::Absent => removed = true,
            AppRead::Present(_) => {
                return Err("QaReN's runner is still installed on the iPhone after its removal")
            }
            AppRead::Unreadable => {
                return Err("the removal of QaReN's runner from the iPhone could not be read back")
            }
        }
    }
    Ok(if removed {
        Outcome::Removed
    } else if kept {
        Outcome::Kept
    } else {
        Outcome::Absent
    })
}
