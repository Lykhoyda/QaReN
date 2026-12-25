// The app's process ends on the simulator while the core attaches. The refusal lines are the ones
// walk.js prints in qaren-core's test/unit/qa/ios-attach-walk.test.ts, with this run's clock.
use super::*;

use qaren::core;
use qaren::exec::PrivateOutput;
use qaren::report::{render_pr_comment, PrRun, ReportInput};
use std::time::Duration;

const START: u64 = 1_770_000_000_000;
const APP: &str = "com.rndevagent.testapp";
// What a crash report can quote from the app itself; no receipt may carry it.
const APP_LINE: &str = "synthetic-app-abort-message";
const DRIVER_PID: i32 = 9001;
// The app's processes: the one that ended first, and the one after its restart.
const FIRST: u32 = 4_711;
const SECOND: u32 = 4_822;
const SENTENCE: &str =
    "The app's process ended once while QaReN was attaching, and the app was started again.";
const NOT_ARRIVED: &str =
    "no crash report had arrived yet, look in ~/Library/Logs/DiagnosticReports";

fn facts(edit: serde_json::Value) -> serde_json::Value {
    let mut facts = serde_json::json!({
        "attempt": 2, "lastStarted": "attach", "lastCompleted": "retry_wait", "inner": "app_process_ended",
        "relaunches": 0, "relaunchFailed": false, "liveness": "dead", "elapsedMs": 3714,
        "remainingMs": 55118, "budgetMs": 58832, "foreignPages": 0, "sameNameDevices": 0
    });
    for (key, value) in edit.as_object().unwrap() {
        facts[key] = value.clone();
    }
    facts
}

fn restart(ended_ms: u64) -> serde_json::Value {
    serde_json::json!({"endedAtMs": START + ended_ms, "pid": FIRST, "by": "relaunch"})
}

// The core never read the process id before the app ended.
fn restart_of_an_unread_process(ended_ms: u64) -> serde_json::Value {
    let mut restart = restart(ended_ms);
    restart.as_object_mut().unwrap().remove("pid");
    restart
}

fn refused(code: &str, facts: serde_json::Value, restart: Option<serde_json::Value>) -> String {
    let mut result = serde_json::json!({
        "verdict": "REFUSED", "code": code,
        "message": "the app's process ended while QaReN was attaching", "admission": facts
    });
    if let Some(restart) = restart {
        result["attachRestart"] = restart;
    }
    result.to_string()
}

fn ended_again_after(restart: serde_json::Value) -> String {
    refused(
        "CDP_NOT_CONNECTED",
        facts(serde_json::json!({"relaunches": 1})),
        Some(restart),
    )
}

fn ended_twice() -> String {
    ended_again_after(restart(2_000))
}

fn passed(restart: Option<serde_json::Value>) -> String {
    let stdout = pass_stdout();
    let last: serde_json::Value = serde_json::from_str(stdout.lines().last().unwrap()).unwrap();
    let mut result = last["payload"].clone();
    if let Some(restart) = restart {
        result["attachRestart"] = restart;
    }
    result.to_string()
}

fn crash(second: &str, pid: u32, exception: &str) -> String {
    let body = serde_json::json!({
        "pid": pid,
        "procPath": format!("/Users/someone/Library/Developer/CoreSimulator/Devices/{UDID}/data/Containers/Bundle/Application/X/testapp.app/testapp"),
        "captureTime": format!("2026-02-02 02:40:{second} +0000"),
        "exception": {"type": exception},
        "termination": {"namespace": "SIGNAL", "indicator": "Abort trap: 6"},
        "asi": {"libsystem_c.dylib": [APP_LINE]}
    });
    format!("{{\"bundleID\":\"{APP}\"}}\n{body}")
}

// macOS stamped a real crash of the Test App 96 ms after its process had exited, so the core can note an end before
// the stamp of its own report.
fn first_crash(exception: &str) -> String {
    crash("02.0960", FIRST, exception)
}

