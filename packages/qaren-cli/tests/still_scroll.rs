// Intent of this file: a plain Scroll that moved nothing stays a pass, but no report shows it as
// proven (the chosen rule for unchanged plain Scroll steps: qualified PASS, later checks still run).
use qaren::core::Ledger;
use qaren::failure::{Failure, FailureCode};
use qaren::receipt::{Receipt, ReceiptResult};
use qaren::record::{VideoPublication, VideoStatus};
use qaren::redact::MachineIdentity;
use qaren::report::{self, PrRun, ReportInput};
use serde_json::{json, Value};

mod common;
use common::still_scroll::{ledger, wire};

fn reports(ledger: &Ledger, refusal: Option<&Failure>) -> [String; 3] {
    let input = ReportInput {
        installed_app: None,
        video: None,
        run_id: "check-test",
        platform: "ios",
        app_id: "com.example",
        device: "test-device",
        ledger,
    };
    let pr = PrRun {
        tested_sha: "abcdef1234567",
        tested_on: None,
        tested_older_commit: false,
        video: &VideoStatus::Available,
        video_continuity: &[],
        screenshot: None,
        failing_picture_held: false,
        plan_sha256: "plan-hash",
        plan_title: None,
        video_publication: &VideoPublication::Eligible,
    };
    let machine = MachineIdentity::default();
    let url = "https://example.org/comment";
    [
        report::render(&input),
        report::render_pr_comment(&input, refusal, &pr, &machine),
        report::render_pr_description(&input, refusal, &pr, &machine, url, None),
    ]
}

fn line_of<'a>(report: &'a str, place: &str) -> &'a str {
    report
        .lines()
        .find(|line| line.contains(&format!("{place}:")))
        .unwrap_or_else(|| panic!("no {place}: {report}"))
}

#[test]
fn every_report_counts_and_marks_the_unproven_scrolls() {
    // The reason may be withheld, so the marks must not need it.
    for withheld in [false, true] {
        let mut wire = wire();
        if withheld {
            for row in wire["steps"].as_array_mut().unwrap() {
                row.as_object_mut().unwrap().remove("reason");
            }
        }
        let [local, comment, description] = reports(&ledger(wire), None);
        for report in [&local, &comment, &description] {
            assert!(
                report.contains("PASS · 2 unproven Scroll steps"),
                "{report}"
            );
        }
        for report in [&local, &comment] {
            for place in ["plan line 21", "plan line 25"] {
                let line = line_of(report, place);
                assert!(line.starts_with(&format!("- ? {place}")), "{line}");
                assert!(line.contains("(attempt 2)"), "{line}");
                assert_eq!(
                    line.matches("no visible change after two scrolls").count(),
                    1,
                    "{line}"
                );
                assert_eq!(
                    line.matches("SCROLL\\_NO\\_VISIBLE\\_CHANGE").count(),
                    1,
                    "{line}"
                );
                assert!(
                    line.contains("not proof that the end of the content was reached"),
                    "{line}"
                );
            }
            assert!(
                line_of(report, "line 22").starts_with("- ✓ line 22"),
                "{report}"
            );
        }
    }
}

#[test]
fn one_unproven_scroll_is_singular_and_only_a_pass_is_qualified() {
    assert_eq!(
        report::qualified_verdict("pass", 0, 1),
        "pass · 1 unproven Scroll step"
    );
    assert_eq!(
        report::qualified_verdict("PASS", 1, 2),
        "PASS (1 development overlay warning) · 2 unproven Scroll steps"
    );
    let mut failed = wire();
    failed["verdict"] = "FAIL".into();
    failed["failure"] = json!({"step":28,"seen":"scroll target absent","kind":"step"});
    for report in reports(&ledger(failed), None) {
        assert!(
            report.contains("FAIL") && !report.contains("unproven Scroll step"),
            "{report}"
        );
    }
    let refusal = Failure::new(
        "walk",
        FailureCode::CoreRefused,
        "REACT_COVERAGE_LOST",
        "run again",
    );
    let [_, comment, description] = reports(&ledger(wire()), Some(&refusal));
    for report in [comment, description] {
        assert!(
            report.contains("REFUSED") && !report.contains("unproven Scroll step"),
            "{report}"
        );
    }
    // Not a refusal, so these reports still name the walk's own verdict.
    let drifted = Failure::new(
        "verify",
        FailureCode::CandidateDrifted,
        "the checkout changed during the run",
        "run again",
    );
    let [_, comment, description] = reports(&ledger(wire()), Some(&drifted));
    for report in [comment, description] {
        assert!(
            report.contains("PASS") && !report.contains("unproven Scroll step"),
            "{report}"
        );
    }
}

