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

/// The tarball digest the installer recorded for `version`, read the way the installer compares
/// it: exactly 64 lowercase hex characters, with or without one trailing newline.
pub fn build_record(home: &Path, version: &str) -> Option<String> {
    record_in(&runtime_dir(home, version))
}

fn record_in(dir: &Path) -> Option<String> {
    let text = owned_head(&dir.join(RECORD), 66)?;
    let sha = text.strip_suffix('\n').unwrap_or(&text);
    (sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .then(|| sha.to_string())
}

/// At most `max` bytes of `path`, only when it is a regular file this user owns and not a link.
/// The file is opened without blocking, so a FIFO swapped in after the check cannot hold the read.
fn owned_head(path: &Path, max: u64) -> Option<String> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let uid = unsafe { libc::geteuid() };
    let regular = |m: &std::fs::Metadata| m.file_type().is_file() && m.uid() == uid;
    if !std::fs::symlink_metadata(path).is_ok_and(|m| regular(&m)) {
        return None;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)
        .ok()?;
    if !file.metadata().is_ok_and(|m| regular(&m)) {
        return None;
    }
    let mut text = String::new();
    file.take(max).read_to_string(&mut text).ok()?;
    Some(text)
}

/// Whether this user may run `path`, as the installer's `[ -x ]` decides it (effective IDs).
fn runnable(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe { libc::faccessat(libc::AT_FDCWD, c.as_ptr(), libc::X_OK, libc::AT_EACCESS) == 0 }
}

/// Why the installed `version` cannot be reused without rebuilding, or None only when every
/// check found positive evidence: the installer's own reuse checks (resolved runtime root and its
/// parent yours, no linked runtime, bin directory or binary, an executable bin/qaren you own, an
/// exact build record) plus the runtime's VERSION and runtime/qa/walk.js, and no interrupted install.
pub fn incomplete(home: &Path, version: &str) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let uid = unsafe { libc::geteuid() };
    let owned = |m: &std::fs::Metadata| m.uid() == uid;
    let lstat = |p: &Path| std::fs::symlink_metadata(p).ok();
    let Ok(root) = std::fs::canonicalize(home.join("runtime")) else {
        return Some("no runtime is installed for this version".to_string());
    };
    let root_ok = std::fs::metadata(&root).is_ok_and(|m| m.is_dir() && owned(&m))
        && root
            .parent()
            .and_then(|parent| std::fs::metadata(parent).ok())
            .is_some_and(|m| owned(&m));
    if !root_ok {
        return Some(format!(
            "{} or its parent is not a directory you own",
            root.display()
        ));
    }
    let dir = root.join(version);
    match lstat(&dir) {
        None => return Some("no runtime is installed for this version".to_string()),
        Some(m) if m.file_type().is_dir() && owned(&m) => {}
        Some(_) => return Some(format!("{} is not a directory you own", dir.display())),
    }
    let file = |rel: &str| lstat(&dir.join(rel)).filter(|m| m.file_type().is_file() && owned(m));
    let real_dir = |rel: &str| lstat(&dir.join(rel)).is_some_and(|m| m.file_type().is_dir());
    let executable = file("bin/qaren").is_some() && runnable(&dir.join("bin/qaren"));
    if !real_dir("bin") || !executable {
        return Some("bin/qaren is missing or not an executable file you own".to_string());
    }
    if file(RECORD).is_none() || record_in(&dir).is_none() {
        return Some(format!("{RECORD} is missing or not a sha256"));
    }
    // The installer compares `$(head -c 256 VERSION)`, which drops only trailing newlines.
    let named = owned_head(&dir.join("VERSION"), 256);
    if named.as_deref().map(|v| v.trim_end_matches('\n')) != Some(version) {
        return Some(format!("VERSION does not name {version}"));
    }
    if !real_dir("runtime") || !real_dir("runtime/qa") || file("runtime/qa/walk.js").is_none() {
        return Some("runtime/qa/walk.js is missing".to_string());
    }
    // Staging names are .staging-<version>.<six characters>, as ensure-qaren.sh makes them; a
    // directory that cannot be listed proves nothing, so it counts as incomplete.
    let prefix = format!(".staging-{version}.");
    let unreadable = || Some(format!("cannot list {}", root.display()));
    let Ok(entries) = std::fs::read_dir(&root) else {
        return unreadable();
    };
    for entry in entries {
        let Ok(entry) = entry else {
            return unreadable();
        };
        let staged = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_prefix(&prefix))
            .is_some_and(|rest| rest.chars().count() == 6);
        if staged {
            return Some("an interrupted install left a staging directory".to_string());
        }
    }
    None
}

