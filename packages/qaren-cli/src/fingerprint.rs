use crate::candidate::{is_gradle_output_path, sha256_hex};
use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub const FINGERPRINT_VERSION: &str = "rnfp1";

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct FingerprintTimings {
    pub total_ms: u64,
    pub list_ms: u64,
    pub expo_ms: Option<u64>,
    pub toolchain_ms: u64,
    pub hash_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeFingerprint {
    pub value: String,
    pub file_count: usize,
    pub native_dir_in_candidate: bool,
    // Reuse requires proven inputs; dynamic configs also require Expo evaluation.
    pub complete: bool,
    pub incompleteness: Vec<String>,
    // Hash-only evidence: rnfp, iOS toolchain, and evaluated Expo inputs.
    pub parts: BTreeMap<String, String>,
    pub timings: FingerprintTimings,
    // The closed-template cause when the app's Expo fingerprint could not be computed.
    pub expo_unavailable: Option<String>,
    pub ios_compiler: Option<crate::ios_toolchain::CompilerIdentity>,
}

impl NativeFingerprint {
    pub fn with_ios_workspace(mut self, spec: Option<&crate::scenario::IosWorkspaceBuild>) -> Self {
        if let Some(spec) = spec {
            let bytes = serde_json::to_vec(&(
                "qaren-ios-workspace-build/2",
                &self.value,
                &spec.workspace,
                &spec.scheme,
            ))
            .expect("fingerprint and workspace strings serialize to JSON");
            self.value = format!("{FINGERPRINT_VERSION}:{}", sha256_hex(&bytes));
        }
        self
    }

    // shortcut: one Android build state per worktree, so alternating devices of different ABIs recompiles each time; give each ABI its own state when users alternate.
    pub fn with_android_abi(mut self, abi: Option<&str>) -> Self {
        if let Some(abi) = abi {
            let bytes = serde_json::to_vec(&("qaren-android-abi/1", &self.value, abi))
                .expect("fingerprint and ABI strings serialize to JSON");
            self.value = format!("{FINGERPRINT_VERSION}:{}", sha256_hex(&bytes));
        }
        self
    }
}

// Native inputs are the files git considers part of the candidate (tracked or
// untracked-but-not-ignored); generated dirs like a CNG ios/ are ignored by
// git and therefore excluded — they are build outputs, not inputs.
#[cfg(test)]
fn is_native_input(rel: &str, platform_dir: &str) -> bool {
    is_native_input_for(rel, platform_dir, crate::package_manager::Manager::Pnpm)
}

// The selected manager's lockfile joins the fixed inputs; pnpm's set is unchanged.
fn is_native_input_for(
    rel: &str,
    platform_dir: &str,
    manager: crate::package_manager::Manager,
) -> bool {
    if rel == manager.lockfile() {
        return true;
    }
    match rel {
        "package.json"
        | "pnpm-lock.yaml"
        | "app.json"
        | "eas.json"
        | "app.config.js"
        | "app.config.ts"
        | "app.config.mjs"
        | "app.config.cjs"
        | "react-native.config.js"
        | "react-native.config.ts" => return true,
        _ => {}
    }
    if rel.starts_with("plugins/") || rel.starts_with("assets/") || rel.starts_with("patches/") {
        return true;
    }
    if let Some(inside) = rel.strip_prefix(&format!("{platform_dir}/")) {
        let excluded = match platform_dir {
            "ios" => {
                inside.starts_with("build/")
                    || inside.starts_with("Pods/")
                    || inside.starts_with("DerivedData/")
            }
            "android" => {
                inside.starts_with("build/")
                    || inside.starts_with("app/build/")
                    || inside.starts_with(".gradle/")
                    || inside.starts_with(".cxx/")
                    || inside == "local.properties"
            }
            _ => false,
        };
        return !excluded;
    }
    false
}

fn is_dynamic_config(rel: &str) -> bool {
    matches!(
        rel,
        "app.config.js" | "app.config.ts" | "app.config.mjs" | "app.config.cjs"
    )
}

fn package_declaring_expo(project_root: &Path) -> Option<serde_json::Value> {
    std::fs::read_to_string(project_root.join("package.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .filter(|package| {
            [
                "dependencies",
                "devDependencies",
                "optionalDependencies",
                "peerDependencies",
            ]
            .iter()
            .any(|section| {
                package
                    .get(section)
                    .and_then(|deps| deps.as_object())
                    .is_some_and(|deps| deps.contains_key("expo"))
            })
        })
}

// A setting of Expo's autolinking. The platform's own block replaces the shared settings one by one, and Expo reads
// `ios` only where there is no `apple`.
fn autolinking_setting<'a>(
    package: &'a serde_json::Value,
    platform: &str,
    setting: &str,
) -> Option<&'a serde_json::Value> {
    let shared = package.pointer("/expo/autolinking")?;
    let block = |name: &str| shared.get(name).filter(|block| block.is_object());
    let own = match platform {
        "ios" => block("apple").or_else(|| block("ios")),
        _ => block(platform),
    };
    own.and_then(|own| own.get(setting))
        .or_else(|| shared.get(setting))
}

// The folders whose packages Expo links without package.json naming each: the one for local modules, for which a
// missing folder or anything but a path means the default, and the search paths, of which Expo drops the missing ones.
fn module_folders<'a>(
    project_root: &Path,
    package: &'a serde_json::Value,
    platform: &str,
) -> Vec<&'a str> {
    let exists = |dir: &&str| project_root.join(dir).exists();
    let local = autolinking_setting(package, platform, "nativeModulesDir")
        .and_then(|dir| dir.as_str())
        .filter(|dir| !dir.is_empty())
        .filter(exists)
        .unwrap_or("modules");
    let searched = match autolinking_setting(package, platform, "searchPaths") {
        Some(serde_json::Value::Array(paths)) => paths.as_slice(),
        Some(path) => std::slice::from_ref(path),
        None => &[],
    };
    let searched = searched.iter().filter_map(|path| path.as_str());
    std::iter::once(local)
        .chain(searched.filter(exists))
        .collect()
}

// The path from the worktree to a folder that the app names.
fn in_worktree(repo_root: &Path, project_rel: &str, dir: &str) -> Option<String> {
    if !dir.starts_with('/') {
        return normalize_rel(project_rel, dir);
    }
    let inside = Path::new(dir).strip_prefix(repo_root).ok()?;
    normalize_rel("", inside.to_str()?)
}

// The lockfile pins the packages installed in a node_modules folder, but a workspace links its own packages there.
fn workspace_packages(
    repo_root: &Path,
    dir: &str,
    platform: &str,
    incompleteness: &mut Vec<String>,
) -> std::io::Result<Vec<String>> {
    let root = repo_root.canonicalize()?;
    let mut folders = vec![repo_root.join(dir)];
    let mut packages = folders.clone();
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder)? {
            let entry = entry?;
            let scope = entry.file_name().to_string_lossy().starts_with('@');
            if scope { &mut folders } else { &mut packages }.push(entry.path());
        }
    }
    let mut own = Vec::new();
    for package in &packages {
        let Ok(target) = package.canonicalize() else {
            continue;
        };
        if target.iter().any(|part| part == "node_modules") {
            continue;
        }
        match target.strip_prefix(&root).ok().and_then(Path::to_str) {
            Some(inside) => own.push(inside.to_string()),
            None if is_linked_module(&target, platform) => incompleteness.push(format!(
                "local Expo module {} is outside the worktree; its native files cannot be bound",
                package.strip_prefix(repo_root).unwrap_or(package).display()
            )),
            None => {}
        }
    }
    Ok(own)
}

fn below<'a>(dir: &str, path: &'a str) -> Option<&'a str> {
    if dir.is_empty() {
        return Some(path);
    }
    path.strip_prefix(dir)?.strip_prefix('/')
}

// Expo links the packages in this folder without package.json naming them, so the native files of each are inputs of
// their own. Paths are relative to the worktree, because the folder may lie outside the app.
struct LocalModules<'a> {
    platform: &'a str,
    dir: &'a str,
    // The folder is itself the package, as for the example app of a create-expo-module repository.
    is_package: bool,
    // That package then holds the app, whose own files are judged as the app's.
    holds_app: bool,
    linked: BTreeMap<String, bool>,
}

impl<'a> LocalModules<'a> {
    fn new(repo_root: &Path, project_rel: &str, platform: &'a str, dir: &'a str) -> Self {
        LocalModules {
            platform,
            is_package: repo_root.join(dir).join("package.json").is_file(),
            holds_app: below(dir, &format!("{project_rel}/")).is_some(),
            dir,
            linked: BTreeMap::new(),
        }
    }

    // The native files behind one entry of Git's listing: Git lists a submodule, a nested repository or a link to a
    // folder as one entry.
    fn native_inputs(
        &mut self,
        repo_root: &Path,
        entry: &str,
        in_app: bool,
    ) -> Result<Vec<String>, String> {
        let entry = entry.trim_end_matches('/');
        if (in_app && self.holds_app) || (entry != self.dir && below(self.dir, entry).is_none()) {
            return Ok(Vec::new());
        }
        let mut files = Vec::new();
        let mut unread = vec![entry.to_string()];
        while let Some(entry) = unread.pop() {
            let path = repo_root.join(&entry);
            if !path.is_dir() {
                files.push(entry);
                continue;
            }
            let mut walked = Vec::new();
            collect_files(&path, &path, &["node_modules", "Pods"], &mut walked)?;
            for file in walked {
                let file = format!("{entry}/{file}");
                // The walk follows no links, but Expo does for a module or a scope.
                match self.module_and_rest(&file) {
                    Some((_, None)) => unread.push(file),
                    _ => files.push(file),
                }
            }
        }
        files.retain(|file| self.is_native_input(repo_root, file));
        Ok(files)
    }