// A lost React connection refuses the run whatever a still Scroll says, and a reconnected one keeps both notes.
#[test]
fn a_still_scroll_beside_a_lost_react_connection_never_softens_the_refusal() {
    let mut lost = wire();
    lost["steps"][1]["reactCoverage"] = "lost".into();
    let mut reconnected = lost.clone();
    lost["verdict"] = "REFUSED".into();
    lost["failure"] = json!({"step":21,"seen":"React coverage was lost during the walk"});
    let lost = ledger(lost);
    let summary = report::summarize(&lost);
    assert_eq!(summary.verdict_label(), "REFUSED");
    assert_eq!(summary.no_visible_change_scrolls, [21, 25]);
    let stored: Value =
        serde_json::from_str(&receipt(&lost, ReceiptResult::Refused).to_json()).unwrap();
    assert!(stored["ledger"].get("failed_step").is_none(), "{stored}");
    let local = &reports(&lost, None)[0];
    assert!(!local.contains("unproven Scroll step"), "{local}");
    let line = line_of(local, "plan line 21");
    assert!(
        line.starts_with("- ? ") && line.contains("React coverage lost"),
        "{line}"
    );

    reconnected["steps"][1]["reactConnections"] = json!(["lost", "reconnected"]);
    for report in &reports(&ledger(reconnected), None)[..2] {
        assert!(
            report.contains("PASS · 2 unproven Scroll steps · React reconnected at line 21"),
            "{report}"
        );
        let line = line_of(report, "plan line 21");
        assert!(
            line.starts_with("- ? ") && line.contains("React coverage lost; React reconnected"),
            "{line}"
        );
    }
}

#[test]
fn a_still_scroll_names_whose_line_it_is() {
    for (origin, operation, place) in [
        (json!("support"), 9, "support line 21"),
        (json!("plan"), 9, "plan line 21"),
        (Value::Null, 9, "operation 9 · line 21"),
        (json!("login"), 9, "operation 9 · line 21"),
        (Value::Null, 0, "line 21 · origin unknown"),
    ] {
        let mut wire = wire();
        wire["steps"][1]["origin"] = origin;
        wire["steps"][1]["operationId"] = operation.into();
        let [local, comment, _] = reports(&ledger(wire), None);
        for report in [local, comment] {
            assert!(
                line_of(&report, place).starts_with(&format!("- ? {place}:")),
                "{report}"
            );
        }
    }
}

#[test]
fn a_still_scroll_with_more_content_keeps_its_warning() {
    let mut wire = wire();
    wire["steps"][1]["scrollDetail"]["status"] = "no_visible_change_content_remains".into();
    for report in &reports(&ledger(wire), None)[..2] {
        let line = line_of(report, "plan line 21");
        assert!(
            line.contains("unproven: no visible change after two scrolls; warning: "),
            "{line}"
        );
        assert!(
            line.contains("nothing moved although content extends beyond it"),
            "{line}"
        );
    }
}

// The screen did change here, so the words for an unchanged screen would be false.
#[test]
fn a_scroll_that_left_its_list_in_place_is_unproven_in_its_own_words() {
    for attempts in [1, 2] {
        let mut wire = wire();
        wire["steps"][1]["scrollDetail"] =
            json!({"status":"list_did_not_move","attempts":attempts});
        let ledger = ledger(wire);
        let summary = report::summarize(&ledger);
        assert_eq!(summary.no_visible_change_scrolls, [25]);
        assert_eq!(summary.list_did_not_move_scrolls, [21]);
        let [local, comment, description] = reports(&ledger, None);
        for report in [&local, &comment, &description] {
            assert!(
                report.contains("PASS · 2 unproven Scroll steps"),
                "{report}"
            );
        }
        for report in [&local, &comment] {
            let line = line_of(report, "plan line 21");
            assert!(line.starts_with("- ? plan line 21"), "{line}");
            assert_eq!(line.matches("unproven: ").count(), 1, "{line}");
            assert_eq!(
                line.matches("the screen changed but nothing inside the scroll view moved")
                    .count(),
                1,
                "{line}"
            );
            assert!(!line.contains("no visible change"), "{line}");
        }
    }
}

