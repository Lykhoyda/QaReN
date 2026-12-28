use super::*;
use qaren::buildplan::{
    android_artifact_bucket, cache_dir, ensure_cache_ignored, load_state,
    reconstruct_android_state, save_json, state_path, withdraw_android_apk, Reconstruction,
    ARTIFACT_STATE_RECORD, CACHE_IGNORE_BODY, CACHE_IGNORE_FILE,
};
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};

const APP_ID: &str = "com.rndevagent.testapp";
const FINGERPRINT: &str = "rnfp1:0123456789abcdef0123456789abcdef";
const OLDER: &str = "2026-12-07T10:00:00Z";
const NEWER: &str = "2026-12-07T11:00:00Z";

// The folder ignores itself once, without taking ownership of any existing ignore rule.
#[test]
fn the_native_cache_folder_ignores_itself_once() {
    let repo = temp_dir();
    let cache = cache_dir(&repo);
    let ignore = cache.join(CACHE_IGNORE_FILE);
    assert!(!ensure_cache_ignored(&repo).unwrap());
    assert!(!repo.join(".qaren").exists());

    fs::create_dir_all(&cache).unwrap();
    assert!(ensure_cache_ignored(&repo).unwrap());
    assert_eq!(fs::read_to_string(&ignore).unwrap(), CACHE_IGNORE_BODY);
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);

    fs::write(&ignore, b"artifacts/\n").unwrap();
    assert!(!ensure_cache_ignored(&repo).unwrap());
    assert_eq!(fs::read(&ignore).unwrap(), b"artifacts/\n");
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);

    fs::remove_file(&ignore).unwrap();
    let leftover = cache.join(".gitignore.qaren-123-456");
    fs::write(&leftover, b"unfinished ignore").unwrap();
    assert!(ensure_cache_ignored(&repo).unwrap());
    assert_eq!(fs::read_to_string(&ignore).unwrap(), CACHE_IGNORE_BODY);
    assert_eq!(fs::read(&leftover).unwrap(), b"unfinished ignore");
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 2);

    if unsafe { libc::geteuid() } != 0 {
        fs::remove_file(&ignore).unwrap();
        fs::set_permissions(&cache, fs::Permissions::from_mode(0o500)).unwrap();
        assert_eq!(
            ensure_cache_ignored(&repo).unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert!(!ignore.exists());
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
    }
}

fn cache_generation(repo: &Path, name: &str, built_at: &str) -> (PathBuf, NativeCacheState) {
    // Pin the existing bucket key: the hex characters in `rnfp1:` count toward the 16.
    let generation = cache_dir(repo)
        .join("artifacts/android/com.rndevagent.testapp-f10123456789abcd")
        .join(name);
    fs::create_dir_all(&generation).unwrap();
    let apk = generation.join("app-debug.apk");
    fs::write(&apk, b"cached apk").unwrap();
    let mut record = state(repo, FINGERPRINT);
    record.platform = "android".into();
    record.built_at = built_at.into();
    record.generated_native_dirs = vec!["android".into()];
    record.artifact = Some(CachedArtifact {
        path: apk,
        sha256: "e31b11fd2672218829d7c43c28bb255773e8c8f91f37e95ecb90e9bbd7748c55".into(),
        kind: ArtifactKind::Apk,
    });
    (generation.join(ARTIFACT_STATE_RECORD), record)
}

fn assert_not_applied(repo: &Path, reason: &str, case: &str) {
    match reconstruct_android_state(repo, APP_ID, FINGERPRINT) {
        Reconstruction::NotApplied(actual) => assert_eq!(actual, reason, "{case}"),
        Reconstruction::Rebuilt { record, .. } => panic!("{case}: accepted {}", record.display()),
    }
}

