//! Read-only facts about installed runtimes and the qaren on PATH, and the installer's report.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use super::domain::{ArtifactVerification, LinkStatus, LinkSummary};

pub const RECORD: &str = ".tarball-sha256";

/// `<QaReN home>/runtime/<version>`.
pub fn runtime_dir(home: &Path, version: &str) -> PathBuf {
    home.join("runtime").join(version)
}

pub fn binary(home: &Path, version: &str) -> PathBuf {
    runtime_dir(home, version).join("bin").join("qaren")
}

/// The tarball digest the installer recorded for `version`, when it is a well-formed one.
pub fn build_record(home: &Path, version: &str) -> Option<String> {
    let text = std::fs::read_to_string(runtime_dir(home, version).join(RECORD)).ok()?;
    let sha = text.trim();
    (sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .then(|| sha.to_string())
}

/// Why the installed `version` cannot be reused without rebuilding, or None when it is complete:
/// the same checks the installer makes before handing out a runtime, plus the runtime's own files.
pub fn incomplete(home: &Path, version: &str) -> Option<String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let uid = unsafe { libc::geteuid() };
    let dir = runtime_dir(home, version);
    let owned_file = |path: &Path| {
        std::fs::symlink_metadata(path)
            .ok()
            .filter(|m| m.file_type().is_file() && m.uid() == uid)
    };
    let Ok(meta) = std::fs::symlink_metadata(&dir) else {
        return Some("no runtime is installed for this version".to_string());
    };
    if !meta.file_type().is_dir() || meta.uid() != uid {
        return Some(format!("{} is not a directory you own", dir.display()));
    }
    match owned_file(&dir.join("bin").join("qaren")) {
        Some(m) if m.permissions().mode() & 0o111 != 0 => {}
        _ => return Some("bin/qaren is missing or not an executable file you own".to_string()),
    }
    if owned_file(&dir.join(RECORD)).is_none() || build_record(home, version).is_none() {
        return Some(format!("{RECORD} is missing or not a sha256"));
    }
    let named = std::fs::read_to_string(dir.join("VERSION")).ok();
    if named.as_deref().map(str::trim) != Some(version) {
        return Some(format!("VERSION does not name {version}"));
    }
    if owned_file(&dir.join("runtime").join("qa").join("walk.js")).is_none() {
        return Some("runtime/qa/walk.js is missing".to_string());
    }
    // Staging names are .staging-<version>.<six characters>, as ensure-qaren.sh makes them.
    let prefix = format!(".staging-{version}.");
    let staging = std::fs::read_dir(home.join("runtime"))
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(&prefix))
                .is_some_and(|rest| rest.len() == 6)
        });
    staging.then(|| "an interrupted install left a staging directory".to_string())
}

/// What the first `qaren` on PATH runs, compared with `binary`. Only reads.
pub fn observe_link(
    path_env: Option<&OsStr>,
    binary: &Path,
    home_dir: Option<&Path>,
) -> LinkSummary {
    let found = path_env
        .map(std::env::split_paths)
        .into_iter()
        .flatten()
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("qaren"))
        .find(|candidate| std::fs::symlink_metadata(candidate).is_ok());
    let Some(found) = found else {
        return LinkSummary {
            status: LinkStatus::Absent,
            path: None,
            target: None,
            hint: Some(format!(
                "no qaren is on PATH; run {} or pass --link",
                binary.display()
            )),
        };
    };
    let target = std::fs::read_link(&found)
        .ok()
        .map(|t| t.to_string_lossy().into_owned());
    let same = match (std::fs::canonicalize(&found), std::fs::canonicalize(binary)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if same {
        return LinkSummary {
            status: LinkStatus::Current,
            path: Some(found),
            target,
            hint: None,
        };
    }
    let home_link = home_dir.map(|h| h.join(".local").join("bin").join("qaren"));
    let hint = if home_link.as_deref() == Some(found.as_path()) {
        "run `qaren update --link` to point it at this build".to_string()
    } else {
        format!(
            "run this build as {}, or `qaren update --link` and put ~/.local/bin first on PATH",
            binary.display()
        )
    };
    LinkSummary {
        status: LinkStatus::Kept,
        path: Some(found),
        target,
        hint: Some(hint),
    }
}