#[test]
fn only_a_typed_still_pass_on_a_line_is_unproven() {
    for (key, value) in [
        ("line", json!(0)),
        ("outcome", json!("retry")),
        ("outcome", json!("declared")),
        ("kind", json!("check")),
        (
            "scrollDetail",
            json!({"status":"no_visible_change","attempts":1}),
        ),
        (
            "scrollDetail",
            json!({"status":"list_did_not_move","attempts":0}),
        ),
        (
            "scrollDetail",
            json!({"status":"list_did_not_move","attempts":3}),
        ),
        ("scrollDetail", json!({"status":"reached_end","attempts":2})),
        (
            "scrollDetail",
            json!({"status":"no_visible_change","attempts":2,"proven":true}),
        ),
        ("scrollDetail", Value::Null),
    ] {
        let mut wire = wire();
        wire["steps"][1][key] = value.clone();
        let summary = report::summarize(&ledger(wire));
        assert_eq!(summary.no_visible_change_scrolls, [25], "{key} {value}");
        assert!(summary.list_did_not_move_scrolls.is_empty(), "{key} {value}");
        assert_eq!(summary.verdict_label(), "PASS · 1 unproven Scroll step");
    }
}

// Every fixed word and name the stored facts are made of.
const COLLISIONS: [&str; 18] = [
    "no_visible_change",
    "no_visible_change_content_remains",
    "list_did_not_move",
    "scrollDetail",
    "status",
    "attempts",
    "origin",
    "support",
    "plan",
    "steps",
    "ledger",
    "no_visible_change_scrolls",
    "list_did_not_move_scrolls",
    "failed_step",
    "failure",
    "step",
    "code",
    "PLAN_STEP_FAILED",
];

fn under_input<T>(input: &str, run: impl FnOnce() -> T) -> T {
    qaren::redact::with_input_scope(common::press_guard::input_scope(Some(input)), run)
}

fn receipt(ledger: &Ledger, result: ReceiptResult) -> Receipt {
    let mut receipt = Receipt::new("check", "still-scroll", result, "verify", String::new());
    receipt.ledger = Some(report::summarize(ledger));
    receipt
}

fn typed(ledger: &Ledger) -> Vec<Value> {
    ledger
        .steps
        .iter()
        .map(|row| json!([row.line, row.outcome, row.origin, row.scroll_detail]))
        .collect()
}

// `qaren publish` renders from the stored file, so a word lost there turns an unproven step into a plain pass.
#[test]
fn a_run_input_that_spells_a_stored_fact_does_not_hide_an_unproven_scroll() {
    for (status, unchanged, in_place) in [
        ("no_visible_change", vec![21, 25], vec![]),
        ("no_visible_change_content_remains", vec![21, 25], vec![]),
        ("list_did_not_move", vec![25], vec![21]),
    ] {
        for origin in ["plan", "support"] {
            for input in COLLISIONS {
                let mut wire = wire();
                wire["steps"][1]["origin"] = origin.into();
                wire["steps"][1]["scrollDetail"]["status"] = status.into();
                wire["steps"][1]["reason"] = format!("typed {input}").into();
                let before = ledger(wire);
                under_input(input, || {
                    let stored = qaren::redact::durable_json(&before).unwrap();
                    let after: Ledger =
                        serde_json::from_str(&stored).unwrap_or_else(|e| panic!("{input}: {e}"));
                    assert_eq!(typed(&after)[1], typed(&before)[1], "{input}");
                    assert_eq!(
                        after.steps[1].reason.as_deref(),
                        Some("typed [REDACTED_INPUT]")
                    );
                    let stored = receipt(&before, ReceiptResult::Pass).to_json();
                    let after: Receipt =
                        serde_json::from_str(&stored).unwrap_or_else(|e| panic!("{input}: {e}"));
                    let summary = after
                        .ledger
                        .unwrap_or_else(|| panic!("{input}: no summary"));
                    assert_eq!(summary.no_visible_change_scrolls, unchanged, "{input}");
                    assert_eq!(summary.list_did_not_move_scrolls, in_place, "{input}");
                    assert_eq!(summary.steps, 5, "{input}");
                });
                let stored = under_input(input, || qaren::redact::durable_json(&before).unwrap());
                let after: Ledger = serde_json::from_str(&stored).unwrap();
                for report in reports(&after, None) {
                    assert!(
                        report.contains("PASS · 2 unproven Scroll steps"),
                        "{input}: {report}"
                    );
                }
            }
        }
    }
}

