mod common;

use qaren::receipt::{Receipt, ReceiptResult};
use qaren::run::RunRequest;

// Intent (review of the dry run): a dry run with a blank key does not switch masking off for a later ordinary call in
// the same process. The test has this file, and so its process, to itself: the key is process-wide.
#[test]
fn a_blank_key_dry_run_leaves_later_receipts_masked() {
    std::env::set_var("TYPESAFE_API_KEY", " ");
    let dir = common::temp_dir("qaren-key-scope");
    let request = RunRequest {
        project_root: dir.to_path_buf(),
        config_path: dir.join("missing.yaml"),
        plan_file: dir.join("missing.md"),
        platform: qaren::scenario::Platform::Android,
        device: None,
        boot_device: false,
        restart_device: false,
        shutdown_device_on_exit: false,
        fresh_install: false,
        installed_app: false,
        navigation_only: false,
        mock_scenario: None,
        runtime_dir: dir.to_path_buf(),
        node: None,
        lock_root: dir.join("locks"),
        runs_root: dir.join("runs"),
        native_cache_root: dir.join("store"),
        android_home: None,
        budgets: qaren::core::Budgets {
            step_seconds: 1,
            walk_seconds: 1,
        },
        pr: None,
        pace_ms: None,
        hold: None,
        record: false,
        continuation: None,
        team: None,
        dry_run: true,
        host_os: std::env::consts::OS,
        no_build: false,
        app_file: None,
    };
    let dry = qaren::run::run(&mut qaren::exec::MockRunner::new(), &request);
    assert!(dry.failure.is_some());
    assert_eq!(qaren::redact::redact_api_key("a b"), "a[REDACTED_SECRET]b");

    let mut later = Receipt::new(
        "check",
        "none",
        ReceiptResult::Refused,
        "preflight",
        dry.emitted_at.clone(),
    );
    later.failure = dry.failure;
    let printed = later.to_json();
    assert!(
        printed.contains("\"result\":[REDACTED_SECRET]\"refused\""),
        "{printed}"
    );
    assert!(!printed.contains(' '), "{printed}");
}
