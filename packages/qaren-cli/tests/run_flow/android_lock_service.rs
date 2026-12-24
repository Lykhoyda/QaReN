// The bug these guard: checks right after an emulator's boot were refused `device-locked` on a device without
// a lock, because Android assumes a showing, secure lock until its lock-screen service answers.
use super::*;

// A cold-booted API 36 emulator without a screen lock, read as sys.boot_completed turned 1.
const SERVICE_ABSENT: &str = include_str!("../fixtures/android-window-policy-lock-service-absent.txt");
// A cold-booted Android 17 emulator without a screen lock, before and after its lock-screen service answered.
const ANDROID_17_UNANSWERED: &str =
    include_str!("../fixtures/android-17-window-policy-lock-service-unanswered.txt");
const ANDROID_17_ANSWERED: &str =
    include_str!("../fixtures/android-17-window-policy-lock-service-answered.txt");

fn secure_showing() -> String {
    secure_hidden().replace("      showing=false", "      showing=true")
}

// A check up to its lock read at selection, with an APK in the cache.
fn before_the_lock_read() -> (RunRequest, MockRunner, common::TempRepo) {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_borrow_until_lock_read(&mut mock, ONE_EMULATOR, EMULATOR, 36, "x86_64");
    (req, mock, repo)
}

fn script_unreadable_lock(mock: &mut MockRunner) {
    for command in ["shell dumpsys power", "shell dumpsys window policy"] {
        mock.expect_run(
            command,
            CmdOutput {
                timed_out: true,
                ..Default::default()
            },
        );
    }
}

fn touches_the_device(mock: &MockRunner) -> Vec<String> {
    adb_calls(mock)
        .into_iter()
        .filter(|c| c.contains("input ") || c.contains("dismiss-keyguard") || c.contains("install"))
        .collect()
}

