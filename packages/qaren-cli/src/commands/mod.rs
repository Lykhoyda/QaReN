pub mod cleanup;
pub mod complete;
pub mod doctor;
pub mod prepare;
pub mod prewarm;
pub mod status;
pub mod update;

use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::receipt::{DeviceIdentity, MetroIdentity, Receipt, ScenarioIdentity};
use crate::runrecord::RunRecord;
use std::path::{Path, PathBuf};

pub fn repo_root_of_cwd(runner: &mut dyn Runner) -> Result<PathBuf, Failure> {
    let output = runner.run(&CmdSpec::new(
        "git-toplevel",
        "git",
        &["rev-parse", "--show-toplevel"],
        20,
    ));
    if !output.ok() {
        return Err(Failure::new(
            "load",
            FailureCode::CandidateGitUnavailable,
            format!("git rev-parse --show-toplevel failed: {}", output.summary()),
            "run qaren from inside the app checkout",
        ));
    }
    Ok(PathBuf::from(output.stdout.trim()))
}

pub fn scenario_identity(record: &RunRecord) -> ScenarioIdentity {
    ScenarioIdentity {
        name: record.scenario.name.clone(),
        platform: match record.scenario.platform {
            crate::scenario::Platform::Ios => "ios".to_string(),
            crate::scenario::Platform::Android => "android".to_string(),
        },
        path: record.scenario_path.clone(),
        sha256: record.scenario_sha256.clone(),
    }
}

pub fn device_identity(record: &RunRecord) -> DeviceIdentity {
    let mut identity = DeviceIdentity {
        kind: None,
        model: None,
        ios: None,
        ios_udid: None,
        ios_name: None,
        ios_device_type: None,
        ios_runtime: None,
        farm_ssh_host: None,
        farm_path: None,
        farm_slot: None,
        farm_lease_holder: None,
        avd: None,
        remote_serial: None,
        remote_adb_port: None,
        tunnel_local_port: None,
        tunnel_identity: None,
        local_adb_serial: None,
        usb_serial: None,
        usb_lock_dir: None,
        usb_lock_holder: None,
    };
    if let Some(sim) = &record.resources.ios_simulator {
        identity.ios_udid = Some(sim.udid.clone());
        identity.ios_name = Some(sim.name.clone());
        identity.ios_device_type = Some(sim.device_type.clone());
        identity.ios_runtime = Some(sim.runtime.clone());
    }
    if let Some(phone) = &record.resources.ios_physical {
        let projection = phone.device_projection();
        identity.kind = Some(projection.kind);
        identity.model = Some(projection.model);
        identity.ios = Some(projection.ios);
    }
    if let Some(farm) = &record.resources.farm {
        identity.farm_ssh_host = Some(farm.ssh_host.clone());
        identity.farm_path = Some(farm.farm_path.clone());
        identity.farm_slot = Some(farm.slot);
        identity.farm_lease_holder = Some(farm.holder.clone());
        identity.avd = Some(farm.avd.clone());
        identity.remote_serial = Some(farm.remote_serial.clone());
        identity.remote_adb_port = Some(farm.adb_port);
    }
    if let Some(tunnel) = &record.resources.tunnel {
        identity.tunnel_local_port = Some(tunnel.local_port);
        identity.tunnel_identity = tunnel.identity.clone();
    }
    identity.local_adb_serial = record.resources.adb_local_serial.clone();
    if let Some(usb) = &record.resources.usb_device {
        identity.usb_serial = Some(usb.serial.clone());
        identity.usb_lock_dir = Some(usb.lock_dir.clone());
        identity.usb_lock_holder = Some(usb.holder.clone());
    }
    identity
}

pub fn metro_identity(record: &RunRecord) -> Option<MetroIdentity> {
    record.resources.metro.as_ref().map(|m| MetroIdentity {
        port: m.port,
        endpoint: m.endpoint.clone(),
        pid: Some(m.spawned.pid),
        pgid: Some(m.spawned.pgid),
        identity: m.identity.clone(),
    })
}

pub(crate) fn attach_device_helpers(receipt: &mut Receipt, helpers: &crate::device_helpers::Scan) {
    receipt.device_helpers = helpers.helpers.iter().map(|f| f.note()).collect();
    if helpers
        .helpers
        .iter()
        .any(|f| f.outcome == crate::device_helpers::Outcome::SurvivedKill)
    {
        receipt.hints.push(crate::receipt::Hint {
            code: "DEVICE_HELPER_SURVIVED".into(),
            text: "the next run tries once more; if it stays, only a restart of this machine removes it; ask the user before restarting".into(),
        });
    }
}