/// The first executable `qaren` on PATH, found the way `qaren doctor` finds it, compared with
/// `binary`. Only reads. `--link` writes `$HOME/.local/bin/qaren`, which may not be the one found,
/// and replaces it only when it is absent or another install's link.
/// `usable` is whether this build's runtime passed `incomplete`; advice never offers a build
/// that cannot run.
pub fn observe_link(
    path_env: Option<&OsStr>,
    binary: &Path,
    usable: bool,
    behind: bool,
    home_dir: Option<&Path>,
) -> LinkSummary {
    // A relative PATH entry names whatever directory qaren runs in, never an install.
    let dirs: Vec<PathBuf> = path_env
        .map(std::env::split_paths)
        .into_iter()
        .flatten()
        .filter(|dir| dir.is_absolute())
        .collect();
    // The shell passes over a file it may not execute, so the first one it may is the one found.
    let found = crate::commands::doctor::find_on_path(&dirs, "qaren")
        .into_iter()
        .find(|candidate| runnable(candidate));
    let installed = usable;
    let run_it = if installed {
        format!("run this build as {}", binary.display())
    } else if behind {
        "run qaren update to pull the upstream commits, then build and install the result"
            .to_string()
    } else {
        "run qaren update to build and install this commit".to_string()
    };
    let home_link = home_dir.map(|h| h.join(".local").join("bin").join("qaren"));
    let linkable = installed && home_link.as_deref().is_some_and(link_replaceable);
    // update --link pulls before it links, so when behind it links the next build, not this one.
    let link_it = if behind {
        "`qaren update --link` (it pulls the upstream commits first and links the build made from them)"
    } else {
        "`qaren update --link`"
    };
    let Some(found) = found else {
        let hint = if linkable {
            format!("no qaren is on PATH; {run_it}, or {link_it} and add ~/.local/bin to PATH")
        } else {
            format!("no qaren is on PATH; {run_it}")
        };
        return LinkSummary {
            status: LinkStatus::Absent,
            path: None,
            target: None,
            written: None,
            hint: Some(hint),
        };
    };
    let target = std::fs::read_link(&found)
        .ok()
        .map(|t| t.to_string_lossy().into_owned());
    let same = match (std::fs::canonicalize(&found), std::fs::canonicalize(binary)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if same && !installed {
        return LinkSummary {
            status: LinkStatus::Kept,
            path: Some(found),
            target,
            written: None,
            hint: Some(format!(
                "it runs this build, whose runtime is incomplete; {run_it}"
            )),
        };
    }
    if same {
        return LinkSummary {
            status: LinkStatus::Current,
            path: Some(found),
            target,
            written: None,
            hint: None,
        };
    }
    let hint = if home_link.as_deref() == Some(found.as_path()) {
        if linkable && behind {
            format!("{run_it}, or run `qaren update --link` to pull the upstream commits and point it at the build made from them")
        } else if linkable {
            "run `qaren update --link` to point it at this build".to_string()
        } else if installed {
            format!("~/.local/bin/qaren is not an install link, so it is never replaced; {run_it}, or replace it yourself")
        } else {
            run_it
        }
    } else if installed && home_link_runs(home_dir, binary) {
        format!("it comes before ~/.local/bin on PATH; put ~/.local/bin first, or {run_it}")
    } else if linkable {
        format!("{run_it}, or {link_it} and put ~/.local/bin first on PATH")
    } else {
        run_it
    };
    LinkSummary {
        status: LinkStatus::Kept,
        path: Some(found),
        target,
        written: None,
        hint: Some(hint),
    }
}

/// Whether ensure-qaren.sh --link would write `link`: nothing is there, or it is a symbolic link
/// into some install's runtime (`/*/runtime/*/bin/qaren`, the script's own test).
pub fn link_replaceable(link: &Path) -> bool {
    match std::fs::symlink_metadata(link) {
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        Ok(m) if !m.file_type().is_symlink() => false,
        // The script's pattern `/*/runtime/*/bin/qaren`: `*` may be empty and may span
        // directories, so what lies between the outer `/` and `/bin/qaren` holds `/runtime/`.
        Ok(_) => std::fs::read_link(link).is_ok_and(|target| {
            target
                .to_string_lossy()
                .strip_prefix('/')
                .and_then(|t| t.strip_suffix("/bin/qaren"))
                .is_some_and(|middle| middle.contains("/runtime/"))
        }),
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
    pub version: Option<String>,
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
        written: None,
        hint: s("link_notice"),
    });
    Some(InstallReport {
        version: s("version"),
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
        use std::os::unix::fs::PermissionsExt;
        let v = "2.6.0-dev.6b1dbb17467d";
        let cases: [(&str, fn(&Path), &str); 10] = [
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
                "bin-link",
                |d| {
                    std::fs::rename(d.join("bin"), d.join("real-bin")).unwrap();
                    std::os::unix::fs::symlink(d.join("real-bin"), d.join("bin")).unwrap();
                },
                "bin/qaren",
            ),
            (
                "record",
                |d| std::fs::write(d.join(RECORD), "short\n").unwrap(),
                RECORD,
            ),
            (
                "record-trailer",
                |d| std::fs::write(d.join(RECORD), format!("{SHA}\nmore\n")).unwrap(),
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
                "walk-link",
                |d| {
                    std::fs::rename(d.join("runtime"), d.join("real-runtime")).unwrap();
                    std::os::unix::fs::symlink(d.join("real-runtime"), d.join("runtime")).unwrap();
                },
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
            (
                "unlistable",
                |d| {
                    std::fs::set_permissions(
                        d.parent().unwrap(),
                        std::fs::Permissions::from_mode(0o300),
                    )
                    .unwrap()
                },
                "cannot list",
            ),
        ];
        for (name, break_it, expected) in cases {
            let root = crate::test_tmp::TestDir::new(&format!("qaren-update-runtime-{name}"));
            complete_runtime(&root, v);
            break_it(&runtime_dir(&root, v));
            let why = incomplete(&root, v);
            std::fs::set_permissions(root.join("runtime"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
            let why = why.unwrap_or_else(|| panic!("{name}: reused"));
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
        use std::os::unix::fs::PermissionsExt;
        let root = crate::test_tmp::TestDir::new("qaren-update-link");
        let v = "2.6.0-dev.6b1dbb17467d";
        complete_runtime(&root, v);
        complete_runtime(&root, "2.6.0");
        let bin = root.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        // Earlier PATH entries holding a directory and a non-executable file named qaren run nothing.
        let decoys = root.join("decoys");
        std::fs::create_dir_all(decoys.join("a/qaren")).unwrap();
        std::fs::create_dir_all(decoys.join("b")).unwrap();
        std::fs::write(decoys.join("b/qaren"), "not a program").unwrap();
        std::fs::set_permissions(
            decoys.join("b/qaren"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        // A relative entry that reaches an executable qaren from the test's own directory.
        std::fs::create_dir_all(decoys.join("rel")).unwrap();
        std::fs::write(decoys.join("rel/qaren"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(
            decoys.join("rel/qaren"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let up = std::env::current_dir().unwrap().components().count();
        let relative =
            PathBuf::from("../".repeat(up)).join(decoys.join("rel").strip_prefix("/").unwrap());
        assert!(relative.join("qaren").is_file());
        let path =
            std::env::join_paths([relative, decoys.join("a"), decoys.join("b"), bin.clone()])
                .unwrap();
        let none = observe_link(
            Some(&path),
            &binary(&root, v),
            binary(&root, v).is_file(),
            false,
            Some(&root),
        );
        assert_eq!(none.status, LinkStatus::Absent);
        std::os::unix::fs::symlink(binary(&root, "2.6.0"), bin.join("qaren")).unwrap();
        let kept = observe_link(
            Some(&path),
            &binary(&root, v),
            binary(&root, v).is_file(),
            false,
            Some(&root),
        );
        assert_eq!(kept.status, LinkStatus::Kept);
        assert_eq!(kept.path.as_deref(), Some(bin.join("qaren").as_path()));
        assert_eq!(
            kept.hint.as_deref(),
            Some("run `qaren update --link` to point it at this build")
        );
        assert!(!home_link_runs(Some(&root), &binary(&root, v)));
        let current = observe_link(
            Some(&path),
            &binary(&root, "2.6.0"),
            true,
            false,
            Some(&root),
        );
        assert_eq!(current.status, LinkStatus::Current);
        assert!(home_link_runs(Some(&root), &binary(&root, "2.6.0")));
    }

    #[test]
    fn a_regular_file_at_the_link_path_is_not_offered_to_link() {
        use std::os::unix::fs::PermissionsExt;
        let root = crate::test_tmp::TestDir::new("qaren-update-link-file");
        let v = "2.6.0";
        complete_runtime(&root, v);
        let bin = root.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("qaren"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(bin.join("qaren"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        let path = std::env::join_paths([bin.clone()]).unwrap();
        let kept = observe_link(
            Some(&path),
            &binary(&root, v),
            binary(&root, v).is_file(),
            false,
            Some(&root),
        );
        assert_eq!(kept.status, LinkStatus::Kept);
        let hint = kept.hint.unwrap();
        assert!(
            hint.contains("never replaced") && !hint.contains("--link"),
            "{hint}"
        );
    }

    #[test]
    fn only_a_link_into_some_runtime_is_replaceable() {
        let root = crate::test_tmp::TestDir::new("qaren-update-link-shapes");
        let link = root.join("qaren");
        assert!(link_replaceable(&link), "an absent link");
        for (target, replaceable) in [
            ("/home/u/.qaren/runtime/2.6.0/bin/qaren", true),
            ("//runtime//bin/qaren", true),
            ("/a/runtime//bin/qaren", true),
            ("/runtime/dev/bin/qaren", false),
            ("/opt/runtime/bin/qaren", false),
            ("/bin/qaren", false),
            ("/usr/local/bin/qaren", false),
            ("runtime/2.6.0/bin/qaren", false),
        ] {
            let _ = std::fs::remove_file(&link);
            std::os::unix::fs::symlink(target, &link).unwrap();
            assert_eq!(link_replaceable(&link), replaceable, "{target}");
        }
    }

    #[test]
    fn an_incomplete_build_on_path_is_not_called_current() {
        let root = crate::test_tmp::TestDir::new("qaren-update-link-incomplete");
        let v = "2.6.0";
        complete_runtime(&root, v);
        let bin = root.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(binary(&root, v), bin.join("qaren")).unwrap();
        let path = std::env::join_paths([bin.clone()]).unwrap();
        let link = observe_link(Some(&path), &binary(&root, v), false, false, Some(&root));
        assert_eq!(link.status, LinkStatus::Kept);
        let hint = link.hint.unwrap();
        assert!(
            hint.contains("incomplete") && !hint.contains("run this build as"),
            "{hint}"
        );
    }

    #[test]
    fn a_shadowed_home_link_to_an_incomplete_build_is_not_offered() {
        let root = crate::test_tmp::TestDir::new("qaren-update-link-shadowed-incomplete");
        let v = "2.6.0";
        complete_runtime(&root, v);
        std::fs::remove_file(runtime_dir(&root, v).join("runtime/qa/walk.js")).unwrap();
        let home_bin = root.join(".local/bin");
        std::fs::create_dir_all(&home_bin).unwrap();
        std::os::unix::fs::symlink(binary(&root, v), home_bin.join("qaren")).unwrap();
        let earlier = root.join("earlier");
        std::fs::create_dir_all(&earlier).unwrap();
        std::fs::write(earlier.join("qaren"), "#!/bin/sh\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(earlier.join("qaren"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        let path = std::env::join_paths([earlier.clone(), home_bin.clone()]).unwrap();
        let usable = incomplete(&root, v).is_none();
        assert!(!usable);
        let link = observe_link(Some(&path), &binary(&root, v), usable, false, Some(&root));
        assert_eq!(link.status, LinkStatus::Kept);
        assert_eq!(link.path.as_deref(), Some(earlier.join("qaren").as_path()));
        assert_eq!(
            link.hint.as_deref(),
            Some("run qaren update to build and install this commit")
        );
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
        // On its reuse path the installer verified nothing in this run.
        let reused =
            read_install_report(&text.replace("\"installed\"", "\"already-installed\"")).unwrap();
        assert!(!reused.artifact.unwrap().verified);
        assert_eq!(read_install_report("not json"), None);
    }
}
