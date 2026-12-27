// Expo's native setup (`expo prebuild`, and `expo run:ios` without an ios/) rewrites two scripts in package.json.
use crate::recipes::{read_regular, temp_path, write_new};
use serde_yaml::{Mapping, Value};
use std::path::Path;

// The script, the values Expo replaces and the value it writes.
const SCRIPTS: [(&str, [&str; 2], &str); 2] = [
    (
        "android",
        ["expo start --android", "react-native run-android"],
        "expo run:android",
    ),
    (
        "ios",
        ["expo start --ios", "react-native run-ios"],
        "expo run:ios",
    ),
];

// package.json as Expo leaves it and the scripts it changed, or None when Expo leaves the file alone.
fn after_setup(before: &str, adds_missing: bool) -> Option<(String, Vec<&'static str>)> {
    // serde_yaml's map keeps the order of the keys, as Expo does; serde_json's does not.
    let mut package: Value = serde_json::from_str(before).ok()?;
    let fields = package.as_mapping_mut()?;
    if adds_missing && !fields.contains_key("scripts") {
        fields.insert("scripts".into(), Mapping::new().into());
    }
    let scripts = fields.get_mut("scripts")?.as_mapping_mut()?;
    let mut changed = Vec::new();
    for (name, old, new) in SCRIPTS {
        let rewrites = match scripts.get(name) {
            Some(value) => value.as_str().is_some_and(|value| old.contains(&value)),
            None => adds_missing,
        };
        if rewrites {
            scripts.insert(name.into(), new.into());
            changed.push(name);
        }
    }
    if changed.is_empty() {
        return None;
    }
    let text = serde_json::to_string_pretty(&package).ok()?;
    Some((text + "\n", changed))
}

// Puts package.json back when it holds exactly Expo's edit of `before`, and returns the receipt line.
// `adds_missing`: Expo SDK 54 and older also add a missing script.
pub fn put_back(path: &Path, before: &str, adds_missing: bool) -> Option<String> {
    put_back_then(path, before, adds_missing, || ())
}

// `after_write` runs between the write and the last comparison, where a test can change package.json.
fn put_back_then(
    path: &Path,
    before: &str,
    adds_missing: bool,
    after_write: impl FnOnce(),
) -> Option<String> {
    let now = read_regular(path)?;
    let is_expos = |(after, _): &(String, Vec<&str>)| *after == now;
    let (after, scripts) = after_setup(before, false)
        .filter(is_expos)
        .or_else(|| after_setup(before, adds_missing).filter(is_expos))?;
    let temp = temp_path(path.parent()?, "package.json");
    let put = write_new(&temp, before)
        .and_then(|()| std::fs::set_permissions(&temp, std::fs::metadata(path)?.permissions()))
        .and_then(|()| {
            after_write();
            match read_regular(path) {
                Some(now) if now == after => std::fs::rename(&temp, path),
                _ => Err(std::io::Error::other("it changed again")),
            }
        });
    let result = match put {
        Ok(()) => "QaReN put the file back as it was".to_string(),
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            format!("QaReN could not put the file back: {error}")
        }
    };
    let names = match scripts[..] {
        [one] => format!("the \"{one}\" script"),
        _ => "the \"android\" and \"ios\" scripts".to_string(),
    };
    Some(format!(
        "Expo's native setup changed {names} in package.json; {result}"
    ))
}

#[cfg(test)]
mod tests {
    // Source: the first check of a fresh, committed Expo app must not fail on Expo's own edit of package.json,
    // and any other change must stay. The fixtures are package.json before and after Expo's real setup.
    use super::{put_back, put_back_then};
    use crate::test_tmp::TestDir;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    const BOTH: &str = r#"Expo's native setup changed the "android" and "ios" scripts in package.json; QaReN put the file back as it was"#;
    const ANDROID: &str = r#"Expo's native setup changed the "android" script in package.json; QaReN put the file back as it was"#;

    macro_rules! fixture {
        ($name:literal) => {
            include_str!(concat!("../tests/fixtures/expo-setup/", $name, ".json"))
        };
    }