#[test]
fn a_run_input_that_spells_a_stored_fact_does_not_hide_which_step_failed() {
    let mut wire = wire();
    wire["verdict"] = "FAIL".into();
    wire["steps"][4]["outcome"] = "fail".into();
    wire["failure"] = json!({"step":25,"seen":"nothing moved","kind":"step"});
    let failed = ledger(wire);
    for input in COLLISIONS {
        under_input(input, || {
            let stored = qaren::redact::durable_json(&failed).unwrap();
            let after: Ledger =
                serde_json::from_str(&stored).unwrap_or_else(|e| panic!("{input}: {e}"));
            let failure = after
                .failure
                .unwrap_or_else(|| panic!("{input}: no failure"));
            assert_eq!(
                (failure.step, failure.kind),
                (25, failed.failure.as_ref().unwrap().kind)
            );
            let mut receipt = receipt(&failed, ReceiptResult::Fail);
            let mut why = Failure::new("walk", FailureCode::PlanStepFailed, "it failed", "read it");
            why.step = Some(25);
            receipt.failure = Some(why);
            let stored: Value = serde_json::from_str(&receipt.to_json()).unwrap();
            assert_eq!(stored["ledger"]["failed_step"], 25, "{input}");
            assert_eq!(stored["ledger"]["steps"], 5, "{input}");
            assert_eq!(stored["failure"]["step"], 25, "{input}");
            assert_eq!(stored["failure"]["code"], "PLAN_STEP_FAILED", "{input}");
        });
    }
}

#[test]
fn only_the_checked_places_keep_a_colliding_word() {
    under_input("no_visible_change", || {
        for detail in [
            json!({"status":"no_visible_change","attempts":3}),
            json!({"status":"no_visible_change","attempts":"2"}),
            json!({"status":"no_visible_change","attempts":2,"note":"no_visible_change"}),
            json!({"status":"no_visible_change now","attempts":2}),
        ] {
            let mut wire = wire();
            wire["steps"][1]["scrollDetail"] = detail.clone();
            let stored: Value =
                serde_json::from_str(&qaren::redact::durable_json(&wire).unwrap()).unwrap();
            let kept = stored["steps"][1]["scrollDetail"].to_string();
            assert!(!kept.contains("no_visible_change"), "{detail}: {kept}");
        }
        let elsewhere = json!({"scrollDetail":{"status":"no_visible_change","attempts":2},
            "ledger":{"no_visible_change_scrolls":[0]}});
        let stored = qaren::redact::durable_json(&elsewhere).unwrap();
        assert!(!stored.contains("no_visible_change"), "{stored}");
    });
    // A required field with no exemption still makes the file unreadable, so publishing stops.
    under_input("attempt", || {
        let stored = qaren::redact::durable_json(&ledger(wire())).unwrap();
        assert!(serde_json::from_str::<Ledger>(&stored).is_err());
    });
}

const SECRET_CHILD: &str = "QAREN_TEST_STILL_SCROLL_SECRET";

// Secret masking reads the process environment, so each secret runs in its own child process.
#[test]
fn stored_scroll_facts_are_not_exempt_from_secret_masking() {
    if let Some(name) = std::env::var_os(SECRET_CHILD) {
        // The ledger masks tokens only; the receipt masks the API key as well.
        if name == "GH_TOKEN" {
            let stored = qaren::redact::durable_json(&ledger(wire())).unwrap();
            assert!(!stored.contains("no_visible_change"), "{stored}");
        }
        let stored = receipt(&ledger(wire()), ReceiptResult::Pass).to_json();
        assert!(!stored.contains("no_visible_change"), "{stored}");
        return;
    }
    for name in ["GH_TOKEN", "TYPESAFE_API_KEY"] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "stored_scroll_facts_are_not_exempt_from_secret_masking",
                "--test-threads=1",
            ])
            .env_remove("GH_TOKEN")
            .env_remove("GITHUB_TOKEN")
            .env_remove("TYPESAFE_API_KEY")
            .env(name, "no_visible_change")
            .env(SECRET_CHILD, name)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("test result: ok. 1 passed"),
            "{name}: {stdout}"
        );
    }
}
