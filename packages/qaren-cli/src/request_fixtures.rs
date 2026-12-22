// The files an Answer line names: read once before anything starts, from the app's own .qaren/fixtures or the pull
// request's exact commit. Only a file name and a closed reason ever leave this module; the text goes to the core's
// private pipe and nowhere else.

use crate::exec::Runner;
use crate::failure::{Failure, FailureCode};
use serde_json::Value;
use std::collections::BTreeMap;
use std::ffi::CString;
use std::fs::File;
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub const MAX_BYTES: u64 = 64 * 1024;
const MAX_TOTAL_BYTES: usize = 256 * 1024;
const MAX_REFERENCES: usize = 16;
const MAX_NAME: usize = 96;
pub const FOLDERS: [&str; 2] = [".qaren", "fixtures"];

pub type Fixtures = BTreeMap<String, String>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Invalid {
    Name,
    Missing,
    NotRegular,
    Unreadable,
    TooLarge,
    Changed,
    NotJson,
    TooMany,
    TooLargeTogether,
    CheckoutDiffers,
}

impl Invalid {
    fn reason(self) -> &'static str {
        match self {
            Self::Name => "its name is not a plain .json file name",
            Self::Missing => "it is not in .qaren/fixtures",
            Self::NotRegular => {
                "it, or a folder on its path, is a link, a hard link or another special file"
            }
            Self::Unreadable => "it could not be read",
            Self::TooLarge => "it is larger than 64 KiB",
            Self::Changed => "it changed while QaReN read it",
            Self::NotJson => "it is not one complete JSON value in UTF-8 without a byte order mark",
            Self::TooMany => "the plan has more than 16 Answer lines",
            Self::TooLargeTogether => {
                "the plan's fixtures are larger than 256 KiB together, counting each use"
            }
            Self::CheckoutDiffers => "the checked-out file differs from the pull request's commit",
        }
    }
}

pub struct Reference {
    line: u64,
    file: String,
}

impl Reference {
    fn refused(&self, why: Invalid) -> Failure {
        let name = if valid_name(&self.file) {
            format!(" \"{}\"", self.file)
        } else {
            String::new()
        };
        Failure::new(
            "preflight",
            FailureCode::RequestFixtureInvalid,
            format!(
                "line {}: the request fixture{name} cannot be used: {}",
                self.line,
                why.reason()
            ),
            "place one regular UTF-8 JSON file of at most 64 KiB under that name in the app's .qaren/fixtures/, commit it when you test a pull request, then re-run",
        )
    }
}