#[test]
fn a_check_waits_for_the_lock_service_then_runs_on_a_device_without_a_lock() {
    let (req, mut mock, repo) = before_the_lock_read();
    script_lock_read(&mut mock, POWER, SERVICE_ABSENT);
    script_lock_read(&mut mock, POWER, SERVICE_ABSENT);
    // A read the busy device does not finish is no answer.
    script_unreadable_lock(&mut mock);
    // Just connected: the recorded emulators read secure=true for up to 5 s more.
    script_lock_read(&mut mock, POWER, &secure_showing());
    script_lock_read(&mut mock, POWER, &secure_hidden());
    script_android_after_borrow(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(&mut mock);
    script_android_install_fallback(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["lock_service"], "answered after 8 s");
}

#[test]
fn a_check_that_starts_as_the_lock_service_connects_does_not_believe_the_first_lock_it_reads() {
    let (req, mut mock, _repo) = before_the_lock_read();
    script_lock_read(&mut mock, POWER, &secure_showing());
    script_lock_read(&mut mock, POWER, &secure_hidden());
    stop_after_borrow(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0, "{:?}", receipt.failure);
    assert_ne!(
        receipt.failure.unwrap().code,
        FailureCode::DeviceUnavailable
    );
}

// Android 17 prints neither secure= nor the KeyguardStateMonitor block.
#[test]
fn a_check_waits_for_the_lock_service_of_android_17() {
    let (req, mut mock, repo) = before_the_lock_read();
    script_lock_read(&mut mock, POWER, ANDROID_17_UNANSWERED);
    script_lock_read(&mut mock, POWER, ANDROID_17_ANSWERED);
    script_android_after_borrow(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_lock_read(&mut mock, POWER, ANDROID_17_UNANSWERED);
    // Just answered: the recorded emulator read showing=true for 3 s more.
    let still_showing = ANDROID_17_ANSWERED.replace("      showing=false", "      showing=true");
    script_lock_read(&mut mock, POWER, &still_showing);
    mock.expect_run("wm dismiss-keyguard", CmdOutput::success(""));
    script_lock_read(&mut mock, POWER, &still_showing);
    script_lock_read(&mut mock, POWER, ANDROID_17_ANSWERED);
    script_android_app_not_installed(&mut mock);
    script_android_install_fallback(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    // Android 17 never tells whether the lock is secure, so the read before the install leaves its own note.
    assert_eq!(receipt.outcomes["lock_service"], "answered after 2 s");
}

#[test]
fn a_lock_service_that_never_answers_is_refused_at_the_limit_without_lock_advice() {
    let (req, mut mock, _repo) = before_the_lock_read();
    // One read at once, then one every 2 s up to 180 s.
    for _ in 0..91 {
        script_lock_read(&mut mock, POWER, SERVICE_ABSENT);
    }

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(failure.subreason.as_deref(), Some("lock-service-not-ready"));
    assert!(
        failure
            .detail
            .contains("lock-screen service did not answer in 180 s"),
        "{}",
        failure.detail
    );
    let next = failure.next_action.to_lowercase();
    assert!(next.contains("try again"), "{next}");
    for advice in ["unlock", "screen lock", "swipe"] {
        assert!(!next.contains(advice), "{next}");
    }
    assert_eq!(touches_the_device(&mock), Vec::<String>::new());
    assert!(!req.lock_root.exists());
}

#[test]
fn a_real_lock_is_refused_once_the_lock_service_has_confirmed_it() {
    let (req, mut mock, _repo) = before_the_lock_read();
    script_lock_read(&mut mock, POWER, SERVICE_ABSENT);
    script_refusing_lock_reads(&mut mock, POWER, &secure_showing());

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.subreason.as_deref(), Some("device-locked"));
    assert!(
        failure.next_action.contains("unlock the device"),
        "{}",
        failure.next_action
    );
    assert_eq!(touches_the_device(&mock), Vec::<String>::new());
}

// Guards a real lock that one failed read on a busy device made the check forget.
#[test]
fn a_real_lock_is_still_refused_when_a_read_fails_before_it_is_confirmed() {
    let (req, mut mock, _repo) = before_the_lock_read();
    script_lock_read(&mut mock, POWER, &secure_showing());
    script_unreadable_lock(&mut mock);
    script_refusing_lock_reads(&mut mock, POWER, &secure_showing());

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.unwrap();
    assert_eq!(failure.subreason.as_deref(), Some("device-locked"));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(touches_the_device(&mock), Vec::<String>::new());
}

#[test]
fn a_cancelled_check_stops_waiting_for_the_lock_service() {
    let (req, mut mock, _repo) = before_the_lock_read();
    mock.cancel_at_ms = Some((mock.monotonic_ms() + 3_000, "received SIGINT".into()));
    // Reads at 0 and 2 s; at 4 s the cancelled run reads nothing more.
    for _ in 0..2 {
        script_lock_read(&mut mock, POWER, SERVICE_ABSENT);
    }

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.failure.unwrap().code, FailureCode::RunCancelled);
    assert_eq!(mock.remaining(), 0);
    assert!(!req.lock_root.exists());
}

// A device that stopped answering during the install may have restarted, and its system UI can restart alone.
#[test]
fn a_device_that_restarts_before_the_install_gets_the_same_wait() {
    let asleep = POWER.replace("mWakefulness=Awake", "mWakefulness=Asleep");
    for restarts in ["before the retry", "after the wake", "never answers"] {
        let (req, mut mock, _repo) = android_install_recovery_fixture();
        mock.expect_run("install -r -d", CmdOutput::failed(1, "transport failure"));
        script_package_manager_recovery(&mut mock);
        let passes = restarts != "never answers";
        match restarts {
            "before the retry" => script_lock_read(&mut mock, POWER, SERVICE_ABSENT),
            "after the wake" => {
                script_lock_read(&mut mock, &asleep, WINDOW_POLICY);
                mock.expect_run("input keyevent KEYCODE_WAKEUP", CmdOutput::success(""));
                script_lock_read(&mut mock, POWER, SERVICE_ABSENT);
            }
            _ => (0..91).for_each(|_| script_lock_read(&mut mock, POWER, SERVICE_ABSENT)),
        }
        if passes {
            script_lock_read(&mut mock, POWER, WINDOW_POLICY);
            script_android_install_fallback(&mut mock);
        }

        let receipt = run(&mut mock, &req);

        assert_eq!(mock.remaining(), 0, "{restarts}: {:?}", receipt.failure);
        let installs = adb_calls(&mock)
            .iter()
            .filter(|c| c.contains("install -r -d"))
            .count();
        if passes {
            assert_eq!(receipt.result, ReceiptResult::Pass, "{restarts}: {:?}", receipt.failure);
            assert_eq!(installs, 2, "{restarts}");
        } else {
            let failure = receipt.failure.unwrap();
            assert_eq!(failure.subreason.as_deref(), Some("lock-service-not-ready"));
            assert_eq!(installs, 1);
            assert_eq!(receipt.cleanup["device_lease"], "removed");
        }
    }
}