    // The module a path lies in and the path inside it, which is absent for the module or scope itself.
    fn module_and_rest<'b>(&self, path: &'b str) -> Option<(&'b str, Option<&'b str>)> {
        let inside = below(self.dir, path)?;
        if self.is_package {
            return Some(("", Some(inside)));
        }
        let scoped = inside.starts_with('@');
        Some(match inside.match_indices('/').nth(usize::from(scoped)) {
            Some((end, _)) => (&inside[..end], Some(&inside[end + 1..])),
            None => (inside, None),
        })
    }

    fn is_native_input(&mut self, repo_root: &Path, file: &str) -> bool {
        let Some((name, Some(rest))) = self.module_and_rest(file) else {
            return false;
        };
        let name = name.to_string();
        let root = repo_root.join(self.dir).join(&name);
        let platform = self.platform;
        let linked = *self
            .linked
            .entry(name)
            .or_insert_with(|| is_linked_module(&root, platform));
        linked && is_module_input(rest, platform)
    }
}

fn is_linked_module(root: &Path, platform: &str) -> bool {
    let configured = [
        "expo-module.config.json",
        "unimodule.json",
        "react-native.config.js",
        "react-native.config.ts",
    ]
    .iter()
    .any(|marker| root.join(marker).exists());
    configured
        || match platform {
            "android" => root.join("android").exists(),
            _ => std::fs::read_dir(root).is_ok_and(|entries| {
                entries
                    .flatten()
                    .any(|entry| extension(&entry.file_name().to_string_lossy()) == "podspec")
            }),
        }
}

fn extension(file: &str) -> &str {
    file.rsplit_once('.').map_or("", |(_, extension)| extension)
}

fn is_script(file: &str) -> bool {
    matches!(extension(file), "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx")
}

// Metro serves a module's JavaScript, so it reaches the app only as a native resource or as a spec that React Native's
// codegen reads by these names. `src` ends the search for build outputs: a source package may be named build.
fn is_module_input(inside: &str, platform: &str) -> bool {
    if inside
        .split('/')
        .take_while(|part| *part != "src")
        .any(|part| {
            part.starts_with('.')
                || matches!(part, "build" | "node_modules" | "Pods" | "DerivedData")
        })
    {
        return false;
    }
    let (folders, file) = inside.rsplit_once('/').unwrap_or(("", inside));
    let lies_in = |name: &str| folders.split('/').any(|folder| folder == name);
    if lies_in("android") {
        return platform == "android";
    }
    if platform == "ios" && (lies_in("ios") || lies_in("apple")) {
        return true;
    }
    if is_script(file) {
        return file.starts_with("Native")
            || file.contains("NativeComponent")
            || file.starts_with("react-native.config.");
    }
    match extension(file) {
        "swift" | "m" | "mm" | "podspec" => platform == "ios",
        "kt" | "kts" | "java" | "gradle" => platform == "android",
        _ => true,
    }
}

const WATCHED_SETTING: &str = "inlineModules.watchedDirectories";

// The app folders whose native files Expo compiles into the app, from an Expo config.
fn watched_folders(config: &serde_json::Value) -> Vec<String> {
    config
        .pointer("/experiments/inlineModules/watchedDirectories")
        .and_then(|folders| serde_json::from_value(folders.clone()).ok())
        .unwrap_or_default()
}

// Prebuild writes the same folders here, so a native folder that Git keeps goes on using them when the config changes.
fn prebuilt_watched_folders(project_root: &Path, file: &str) -> Vec<String> {
    let setting = format!("expo.{WATCHED_SETTING}");
    let text = std::fs::read_to_string(project_root.join(file)).unwrap_or_default();
    let folders = if file.ends_with(".json") {
        serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|properties| Some(properties.get(&setting)?.as_str()?.to_string()))
    } else {
        text.lines()
            .filter_map(|line| line.split_once('='))
            .filter(|(key, _)| key.trim() == setting)
            .map(|(_, value)| value.trim().to_string())
            .last()
    };
    folders
        .and_then(|folders| serde_json::from_str(&folders).ok())
        .unwrap_or_default()
}

// The native files of the watched folders, relative to the worktree. They are read from the disk, as Expo does. The
// messages here name no folder, because it can come from an evaluated config and lie anywhere.
fn watched_inputs(
    repo_root: &Path,
    project_root: &Path,
    project_rel: &str,
    platform: &str,
    folders: &BTreeSet<String>,
    incompleteness: &mut Vec<String>,
) -> BTreeSet<String> {
    let mut inputs = BTreeSet::new();
    for folder in folders {
        let path = project_root.join(folder);
        if !path.is_dir() {
            continue;
        }
        // Expo rules out a watched folder that holds the app, whose build outputs would be among its files.
        let dir = in_worktree(repo_root, project_rel, folder)
            .filter(|dir| below(dir, &format!("{project_rel}/")).is_none());
        let Some(dir) = dir else {
            incompleteness.push(format!(
                "a folder that experiments.{WATCHED_SETTING} names holds the app or is outside the worktree; its native files cannot be bound"
            ));
            continue;
        };
        let mut files = Vec::new();
        if collect_files(&path, &path, &["node_modules"], &mut files).is_err() {
            incompleteness.push(format!(
                "the native files of a folder that experiments.{WATCHED_SETTING} names could not be enumerated"
            ));
        }
        inputs.extend(
            files
                .iter()
                .filter(|file| is_watched_input(file, platform))
                .map(|file| format!("{dir}/{file}")),
        );
    }
    inputs
}

// Gradle gets only the Kotlin files of a watched folder. Xcode gets the folder itself, so it also copies images, JSON
// and other files into the app, where native code can read them. Only the kinds native iOS code has no use for are
// left out.
fn is_watched_input(inside: &str, platform: &str) -> bool {
    let file = inside.rsplit_once('/').map_or(inside, |(_, file)| file);
    match platform {
        "android" => extension(file) == "kt",
        _ => {
            !file.starts_with('.')
                && !is_script(file)
                && !matches!(
                    extension(file),
                    "css" | "scss" | "sass" | "less" | "md" | "mdx" | "kt" | "java"
                )
        }
    }
}

#[derive(Debug, Default)]
struct ReferencedInputs {
    files: BTreeSet<String>,
    modules: Vec<String>,
    // Specifier to its first importing file, for diagnostics only.
    packages: BTreeMap<String, String>,
    incompleteness: Vec<String>,
}

// Static app.json can reference native inputs by relative path (icons, splash
// images, googleServicesFile, local config plugins, ...); every resolvable
// referenced file joins the manifest so an asset change invalidates reuse.
// An explicit local ref that cannot be resolved leaves the set unprovably
// complete, as does an app.json that does not parse.
fn referenced_paths(app_json: &str, project_root: &Path) -> ReferencedInputs {
    let mut out = ReferencedInputs::default();
    let parsed = match serde_json::from_str::<serde_json::Value>(app_json) {
        Ok(parsed) => parsed,
        Err(e) => {
            out.incompleteness.push(format!(
                "app.json does not parse as JSON ({e}); referenced native assets cannot be enumerated"
            ));
            return out;
        }
    };
    if let Some(plugins) = parsed.pointer("/expo/plugins").and_then(|v| v.as_array()) {
        for plugin in plugins {
            let reference = plugin
                .as_str()
                .or_else(|| plugin.as_array()?.first()?.as_str());
            if let Some(reference) = reference {
                if reference.starts_with('.') || project_root.join(reference).is_file() {
                    out.modules.push(
                        reference
                            .strip_prefix("./")
                            .unwrap_or(reference)
                            .to_string(),
                    );
                } else {
                    out.packages
                        .entry(reference.to_string())
                        .or_insert_with(|| "app.json".to_string());
                }
            }
        }
    }
    collect_strings(&parsed, &mut |s| {
        let explicit_local = s.starts_with("./") || s.starts_with("../");
        let candidate = s.strip_prefix("./").unwrap_or(s);
        if candidate.is_empty() || candidate.starts_with('/') || candidate.contains("..") {
            if explicit_local {
                out.incompleteness.push(format!(
                    "local reference {s:?} in app.json is not a plain relative path"
                ));
            }
            return;
        }
        if project_root.join(candidate).is_file() {
            out.files.insert(candidate.to_string());
            return;
        }
        if explicit_local {
            out.incompleteness.push(format!(
                "local reference {s:?} in app.json does not resolve to a file; the input set is unprovably complete"
            ));
        }
    });
    out
}

fn is_executable_module(rel: &str) -> bool {
    rel.ends_with(".js") || rel.ends_with(".ts") || rel.ends_with(".mjs") || rel.ends_with(".cjs")
}

#[derive(Debug, Default, PartialEq)]
struct Specifiers {
    found: Vec<String>,
    // `require(…)`/`import(…)` whose argument is not one plain string literal.
    unparseable: Vec<String>,
}

// The bytes JavaScript reads as code. Any doubt (see `not_code_walk`) makes
// every byte code, which is the unmasked scan.
fn code_mask(source: &str) -> Vec<bool> {
    not_code_walk(source).unwrap_or_else(|| vec![true; source.len()])
}