pub fn valid_name(name: &str) -> bool {
    name.len() <= MAX_NAME
        && name.strip_suffix(".json").is_some_and(|stem| {
            stem.starts_with(|c: char| c.is_ascii_alphanumeric())
                && stem
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
}

// Each Answer line of the prepared plan, repeats included, in plan order.
pub fn references(prepared: &Value) -> Vec<Reference> {
    prepared["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["items"].as_array())
        .flatten()
        .filter(|item| item["fault"]["action"]["kind"] == "fixture")
        .map(|item| Reference {
            line: item["line"].as_u64().unwrap_or(0),
            file: item["fault"]["action"]["fixtureFile"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
        })
        .collect()
}

// `read` gives one file's bytes; each distinct file is read once however often the plan names it.
fn collect(
    references: &[Reference],
    mut read: impl FnMut(&str) -> Result<Vec<u8>, Invalid>,
) -> Result<Fixtures, Failure> {
    let mut fixtures = Fixtures::new();
    let mut total = 0;
    for (index, reference) in references.iter().enumerate() {
        let refused = |why| reference.refused(why);
        if index >= MAX_REFERENCES {
            return Err(refused(Invalid::TooMany));
        }
        if !valid_name(&reference.file) {
            return Err(refused(Invalid::Name));
        }
        if !fixtures.contains_key(&reference.file) {
            let text = json_text(read(&reference.file).map_err(refused)?).map_err(refused)?;
            fixtures.insert(reference.file.clone(), text);
        }
        total += fixtures[&reference.file].len();
        if total > MAX_TOTAL_BYTES {
            return Err(refused(Invalid::TooLargeTogether));
        }
    }
    Ok(fixtures)
}

// Parsed only to prove it is JSON: the app gets the file's own text.
fn json_text(bytes: Vec<u8>) -> Result<String, Invalid> {
    let text = String::from_utf8(bytes).map_err(|_| Invalid::NotJson)?;
    serde_json::from_str::<Value>(&text).map_err(|_| Invalid::NotJson)?;
    Ok(text)
}

pub fn read_local(app_root: &Path, references: &[Reference]) -> Result<Fixtures, Failure> {
    collect(references, |name| read_file(app_root, name))
}

pub fn read_at_head(
    runner: &mut dyn Runner,
    repo: &Path,
    sha: &str,
    app_rel: &str,
    references: &[Reference],
) -> Result<Fixtures, Failure> {
    collect(references, |name| {
        crate::worktree::fixture_at_head(runner, repo, sha, app_rel, name)
    })
}

// The app is built from the checkout, so its files must be the commit's own, byte for byte.
pub fn verify_checkout(
    app_root: &Path,
    references: &[Reference],
    pinned: &Fixtures,
) -> Result<(), Failure> {
    collect(references, |name| {
        let bytes = read_file(app_root, name)?;
        if pinned.get(name).map(String::as_bytes) == Some(bytes.as_slice()) {
            Ok(bytes)
        } else {
            Err(Invalid::CheckoutDiffers)
        }
    })
    .map(drop)
}

fn open_at(parent: &File, name: &str, flags: libc::c_int) -> Result<File, Invalid> {
    let name = CString::new(name).map_err(|_| Invalid::Name)?;
    // SAFETY: parent is an open directory and name is NUL-terminated.
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | flags,
        )
    };
    if fd < 0 {
        return Err(match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ENOENT) => Invalid::Missing,
            Some(libc::ELOOP | libc::ENOTDIR | libc::ENXIO | libc::EOPNOTSUPP) => {
                Invalid::NotRegular
            }
            _ => Invalid::Unreadable,
        });
    }
    // SAFETY: fd was just opened and nothing else owns it.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn read_file(app_root: &Path, name: &str) -> Result<Vec<u8>, Invalid> {
    read_file_then(app_root, name, || ())
}

// `after_read` runs between the read and the checks that the file stayed the same, where a test can change it.
fn read_file_then(
    app_root: &Path,
    name: &str,
    after_read: impl FnOnce(),
) -> Result<Vec<u8>, Invalid> {
    let mut folder = File::open(app_root).map_err(|_| Invalid::Unreadable)?;
    for part in FOLDERS {
        folder = open_at(&folder, part, libc::O_DIRECTORY)?;
    }
    // Nonblocking, so a named pipe cannot hold the run before its type is checked.
    let mut file = open_at(&folder, name, libc::O_NONBLOCK)?;
    let identity = |file: &File| -> Result<_, Invalid> {
        let seen = file.metadata().map_err(|_| Invalid::Unreadable)?;
        if !seen.is_file() || seen.nlink() != 1 {
            return Err(Invalid::NotRegular);
        }
        Ok((
            seen.dev(),
            seen.ino(),
            seen.len(),
            (seen.mtime(), seen.mtime_nsec()),
            (seen.ctime(), seen.ctime_nsec()),
        ))
    };
    let before = identity(&file)?;
    if before.2 > MAX_BYTES {
        return Err(Invalid::TooLarge);
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Invalid::Unreadable)?;
    after_read();
    // The name is opened again so a file replaced during the read is seen too.
    let named = open_at(&folder, name, libc::O_NONBLOCK).map_err(|_| Invalid::Changed)?;
    if bytes.len() as u64 != before.2
        || identity(&file) != Ok(before)
        || identity(&named) != Ok(before)
    {
        return Err(Invalid::Changed);
    }
    Ok(bytes)
}