pub(crate) fn finish_host(
    runner: &mut dyn crate::exec::Runner,
    receipt: &mut Receipt,
    start: crate::host_capacity::Sample,
    helpers: &crate::device_helpers::Scan,
) {
    let os = runner.host_os();
    let end = crate::host_capacity::sample(runner, os);
    attach_device_helpers(receipt, helpers);
    let dry_run = receipt.dry_run;
    if end.constrained() && receipt.ledger.is_none() {
        // A walked run already saved its final failure. Host load remains separate in its host summary.
        // A memory refusal already names the host numbers it waited on, and a device that ran out of
        // its own memory is not explained by the host's load. Nor is a dry run's missing model key, whose
        // text also stays unmasked only as long as nothing is added to it.
        if let Some(failure) = receipt.failure.as_mut().filter(|f| {
            f.code.is_refusal()
                && f.code != crate::failure::FailureCode::HostUnderPressure
                && f.subreason.as_deref() != Some(crate::failure::Failure::DEVICE_LOW_MEMORY)
                && !(dry_run && crate::run::is_dry_run_fact("/failure/detail", &f.detail))
        }) {
            failure.detail = crate::redact::OutputText::from_output(&format!(
                "{}; the host was under load: {}",
                failure.detail,
                end.summary()
            ));
        }
    }
    receipt.host = Some(crate::host_capacity::RunSamples { start, end });
    let ending = match receipt.cleanup.get("metro").map(String::as_str) {
        Some("removed" | "absent") => " and has been stopped",
        None if receipt.failure.is_none() && receipt.metro.is_some() => "",
        _ => " and could not be confirmed stopped",
    };
    if let Some(notice) = receipt.outcomes.get_mut("metro_bind_recovery") {
        *notice =
            format!("Metro was restarted once on all network interfaces during this run{ending}.");
    }
    if let Some(notice) = receipt.outcomes.get_mut("metro_bind_exposure") {
        // A listener QaReN cannot place in its Metro's process group is named as the port's
        // exposure, never as Metro's own bind.
        let listener = match notice.as_str() {
            "other-process" => Some("another process's listener"),
            "unattributed" => Some("a listener QaReN could not attribute to its Metro"),
            _ => None,
        };
        if let Some(listener) = listener {
            *notice = format!(
                "QaReN's Metro port was open beyond loopback during this run through {listener}."
            );
        }
        let cause = match notice.as_str() {
            "pin-loaded" => {
                "the dev server opened a listener that QaReN's 127.0.0.1 bind did not cover."
            }
            "pin-not-loaded" => "QaReN's 127.0.0.1 bind did not take effect in the dev server.",
            _ => "",
        };
        if !cause.is_empty() {
            *notice = format!(
                "Metro listened on all network interfaces during this run{ending}; {cause}"
            );
        }
    }
    if let Err(error) =
        crate::report::write_host(receipt, crate::device_helpers::report_line(helpers))
    {
        receipt.outcomes.insert(
            "host_report".into(),
            format!("host summary could not be written: {error}"),
        );
    }
    receipt.commands_executed = runner.commands_executed();
}

const RAW_LOGS_NOTICE: &str = "process logs in this run's logs folder may contain private app or tool output, such as the app's own console lines in the Metro log; keep the run folder on this machine";

pub fn attach_artifacts(receipt: &mut Receipt, runs_root: &Path, record: &RunRecord) {
    let run_dir = RunRecord::run_dir(runs_root, &record.run_id);
    if run_dir.join("logs").is_dir() {
        receipt
            .outcomes
            .insert("raw_logs".to_string(), RAW_LOGS_NOTICE.to_string());
    }
    receipt
        .artifacts
        .insert("run_dir".to_string(), run_dir.clone());
    receipt
        .artifacts
        .insert("run_record".to_string(), run_dir.join("run.json"));
    if let Some(metro) = &record.resources.metro {
        receipt
            .artifacts
            .insert("build_log".to_string(), metro.log.clone());
    }
    let build_log = run_dir.join("logs/expo-run-ios.log");
    if build_log.is_file() {
        if let Some(metro) = &record.resources.metro {
            receipt
                .artifacts
                .insert("metro_log".into(), metro.log.clone());
        }
        receipt.artifacts.insert("build_log".into(), build_log);
    }
    if let Some(tunnel) = &record.resources.tunnel {
        receipt
            .artifacts
            .insert("tunnel_log".to_string(), tunnel.log.clone());
    }
    if record.handoff.is_some() {
        receipt.artifacts.insert(
            "handoff".to_string(),
            crate::handoff::document_path(runs_root, &record.run_id),
        );
    }
}

#[cfg(test)]
mod finish_host_dry_run_tests {
    use crate::exec::{CmdOutput, MockRunner};
    use crate::failure::{Failure, FailureCode};
    use crate::receipt::{Receipt, ReceiptResult};

    // Intent (review of the dry run): only check --dry-run leaves the load note off; the same words on an ordinary receipt do not.
    #[test]
    fn an_ordinary_refusal_worded_like_a_dry_runs_still_gets_the_load_note() {
        let detail =
            "the model must read line 1 of the plan, and no usable TYPESAFE_API_KEY is set";
        for (dry_run, noted) in [(false, true), (true, false)] {
            let mut runner = MockRunner::new();
            if cfg!(target_os = "linux") {
                runner.expect_run("cat", CmdOutput::success("MemTotal: 16000000 kB\n"));
                runner.expect_run(
                    "cat",
                    CmdOutput::success("99.00 99.00 99.00 1/100 1\ncpu0 1 0 0 1 0 0 0 0\n"),
                );
            } else {
                runner.expect_run("vm_stat", CmdOutput::success(""));
                runner.expect_run(
                    "sysctl",
                    CmdOutput::success("hw.logicalcpu: 1\nvm.loadavg: { 99.00 99.00 99.00 }\n"),
                );
            }
            let mut receipt = Receipt::new(
                "check",
                "none",
                ReceiptResult::Refused,
                "preflight",
                String::new(),
            );
            receipt.dry_run = dry_run;
            receipt.failure = Some(Failure::new(
                "preflight",
                FailureCode::JevUnreachable,
                detail,
                "next",
            ));
            super::finish_host(
                &mut runner,
                &mut receipt,
                Default::default(),
                &crate::device_helpers::Scan {
                    helpers: Vec::new(),
                    complete: true,
                },
            );
            let said = receipt.failure.unwrap().detail.to_string();
            assert_eq!(said.contains("the host was under load"), noted, "{said}");
        }
    }
}