/// `$HOME/.local/bin/qaren` already runs `binary`, so `--link` has nothing to change.
pub fn home_link_runs(home_dir: Option<&Path>, binary: &Path) -> bool {
    let Some(home_dir) = home_dir else {
        return false;
    };
    match (
        std::fs::canonicalize(home_dir.join(".local").join("bin").join("qaren")),
        std::fs::canonicalize(binary),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// The installer's install report (ensure-qaren.sh write_report).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct InstallReport {
    pub artifact: Option<ArtifactVerification>,
    pub binary: Option<PathBuf>,
    pub link: Option<LinkSummary>,
}

pub fn read_install_report(text: &str) -> Option<InstallReport> {
    let json: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let s = |key: &str| json.get(key).and_then(|v| v.as_str()).map(str::to_string);
    let n = |key: &str| json.get(key).and_then(|v| v.as_u64());
    let status = s("status")?;
    let artifact = match (s("name"), n("bytes"), s("sha256")) {
        (Some(name), Some(bytes), Some(sha256)) => Some(ArtifactVerification {
            name,
            bytes,
            sha256,
            entries: n("entries"),
            unpacked_bytes: n("unpacked_bytes"),
            verified: status == "installed",
        }),
        _ => None,
    };
    let link_status = match s("link_status").as_deref() {
        Some("linked") => Some(LinkStatus::Linked),
        Some("kept") => Some(LinkStatus::Kept),
        Some("failed") => Some(LinkStatus::Failed),
        _ => None,
    };
    let link = link_status.map(|status| LinkSummary {
        status,
        path: s("link_path").map(PathBuf::from),
        target: s("link_target"),
        hint: s("link_notice"),
    });
    Some(InstallReport {
        artifact,
        binary: s("binary").map(PathBuf::from),
        link,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "553ebf88553ebf88553ebf88553ebf88553ebf88553ebf88553ebf88553ebf88";

    pub fn complete_runtime(home: &Path, version: &str) {
        let dir = runtime_dir(home, version);
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::create_dir_all(dir.join("runtime/qa")).unwrap();
        std::fs::write(dir.join("bin/qaren"), "#!/bin/sh\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            dir.join("bin/qaren"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::fs::write(dir.join("runtime/qa/walk.js"), "// walk\n").unwrap();
        std::fs::write(dir.join("VERSION"), format!("{version}\n")).unwrap();
        std::fs::write(dir.join(RECORD), format!("{SHA}\n")).unwrap();
    }

    #[test]
    fn a_complete_runtime_is_reusable() {
        let root = crate::test_tmp::TestDir::new("qaren-update-runtime-complete");
        complete_runtime(&root, "2.6.0-dev.6b1dbb17467d");
        assert_eq!(incomplete(&root, "2.6.0-dev.6b1dbb17467d"), None);
    }

    #[test]
    fn each_missing_piece_forces_a_rebuild() {
        let v = "2.6.0-dev.6b1dbb17467d";
        let cases: [(&str, fn(&Path), &str); 6] = [
            (
                "none",
                |d| std::fs::remove_dir_all(d).unwrap(),
                "no runtime",
            ),
            (
                "bin",
                |d| std::fs::remove_file(d.join("bin/qaren")).unwrap(),
                "bin/qaren",
            ),
            (
                "record",
                |d| std::fs::write(d.join(RECORD), "short\n").unwrap(),
                RECORD,
            ),
            (
                "version",
                |d| std::fs::write(d.join("VERSION"), "2.5.0\n").unwrap(),
                "VERSION",
            ),
            (
                "walk",
                |d| std::fs::remove_file(d.join("runtime/qa/walk.js")).unwrap(),
                "walk.js",
            ),
            (
                "staging",
                |d| {
                    std::fs::create_dir(
                        d.parent()
                            .unwrap()
                            .join(".staging-2.6.0-dev.6b1dbb17467d.Ab12Cd"),
                    )
                    .unwrap()
                },
                "staging",
            ),
        ];
        for (name, break_it, expected) in cases {
            let root = crate::test_tmp::TestDir::new(&format!("qaren-update-runtime-{name}"));
            complete_runtime(&root, v);
            break_it(&runtime_dir(&root, v));
            let why = incomplete(&root, v).unwrap_or_else(|| panic!("{name}: reused"));
            assert!(why.contains(expected), "{name}: {why}");
        }
    }

    #[test]
    fn a_non_executable_binary_is_incomplete() {
        use std::os::unix::fs::PermissionsExt;
        let root = crate::test_tmp::TestDir::new("qaren-update-runtime-mode");
        let v = "2.6.0";
        complete_runtime(&root, v);
        std::fs::set_permissions(binary(&root, v), std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(incomplete(&root, v).is_some());
    }

    #[test]
    fn the_first_qaren_on_path_is_compared_with_this_build() {
        let root = crate::test_tmp::TestDir::new("qaren-update-link");
        let v = "2.6.0-dev.6b1dbb17467d";
        complete_runtime(&root, v);
        complete_runtime(&root, "2.6.0");
        let bin = root.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let path = std::env::join_paths([bin.clone()]).unwrap();
        let none = observe_link(Some(&path), &binary(&root, v), Some(&root));
        assert_eq!(none.status, LinkStatus::Absent);
        std::os::unix::fs::symlink(binary(&root, "2.6.0"), bin.join("qaren")).unwrap();
        let kept = observe_link(Some(&path), &binary(&root, v), Some(&root));
        assert_eq!(kept.status, LinkStatus::Kept);
        assert_eq!(
            kept.hint.as_deref(),
            Some("run `qaren update --link` to point it at this build")
        );
        assert!(!home_link_runs(Some(&root), &binary(&root, v)));
        let current = observe_link(Some(&path), &binary(&root, "2.6.0"), Some(&root));
        assert_eq!(current.status, LinkStatus::Current);
        assert!(home_link_runs(Some(&root), &binary(&root, "2.6.0")));
    }

    #[test]
    fn reads_the_installer_report() {
        // The object ensure-qaren.sh write_report prints with JSON::PP canonical ordering.
        let text = format!(
            r#"{{"binary":"/h/runtime/2.6.0/bin/qaren","bytes":6529429,"entries":148,"link_notice":null,"link_path":"/u/.local/bin/qaren","link_status":"linked","link_target":"/h/runtime/2.6.0/bin/qaren","name":"qaren-2.6.0-darwin-arm64.tar.gz","sha256":"{SHA}","status":"installed","unpacked_bytes":19293798,"version":"2.6.0"}}"#
        );
        let report = read_install_report(&text).unwrap();
        let artifact = report.artifact.unwrap();
        assert_eq!(artifact.bytes, 6529429);
        assert_eq!(artifact.entries, Some(148));
        assert!(artifact.verified);
        assert_eq!(report.link.unwrap().status, LinkStatus::Linked);
        assert_eq!(read_install_report("not json"), None);
    }
}