// Intent of these tests: the ask that a fixture is one real, bounded JSON file of the app under test, refused with a
// typed code when it is not, and that its content appears in no refusal.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::RealRunner;
    use crate::test_tmp::TestDir;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    const MARKER: &str = "PRIVATE-MARKER-ALPHA";

    fn app() -> (TestDir, PathBuf) {
        let root = TestDir::new("qaren-request-fixture");
        let folder = root.join(".qaren/fixtures");
        std::fs::create_dir_all(&folder).unwrap();
        (root, folder)
    }

    fn plan(files: &[&str]) -> Vec<Reference> {
        let items: Vec<Value> = files
            .iter()
            .enumerate()
            .map(|(i, file)| {
                serde_json::json!({"line": i + 2, "kind": "request-fault", "fault": {"action":
                    {"kind": "fixture", "fixtureFile": file, "status": 200}}})
            })
            .collect();
        references(&serde_json::json!({"blocks": [
            {"items": [{"line": 1, "kind": "step"}]}, {"items": items}
        ]}))
    }

    fn git(root: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?}: {output:?}");
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    fn commit(root: &Path) -> String {
        git(root, &["init", "-q"]);
        git(root, &["add", "-A"]);
        git(root, &["commit", "-qm", "fixtures", "--allow-empty"]);
        git(root, &["rev-parse", "HEAD"])
    }

    fn at_head(root: &Path, sha: &str, files: &[&str]) -> Result<Fixtures, Failure> {
        let helper = PathBuf::from("/usr/bin/true");
        let mut runner = RealRunner::with_log_executable(helper);
        read_at_head(&mut runner, root, sha, ".", &plan(files))
    }

    #[test]
    fn a_fixture_keeps_its_own_text_from_the_folder_and_from_the_commit() {
        let (root, folder) = app();
        // A real U+FFFD is legal text; only damaged bytes are not.
        let text = format!("[ {{\"title\" : \"{MARKER} \u{fffd}\"}},\tnull ]\n");
        std::fs::write(folder.join("a.json"), &text).unwrap();
        let full = format!("\"{}\"", "x".repeat(MAX_BYTES as usize - 2));
        std::fs::write(folder.join("b-2_B.json"), &full).unwrap();
        let sha = commit(&root);
        let files = ["a.json", "b-2_B.json", "a.json"];
        let read = read_local(&root, &plan(&files)).unwrap();
        assert_eq!(read["a.json"], text);
        assert_eq!(read["b-2_B.json"], full);
        assert_eq!(read.len(), 2);
        // The commit answers, not the file now in the checkout.
        std::fs::write(folder.join("a.json"), "{}").unwrap();
        assert_eq!(at_head(&root, &sha, &files).unwrap(), read);
        let differs = verify_checkout(&root, &plan(&files), &read).unwrap_err();
        assert!(differs
            .detail
            .contains("differs from the pull request's commit"));
        std::fs::write(folder.join("a.json"), &text).unwrap();
        assert!(verify_checkout(&root, &plan(&files), &read).is_ok());
    }

    #[test]
    fn a_file_that_is_not_one_bounded_json_file_is_refused_the_same_way_from_both_sources() {
        type Plant = fn(&Path, &Path);
        let write = |bytes: &'static [u8]| {
            move |folder: &Path| std::fs::write(folder.join("a.json"), bytes).unwrap()
        };
        let bad_bytes: [&'static [u8]; 7] = [
            b"",
            b"{\"t\":\"PRIVATE-MARKER-ALPHA\"",
            b"{\"t\":\"PRIVATE-MARKER-ALPHA\"} {}",
            b"{\"t\":\"PRIVATE-MARKER-ALPHA \xff\"}",
            b"\xef\xbb\xbf{\"t\":\"PRIVATE-MARKER-ALPHA\"}",
            b"{\"t\":\"PRIVATE-MARKER-ALPHA \\ud800\"}",
            b"{\"t\":\"PRIVATE-MARKER-ALPHA\",\"n\":1e999}",
        ];
        let check = |root: &Path, why: Invalid, committed: bool| {
            let mut refusals = vec![read_local(root, &plan(&["a.json"])).unwrap_err()];
            if committed {
                let sha = commit(root);
                refusals.push(at_head(root, &sha, &["a.json"]).unwrap_err());
            }
            for refused in refusals {
                assert_eq!(refused.code, FailureCode::RequestFixtureInvalid);
                assert!(refused.code.is_refusal());
                assert_eq!(refused.phase, "preflight");
                assert_eq!(
                    refused.detail.as_str(),
                    format!(
                        "line 2: the request fixture \"a.json\" cannot be used: {}",
                        why.reason()
                    )
                );
                assert!(refused.next_action.contains(".qaren/fixtures/"));
                assert!(!format!("{refused:?}").contains(MARKER), "{refused:?}");
            }
        };
        for bytes in bad_bytes {
            let (root, folder) = app();
            write(bytes)(&folder);
            check(&root, Invalid::NotJson, true);
        }
        let deep: Plant = |_, folder| {
            std::fs::write(folder.join("a.json"), "[".repeat(200) + &"]".repeat(200)).unwrap()
        };
        let large: Plant = |_, folder| {
            let text = format!("\"{}\"", "x".repeat(MAX_BYTES as usize - 1));
            std::fs::write(folder.join("a.json"), text).unwrap()
        };
        let link: Plant = |root, folder| {
            std::fs::write(root.join("outside.json"), "{}").unwrap();
            symlink("../../outside.json", folder.join("a.json")).unwrap()
        };
        let linked_folder: Plant = |root, folder| {
            std::fs::write(folder.join("a.json"), "{}").unwrap();
            std::fs::rename(folder, root.join("elsewhere")).unwrap();
            symlink("../elsewhere", folder).unwrap()
        };
        let linked_parent: Plant = |root, folder| {
            std::fs::write(folder.join("a.json"), "{}").unwrap();
            std::fs::rename(root.join(".qaren"), root.join("elsewhere")).unwrap();
            symlink("elsewhere", root.join(".qaren")).unwrap()
        };
        let directory: Plant = |_, folder| {
            std::fs::create_dir(folder.join("a.json")).unwrap();
            std::fs::write(folder.join("a.json/b"), "{}").unwrap()
        };
        let hard_link: Plant = |root, folder| {
            std::fs::write(root.join("other.json"), "{}").unwrap();
            std::fs::hard_link(root.join("other.json"), folder.join("a.json")).unwrap()
        };
        let pipe: Plant = |_, folder| {
            let name = CString::new(folder.join("a.json").to_str().unwrap()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        };
        let absent: Plant = |_, folder| std::fs::remove_dir(folder).unwrap();
        for (plant, why, committed) in [
            (deep, Invalid::NotJson, true),
            (large, Invalid::TooLarge, true),
            (link, Invalid::NotRegular, true),
            (linked_folder, Invalid::NotRegular, true),
            (linked_parent, Invalid::NotRegular, true),
            (directory, Invalid::NotRegular, true),
            (absent, Invalid::Missing, true),
            // Git stores neither a hard link nor a named pipe.
            (hard_link, Invalid::NotRegular, false),
            (pipe, Invalid::NotRegular, false),
        ] {
            let (root, folder) = app();
            plant(&root, &folder);
            check(&root, why, committed);
        }
    }

    #[test]
    fn a_file_changed_during_the_read_is_refused() {
        type Change = fn(&Path);
        let grown: Change = |file| std::fs::write(file, "[1,2,3]").unwrap();
        let replaced: Change = |file| {
            std::fs::write(file.with_extension("new"), "[1]").unwrap();
            std::fs::rename(file.with_extension("new"), file).unwrap();
        };
        let removed: Change = |file| std::fs::remove_file(file).unwrap();
        for change in [grown, replaced, removed] {
            let (root, folder) = app();
            let file = folder.join("a.json");
            std::fs::write(&file, "[0]").unwrap();
            let read = read_file_then(&root, "a.json", || change(&file));
            assert_eq!(read, Err(Invalid::Changed));
        }
    }

    #[test]
    fn the_limits_count_every_use_and_a_bad_name_is_not_repeated() {
        let (root, folder) = app();
        std::fs::write(folder.join("a.json"), "[]").unwrap();
        let full = format!("\"{}\"", "x".repeat(MAX_BYTES as usize - 2));
        std::fs::write(folder.join("b.json"), full).unwrap();
        assert!(read_local(&root, &plan(&["a.json"; 16])).is_ok());
        assert!(read_local(&root, &plan(&["b.json"; 4])).is_ok());
        for (files, line, why) in [
            (vec!["a.json"; 17], 18, Invalid::TooMany),
            (vec!["b.json"; 5], 6, Invalid::TooLargeTogether),
        ] {
            let refused = read_local(&root, &plan(&files)).unwrap_err();
            assert!(
                refused.detail.starts_with(&format!("line {line}: ")),
                "{refused:?}"
            );
            assert!(refused.detail.ends_with(why.reason()), "{refused:?}");
        }
        for name in [
            "../a.json",
            "a.json\n",
            "a.JSON",
            "-a.json",
            "a b.json",
            ".json",
            "é.json",
        ] {
            let refused = read_local(&root, &plan(&[name])).unwrap_err();
            assert_eq!(
                refused.detail.as_str(),
                "line 2: the request fixture cannot be used: its name is not a plain .json file name"
            );
        }
        assert!(valid_name(&format!("{}.json", "a".repeat(91))));
        assert!(!valid_name(&format!("{}.json", "a".repeat(92))));
    }
}