// The scripted host, on which one crash report lands once the scripted clock reaches its time.
struct Host {
    mock: MockRunner,
    reports: PathBuf,
    late: Option<(u64, String)>,
}

impl Runner for Host {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        self.mock.execute(spec, interruptible)
    }
    fn execute_private(&mut self, spec: &CmdSpec, input: &[u8], interruptible: bool) -> PrivateOutput {
        self.mock.execute_private(spec, input, interruptible)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: Duration) {
        self.mock.sleep(duration);
        if let Some((_, text)) = self.late.take_if(|(at, _)| *at <= self.mock.now_epoch_ms()) {
            std::fs::write(self.reports.join("late.ips"), text).unwrap();
        }
    }
    fn now_epoch_ms(&self) -> u64 {
        self.mock.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.mock.env_var(name)
    }
    fn cancellation(&self) -> Option<String> {
        self.mock.cancellation()
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.mock.adb_server_absent(port)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.mock.start_held(pid)
    }
    fn child_exited(&mut self, pid: i32) -> bool {
        self.mock.child_exited(pid)
    }
}

#[derive(Default)]
struct Case {
    reports: Vec<String>,
    // (ms after the wait began, report)
    late: Option<(u64, String)>,
    cancel_after_ms: Option<u64>,
    // Apps Metro had registered before this run's launch.
    registered: Option<u64>,
    driver: bool,
}

struct Ran {
    receipt: qaren::receipt::Receipt,
    report: String,
    // What the core was told about this run's Metro.
    metro: serde_json::Value,
}

impl Ran {
    fn detail(&self) -> String {
        self.receipt.failure.as_ref().unwrap().detail.to_string()
    }
    fn waited(&self, phase: &str) -> Option<u64> {
        self.receipt.timings_ms.get(phase).copied()
    }
    fn restarted(&self) -> Option<&str> {
        let note = self.receipt.outcomes.get("app_restarted_at_attach");
        note.map(String::as_str)
    }
}