    const BEFORE: &str = fixture!("default-59-before");
    const AFTER: &str = fixture!("default-59-after");

    fn app(content: &str) -> TestDir {
        let folder = TestDir::new("qaren-expo-setup");
        fs::write(folder.join("package.json"), content).unwrap();
        folder
    }

    fn names(folder: &Path) -> Vec<String> {
        fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    #[test]
    fn expos_edit_of_every_template_is_put_back_and_named() {
        for (name, before, after, line) in [
            ("default-59", BEFORE, AFTER, BOTH),
            (
                "custom-ios-59",
                fixture!("custom-ios-59-before"),
                fixture!("custom-ios-59-after"),
                ANDROID,
            ),
            (
                "tabs-58",
                fixture!("tabs-58-before"),
                fixture!("tabs-58-after"),
                BOTH,
            ),
            (
                "no-run-scripts-54",
                fixture!("no-run-scripts-54-before"),
                fixture!("no-run-scripts-54-after"),
                BOTH,
            ),
            (
                "no-scripts-key-54",
                fixture!("no-scripts-key-54-before"),
                fixture!("no-scripts-key-54-after"),
                BOTH,
            ),
        ] {
            let folder = app(after);
            let file = folder.join("package.json");
            fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
            assert_eq!(
                put_back(&file, before, true).as_deref(),
                Some(line),
                "{name}"
            );
            assert_eq!(fs::read_to_string(&file).unwrap(), before, "{name}");
            let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o640, "{name}");
            assert_eq!(names(&folder), ["package.json"], "{name}");
        }
    }

    #[test]
    fn a_folder_that_cannot_be_written_is_named_in_the_line() {
        let folder = app(AFTER);
        let file = folder.join("package.json");
        fs::set_permissions(&*folder, fs::Permissions::from_mode(0o555)).unwrap();
        let line = put_back(&file, BEFORE, false).unwrap();
        assert!(
            line.contains("QaReN could not put the file back: "),
            "{line}"
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), AFTER);
    }

    #[test]
    fn an_edit_saved_while_the_file_is_put_back_is_kept() {
        let mine = AFTER.replace("\"private\": true", "\"private\": false");
        assert_ne!(mine, AFTER);
        let folder = app(AFTER);
        let file = folder.join("package.json");
        let line = put_back_then(&file, BEFORE, false, || fs::write(&file, &mine).unwrap());
        assert_eq!(
            line.as_deref(),
            Some(
                r#"Expo's native setup changed the "android" and "ios" scripts in package.json; QaReN could not put the file back: it changed again"#
            )
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), mine);
        assert_eq!(names(&folder), ["package.json"]);
    }

    #[test]
    fn a_file_with_more_than_expos_edit_is_left_alone() {
        let script = AFTER.replace("\"scripts\": {", "\"scripts\": {\n    \"mine\": \"x\",");
        let space = AFTER.replace("\"private\": true", "\"private\":  true");
        let dependency = AFTER.replace(
            "\"dependencies\": {",
            "\"dependencies\": {\n    \"mine\": \"1\",",
        );
        for (name, now) in [
            ("a script", script),
            ("a space", space),
            ("a dependency", dependency),
        ] {
            assert_ne!(now, AFTER, "{name}");
            let folder = app(&now);
            let file = folder.join("package.json");
            assert_eq!(put_back(&file, BEFORE, true), None, "{name}");
            assert_eq!(fs::read_to_string(&file).unwrap(), now, "{name}");
        }
    }

    #[test]
    fn added_scripts_are_left_alone_after_a_command_that_never_adds_them() {
        let after = fixture!("no-run-scripts-54-after");
        let folder = app(after);
        let file = folder.join("package.json");
        assert_eq!(
            put_back(&file, fixture!("no-run-scripts-54-before"), false),
            None
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), after);
    }

    #[test]
    fn a_linked_package_json_is_left_alone() {
        let folder = app(AFTER);
        let target = folder.join("package.json");
        let link = folder.join("link.json");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(put_back(&link, BEFORE, false), None);
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&target).unwrap(), AFTER);
    }
}