// Masks comments, quoted string content and template text; a template
// placeholder `${…}` is code. Gives up (None) on anything it cannot place
// for certain: any `/` that does not open a comment (regular expression or
// division), any `<` (JSX, type assertion, HTML-like comment), `#!`, `-->`,
// U+2028/U+2029, a CR without LF, a raw line break in a quoted string, and
// anything unterminated. Inside `[…]`, strings stay code (computed keys), as
// does any string or template text that is exactly `require`, `import` or
// `process`.
fn not_code_walk(source: &str) -> Option<Vec<bool>> {
    let b = source.as_bytes();
    if source.contains(['\u{2028}', '\u{2029}'])
        || b.iter()
            .enumerate()
            .any(|(i, &c)| c == b'\r' && b.get(i + 1) != Some(&b'\n'))
    {
        return None;
    }
    let mut code = vec![true; b.len()];
    let text = |code: &mut [bool], start: usize, end: usize, brackets: usize| {
        if brackets == 0 && !matches!(&source[start..end], "require" | "import" | "process") {
            code[start..end].fill(false);
        }
    };
    // Open braces inside each enclosing placeholder, innermost last.
    let mut placeholders: Vec<usize> = Vec::new();
    let mut brackets = 0usize;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'/' if b.get(i + 1) == Some(&b'/') => {
                let end = b[i..]
                    .iter()
                    .position(|&c| c == b'\n' || c == b'\r')
                    .map_or(b.len(), |n| i + n);
                code[i..end].fill(false);
                i = end;
                continue;
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                let end = source[i + 2..].find("*/")? + i + 4;
                code[i..end].fill(false);
                i = end;
                continue;
            }
            b'/' | b'<' => return None,
            b'#' if b.get(i + 1) == Some(&b'!') => return None,
            b'-' if b[i..].starts_with(b"-->") => return None,
            b'[' => brackets += 1,
            b']' => brackets = brackets.saturating_sub(1),
            b'{' => {
                if let Some(open) = placeholders.last_mut() {
                    *open += 1;
                }
            }
            b'}' => match placeholders.last_mut() {
                Some(0) => {
                    placeholders.pop();
                    let (end, next) = template_text(b, i + 1, &mut placeholders)?;
                    text(&mut code, i + 1, end, brackets);
                    i = next;
                    continue;
                }
                Some(open) => *open -= 1,
                None => {}
            },
            quote @ (b'\'' | b'"') => {
                let mut j = i + 1;
                loop {
                    match *b.get(j)? {
                        c if c == quote => break,
                        b'\\' if b.get(j + 1) == Some(&b'\r') && b.get(j + 2) == Some(&b'\n') => {
                            j += 3
                        }
                        b'\\' => j += 2,
                        b'\n' | b'\r' => return None,
                        _ => j += 1,
                    }
                }
                text(&mut code, i + 1, j, brackets);
                i = j + 1;
                continue;
            }
            b'`' => {
                let (end, next) = template_text(b, i + 1, &mut placeholders)?;
                text(&mut code, i + 1, end, brackets);
                i = next;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    placeholders.is_empty().then_some(code)
}

// Template text from `start` up to its closing backtick or the next `${`:
// returns where the text ends and the index just past that delimiter, and
// opens a placeholder for `${`.
fn template_text(b: &[u8], start: usize, placeholders: &mut Vec<usize>) -> Option<(usize, usize)> {
    let mut j = start;
    loop {
        match *b.get(j)? {
            b'`' => return Some((j, j + 1)),
            b'$' if b.get(j + 1) == Some(&b'{') => {
                placeholders.push(0);
                return Some((j, j + 2));
            }
            b'\\' => j += 2,
            _ => j += 1,
        }
    }
}

fn uses_process(source: &str, code: &[bool]) -> bool {
    let bytes = source.as_bytes();
    let identifier = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'$';
    source.match_indices("process").any(|(at, _)| {
        code[at]
            && (at == 0 || !identifier(bytes[at - 1]))
            && !bytes.get(at + 7).is_some_and(|&b| identifier(b))
    })
}

fn scan_imports(source: &str, code: &[bool]) -> Specifiers {
    let mut out = Specifiers::default();
    let bytes = source.as_bytes();
    let ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'$';
    let skip_ws = |mut i: usize| {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        i
    };
    let literal = |i: usize| -> Option<(String, usize)> {
        let quote = *bytes.get(i)?;
        if quote != b'\'' && quote != b'"' {
            return None;
        }
        let end = source[i + 1..].find(quote as char)? + i + 1;
        let text = &source[i + 1..end];
        (!text.contains(['\n', '\r', '\\'])).then(|| (text.to_string(), end + 1))
    };
    for keyword in ["require", "import", "from"] {
        for (at, _) in source.match_indices(keyword) {
            let end = at + keyword.len();
            if !code[at]
                || (at > 0 && ident(bytes[at - 1]))
                || bytes.get(end).is_some_and(|&b| ident(b))
            {
                continue;
            }
            let next = skip_ws(end);
            if source[..at].trim_end().ends_with('.') {
                let line = source[..at].matches('\n').count() + 1;
                out.unparseable
                    .push(format!("property {keyword} at line {line}"));
                continue;
            }
            if keyword != "from" && bytes.get(next) == Some(&b'(') {
                let arg = skip_ws(next + 1);
                match literal(arg) {
                    Some((text, after)) if bytes.get(skip_ws(after)) == Some(&b')') => {
                        out.found.push(text)
                    }
                    _ => {
                        let line = source[..at].matches('\n').count() + 1;
                        out.unparseable.push(format!("{keyword}(…) at line {line}"));
                    }
                }
            } else if keyword != "require" {
                if let Some((text, _)) = literal(next) {
                    out.found.push(text);
                } else if keyword == "from" {
                    // Import and re-export `from` always takes a string literal; anything else is prose.
                } else {
                    let static_import = keyword == "import"
                        && source[next..]
                            .match_indices("from")
                            .map(|(offset, _)| offset)
                            .find(|&offset| code[next + offset])
                            .is_some_and(|offset| {
                                let binding = &source[next..next + offset];
                                !binding.trim().is_empty()
                                    && binding.bytes().all(|b| {
                                        ident(b)
                                            || b.is_ascii_whitespace()
                                            || matches!(b, b'{' | b'}' | b',' | b'*')
                                    })
                                    && literal(skip_ws(next + offset + 4)).is_some()
                            });
                    if !static_import {
                        out.unparseable.push(format!(
                            "{keyword} at line {}",
                            source[..at].matches('\n').count() + 1
                        ));
                    }
                }
            } else {
                out.unparseable.push(format!(
                    "{keyword} at line {}",
                    source[..at].matches('\n').count() + 1
                ));
            }
        }
    }
    out
}

fn normalize_rel(base_dir: &str, specifier: &str) -> Option<String> {
    let joined = if base_dir.is_empty() {
        specifier.to_string()
    } else {
        format!("{base_dir}/{specifier}")
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(parts.join("/"))
}

// A local config plugin can import native configuration from other project
// modules; the deterministic closure over relative import specifiers keeps
// those inputs in the manifest. A relative import that cannot be resolved
// leaves the set unprovably complete.
fn trace_local_imports(
    project_root: &Path,
    seeds: Vec<String>,
    inputs: &mut BTreeSet<String>,
    packages: &mut BTreeMap<String, String>,
    incompleteness: &mut Vec<String>,
) {
    let mut worklist = seeds;
    let mut visited: BTreeSet<String> = BTreeSet::new();
    while let Some(rel) = worklist.pop() {
        if !visited.insert(rel.clone()) {
            continue;
        }
        if !Path::new(&rel)
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
        {
            incompleteness.push(format!("local module {rel} is not a project-relative file"));
            continue;
        }
        let mut path = project_root.to_path_buf();
        let regular = Path::new(&rel).components().all(|component| {
            path.push(component);
            std::fs::symlink_metadata(&path)
                .is_ok_and(|metadata| !metadata.file_type().is_symlink())
        }) && path.is_file();
        if !regular || !(is_executable_module(&rel) || rel.ends_with(".json")) {
            incompleteness.push(format!("local module {rel} is not a regular non-symlink file with a recognized extension; its dependencies cannot be proven complete"));
            continue;
        }
        let Ok(source) = std::fs::read_to_string(project_root.join(&rel)) else {
            incompleteness.push(format!(
                "local module {rel} could not be read; its imports cannot be enumerated"
            ));
            continue;
        };
        if rel.ends_with(".json") {
            if serde_json::from_str::<serde_json::Value>(&source).is_err() {
                incompleteness.push(format!("local module {rel} does not parse as JSON"));
            }
            continue;
        }
        let code = code_mask(&source);
        if uses_process(&source, &code) {
            incompleteness.push(format!(
                "local module {rel} uses process; ambient inputs are unbound"
            ));
        }
        let base_dir = rel.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
        let specifiers = scan_imports(&source, &code);
        if specifiers
            .found
            .iter()
            .any(|specifier| !specifier.starts_with('.'))
            && project_root
                .join(base_dir)
                .ancestors()
                .take_while(|dir| *dir != project_root)
                .any(|dir| dir.join("node_modules").is_dir())
        {
            incompleteness.push(
                "traced module has nested node_modules on its import resolution path; the input set is unprovably complete"
                    .to_string(),
            );
        }
        for site in &specifiers.unparseable {
            incompleteness.push(format!(
                "{site} in {rel} is not a plain string literal; its import cannot be enumerated"
            ));
        }
        for specifier in specifiers.found {
            if !specifier.starts_with('.') {
                packages.entry(specifier).or_insert_with(|| rel.clone());
                continue;
            }
            let Some(normalized) = normalize_rel(base_dir, &specifier) else {
                incompleteness.push(format!(
                    "import {specifier:?} in {rel} escapes the project root"
                ));
                continue;
            };
            match project_root.join(&normalized).is_file() {
                true => {
                    inputs.insert(normalized.clone());
                    worklist.push(normalized);
                }
                false => incompleteness.push(format!(
                    "import {specifier:?} in {rel} does not resolve to a project file; the input set is unprovably complete"
                )),
            }
        }
    }
}

const NODE_BUILTINS: &[&str] = &[
    "assert",
    "buffer",
    "child_process",
    "crypto",
    "events",
    "fs",
    "http",
    "https",
    "module",
    "net",
    "os",
    "path",
    "process",
    "querystring",
    "readline",
    "stream",
    "string_decoder",
    "timers",
    "tty",
    "url",
    "util",
    "v8",
    "vm",
    "worker_threads",
    "zlib",
];

const PURE_NODE_BUILTINS: &[&str] = &[
    "path",
    "url",
    "util",
    "assert",
    "events",
    "buffer",
    "string_decoder",
    "querystring",
];

fn package_manifest(
    project_root: &Path,
    repo_root: &Path,
    packages: &BTreeMap<String, String>,
    manifest: &mut Vec<(String, String)>,
    incompleteness: &mut Vec<String>,
) {
    let mut versions: BTreeMap<String, String> = BTreeMap::new();
    for (specifier, importer) in packages {
        let builtin = specifier.strip_prefix("node:").unwrap_or(specifier);
        let root = builtin.split('/').next().unwrap_or(builtin);
        if PURE_NODE_BUILTINS.contains(&root) {
            continue;
        }
        if specifier.starts_with("node:") || NODE_BUILTINS.contains(&root) {
            incompleteness.push(format!(
                "Node built-in {specifier:?} imported by {importer} may read unbound inputs; the input set is unprovably complete"
            ));
            continue;
        }
        let segments = if specifier.starts_with('@') { 2 } else { 1 };
        let name = specifier
            .split('/')
            .take(segments)
            .collect::<Vec<_>>()
            .join("/");
        let valid = name.split('/').count() == segments
            && name.split('/').all(|part| {
                !part.is_empty() && part != "." && part != ".." && !part.contains('\\')
            });
        if !valid {
            incompleteness.push(format!(
                "package {specifier:?} imported by {importer} is not a resolvable package name; the input set is unprovably complete"
            ));
            continue;
        }
        if versions.contains_key(&name) {
            continue;
        }
        let mut dir = Some(project_root);
        let mut found = None;
        let mut local = false;
        while let Some(current) = dir.filter(|d| d.starts_with(repo_root)) {
            if let Some(parsed) = std::fs::read_to_string(current.join("package.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            {
                local = ["dependencies", "devDependencies", "optionalDependencies"]
                    .iter()
                    .filter_map(|section| parsed.get(section)?.get(&name)?.as_str())
                    .any(|spec| {
                        spec.starts_with("file:")
                            || spec.starts_with("link:")
                            || spec.starts_with("workspace:")
                    });
                if local {
                    break;
                }
            }
            let candidate = current
                .join("node_modules")
                .join(&name)
                .join("package.json");
            if candidate.is_file() {
                found = Some(candidate);
                break;
            }
            dir = current.parent();
        }
        if let Some(path) = &found {
            if let (Ok(resolved), Ok(root)) = (path.canonicalize(), repo_root.canonicalize()) {
                if let Ok(relative) = resolved.strip_prefix(root) {
                    local = !relative
                        .components()
                        .any(|part| part.as_os_str() == "node_modules");
                }
            }
        }
        if local {
            incompleteness.push(format!(
                "local package plugin {name} is not traced; the input set is unprovably complete"
            ));
            continue;
        }
        let version = found
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|parsed| parsed.get("version")?.as_str().map(str::to_string));
        match version {
            Some(version) => {
                versions.insert(name, version);
            }
            None => incompleteness.push(format!(
                "package {name} (from {specifier:?}) does not resolve to a versioned package from the project root; the input set is unprovably complete"
            )),
        }
    }
    manifest.extend(
        versions
            .into_iter()
            .map(|(name, version)| (format!("package:{name}"), format!("version:{version}"))),
    );
}

fn local_dependency_manifest(
    project_root: &Path,
    repo_root: &Path,
    package_json: &str,
    manifest: &mut Vec<(String, String)>,
    incompleteness: &mut Vec<String>,
) {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(package_json) else {
        incompleteness.push(
            "package.json does not parse as JSON; local dependencies cannot be enumerated"
                .to_string(),
        );
        return;
    };
    let mut locals: Vec<(String, String)> = Vec::new();
    for section in ["dependencies", "devDependencies", "optionalDependencies"] {
        let Some(deps) = parsed.get(section).and_then(|d| d.as_object()) else {
            continue;
        };
        for (name, spec) in deps {
            let Some(spec) = spec.as_str() else { continue };
            if let Some(rel) = spec
                .strip_prefix("file:")
                .or_else(|| spec.strip_prefix("link:"))
            {
                locals.push((name.clone(), rel.to_string()));
            } else if spec.starts_with("workspace:") {
                incompleteness.push(format!(
                    "dependency {name} uses a workspace: specifier that qaren does not resolve; the input set is unprovably complete"
                ));
            }
        }
    }
    for (name, rel) in locals {
        let dep_dir = project_root.join(&rel);
        let (Ok(resolved), Ok(root)) = (dep_dir.canonicalize(), repo_root.canonicalize()) else {
            incompleteness.push(format!(
                "local dependency {name} ({rel}) cannot be resolved; the input set is unprovably complete"
            ));
            continue;
        };
        if !resolved.starts_with(&root) {
            incompleteness.push(format!(
                "local dependency {name} ({rel}) resolves outside the worktree; its native surface cannot be bound"
            ));
            continue;
        }
        let mut files = Vec::new();
        if let Err(detail) = collect_files(
            &resolved,
            &resolved,
            &[
                "node_modules",
                "build",
                ".gradle",
                ".cxx",
                "Pods",
                "DerivedData",
            ],
            &mut files,
        ) {
            incompleteness.push(format!(
                "native inputs of local dependency {name} could not be enumerated: {detail}"
            ));
        }
        files.sort();
        for file_rel in files {
            let path = resolved.join(&file_rel);
            match hash_entry(
                &path,
                &format!("dep:{name}/{file_rel}"),
                repo_root,
                incompleteness,
            ) {
                Ok(hash) => manifest.push((format!("dep:{name}/{file_rel}"), hash)),
                Err(detail) => incompleteness.push(format!(
                    "native surface of local dependency {name} could not be proven: {detail}"
                )),
            }
        }
    }
}

fn collect_files(
    base: &Path,
    dir: &Path,
    skipped_dirs: &[&str],
    files: &mut Vec<String>,
) -> Result<(), String> {
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("cannot enumerate {}: {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("cannot enumerate {}: {e}", dir.display()))?;
        let path = entry.path();
        let file_type = entry
            .file_type()
            .map_err(|e| format!("cannot stat {}: {e}", path.display()))?;
        let name = entry.file_name();
        if name == ".git"
            || (file_type.is_dir()
                && name
                    .to_str()
                    .is_some_and(|name| skipped_dirs.contains(&name)))
        {
            continue;
        }
        if file_type.is_dir() {
            collect_files(base, &path, skipped_dirs, files)?;
        } else if file_type.is_file() || file_type.is_symlink() {
            let rel = path
                .strip_prefix(base)
                .map_err(|e| format!("cannot bind {}: {e}", path.display()))?;
            let rel = rel
                .to_str()
                .ok_or_else(|| format!("cannot encode dependency path {}", path.display()))?;
            files.push(rel.to_string());
        } else {
            return Err(format!(
                "dependency input {} is not a plain file",
                path.display()
            ));
        }
    }
    Ok(())
}

// A regular file reached through a symlinked ancestor can resolve outside the
// worktree; its content is still hashed, but the escape is flagged so reuse
// is refused rather than bound to foreign state.
fn contained_or_flag(path: &Path, rel: &str, repo_root: &Path, incompleteness: &mut Vec<String>) {
    if path.is_symlink() {
        return;
    }
    let (Ok(resolved), Ok(root)) = (path.canonicalize(), repo_root.canonicalize()) else {
        return;
    };
    if !resolved.starts_with(&root) {
        incompleteness.push(format!(
            "native input {rel} resolves outside the worktree ({}); its content cannot be bound",
            resolved.display()
        ));
    }
}

fn collect_strings(value: &serde_json::Value, visit: &mut impl FnMut(&str)) {
    match value {
        serde_json::Value::String(s) => visit(s),
        serde_json::Value::Array(items) => {
            for item in items {
                collect_strings(item, visit);
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values() {
                collect_strings(item, visit);
            }
        }
        _ => {}
    }
}

// A symlink hashes its link text plus, when the target resolves to a regular
// file inside the authorized worktree, the target content — so an unchanged
// link to changed content still invalidates reuse. A target outside the
// worktree (or an unenumerable directory target) leaves the input set
// unprovably complete instead of coupling the fingerprint to foreign state.
fn hash_entry(
    path: &Path,
    rel: &str,
    repo_root: &Path,
    incompleteness: &mut Vec<String>,
) -> Result<String, String> {
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("cannot stat {}: {e}", path.display()))?;
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(path)
            .map_err(|e| format!("cannot read symlink {}: {e}", path.display()))?;
        let link_hash = format!("symlink:{}", target.display());
        let resolved = path.canonicalize().ok();
        let inside = resolved.as_ref().is_some_and(|r| {
            repo_root
                .canonicalize()
                .map(|root| r.starts_with(root))
                .unwrap_or(false)
        });
        return match resolved {
            None => {
                incompleteness.push(format!(
                    "native input {rel} is a broken or unresolvable symlink; its target cannot be bound"
                ));
                Ok(sha256_hex(link_hash.as_bytes()))
            }
            Some(resolved) if inside && resolved.is_file() => {
                let content = crate::package_manager::read_file(&resolved)
                    .map_err(|e| format!("cannot read symlink target of {rel}: {e}"))?;
                Ok(sha256_hex(
                    format!("{link_hash}\0{}", sha256_hex(&content)).as_bytes(),
                ))
            }
            Some(_) => {
                incompleteness.push(format!(
                    "native input {rel} is a symlink whose target is outside the worktree or not a plain file; its content cannot be bound"
                ));
                Ok(sha256_hex(link_hash.as_bytes()))
            }
        };
    }
    match crate::package_manager::read_file(path) {
        Ok(bytes) => Ok(sha256_hex(&bytes)),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

pub fn compute(
    runner: &mut dyn Runner,
    repo_root: &Path,
    project_root: &Path,
    platform_dir: &str,
) -> Result<NativeFingerprint, Failure> {
    compute_with(
        runner,
        repo_root,
        project_root,
        platform_dir,
        None,
    )
}

// An npm app's manager is an input too: the same files installed another way lay out other native modules. pnpm adds
// no entry, so its fingerprints keep their values.
pub fn compute_with(
    runner: &mut dyn Runner,
    repo_root: &Path,
    project_root: &Path,
    platform_dir: &str,
    recorded: Option<crate::package_manager::Manager>,
) -> Result<NativeFingerprint, Failure> {
    evaluate(runner, repo_root, project_root, platform_dir, recorded, true)
}

// For a dry run, which installs nothing: a Node that the app pins may still be missing.
pub fn compute_planned(
    runner: &mut dyn Runner,
    repo_root: &Path,
    project_root: &Path,
    platform_dir: &str,
    recorded: Option<crate::package_manager::Manager>,
) -> Result<NativeFingerprint, Failure> {
    evaluate(runner, repo_root, project_root, platform_dir, recorded, false)
}

fn evaluate(
    runner: &mut dyn Runner,
    repo_root: &Path,
    project_root: &Path,
    platform_dir: &str,
    recorded: Option<crate::package_manager::Manager>,
    installed: bool,
) -> Result<NativeFingerprint, Failure> {
    let manager = crate::package_manager::Manager::of_record(recorded);
    let started = runner.monotonic_ms();
    let Ok(project_rel_path) = project_root.strip_prefix(repo_root) else {
        return Err(Failure::new(
            "plan",
            FailureCode::CandidatePathInvalid,
            format!(
                "{} is not contained in {}; refusing to fingerprint outside the candidate worktree",
                project_root.display(),
                repo_root.display()
            ),
            "fix candidate.project_root / candidate.worktree in the scenario",
        ));
    };
    let project_rel = project_rel_path.to_string_lossy().into_owned();
    let pathspec = if project_rel.is_empty() {
        ".".to_string()
    } else {
        project_rel.clone()
    };
    let expo_package = package_declaring_expo(project_root);
    let mut incompleteness = Vec::new();
    let mut module_dirs = BTreeSet::new();
    for dir in expo_package
        .iter()
        .flat_map(|package| module_folders(project_root, package, platform_dir))
    {
        match in_worktree(repo_root, &project_rel, dir) {
            Some(dir) if dir.split('/').any(|part| part == "node_modules") => {
                match workspace_packages(repo_root, &dir, platform_dir, &mut incompleteness) {
                    Ok(own) => module_dirs.extend(own),
                    Err(error) => incompleteness.push(format!(
                        "local Expo modules folder {dir} could not be enumerated: {error}"
                    )),
                }
            }
            Some(dir) => {
                module_dirs.insert(dir);
            }
            None => incompleteness.push(format!(
                "local Expo modules folder {dir} is outside the worktree; its native files cannot be bound"
            )),
        }
    }
    let mut local_modules: Vec<_> = module_dirs
        .iter()
        .map(|dir| LocalModules::new(repo_root, &project_rel, platform_dir, dir))
        .collect();
    let root = repo_root.to_string_lossy();
    let mut list_args = vec![
        "-C",
        &root,
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        &pathspec,
    ];
    for dir in &module_dirs {
        if below(&project_rel, dir).is_none() {
            list_args.push(if dir.is_empty() { "." } else { dir });
        }
    }
    let listed = runner.run(&CmdSpec::new("git-ls-files", "git", &list_args, 60));
    if !listed.ok() {
        return Err(Failure::new(
            "plan",
            FailureCode::CandidateGitUnavailable,
            format!(
                "git ls-files for the native fingerprint failed: {}",
                listed.summary()
            ),
            "ensure git can inspect the candidate worktree, then re-run prepare",
        ));
    }
    let prefix = if project_rel.is_empty() {
        String::new()
    } else {
        format!("{project_rel}/")
    };
    let from_app = |entry: &str| match entry.strip_prefix(&prefix) {
        Some(rel) => rel.to_string(),
        None => format!("{}{entry}", "../".repeat(prefix.matches('/').count())),
    };
    let mut entries: Vec<&str> = listed
        .stdout
        .split('\0')
        .filter(|entry| !entry.is_empty())
        // The build itself writes these, and this fingerprint must read the same before and after it.
        .filter(|entry| !is_gradle_output_path(repo_root, Path::new(entry)))
        .collect();
    // Git lists neither a folder that is empty, is ignored or lies behind a link or in another repository, nor
    // anything in it.
    let unlisted_modules: Vec<&str> = module_dirs
        .iter()
        .map(String::as_str)
        .filter(|dir| {
            !entries
                .iter()
                .any(|entry| entry == dir || below(dir, entry).is_some())
        })
        .collect();
    entries.extend(&unlisted_modules);
    let mut inputs: BTreeSet<String> = BTreeSet::new();
    let mut dynamic_config = None;
    for entry in entries {
        let in_app = entry.strip_prefix(&prefix);
        if let Some(rel) = in_app.filter(|rel| {
            is_native_input_for(rel, platform_dir, manager) && !unlisted_modules.contains(&entry)
        }) {
            if is_dynamic_config(rel) {
                dynamic_config = Some(rel.to_string());
            }
            inputs.insert(rel.to_string());
            continue;
        }
        for modules in &mut local_modules {
            match modules.native_inputs(repo_root, entry, in_app.is_some()) {
                Ok(files) => inputs.extend(files.iter().map(|file| from_app(file))),
                Err(detail) => incompleteness.push(format!(
                    "native inputs of local Expo module {entry} could not be enumerated: {detail}"
                )),
            }
        }
    }
    let list_ms = runner.monotonic_ms().saturating_sub(started);
    let mut dep_manifest: Vec<(String, String)> = Vec::new();
    let mut packages: BTreeMap<String, String> = BTreeMap::new();
    let mut evaluated: Option<String> = None;
    let mut evaluated_ci: Option<String> = None;
    let mut evaluated_watched: BTreeSet<String> = BTreeSet::new();
    let mut expo_fingerprint_ms = None;
    let mut expo_unavailable = None;
    if platform_dir == "ios" && (dynamic_config.is_some() || expo_package.is_some()) {
        let started = runner.monotonic_ms();
        let expo = expo_fingerprint(runner, project_root, platform_dir, manager, installed)?;
        expo_fingerprint_ms = Some(runner.monotonic_ms().saturating_sub(started));
        match expo {
            Ok(expo) => {
                evaluated = Some(expo.hash);
                evaluated_watched.extend(expo.watched);
            }
            Err(reason) => expo_unavailable = Some(reason),
        }
    } else if platform_dir == "android" && dynamic_config.is_some() {
        let started = runner.monotonic_ms();
        let expo = android_expo_fingerprint(runner, project_root, manager, installed)?;
        expo_fingerprint_ms = Some(runner.monotonic_ms().saturating_sub(started));
        match expo {
            Ok((expo, ci)) => {
                evaluated = Some(expo.hash);
                evaluated_ci = Some(ci.hash);
                evaluated_watched.extend(expo.watched.into_iter().chain(ci.watched));
            }
            Err(reason) => expo_unavailable = Some(reason),
        }
    }
    if let Some(config) = &dynamic_config {
        if evaluated.is_none() {
            incompleteness.push(format!(
                "{config} is a dynamic config whose imports and ambient inputs (environment and process reads) cannot be fingerprinted"
            ));
        }
        if let Some(reason) = &expo_unavailable {
            incompleteness.push(format!("Expo fingerprint unavailable: {reason}"));
        }
    }
    // Failed dynamic-config evaluation already forbids reuse; static Expo fallback still binds Xcode.
    let toolchain_started = runner.monotonic_ms();
    let ios_compiler = (platform_dir == "ios"
        && (dynamic_config.is_none() || expo_unavailable.is_none()))
    .then(|| crate::ios_toolchain::CompilerIdentity::collect(runner));
    let toolchain = ios_compiler.as_ref().map(|compiler| {
        compiler
            .xcode_hash
            .as_ref()
            .map(|hash| format!("xcode:{hash}"))
            .ok_or_else(|| "xcodebuild -version failed".to_string())
    });
    if let Some(Err(reason)) = &toolchain {
        incompleteness.push(format!(
            "toolchain identity unavailable ({reason}); reuse across an unknown Xcode is unprovable"
        ));
    }
    let toolchain_ms = runner.monotonic_ms().saturating_sub(toolchain_started);
    let hash_started = runner.monotonic_ms();
    let mut static_watched = BTreeSet::new();
    if inputs.contains("app.json") {
        match std::fs::read_to_string(project_root.join("app.json")) {
            Ok(app_json) => {
                if dynamic_config.is_none() {
                    let config = serde_json::from_str::<serde_json::Value>(&app_json);
                    let config = config.unwrap_or_default();
                    static_watched.extend(watched_folders(config.get("expo").unwrap_or(&config)));
                }
                let referenced = referenced_paths(&app_json, project_root);
                incompleteness.extend(referenced.incompleteness);
                packages.extend(referenced.packages);
                let executable_seeds = referenced
                    .modules
                    .into_iter()
                    .chain(
                        referenced
                            .files
                            .iter()
                            .filter(|rel| is_executable_module(rel))
                            .cloned(),
                    )
                    .collect();
                inputs.extend(referenced.files);
                trace_local_imports(
                    project_root,
                    executable_seeds,
                    &mut inputs,
                    &mut packages,
                    &mut incompleteness,
                );
            }
            Err(e) => {
                incompleteness.push(format!(
                    "app.json is listed but could not be read ({e}); referenced native assets cannot be enumerated"
                ));
            }
        }
    }
    let config_seeds = inputs
        .iter()
        .filter(|rel| {
            matches!(
                rel.as_str(),
                "react-native.config.js" | "react-native.config.ts"
            )
        })
        .cloned()
        .collect();
    trace_local_imports(
        project_root,
        config_seeds,
        &mut inputs,
        &mut packages,
        &mut incompleteness,
    );
    package_manifest(
        project_root,
        repo_root,
        &packages,
        &mut dep_manifest,
        &mut incompleteness,
    );
    if inputs.contains("package.json") {
        match std::fs::read_to_string(project_root.join("package.json")) {
            Ok(package_json) => local_dependency_manifest(
                project_root,
                repo_root,
                &package_json,
                &mut dep_manifest,
                &mut incompleteness,
            ),
            Err(e) => incompleteness.push(format!(
                "package.json is listed but could not be read ({e}); local dependencies cannot be enumerated"
            )),
        }
    }
    for file in ["android/gradle.properties", "ios/Podfile.properties.json"] {
        if file.starts_with(platform_dir) && inputs.contains(file) {
            static_watched.extend(prebuilt_watched_folders(project_root, file));
        }
    }
    let mut files_in = |folders: &BTreeSet<String>| -> BTreeSet<String> {
        watched_inputs(
            repo_root,
            project_root,
            &project_rel,
            platform_dir,
            folders,
            &mut incompleteness,
        )
        .iter()
        .map(|file| from_app(file))
        .collect()
    };
    inputs.extend(files_in(&static_watched));
    // A build planned without Expo's answer is compared by the native-input part when it ends, and by then Expo may
    // answer, so files known only from that answer stay out of that part.
    let evaluated_inputs = if dynamic_config.is_some() {
        files_in(&evaluated_watched)
    } else {
        BTreeSet::new()
    };
    let native_dir_in_candidate = inputs
        .iter()
        .any(|rel| rel.starts_with(&format!("{platform_dir}/")));
    let mut hash_inputs = |inputs: &BTreeSet<String>| {
        inputs
            .iter()
            .map(|rel| {
                let hash = hash_input(project_root, rel, repo_root, &mut incompleteness)?;
                Ok((rel.clone(), hash))
            })
            .collect::<Result<Vec<_>, Failure>>()
    };
    let mut entries = hash_inputs(&inputs)?;
    let evaluated_entries = hash_inputs(&evaluated_inputs)?;
    entries.extend(dep_manifest);
    if recorded.is_some() {
        // The selected lockfile's bytes count even when Git ignores the file, since the install reads it either
        // way. No listed file can be named with a leading NUL, so these entries never collide with an input.
        let lock = crate::package_manager::lockfile_sha256(project_root, manager)
            .map_err(|detail| {
                Failure::new(
                    "plan",
                    FailureCode::NativeInputUnreadable,
                    format!("native input {} could not be proven: {detail}", manager.lockfile()),
                    "make the file readable (or remove it from the candidate), then re-run prepare",
                )
            })?
            .unwrap_or_else(|| "absent".to_string());
        entries.push(("\0lockfile".to_string(), lock));
        entries.push((
            "\0package-manager".to_string(),
            manager.name().to_string(),
        ));
    }
    let file_count = entries.len() + evaluated_entries.len();
    let rnfp = format!("{FINGERPRINT_VERSION}:{}", manifest_hash(entries));
    let mut parts = BTreeMap::from([("rnfp".to_string(), rnfp.clone())]);
    let mut value = match toolchain {
        Some(toolchain) => {
            let toolchain = toolchain.unwrap_or_else(|_| "unavailable".to_string());
            let bytes = match &evaluated {
                Some(expo) => serde_json::to_vec(&("qaren-expo-native/2", &rnfp, expo, &toolchain)),
                None => serde_json::to_vec(&("qaren-native/2", &rnfp, &toolchain)),
            }
            .expect("fingerprint parts serialize to JSON");
            if let Some(expo) = evaluated {
                parts.insert("expo".to_string(), expo);
            }
            parts.insert("toolchain".to_string(), toolchain);
            format!("{FINGERPRINT_VERSION}:{}", sha256_hex(&bytes))
        }
        None => match (evaluated, evaluated_ci) {
            (Some(expo), Some(ci)) => {
                let bytes = serde_json::to_vec(&("qaren-expo-native-android/1", &rnfp, &expo, &ci))
                    .expect("fingerprint parts serialize to JSON");
                parts.insert("expo".to_string(), expo);
                parts.insert("expo-ci".to_string(), ci);
                format!("{FINGERPRINT_VERSION}:{}", sha256_hex(&bytes))
            }
            _ => rnfp,
        },
    };
    if !evaluated_entries.is_empty() {
        let watched = format!("expo-watched:{}", manifest_hash(evaluated_entries));
        let bytes = serde_json::to_vec(&("qaren-expo-watched/1", &value, &watched))
            .expect("fingerprint parts serialize to JSON");
        value = format!("{FINGERPRINT_VERSION}:{}", sha256_hex(&bytes));
        parts.insert("expo-watched".to_string(), watched);
    }
    let finished = runner.monotonic_ms();
    Ok(NativeFingerprint {
        value,
        file_count,
        native_dir_in_candidate,
        complete: incompleteness.is_empty(),
        incompleteness,
        parts,
        timings: FingerprintTimings {
            total_ms: finished.saturating_sub(started),
            list_ms,
            expo_ms: expo_fingerprint_ms,
            toolchain_ms,
            hash_ms: finished.saturating_sub(hash_started),
        },
        expo_unavailable,
        ios_compiler,
    })
}

fn hash_input(
    project_root: &Path,
    rel: &str,
    repo_root: &Path,
    incompleteness: &mut Vec<String>,
) -> Result<String, Failure> {
    // A listed-but-deleted file still shapes the fingerprint: its absence
    // must differ from a manifest that never contained it. Any other read
    // error leaves the input unproven and must refuse, not guess.
    let path = project_root.join(rel);
    if !path.is_symlink() && !path.exists() {
        return Ok("absent".to_string());
    }
    contained_or_flag(&path, rel, repo_root, incompleteness);
    hash_entry(&path, rel, repo_root, incompleteness).map_err(|detail| {
        Failure::new(
            "plan",
            FailureCode::NativeInputUnreadable,
            format!("native input {rel} could not be proven: {detail}"),
            "make the file readable (or remove it from the candidate), then re-run prepare",
        )
    })
}

fn manifest_hash(mut entries: Vec<(String, String)>) -> String {
    entries.sort();
    let mut manifest = String::new();
    for (key, hash) in &entries {
        manifest.push_str(key);
        manifest.push('\0');
        manifest.push_str(hash);
        manifest.push('\n');
    }
    sha256_hex(manifest.as_bytes())
}

const EXPO_FINGERPRINT_SECONDS: u64 = 120;

// Resolved through the app's own `expo` install so pnpm's isolated layout works without a download.
const RESOLVE_EXPO_FINGERPRINT: &str = "process.stdout.write(require.resolve('@expo/fingerprint/bin/cli.js',{paths:[require('path').dirname(require.resolve('expo/package.json',{paths:[process.argv[1]]}))]}))";

// Same launcher and environment transforms as the expo-run-ios build, so the config evaluates as the build sees it.
pub fn expo_fingerprint_spec(label: &str, project_root: &Path, args: &[&str]) -> CmdSpec {
    let mut full = vec!["exec", "node"];
    full.extend_from_slice(args);
    CmdSpec::new(label, "pnpm", &full, EXPO_FINGERPRINT_SECONDS)
        .without_pnpm_install()
        .cwd(project_root)
        .env_remove("CI")
        .env("EXPO_NO_TELEMETRY", "1")
}

struct ExpoFingerprint {
    hash: String,
    // Folders named by the evaluated config. One reaches a message only within the path of a file it holds in the
    // worktree, so one outside the worktree, or one that holds the app, goes unnamed.
    watched: Vec<String>,
}

// Inside, why the app's config could not be evaluated: the native files then stand alone, and it may be asked again.
// Outside, a start that QaReN stopped or did not make: that ends the run, whatever else could still be read.
type Evaluated<T> = Result<Result<T, String>, Failure>;

fn app_node_spec(
    spec: CmdSpec,
    manager: crate::package_manager::Manager,
    project_root: &Path,
    installed: bool,
) -> Result<CmdSpec, Failure> {
    if installed {
        crate::package_manager::app_cli_spec(spec, manager, project_root)
    } else {
        Ok(crate::package_manager::planned_app_cli_spec(spec, manager, project_root))
    }
}

// Evaluated config stays in private capture; failure reasons contain no config or error output.
fn expo_fingerprint(
    runner: &mut dyn Runner,
    project_root: &Path,
    platform: &str,
    manager: crate::package_manager::Manager,
    installed: bool,
) -> Evaluated<ExpoFingerprint> {
    match resolve_expo_fingerprint(runner, project_root, manager, installed)? {
        Ok(cli) => generate_expo_fingerprint(runner, project_root, platform, &cli, false, manager, installed),
        Err(reason) => Ok(Err(reason)),
    }
}

fn android_expo_fingerprint(
    runner: &mut dyn Runner,
    project_root: &Path,
    manager: crate::package_manager::Manager,
    installed: bool,
) -> Evaluated<(ExpoFingerprint, ExpoFingerprint)> {
    let cli = match resolve_expo_fingerprint(runner, project_root, manager, installed)? {
        Ok(cli) => cli,
        Err(reason) => return Ok(Err(reason)),
    };
    // Prebuild removes CI; Gradle and expo run:android set CI=1. Both views
    // must be available before either may authorize native reuse.
    let expo = generate_expo_fingerprint(runner, project_root, "android", &cli, false, manager, installed)?;
    let ci = generate_expo_fingerprint(runner, project_root, "android", &cli, true, manager, installed)?;
    Ok(match (expo, ci) {
        (Ok(expo), Ok(ci)) => Ok((expo, ci)),
        (Err(expo), Err(ci)) => Err(format!("expo: {expo}; expo-ci: {ci}")),
        (Err(reason), _) => Err(format!("expo: {reason}")),
        (_, Err(reason)) => Err(format!("expo-ci: {reason}")),
    })
}

fn resolve_expo_fingerprint(
    runner: &mut dyn Runner,
    project_root: &Path,
    manager: crate::package_manager::Manager,
    installed: bool,
) -> Evaluated<String> {
    let root = project_root.to_string_lossy();
    let spec = expo_fingerprint_spec(
        "expo-fingerprint-resolve",
        project_root,
        &["-e", RESOLVE_EXPO_FINGERPRINT, &root],
    );
    let resolved = runner.run_private(&app_node_spec(spec, manager, project_root, installed)?, &[]);
    if let Some(stop) = resolved.start_stop() {
        return Err(stop.failure("plan"));
    }
    let cli = last_line(resolved.stdout());
    if !exited_zero(&resolved) || !cli.starts_with('/') || !cli.ends_with("/bin/cli.js") {
        return Ok(Err(format!(
            "@expo/fingerprint does not resolve through the app's expo install ({})",
            outcome(&resolved)
        )));
    }
    Ok(Ok(cli.to_string()))
}

fn generate_expo_fingerprint(
    runner: &mut dyn Runner,
    project_root: &Path,
    platform: &str,
    cli: &str,
    ci: bool,
    manager: crate::package_manager::Manager,
    installed: bool,
) -> Evaluated<ExpoFingerprint> {
    let mut spec = expo_fingerprint_spec(
        if ci {
            "expo-fingerprint-ci"
        } else {
            "expo-fingerprint"
        },
        project_root,
        &[cli, "fingerprint:generate", "--platform", platform],
    );
    if ci {
        spec.unset.retain(|key| key != "CI");
        spec = spec.env("CI", "1");
    }
    let generated = runner.run_private(&app_node_spec(spec, manager, project_root, installed)?, &[]);
    if let Some(stop) = generated.start_stop() {
        return Err(stop.failure("plan"));
    }
    if !exited_zero(&generated) {
        return Ok(Err(format!(
            "@expo/fingerprint fingerprint:generate did not complete ({})",
            outcome(&generated)
        )));
    }
    Ok(evaluated_hash(last_line(generated.stdout())))
}

fn evaluated_hash(printed: &str) -> Result<ExpoFingerprint, String> {
    let result = serde_json::from_str::<serde_json::Value>(printed)
        .map_err(|_| "@expo/fingerprint output carried no hex hash".to_string())?;
    let hash = result
        .get("hash")
        .and_then(serde_json::Value::as_str)
        .filter(|hash| !hash.is_empty() && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| "@expo/fingerprint output carried no hex hash".to_string())?;
    let config = result
        .get("sources")
        .and_then(serde_json::Value::as_array)
        .and_then(|sources| {
            sources
                .iter()
                .filter(|source| source["type"] == "contents" && source["id"] == "expoConfig")
                .find_map(|source| source["contents"].as_str())
        })
        .and_then(|config| serde_json::from_str::<serde_json::Value>(config).ok())
        .ok_or_else(|| "@expo/fingerprint output carried no evaluated Expo config".to_string())?;
    Ok(ExpoFingerprint {
        hash: format!("expo:{hash}"),
        watched: watched_folders(&config),
    })
}

// pnpm can print its dependency check to stdout before the child's own output.
fn last_line(stdout: &str) -> &str {
    stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
}

fn exited_zero(output: &crate::exec::PrivateOutput) -> bool {
    !output.timed_out() && output.exit_code() == Some(0)
}

fn outcome(output: &crate::exec::PrivateOutput) -> String {
    match (output.timed_out(), output.exit_code()) {
        (true, _) => format!("timed out after {EXPO_FINGERPRINT_SECONDS} s"),
        (false, Some(0)) => "exit 0 with unexpected output".to_string(),
        (false, Some(code)) => format!("exit {code}"),
        (false, None) => "terminated by a signal".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_level_files_are_native_inputs() {
        for rel in [
            "package.json",
            "pnpm-lock.yaml",
            "app.json",
            "app.config.ts",
            "plugins/withThing.ts",
            "assets/icon.png",
        ] {
            assert!(
                is_native_input(rel, "ios"),
                "{rel} should be a native input"
            );
        }
    }

    #[test]
    fn js_sources_are_not_native_inputs() {
        for rel in [
            "App.tsx",
            "src/screens/Home.tsx",
            "babel.config.js",
            "index.js",
        ] {
            assert!(
                !is_native_input(rel, "ios"),
                "{rel} must not be a native input"
            );
        }
    }

    #[test]
    fn platform_dir_included_but_outputs_excluded() {
        assert!(is_native_input("ios/Podfile", "ios"));
        assert!(is_native_input("ios/testapp/Info.plist", "ios"));
        assert!(!is_native_input("ios/build/Build/x.o", "ios"));
        assert!(!is_native_input("ios/Pods/Pods.xcodeproj/x", "ios"));
        assert!(is_native_input(
            "android/app/src/main/AndroidManifest.xml",
            "android"
        ));
        assert!(!is_native_input(
            "android/app/build/outputs/apk/app.apk",
            "android"
        ));
        assert!(!is_native_input("android/.gradle/caches/x", "android"));
        assert!(!is_native_input("android/local.properties", "android"));
    }

    #[test]
    fn other_platform_dir_is_not_an_input() {
        assert!(!is_native_input("android/build.gradle", "ios"));
        assert!(!is_native_input("ios/Podfile", "android"));
    }

    #[test]
    fn referenced_paths_resolve_only_plain_existing_files() {
        let dir = std::env::temp_dir().join(format!("qaren-fp-ref-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("assets2")).unwrap();
        std::fs::write(dir.join("assets2").join("icon.png"), b"png").unwrap();
        let app_json = r#"{"expo":{"icon":"./assets2/icon.png","name":"x","other":"/etc/passwd","up":"../secret.png","missing":"./assets2/nope.png"}}"#;
        let refs = referenced_paths(app_json, &dir);
        assert_eq!(
            refs.files.into_iter().collect::<Vec<_>>(),
            vec!["assets2/icon.png".to_string()]
        );
        // `../secret.png` and the unresolvable `./assets2/nope.png` both leave
        // the set unprovably complete; the bare-absolute string is ignored.
        assert_eq!(refs.incompleteness.len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn unparseable_app_json_is_incomplete() {
        let refs = referenced_paths("not json", Path::new("/nonexistent"));
        assert!(refs.files.is_empty());
        assert_eq!(refs.incompleteness.len(), 1);
    }

    #[test]
    fn import_specifiers_finds_static_and_dynamic_forms() {
        let source = r#"
            import { withX } from './helper';
            const y = require("../lib/y");
            const z = await import('./z.json');
            import pkg from 'expo-build-properties';
        "#;
        let specs = masked(source).0;
        assert!(specs.unparseable.is_empty(), "{specs:?}");
        let specs = specs.found;
        assert!(specs.contains(&"./helper".to_string()));
        assert!(specs.contains(&"../lib/y".to_string()));
        assert!(specs.contains(&"./z.json".to_string()));
        assert!(specs.contains(&"expo-build-properties".to_string()));
    }

    fn specs(found: &[&str], unparseable: &[&str]) -> Specifiers {
        Specifiers {
            found: found.iter().map(|s| s.to_string()).collect(),
            unparseable: unparseable.iter().map(|s| s.to_string()).collect(),
        }
    }

    // The scan before the mask: every byte is code.
    fn unmasked(source: &str) -> (Specifiers, bool) {
        let code = vec![true; source.len()];
        (scan_imports(source, &code), uses_process(source, &code))
    }

    fn masked(source: &str) -> (Specifiers, bool) {
        let code = code_mask(source);
        (scan_imports(source, &code), uses_process(source, &code))
    }

    const RED_BOX_PLUGIN: &str =
        include_str!("../tests/fixtures/test-app-90a8b0fd/withIosNativeRedBox.ts.txt");

    #[test]
    fn s1_objective_c_imports_in_a_template_are_not_import_sites() {
        assert_eq!(
            masked(RED_BOX_PLUGIN),
            (specs(&["expo/config-plugins"], &[]), false)
        );
    }

    const PROSE: &[&str] = &[
        "const a = 'require import process';",
        "const a = \"require import process\";",
        "// require import process\nmodule.exports = 1;",
        "/* require import process */ module.exports = 1;",
        "const a = `require import process`;",
        "// import x from 'pkg'\nmodule.exports = 1;",
    ];

    #[test]
    fn s2_words_in_strings_comments_and_template_text_are_not_sites() {
        for source in PROSE {
            assert_eq!(masked(source), (specs(&[], &[]), false), "{source:?}");
        }
    }

    const PLACEHOLDERS: &[(&str, &[&str], &[&str])] = &[
        ("`a ${require('./x')} b`", &["./x"], &[]),
        ("`${require(name)}`", &[], &["require(…) at line 1"]),
        (
            "`${ `in ${'}'} t` + '}' /* } */ } after ${require('./y')}`\nrequire('./z');",
            &["./y", "./z"],
            &[],
        ),
        ("`${ {a: 1}.a // }\n } ${require('./y')}`", &["./y"], &[]),
    ];

    #[test]
    fn s3_template_placeholders_are_code() {
        for (source, found, unparseable) in PLACEHOLDERS {
            assert_eq!(masked(source).0, specs(found, unparseable), "{source:?}");
        }
    }

    const COMPUTED: &[&str] = &[
        "globalThis['process'].env.X;",
        "module[\"require\"]('./y');",
        "x['import'];",
        "globalThis[`process`].env.X;",
        "globalThis['process '.trim()].env.X;",
        "globalThis[`${''}process`].env.X;",
        "Reflect.get(globalThis, 'process').env.X;",
        "Reflect.get(globalThis, `process`).env.X;",
    ];

    #[test]
    fn s4_computed_access_stays_flagged_as_today() {
        for source in COMPUTED {
            let today = unmasked(source);
            assert!(today.1 || !today.0.unparseable.is_empty(), "{source:?}");
            assert_eq!(masked(source), today, "{source:?}");
        }
    }

    #[test]
    fn bracket_contained_prose_keeps_import_and_process_findings() {
        let source = "const notes = ['require import process']; module.exports = c => c;";
        let result = masked(source);
        assert_eq!(result, unmasked(source));
        assert!(!result.0.unparseable.is_empty());
        assert!(result.1);
    }

    const PROCESS: &[(&str, bool)] = &[
        ("// process\nmodule.exports = 1;", false),
        ("const a = 'reads process here';", false),
        ("const a = `reads process here`;", false),
        ("module.exports = process.env.X;", true),
        ("module.exports = `${process.env.X}`;", true),
    ];

    #[test]
    fn s5_process_counts_only_in_code() {
        for (source, uses) in PROCESS {
            assert_eq!(masked(source).1, *uses, "{source:?}");
        }
    }

    // Each source holds a construct the walk cannot place for certain, then a
    // real `require('./x')` that a wrong guess would hide.
    const DOUBT: &[&str] = &[
        "const r = /'/; require('./x');",
        "const v = <div>don't {require('./x')}</div>;",
        "const a = 'x\ny'; require('./x');",
        "`abc require('./x')",
        "/* abc require('./x')",
        "\"abc require('./x')",
        "0 + /'/; require('./x'); 0 + /'/;",
        "0 - /'/; require('./x'); 0 + /'/;",
        "0 * /'/; require('./x'); 0 + /'/;",
        "0 % /'/; require('./x'); 0 + /'/;",
        "0 < /'/; require('./x'); 0 + /'/;",
        "0 > /'/; require('./x'); 0 + /'/;",
        "0 ^ /'/; require('./x'); 0 + /'/;",
        "~ /'/; require('./x'); 0 + /'/;",
        "typeof /'/; require('./x'); 0 + /'/;",
        "void /'/; require('./x'); 0 + /'/;",
        "delete /'/; require('./x'); 0 + /'/;",
        "switch(0){case /'/:break;} require('./x'); 0 + /'/;",
        "function f(){throw /'/;} require('./x'); 0 + /'/;",
        "function* f(){yield /'/;} require('./x'); 0 + /'/;",
        "async function f(){await /'/;} require('./x'); 0 + /'/;",
        "0 in /'/; require('./x'); 0 + /'/;",
        "for(const x of /'/.source){} require('./x'); 0 + /'/;",
        "function f(){0 instanceof /'/;} require('./x'); 0 + /'/;",
        "if(false){}else /'/; require('./x'); 0 + /'/;",
        "do /'/;while(false); require('./x'); 0 + /'/;",
        "export default /'/; require('./x'); 0 + /'/;",
        "if(false) /'/; require('./x'); 0 + /'/;",
        "while(false) /'/; require('./x'); 0 + /'/;",
        "for(;false;) /'/; require('./x'); 0 + /'/;",
        "const v=()=> <div>'{require('./x')}'</div>;",
        "const v=<_X>'{require('./x')}'</_X>;",
        "const v=<$x>'{require('./x')}'</$x>;",
        "const v=< div>'{require('./x')}'</ div>;",
        "const a=<{}> /'/; require('./x'); 0 + /'/;",
        "#!node `\nrequire('./x');\n// `",
        "<!-- `\nrequire('./x');\n// `",
        "x\n--> `\nrequire('./x');\n// `",
        "//x\u{2028}require('./x')",
        "//x\u{2029}require('./x')",
        "// x\rrequire('./x')",
        "const a = 'x\ry'; require('./x');",
        "const a = 'x\r\ny'; require('./x');",
        "\u{a0}/'/; require('./x'); 0 + /'/;",
        "\u{feff}/'/; require('./x'); 0 + /'/;",
    ];

    #[test]
    fn s6_doubt_keeps_todays_result_exactly() {
        for source in DOUBT {
            assert_eq!(not_code_walk(source), None, "{source:?}");
            assert_eq!(masked(source), unmasked(source), "{source:?}");
            assert_eq!(masked(source).0, specs(&["./x"], &[]), "{source:?}");
        }
    }

    #[test]
    fn s7_code_site_line_numbers_are_unchanged() {
        let source = "// require\n/* import\n process */\nconst s = 'require';\nconst t = `import`;\nrequire(name);\n";
        assert_eq!(
            masked(source).0,
            specs(
                &[],
                &[
                    "require at line 4",
                    "require(…) at line 6",
                    "import at line 5"
                ]
            )
        );
        assert_eq!(unmasked(source).0.unparseable[2], "require(…) at line 6");
    }

    const ESCAPES: &[(&str, &[&str])] = &[
        (r"const a = 'it\'s require'; require('./x');", &["./x"]),
        (
            r"const a = `a \` import \${import} b`; require('./y');",
            &["./y"],
        ),
        ("const a = 'x \\\nimport y'; require('./z');", &["./z"]),
        ("const a = 'x \\\r\nimport y'; require('./z');", &["./z"]),
        (r"const a = 'x\\'; require('./w');", &["./w"]),
    ];

    #[test]
    fn s9_strings_and_templates_end_where_javascript_ends_them() {
        for (source, found) in ESCAPES {
            assert_eq!(masked(source), (specs(found, &[]), false), "{source:?}");
        }
    }

    // Every tracked JS/TS file, the pinned Test App plugins and the rows above.
    // The masked scan may report nothing the unmasked scan did not, and every
    // byte the walk calls not-code must be a comment, string content or
    // template text per the TypeScript parser.
    #[test]
    fn s8_mask_only_drops_findings_typescript_reads_as_not_code() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let repo = manifest.join("../..");
        let listed = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["ls-files", "-z", "--"])
            .args([
                "*.js", "*.mjs", "*.cjs", "*.jsx", "*.ts", "*.mts", "*.cts", "*.tsx",
            ])
            .output()
            .unwrap();
        assert!(listed.status.success());
        let mut corpus: Vec<(String, String)> = String::from_utf8(listed.stdout)
            .unwrap()
            .split('\0')
            .filter(|rel| !rel.is_empty())
            // A file that is not UTF-8 is never scanned: reading it already refuses.
            .filter_map(|rel| {
                Some((
                    rel.to_string(),
                    std::fs::read_to_string(repo.join(rel)).ok()?,
                ))
            })
            .collect();
        let repo_files = corpus.len();
        assert!(repo_files > 500, "{repo_files} repository files");
        let fixtures = manifest.join("tests/fixtures/test-app-90a8b0fd");
        for entry in std::fs::read_dir(&fixtures).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_str().unwrap();
            let name = format!("test-app/{}", name.strip_suffix(".txt").unwrap());
            corpus.push((name, std::fs::read_to_string(&path).unwrap()));
        }
        let rows = PROSE
            .iter()
            .chain(COMPUTED)
            .chain(DOUBT)
            .copied()
            .chain(PLACEHOLDERS.iter().map(|row| row.0))
            .chain(PROCESS.iter().map(|row| row.0))
            .chain(ESCAPES.iter().map(|row| row.0))
            .chain([RED_BOX_PLUGIN]);
        corpus.extend(
            rows.enumerate()
                .map(|(i, s)| (format!("row-{i}.ts"), s.to_string())),
        );

        let dir = std::env::temp_dir().join(format!("qaren-fp-oracle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut list = String::new();
        for (i, (name, text)) in corpus.iter().enumerate() {
            let ext = name.rsplit_once('.').unwrap().1;
            let path = dir.join(format!("{i}.{ext}"));
            std::fs::write(&path, text).unwrap();
            list.push_str(&format!("{}\n", path.display()));
        }
        std::fs::write(dir.join("list"), list).unwrap();
        let oracle = std::process::Command::new("node")
            .arg(manifest.join("tests/fixtures/not-code-oracle.mts"))
            .arg(dir.join("list"))
            .output()
            .expect("node runs the TypeScript oracle");
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(
            oracle.status.success(),
            "{}",
            String::from_utf8_lossy(&oracle.stderr)
        );
        let verdicts: Vec<serde_json::Value> = serde_json::from_slice(&oracle.stdout).unwrap();
        assert_eq!(verdicts.len(), corpus.len());

        let (mut fallback, mut dropped, mut violations) = (0, 0, Vec::new());
        for (i, ((name, text), verdict)) in corpus.iter().zip(&verdicts).enumerate() {
            let Some(code) = not_code_walk(text) else {
                fallback += usize::from(i < repo_files);
                continue;
            };
            let mut allowed = vec![false; text.len()];
            for range in verdict["ranges"].as_array().unwrap() {
                let (start, end) = (range[0].as_u64().unwrap(), range[1].as_u64().unwrap());
                allowed[start as usize..end as usize].fill(true);
            }
            if let Some(at) = (0..text.len()).find(|&at| !code[at] && !allowed[at]) {
                let line = text[..at].matches('\n').count() + 1;
                violations.push(format!(
                    "{name}: byte {at} (line {line}) masked, but TypeScript reads it as code (parsed: {})",
                    verdict["parsed"]
                ));
            }
            let (old, old_process) = unmasked(text);
            let (new, new_process) = (scan_imports(text, &code), uses_process(text, &code));
            let mut gone = old.found.clone();
            for found in &new.found {
                match gone.iter().position(|o| o == found) {
                    Some(at) => drop(gone.remove(at)),
                    None => violations.push(format!("{name}: new finding {found:?}")),
                }
            }
            let mut gone_sites = old.unparseable.clone();
            for site in &new.unparseable {
                match gone_sites.iter().position(|o| o == site) {
                    Some(at) => drop(gone_sites.remove(at)),
                    None => violations.push(format!("{name}: new site {site:?}")),
                }
            }
            if new_process && !old_process {
                violations.push(format!("{name}: new process use"));
            }
            let gone_process = (old_process && !new_process).then_some("process use".to_string());
            for finding in gone.into_iter().chain(gone_sites).chain(gone_process) {
                println!("dropped in {name}: {finding}");
                dropped += 1;
            }
        }
        println!("{fallback} of {repo_files} repository files fall back to whole-file-is-code");
        assert!(violations.is_empty(), "{violations:#?}");
        assert!(dropped > 0, "the corpus must exercise the mask");
    }

    #[test]
    fn trace_local_imports_walks_relative_closure_and_flags_unresolved() {
        let dir = std::env::temp_dir().join(format!("qaren-fp-trace-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("plugins")).unwrap();
        std::fs::create_dir_all(dir.join("lib")).unwrap();
        std::fs::write(
            dir.join("plugins").join("withThing.ts"),
            "import { helper } from '../lib/helper.ts';\nimport missing from './gone';\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("lib").join("helper.ts"),
            "export const helper = 1;\n",
        )
        .unwrap();
        let mut inputs = BTreeSet::new();
        let mut incompleteness = Vec::new();
        trace_local_imports(
            &dir,
            vec!["plugins/withThing.ts".to_string()],
            &mut inputs,
            &mut BTreeMap::new(),
            &mut incompleteness,
        );
        assert!(inputs.contains("lib/helper.ts"));
        assert_eq!(incompleteness.len(), 1, "{incompleteness:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn normalize_rel_refuses_escape() {
        assert_eq!(
            normalize_rel("plugins", "./x"),
            Some("plugins/x".to_string())
        );
        assert_eq!(
            normalize_rel("plugins", "../lib/y"),
            Some("lib/y".to_string())
        );
        assert_eq!(normalize_rel("", "../outside"), None);
    }
}