#[test]
fn reconstruction_accepts_only_this_worktree_app_and_fingerprint() {
    for (case, expected) in [
        ("valid", None),
        ("other worktree", Some("record-mismatch")),
        ("other app", Some("record-mismatch")),
        ("other platform", Some("record-mismatch")),
        ("other fingerprint", Some("record-mismatch")),
        ("other schema", Some("record-mismatch")),
        ("other kind", Some("record-mismatch")),
        ("malformed record", Some("record-mismatch")),
        ("APK outside generation", Some("record-mismatch")),
        ("APK missing", Some("record-mismatch")),
        ("APK symlink", Some("record-mismatch")),
        ("generation symlink", Some("no-retained-artifact")),
        ("bucket symlink", Some("unreadable")),
        ("record symlink", Some("no-record")),
        ("oversized record", Some("no-record")),
        ("no record", Some("no-record")),
        ("staging only", Some("no-retained-artifact")),
        ("no bucket", Some("no-retained-artifact")),
    ] {
        let repo = temp_dir();
        if case == "no bucket" {
            assert_not_applied(&repo, expected.unwrap(), case);
            continue;
        }
        let name = if case == "staging only" {
            ".staging-interrupted"
        } else {
            "check-20261207T100000Z"
        };
        let (record_path, mut record) = cache_generation(&repo, name, OLDER);
        let generation = record_path.parent().unwrap();
        let apk = record.artifact.as_mut().unwrap();
        match case {
            "other worktree" => record.worktree_root = repo.join("other-worktree"),
            "other app" => record.app_id = "com.rndevagent.other".into(),
            "other platform" => record.platform = "ios".into(),
            "other fingerprint" => record.fingerprint.push('f'),
            "other schema" => record.schema = "qaren-native-cache/1".into(),
            "other kind" => apk.kind = ArtifactKind::AppBundle,
            "APK outside generation" => {
                apk.path = repo.join("app-debug.apk");
                fs::write(&apk.path, b"cached apk").unwrap();
            }
            "APK missing" => fs::remove_file(&apk.path).unwrap(),
            "APK symlink" => {
                let other = repo.join("app-debug.apk");
                fs::rename(&apk.path, &other).unwrap();
                symlink(other, &apk.path).unwrap();
            }
            _ => {}
        }
        match case {
            "record symlink" => {
                let elsewhere = repo.join("record.json");
                save_json(&elsewhere, &record).unwrap();
                symlink(elsewhere, &record_path).unwrap();
            }
            "oversized record" => {
                let mut bytes = serde_json::to_vec(&record).unwrap();
                bytes.resize(65_537, b' ');
                fs::write(&record_path, bytes).unwrap();
            }
            "generation symlink" | "bucket symlink" => {
                save_json(&record_path, &record).unwrap();
                let dir = if case == "generation symlink" {
                    generation
                } else {
                    generation.parent().unwrap()
                };
                let elsewhere = repo.join("elsewhere");
                fs::rename(dir, &elsewhere).unwrap();
                symlink(elsewhere, dir).unwrap();
            }
            "malformed record" => fs::write(&record_path, b"{").unwrap(),
            "no record" => {}
            _ => save_json(&record_path, &record).unwrap(),
        }
        if let Some(reason) = expected {
            assert_not_applied(&repo, reason, case);
        } else {
            let Reconstruction::Rebuilt { state, record } =
                reconstruct_android_state(&repo, APP_ID, FINGERPRINT)
            else {
                panic!("the matching APK record was not recovered");
            };
            assert_eq!(record, record_path);
            assert!(state.generated_native_dirs.is_empty());
        }
    }
}

#[test]
fn reconstruction_takes_the_newest_record() {
    let repo = temp_dir();
    for (name, instant) in [("z-old", OLDER), ("b-new", NEWER), ("a-new", NEWER)] {
        let (path, record) = cache_generation(&repo, name, instant);
        save_json(&path, &record).unwrap();
    }
    let Reconstruction::Rebuilt { state, record } =
        reconstruct_android_state(&repo, APP_ID, FINGERPRINT)
    else {
        panic!("no APK record was recovered");
    };
    assert_eq!(state.built_at, NEWER);
    assert!(record.ends_with("b-new/native-cache-state.json"));
}

#[test]
fn reconstruction_refuses_a_bucket_with_more_than_256_entries() {
    let repo = temp_dir();
    let (path, record) = cache_generation(&repo, "check-20261207T100000Z", OLDER);
    save_json(&path, &record).unwrap();
    let bucket = path.parent().unwrap().parent().unwrap();
    for n in 0..255 {
        fs::create_dir(bucket.join(format!(".staging-{n}"))).unwrap();
    }
    assert!(matches!(
        reconstruct_android_state(&repo, APP_ID, FINGERPRINT),
        Reconstruction::Rebuilt { .. }
    ));
    fs::create_dir(bucket.join(".staging-excess")).unwrap();
    assert_not_applied(&repo, "too-many-generations", "over the scan limit");
}