// One check whose core prints `result`. Teardown takes three seconds of the scripted clock, so the read of the
// crash reports begins at START + 3 s.
fn check(result: &str, case: Case) -> Ran {
    let (repo, app) = app_repo();
    let home = repo.join("home");
    let reports = home.join("Library/Logs/DiagnosticReports");
    std::fs::create_dir_all(&reports).unwrap();
    for (index, report) in case.reports.iter().enumerate() {
        std::fs::write(reports.join(format!("{index}.ips")), report).unwrap();
    }
    let mut mock = MockRunner::new();
    mock.environment
        .insert("HOME".into(), home.display().to_string());
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let pass = result.contains(r#""verdict":"PASS""#);
    let mut lines = Vec::new();
    if case.driver {
        lines.push(("resource", format!(r#"{{"kind":"runner_driver","pid":{DRIVER_PID}}}"#)));
    }
    if pass {
        lines.push(("admitted", "{}".to_string()));
        lines.push(("row", row(1, "step")));
        lines.push(("row", row(2, "check")));
    }
    lines.push(("result", result.to_string()));
    let stdout: String = lines
        .iter()
        .zip(2..)
        .map(|((kind, payload), seq)| envelope(seq, kind, payload) + "\n")
        .collect();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(if pass { 0 } else { 4 }));
    script_core_identity(&mut mock);
    if case.driver {
        mock.expect_run(
            &format!("ps -o pgid= -p {DRIVER_PID}"),
            CmdOutput::success(&format!("{DRIVER_PID}\n")),
        );
        mock.expect_run(
            &format!("ps -p {DRIVER_PID} -o lstart="),
            CmdOutput::success(LSTART),
        );
        mock.expect_run(
            &format!("ps -p {DRIVER_PID} -o command="),
            CmdOutput::success(&format!("xcodebuild test-without-building -destination id={UDID}")),
        );
    }
    script_drift_status(&mut mock);
    script_teardown_after_drift(
        &mut mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        None,
    );
    if case.driver {
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        mock.expect_run(&format!("ps -p {DRIVER_PID} -o lstart="), CmdOutput::success(""));
    }
    script_host_probe(&mut mock, UDID, hosts_absent());
    let began = START + 3_000;
    mock.cancel_at_ms = case
        .cancel_after_ms
        .map(|after| (began + after, "interrupted".to_string()));
    let req = request(&repo, &app, 30);
    if let Some(before) = case.registered {
        let logs = req.runs_root.join(run_id()).join("logs");
        mock.observe = Some(Box::new(move |spec| {
            let count = match spec.label.as_str() {
                "metro-manifest" => before,
                "simctl-launch" => before + 1,
                _ => return,
            };
            std::fs::create_dir_all(&logs).unwrap();
            std::fs::write(logs.join("metro.bundle-registrations"), format!("{count}\n")).unwrap();
        }));
    }
    let mut host = Host {
        mock,
        reports,
        late: case.late.map(|(after, text)| (began + after, text)),
    };
    let receipt = run(&mut host, &req);
    assert_eq!(host.mock.remaining(), 0);
    let report = std::fs::read_to_string(req.runs_root.join(&receipt.run_id).join("report.md")).unwrap();
    let sent = host.mock.piped_stdin_text(host.mock.piped_stdin.len() - 1);
    let mut request: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
    Ran { receipt, report, metro: request["payload"]["target"]["metroBundleRequests"].take() }
}

#[test]
fn the_core_learns_how_many_apps_had_run_their_bundle_before_this_launch() {
    let ran = check(&passed(None), Case { registered: Some(2), ..Default::default() });
    assert_eq!(ran.metro["registeredAtLaunch"], 2, "{}", ran.metro);
    let path = ran.metro["registeredPath"].as_str().unwrap();
    assert!(path.ends_with("/logs/metro.bundle-registrations"), "{path}");

    let unknown = check(&passed(None), Case::default()).metro;
    assert!(unknown.get("path").is_some(), "{unknown}");
    assert!(unknown.get("registeredPath").is_none(), "{unknown}");
    assert!(unknown.get("registeredAtLaunch").is_none(), "{unknown}");
}

#[test]
fn an_ended_app_is_named_as_the_cause_with_what_was_done_about_it() {
    let failed = serde_json::json!({"relaunches": 1, "relaunchFailed": true});
    let blocked = serde_json::json!({"relaunchBlocked": "driver_busy"});
    for (result, cause, action) in [
        (ended_twice(), "app_process_dead_after_restart", "inspect_app_crash"),
        (
            refused("CDP_NOT_CONNECTED", facts(serde_json::json!({})), None),
            "app_process_dead",
            "inspect_app_crash",
        ),
        // An earlier relaunch of the living app counts in `relaunches`, and it is not a restart of an ended app.
        (
            refused("CDP_NOT_CONNECTED", facts(serde_json::json!({"relaunches": 1})), None),
            "app_process_dead",
            "inspect_app_crash",
        ),
        (
            refused("CDP_NOT_CONNECTED", facts(failed), None),
            "app_restart_failed",
            "check_device_connection",
        ),
        (
            refused("BUSY_FOREIGN_FLOW", facts(blocked), None),
            "app_restart_blocked_by_driver",
            "wait_for_other_driver",
        ),
    ] {
        let ran = check(&result, Case::default());
        assert_eq!(ran.receipt.result, ReceiptResult::Refused);
        let failure = serde_json::to_value(ran.receipt.failure.as_ref().unwrap()).unwrap();
        assert_eq!(failure["recovery"]["cause"], cause, "{failure}");
        assert_eq!(failure["recovery"]["action"], action, "{failure}");
        assert_eq!(failure["next_action"], action, "{failure}");
        assert_eq!(failure["phase"], "attach", "{failure}");
        let instruction = failure["recovery"]["instruction"].as_str().unwrap();
        for android in ["adb", "force-stop", "device"] {
            assert!(!instruction.contains(android), "{instruction}");
        }
    }
}

#[test]
fn a_failed_relaunch_of_a_living_ios_app_never_says_the_app_may_be_stopped() {
    let alive = facts(serde_json::json!({
        "inner": "target_readiness_timeout", "liveness": "not_probed", "relaunches": 1, "relaunchFailed": true
    }));
    let ran = check(&refused("CDP_NOT_CONNECTED", alive, None), Case::default());
    assert_eq!(ran.receipt.result, ReceiptResult::Refused);
    assert!(ran.receipt.failure.as_ref().unwrap().recovery.is_none());
    assert_eq!(ran.waited("app_crash_report"), None);
}

// The core and the CLI each list the admission classes; a class only the core knows makes the CLI drop the whole
// result line.
#[test]
fn the_cli_accepts_every_admission_class_the_core_can_send() {
    let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core/src/qa/timing.ts");
    let source = std::fs::read_to_string(core).unwrap();
    let (_, list) = source.split_once("ADMISSION_INNER_CLASSES = [").unwrap();
    let (list, _) = list.split_once(']').unwrap();
    let classes: Vec<&str> = list.split('\'').skip(1).step_by(2).collect();
    assert!(classes.contains(&"app_process_ended"), "{classes:?}");
    for class in classes {
        let sent = facts(serde_json::json!({ "inner": class }));
        let facts: qaren::failure::AdmissionFacts = serde_json::from_value(sent).unwrap();
        assert!(facts.valid(), "{class}");
    }
}

#[test]
fn a_refusal_for_an_ended_app_waits_for_that_ends_crash_report_and_no_longer() {
    let first = || first_crash("EXC_FIRST");
    let second = || crash("04.0000", SECOND, "EXC_CRASH");
    let named = "crash report of 2026-02-02T02:40:04Z: exception EXC_CRASH, termination SIGNAL";
    for (name, case, waited, words) in [
        ("none arrives", Case::default(), 15_000, NOT_ARRIVED),
        (
            "only the first end's report is there",
            Case { reports: vec![first()], ..Default::default() },
            15_000,
            NOT_ARRIVED,
        ),
        (
            "both are there",
            Case { reports: vec![first(), second()], ..Default::default() },
            0,
            named,
        ),
        (
            "it arrives during the wait",
            Case { reports: vec![first()], late: Some((4_000, second())), ..Default::default() },
            4_000,
            named,
        ),
    ] {
        let ran = check(&ended_twice(), case);
        assert_eq!(ran.waited("app_crash_report"), Some(waited), "{name}");
        assert!(ran.detail().ends_with(words), "{name}: {}", ran.detail());
        assert!(!ran.receipt.to_json().contains("EXC_FIRST"), "{name}");
        assert!(!ran.receipt.to_json().contains(APP_LINE), "{name}");
        assert_eq!(
            ran.restarted(),
            Some("the app's process ended at 2026-02-02T02:40:02Z while QaReN was attaching; QaReN started the app again"),
            "{name}"
        );
    }
    // Without a restart there is only one end, and any crash of the app since its launch is that one.
    let once = refused("CDP_NOT_CONNECTED", facts(serde_json::json!({})), None);
    let ran = check(&once, Case { reports: vec![first()], ..Default::default() });
    assert_eq!(ran.waited("app_crash_report"), Some(0));
    assert!(
        ran.detail().ends_with("crash report of 2026-02-02T02:40:02Z: exception EXC_FIRST, termination SIGNAL"),
        "{}",
        ran.detail()
    );
    let ran = check(
        &ended_twice(),
        Case { cancel_after_ms: Some(3_000), ..Default::default() },
    );
    assert_eq!(ran.waited("app_crash_report"), Some(3_000));
    assert_eq!(ran.receipt.failure.unwrap().code, FailureCode::RunCancelled);
}

#[test]
fn without_the_first_process_id_only_a_report_from_well_after_its_end_answers() {
    let result = ended_again_after(restart_of_an_unread_process(2_000));
    let mut reports = vec![first_crash("EXC_FIRST")];
    let ran = check(&result, Case { reports: reports.clone(), ..Default::default() });
    assert_eq!(ran.waited("app_crash_report"), Some(15_000));
    assert!(ran.detail().ends_with(NOT_ARRIVED), "{}", ran.detail());

    reports.push(crash("07.5000", SECOND, "EXC_CRASH"));
    let ran = check(&result, Case { reports, ..Default::default() });
    assert_eq!(ran.waited("app_crash_report"), Some(0));
    assert!(ran.detail().contains("exception EXC_CRASH"), "{}", ran.detail());
}

#[test]
fn the_springboard_scan_gets_only_what_the_app_crash_read_left() {
    let ran = check(&ended_twice(), Case { driver: true, ..Default::default() });
    assert_eq!(ran.waited("app_crash_report"), Some(15_000));
    assert_eq!(ran.waited("springboard_scan"), Some(45_000));
}

fn comment(result: &str, failure: Option<&qaren::failure::Failure>) -> String {
    let result: serde_json::Value = serde_json::from_str(result).unwrap();
    let mut ledger =
        serde_json::to_value(core::synthesized_ledger(&[], result["verdict"].as_str().unwrap(), "")).unwrap();
    for key in ["admission", "attachRestart"] {
        ledger[key] = result[key].clone();
    }
    let ledger: core::Ledger = serde_json::from_value(ledger).unwrap();
    render_pr_comment(
        &ReportInput {
            installed_app: None,
            video: None,
            run_id: "check-20260202T024000Z",
            platform: "ios",
            app_id: APP,
            device: "qaren-check",
            ledger: &ledger,
        },
        failure,
        &PrRun {
            tested_sha: PR_HEAD,
            tested_on: None,
            tested_older_commit: false,
            failing_picture_held: false,
            video: &qaren::record::VideoStatus::Available,
            video_continuity: &[],
            screenshot: None,
            plan_sha256: "plan-hash",
            plan_title: None,
            video_publication: &qaren::record::VideoPublication::Eligible,
        },
        &qaren::redact::MachineIdentity::default(),
    )
}

#[test]
fn a_run_that_recovered_says_so_once_and_never_waits() {
    // A later crash of the restarted app is told apart by its process, or without one by its time.
    for (restart, later) in [
        (restart(2_000), "04.0000"),
        (restart_of_an_unread_process(2_000), "08.0000"),
    ] {
        let recovered = passed(Some(restart));
        let reports = vec![first_crash("EXC_CRASH"), crash(later, SECOND, "EXC_LATER")];
        let ran = check(&recovered, Case { reports, ..Default::default() });
        assert_eq!(ran.receipt.result, ReceiptResult::Pass, "{:?}", ran.receipt.failure);
        assert_eq!(ran.waited("app_crash_report"), Some(0));
        assert_eq!(
            ran.restarted(),
            Some("the app's process ended at 2026-02-02T02:40:02Z while QaReN was attaching; QaReN started the app again; crash report of 2026-02-02T02:40:02Z: exception EXC_CRASH, termination SIGNAL")
        );
        assert_eq!(ran.report.matches(SENTENCE).count(), 1, "{}", ran.report);
        assert_eq!(comment(&recovered, None).matches(SENTENCE).count(), 1);
    }

    for (by, words) in [
        ("session-open", "opening the session started the app again"),
        ("outside", "something other than QaReN started the app again"),
    ] {
        let mut restart = restart(2_000);
        restart["by"] = by.into();
        let ran = check(&passed(Some(restart)), Case::default());
        assert_eq!(ran.waited("app_crash_report"), Some(0));
        assert_eq!(
            ran.restarted(),
            Some(format!("the app's process ended at 2026-02-02T02:40:02Z while QaReN was attaching; {words}; {NOT_ARRIVED}").as_str())
        );
    }
}

#[test]
fn no_report_says_once_after_a_second_end_or_without_a_restart() {
    let ran = check(&ended_twice(), Case::default());
    assert!(!ran.report.contains(SENTENCE), "{}", ran.report);
    assert!(!comment(&ended_twice(), ran.receipt.failure.as_ref()).contains(SENTENCE));

    let ran = check(&passed(None), Case::default());
    assert_eq!(ran.receipt.result, ReceiptResult::Pass);
    assert!(!ran.report.contains(SENTENCE), "{}", ran.report);
    assert!(!comment(&passed(None), None).contains(SENTENCE));
    assert_eq!(ran.restarted(), None);
    assert_eq!(ran.waited("app_crash_report"), None);

    // A later refusal of another kind still says that the app had ended once.
    let other = facts(serde_json::json!({"inner": "dev_runtime_unproven", "liveness": "alive", "relaunches": 1,
        "targetsTotal": 1, "devTrue": 0, "devFalse": 0, "devUndefined": 1, "devUnknown": 0}));
    let ran = check(&refused("CDP_NOT_CONNECTED", other, Some(restart(2_000))), Case::default());
    assert_eq!(ran.report.matches(SENTENCE).count(), 1, "{}", ran.report);
    assert_eq!(ran.waited("app_crash_report"), Some(0));
}

// The CLI writes a cancelled run's ledger itself and takes only named parts from the core's last line.
#[test]
fn a_cancelled_run_still_says_that_the_app_ended_and_was_started_again() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    script_provision(&mut mock);
    script_drift_status(&mut mock);
    script_host_probe(&mut mock, UDID, hosts_absent());
    let result = serde_json::json!({
        "verdict": "REFUSED", "code": "RUN_CANCELLED", "message": "the run was cancelled",
        "attachRestart": restart(2_000)
    });
    let line = envelope(2, "result", &result.to_string()) + "\n";
    mock.expect_spawn_piped("walk.js", 9000, &line, None);
    script_core_identity(&mut mock);
    script_teardown_resources_unrecorded(
        &mut mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(hosts_absent()),
    );
    mock.cancel_after = Some(("-p 9000".into(), "received SIGTERM".into()));
    let req = request(&repo, &app, 30);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.failure.as_ref().unwrap().code, FailureCode::RunCancelled);
    let note = receipt.outcomes.get("app_restarted_at_attach").expect("the receipt names the restart");
    assert!(note.contains("QaReN started the app again"), "{note}");
    let report = std::fs::read_to_string(req.runs_root.join(&receipt.run_id).join("report.md")).unwrap();
    assert_eq!(report.matches(SENTENCE).count(), 1, "{report}");
}

// The README's promise for a kept app that exits or is replaced while QaReN waits for it to be ready.
#[test]
fn a_kept_app_that_ends_while_the_core_attaches_is_recorded_as_lost() {
    use qaren::continuation::{Reason, State};
    let result = refused("CDP_NOT_CONNECTED", facts(serde_json::json!({})), None);
    let stdout = envelope(2, "result", &result) + "\n";
    for reason in [Reason::AppNotRunning, Reason::AppProcessChanged] {
        let (_repo, req, mock, receipt) = continued_walk_until(
            &stdout,
            4,
            false,
            |_, mock| {
                mock.environment.insert("HOME".into(), "/no-such-home".into());
            },
            |mock| {
                script_drift_status(mock);
                mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
                mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
                if reason == Reason::AppNotRunning {
                    script_app_process_record(mock, UDID);
                } else {
                    script_kept_app(mock, 513);
                }
                script_teardown_resources_unrecorded(
                    mock,
                    CmdOutput::success("1 1 S\n6000 6000 S\n"),
                    false,
                    UDID,
                    Some(hosts_absent()),
                );
            },
        );
        assert_eq!(mock.remaining(), 0, "{reason}");
        assert_eq!(receipt.result, ReceiptResult::Refused, "{reason}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ContinuationUnproven, "{failure:?}");
        let detail = failure.detail.to_string();
        assert!(detail.contains(&format!("({reason})")), "{detail}");
        assert!(detail.ends_with(NOT_ARRIVED), "{detail}");
        let continuation = receipt.continuation.as_ref().unwrap();
        assert_eq!(continuation.state, State::Lost, "{reason}");
        assert_eq!(continuation.reason, Some(reason));
        assert!(!continuation.lost_in_walk);
        let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
        assert_eq!(record.continuation.as_ref(), Some(continuation));
    }
}