#[test]
fn reconstruction_never_reads_another_fingerprints_bucket() {
    let repo = temp_dir();
    let (path, record) = cache_generation(&repo, "check-20261207T100000Z", OLDER);
    save_json(&path, &record).unwrap();
    let other = "rnfp1:fedcba9876543210fedcba9876543210";
    assert!(matches!(
        reconstruct_android_state(&repo, APP_ID, other),
        Reconstruction::NotApplied("no-retained-artifact")
    ));
    assert!(!android_artifact_bucket(&repo, APP_ID, other).exists());
}

#[test]
fn a_withdrawn_apk_leaves_no_copy_to_rebuild_the_state_from() {
    let repo = temp_dir();
    let (older, record) = cache_generation(&repo, "check-20261207T100000Z", OLDER);
    save_json(&older, &record).unwrap();
    let (newer, record) = cache_generation(&repo, "check-20261207T110000Z", NEWER);
    save_json(&newer, &record).unwrap();
    let state = state_path(&repo, "android", APP_ID);
    save_json(&state, &record).unwrap();
    let sha256 = &record.artifact.as_ref().unwrap().sha256;

    assert!(withdraw_android_apk(&repo, APP_ID, FINGERPRINT, sha256).unwrap());

    assert!(matches!(
        load_state(&repo, "android", APP_ID),
        StateStatus::Missing
    ));
    assert_not_applied(&repo, "no-retained-artifact", "withdrawn");
    // Nothing is left to remove, as when the cache folder was cleared during the install.
    assert!(withdraw_android_apk(&repo, APP_ID, FINGERPRINT, sha256).unwrap());
}

// The reuse route holds no build lock, so another run can store a build during the install.
#[test]
fn a_withdrawal_spares_a_build_that_another_run_stored_since() {
    let repo = temp_dir();
    let state = state_path(&repo, "android", APP_ID);
    let (path, record) = cache_generation(&repo, "check-20261207T110000Z", NEWER);
    save_json(&path, &record).unwrap();
    save_json(&state, &record).unwrap();

    assert!(!withdraw_android_apk(&repo, APP_ID, FINGERPRINT, &"0".repeat(64)).unwrap());
    assert!(path.is_file() && state.is_file());

    // A state for other inputs stays; only the rejected fingerprint's copies go.
    let other = "rnfp1:fedcba9876543210fedcba9876543210";
    let rejected = android_artifact_bucket(&repo, APP_ID, other);
    fs::create_dir_all(rejected.join("check-20261207T100000Z")).unwrap();
    assert!(withdraw_android_apk(&repo, APP_ID, other, &"0".repeat(64)).unwrap());
    assert!(!rejected.exists());
    assert!(path.is_file() && state.is_file());
}

// An APK mismatch never authorizes reuse; committed Android inputs can still be compiled.
#[test]
fn a_rebuilt_state_with_a_mismatched_apk_compiles_a_committed_android_dir() {
    let repo = temp_dir();
    let (_, mut record) = cache_generation(&repo, "check-20261207T100000Z", OLDER);
    record.generated_native_dirs.clear();
    let stored = StoreRecord {
        artifact: record.artifact.clone().unwrap(),
        built_at: record.built_at.clone(),
        candidate_sha: record.candidate_sha.clone(),
    };
    let android = DecisionInputs {
        platform: "android",
        native_dir_in_candidate: true,
        ..inputs(&repo, FINGERPRINT)
    };
    let plan = decide(
        &android,
        &StateStatus::Loaded(Box::new(record)),
        Some((stored, ArtifactStatus::Mismatch)),
    );
    assert_eq!(plan.decision, BuildDecision::Incremental);
    assert!(
        plan.reason
            .contains("cached artifact content no longer matches"),
        "{}",
        plan.reason
    );
    assert!(plan.artifact.is_none());
}
