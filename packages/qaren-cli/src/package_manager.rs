// Which package manager installs the app and launches its tools. One owner: config, candidate resolution,
// prerequisites, installs and every app-side Expo launch ask this module, so pnpm stays the one path that
// writes nothing new.
use crate::config::{CheckConfig, DEFAULT_CONFIG_PATH};
use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::node_pin::{self, NodePin};
use crate::pnpm_start::{exec_word, AppStart};
use crate::redact::{ChildPolicy, PnpmChildren};
use crate::scenario::Scenario;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Manager {
    Pnpm,
    Npm,
}

pub const NPM_LOCK: &str = "package-lock.json";
pub const NPM_SHRINKWRAP: &str = "npm-shrinkwrap.json";
pub const YARN_LOCK: &str = "yarn.lock";
pub const PNPM_LOCK: &str = "pnpm-lock.yaml";

const NPM_INSTALL_LABEL: &str = "npm-install";

impl Manager {
    // The config key's value; config validation refuses any other.
    pub fn parse(value: &str) -> Option<Manager> {
        match value {
            "pnpm" => Some(Manager::Pnpm),
            "npm" => Some(Manager::Npm),
            _ => None,
        }
    }

    pub fn lockfile(self) -> &'static str {
        match self {
            Manager::Pnpm => PNPM_LOCK,
            Manager::Npm => NPM_LOCK,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Manager::Pnpm => "pnpm",
            Manager::Npm => "npm",
        }
    }

    // pnpm is never written, so every pnpm record and fingerprint keeps its earlier bytes.
    pub fn recorded(self) -> Option<Manager> {
        (self != Manager::Pnpm).then_some(self)
    }

    pub fn of_record(recorded: Option<Manager>) -> Manager {
        recorded.unwrap_or(Manager::Pnpm)
    }
}

fn unsupported(detail: String, next: impl Into<String>) -> Failure {
    Failure::new(
        "validate",
        FailureCode::PackageManagerUnsupported,
        detail,
        next.into(),
    )
}

fn missing_lock(project_root: &Path, manager: Manager) -> Failure {
    let lock = project_root.join(manager.lockfile());
    if let Ok(entry) = std::fs::symlink_metadata(&lock) {
        let kind = if entry.file_type().is_symlink() { "a link" } else { "not a regular file" };
        return Failure::new(
            "validate",
            FailureCode::CandidatePathInvalid,
            format!(
                "cannot use {} for provenance: it is {kind}, and QaReN reads an {} app's lockfile only as a file of its own",
                lock.display(),
                manager.name()
            ),
            format!(
                "commit a real {} file in its place beside package.json, then run the same command again",
                manager.lockfile()
            ),
        );
    }
    Failure::new(
        "validate",
        FailureCode::CandidatePathInvalid,
        format!(
            "cannot read {} for provenance: the {} app has no {} beside its package.json",
            lock.display(),
            manager.name(),
            manager.lockfile()
        ),
        format!(
            "the candidate must carry a {}; commit one beside package.json or fix project_root",
            manager.lockfile()
        ),
    )
}

// A regular file only: a linked lockfile could name content outside the app.
fn has_file(dir: &Path, name: &str) -> bool {
    std::fs::symlink_metadata(dir.join(name)).is_ok_and(|meta| meta.file_type().is_file())
}

// npm reads npm-shrinkwrap.json before package-lock.json through a link too, so any entry of that name counts,
// and only a proven absence lets package-lock.json decide.
fn shrinkwrap_present(project_root: &Path) -> Result<bool, Failure> {
    let path = project_root.join(NPM_SHRINKWRAP);
    match std::fs::symlink_metadata(&path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(unsupported(
            format!("{} cannot be inspected ({})", path.display(), e.kind()),
            "make the app folder readable, then run the same command again".to_string(),
        )),
    }
}

// The `packageManager` field's tool name, read as data and never evaluated.
fn package_json_field(project_root: &Path) -> Result<Option<String>, Failure> {
    let path = project_root.join("package.json");
    // No package.json declares nothing; the lockfile rules and their existing guidance still apply.
    let raw = match read_file(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(Failure::new(
                "validate",
                FailureCode::CandidatePathInvalid,
                format!("cannot read {}: {}", path.display(), read_error(&e)),
                "restore a readable package.json in the app folder, then run the same command again",
            ))
        }
    };
    let value: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| {
        Failure::new(
            "validate",
            FailureCode::CandidatePathInvalid,
            format!("{} is not valid JSON", path.display()),
            "fix package.json in the app folder, then run the same command again",
        )
    })?;
    let Some(field) = value.get("packageManager") else {
        return Ok(None);
    };
    let Some(text) = field.as_str() else {
        return Err(unsupported(
            "package.json `packageManager` is not a string".into(),
            "set package.json `packageManager` to a tool and version such as npm@11.6.0, or set `packageManager` in .qaren/config.yaml",
        ));
    };
    let name = text.split_once('@').map_or(text, |(name, _)| name);
    Ok(Some(name.to_string()))
}

// The pnpm version that the app, or else its workspace, names in `packageManager`; the nearest field decides. Read as
// data: the value goes into a file that Corepack reads, so only a plain version counts. A package.json that cannot be
// read or parsed leaves the choice unknown: a farther field must not stand in for it.
pub(crate) fn pnpm_named(project_root: &Path) -> Result<Option<String>, String> {
    let top = crate::node_pin::workspace_root(project_root);
    for dir in project_root.ancestors().take_while(|dir| dir.starts_with(top)) {
        let path = dir.join("package.json");
        let raw = match read_file(&path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("cannot read {}: {}", path.display(), read_error(&e))),
        };
        let value: serde_json::Value = serde_json::from_slice(&raw)
            .map_err(|_| format!("{} is not valid JSON", path.display()))?;
        let Some(field) = value.get("packageManager") else {
            continue;
        };
        let version = field.as_str().and_then(|text| text.strip_prefix("pnpm@"));
        let plain = version.filter(|version| {
            version.starts_with(|c: char| c.is_ascii_digit())
                && version
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
        });
        return Ok(plain.map(str::to_string));
    }
    Ok(None)
}

// The nearest lockfile of this name above the app folder, up to and including the repository root.
fn parent_lockfile(project_root: &Path, repo_root: &Path, name: &str) -> Option<PathBuf> {
    let mut dir = project_root.parent();
    while let Some(here) = dir {
        if !here.starts_with(repo_root) {
            return None;
        }
        if has_file(here, name) {
            return Some(here.join(name));
        }
        if here == repo_root {
            return None;
        }
        dir = here.parent();
    }
    None
}

fn require_lock(project_root: &Path, repo_root: &Path, manager: Manager) -> Result<(), Failure> {
    if has_file(project_root, manager.lockfile()) {
        return Ok(());
    }
    if let Some(parent) = parent_lockfile(project_root, repo_root, manager.lockfile()) {
        return Err(unsupported(
            format!(
                "{} has no {} of its own; {} above it makes the app part of a monorepo, which QaReN does not support for {} yet",
                project_root.display(),
                manager.lockfile(),
                parent.display(),
                manager.name()
            ),
            format!(
                "check an app that has its own {} beside its package.json",
                manager.lockfile()
            ),
        ));
    }
    Err(missing_lock(project_root, manager))
}

fn monorepo(project_root: &Path, parent: &Path) -> Failure {
    unsupported(
        format!(
            "{} has no lockfile of its own; {} above it makes the app part of a monorepo, which QaReN does not support for npm yet",
            project_root.display(),
            parent.display()
        ),
        "check an app that has its own lockfile beside its package.json".to_string(),
    )
}

fn checked(project_root: &Path, repo_root: &Path, manager: Manager) -> Result<Manager, Failure> {
    if manager == Manager::Npm && shrinkwrap_present(project_root)? {
        return Err(unsupported(
            format!(
                "{} carries npm-shrinkwrap.json, which npm installs from instead of package-lock.json",
                project_root.display()
            ),
            "keep package-lock.json as the app's only npm lockfile: remove npm-shrinkwrap.json, commit, then run the same command again",
        ));
    }
    require_lock(project_root, repo_root, manager)?;
    Ok(manager)
}

// Order: the config key; an existing pnpm-lock.yaml; package.json `packageManager`; the only lockfile. An app
// with none of these stays pnpm, so it keeps today's missing-lockfile guidance. npm must install the app folder
// alone, so an app in or holding a workspace refuses.
pub fn select(
    project_root: &Path,
    repo_root: &Path,
    declared: Option<Manager>,
) -> Result<Manager, Failure> {
    let manager = select_manager(project_root, repo_root, declared)?;
    if manager == Manager::Npm {
        check_install_root(project_root)?;
    }
    Ok(manager)
}

// Whether the selected manager may install this app, beyond the registry auth it needs: run before a run record,
// a lease or any install, and never for installed-app provenance, where nothing installs.
pub fn admit_install(runner: &mut dyn Runner, project_root: &Path, manager: Manager) -> Result<(), Failure> {
    match manager {
        Manager::Npm => check_npm_installs(runner, project_root),
        Manager::Pnpm => Ok(()),
    }
}

// The `$` is needed: redaction withholds a word that starts with npm_ and is longer than 20 characters as an npm token,
// so the bare variable name would reach the user as <redacted>.
pub(crate) fn turn_mode_off(key: &str) -> String {
    format!(
        "turn {key} off in the app's .npmrc, your user or global npmrc, or $npm_config_{} in the environment, then run the same command again",
        key.replace('-', "_")
    )
}

// npm's dry-run and package-lock-only settings make `npm ci` exit 0 without installing. npm is asked for them
// privately. Reading them needs no registry token, so this read, which doctor, prewarm and prepare's dry run also make,
// receives none of the listed names; the install and its own settings read keep them. An answer that cannot be read is
// left to that settings read, which refuses before npm ci starts only if it cannot read the settings either or finds a
// mode on.
fn check_npm_installs(runner: &mut dyn Runner, project_root: &Path) -> Result<(), Failure> {
    let out = runner.run_private(&npm_modes_spec(project_root), &[]);
    if out.timed_out() || out.exit_code() != Some(0) {
        return Ok(());
    }
    match npm_skips_install(out.stdout()) {
        Some(Some(key)) => Err(unsupported(
            format!("npm's {key} setting is on for this app, so npm ci would exit without installing its packages"),
            turn_mode_off(key),
        )),
        _ => Ok(()),
    }
}

// npm treats the nearest folder above whose package.json lists the app among its workspaces as the install root:
// `npm ci` then clears that root's and every member's node_modules. An app whose own package.json lists workspaces
// makes the same install write its members' folders. Neither stays inside the app folder, so both refuse before
// anything is installed or probed.
fn check_install_root(project_root: &Path) -> Result<(), Failure> {
    let refuse = |detail: String| {
        unsupported(
            detail,
            "check an app that is not part of an npm workspace, or install it yourself and check it with a pnpm lockfile",
        )
    };
    let declared = |dir: &Path| -> Result<Option<Vec<String>>, String> {
        let path = dir.join("package.json");
        let raw = match read_file(&path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("{} cannot be read ({})", path.display(), read_error(&e))),
        };
        let value: serde_json::Value =
            serde_json::from_slice(&raw).map_err(|_| format!("{} is not valid JSON", path.display()))?;
        let list = match value.get("workspaces") {
            None => return Ok(None),
            Some(serde_json::Value::Object(map)) => map.get("packages").cloned().unwrap_or_default(),
            Some(other) => other.clone(),
        };
        Ok(Some(match list {
            serde_json::Value::Array(items) => items
                .iter()
                .map(|item| item.as_str().map_or_else(|| "?".to_string(), str::to_string))
                .collect(),
            // A form npm does not read as a list: anything may match.
            _ => vec!["**".to_string()],
        }))
    };
    let unproven = |why: String| refuse(format!("{why}, so QaReN cannot prove npm installs only the app folder"));
    let app = std::fs::canonicalize(project_root)
        .map_err(|e| unproven(format!("{} cannot be resolved ({})", project_root.display(), e.kind())))?;
    if declared(&app).map_err(&unproven)?.is_some_and(|patterns| !patterns.is_empty()) {
        return Err(refuse(format!(
            "{} lists workspaces in its package.json, so npm would install their folders too",
            project_root.display()
        )));
    }
    for root in app.ancestors().skip(1) {
        let Some(patterns) = declared(root).map_err(&unproven)? else {
            continue;
        };
        let rel: Vec<&str> = app
            .strip_prefix(root)
            .expect("an ancestor")
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect();
        if patterns.iter().any(|pattern| workspace_pattern_may_match(pattern, &rel)) {
            return Err(refuse(format!(
                "{} lists {} among its workspaces, so npm would install from and write {} as well",
                root.join("package.json").display(),
                project_root.display(),
                root.display()
            )));
        }
    }
    Ok(())
}

// Literal segments, `*` within one segment and `**` across segments are matched; any other glob form, such as a
// negation, a brace or a class, is not modelled and counts as a possible match.
fn workspace_pattern_may_match(pattern: &str, path: &[&str]) -> bool {
    if pattern.starts_with('!') || pattern.contains(['?', '[', ']', '{', '}', '(', ')', '+', '@', '\\']) {
        return true;
    }
    let pattern = pattern.trim_start_matches("./").trim_end_matches('/');
    let parts: Vec<&str> = pattern.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    fn segment(pattern: &str, name: &str) -> bool {
        match pattern.split_once('*') {
            None => pattern == name,
            Some((head, rest)) => {
                name.starts_with(head)
                    && (0..=name.len() - head.len())
                        .filter(|skip| name.is_char_boundary(head.len() + skip))
                        .any(|skip| segment(rest, &name[head.len() + skip..]))
            }
        }
    }
    fn walk(parts: &[&str], path: &[&str]) -> bool {
        match parts.split_first() {
            None => path.is_empty(),
            Some((&"**", rest)) => (0..=path.len()).any(|skip| walk(rest, &path[skip..])),
            Some((part, rest)) => path
                .split_first()
                .is_some_and(|(name, tail)| segment(part, name) && walk(rest, tail)),
        }
    }
    walk(&parts, path)
}

fn select_manager(
    project_root: &Path,
    repo_root: &Path,
    declared: Option<Manager>,
) -> Result<Manager, Failure> {
    if declared == Some(Manager::Pnpm) {
        return Ok(Manager::Pnpm);
    }
    if declared.is_none() && has_file(project_root, PNPM_LOCK) {
        return Ok(Manager::Pnpm);
    }
    let field = package_json_field(project_root)?;
    if declared == Some(Manager::Npm) {
        return checked(project_root, repo_root, Manager::Npm);
    }
    if let Some(name) = &field {
        return match name.as_str() {
            "pnpm" => Ok(Manager::Pnpm),
            "npm" => checked(project_root, repo_root, Manager::Npm),
            "yarn" => Err(unsupported(
                "package.json `packageManager` names Yarn, which installs from yarn.lock, and QaReN does not install with Yarn yet".into(),
                "if npm also installs this app from its own package-lock.json, set `packageManager: npm` in .qaren/config.yaml; otherwise check an app that pnpm or npm installs from its own committed lockfile",
            )),
            _ => Err(unsupported(
                "package.json `packageManager` names a tool other than pnpm or npm".into(),
                "if this app also carries a pnpm or npm lockfile, set `packageManager` in .qaren/config.yaml to that tool; otherwise check an app that pnpm or npm installs",
            )),
        };
    }
    let shrinkwrap = shrinkwrap_present(project_root)?;
    let present: Vec<&str> = [NPM_LOCK, NPM_SHRINKWRAP, YARN_LOCK]
        .into_iter()
        .filter(|name| {
            if *name == NPM_SHRINKWRAP {
                shrinkwrap
            } else {
                has_file(project_root, name)
            }
        })
        .collect();
    match present.as_slice() {
        // No evidence in the app keeps pnpm, unless an npm lockfile above it makes it a monorepo member.
        [] => match [NPM_LOCK, NPM_SHRINKWRAP]
            .into_iter()
            .find_map(|name| parent_lockfile(project_root, repo_root, name))
        {
            Some(parent) => Err(monorepo(project_root, &parent)),
            None => Ok(Manager::Pnpm),
        },
        [NPM_LOCK] | [NPM_SHRINKWRAP] | [NPM_LOCK, NPM_SHRINKWRAP] => {
            checked(project_root, repo_root, Manager::Npm)
        }
        [YARN_LOCK] => Err(unsupported(
            format!(
                "{} carries yarn.lock and no pnpm or npm lockfile, and QaReN does not install with Yarn yet",
                project_root.display()
            ),
            "check an app that pnpm or npm installs from its own committed lockfile",
        )),
        _ => Err(unsupported(
            format!(
                "{} carries {} and declares no package manager",
                project_root.display(),
                present.join(" and ")
            ),
            "set `packageManager: npm` in .qaren/config.yaml if npm installs this app, or keep only the lockfile of the tool that installs it",
        )),
    }
}

// The selected lockfile's hash, None when it is absent (a deletion is compared as drift).
pub fn lockfile_sha256(project_root: &Path, manager: Manager) -> Result<Option<String>, String> {
    match read_file(&project_root.join(manager.lockfile())) {
        Ok(bytes) => Ok(Some(crate::candidate::sha256_hex(&bytes))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("cannot read {}: {}", manager.lockfile(), read_error(&e))),
    }
}

// ---- Tools ----

// A Corepack npm downloads no release, asks nothing on a terminal QaReN owns, and writes no packageManager into the
// app's package.json.
fn npm_spec(label: &str, args: &[&str], timeout_seconds: u64, project_root: &Path) -> CmdSpec {
    CmdSpec::new(label, "npm", args, timeout_seconds)
        .cwd(project_root)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        .env("COREPACK_ENABLE_NETWORK", "0")
        .env("COREPACK_ENABLE_AUTO_PIN", "0")
}

// ---- Installs ----

// Frozen: `npm ci` installs from the lockfile and never writes it.
pub fn npm_install_spec(project_root: &Path, timeout_seconds: u64, registry_auth_env: &[String]) -> CmdSpec {
    npm_spec(NPM_INSTALL_LABEL, &["ci"], timeout_seconds, project_root).registry_auth_env(registry_auth_env)
}

// What to do after `npm ci` itself failed, when its output is in the log.
// npm gives `npm ci` the code EUSAGE only for a lockfile it cannot install from; any other code can come from the
// registry, a wrong checksum or a package's script. The last whole code line is npm's own: npm prefixes the output of a
// failed script, and a script run in the foreground writes before npm does.
pub(crate) fn failed_npm_install_next_step(log: &Path) -> &'static str {
    let text = read_file(log).unwrap_or_default();
    let code = String::from_utf8_lossy(&text)
        .lines()
        .rev()
        .find_map(|line| {
            line.strip_prefix("npm error code ")
                .or_else(|| line.strip_prefix("npm ERR! code "))
                .map(|code| code.trim().to_string())
        });
    if code.as_deref() == Some("EUSAGE") {
        return "fix the dependency install in the app (the lockfile must match package.json), then re-run";
    }
    "read npm's own error in npm-install.log, the log this failure names, and fix that; package-lock.json is one possible cause, such as a wrong checksum in it or a mismatch with package.json; then re-run"
}

// What the installed npm tree says about itself, compared with the lockfile and package.json.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NpmInventory {
    // Its records say what the lockfile says; a file changed inside a package is not seen (see modules_outside_git).
    Matches,
    // Anything else, with the first difference found: `npm ci` installs from the lockfile.
    Stale(String),
}

const ROOT_FIELDS: [&str; 4] = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
];

const ENTRY_FIELDS: [&str; 4] = ["version", "resolved", "integrity", "link"];

// Only a regular file is read: a link can change behind the same name, and opening a pipe or device can block.
fn read_regular(path: &Path) -> Result<Vec<u8>, std::io::Error> {
    let meta = std::fs::symlink_metadata(path)?;
    if !meta.file_type().is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "a link or not a regular file"));
    }
    read_file(path)
}

// Opens a file, through links, without blocking: a pipe or device put in its place, even after a type check, is
// refused as InvalidInput instead of waiting for a writer.
fn open_file(path: &Path) -> Result<std::fs::File, std::io::Error> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

pub(crate) fn read_error(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::InvalidInput => "not a regular file".into(),
        kind => kind.to_string(),
    }
}

pub(crate) fn read_file(path: &Path) -> Result<Vec<u8>, std::io::Error> {
    use std::io::Read;
    let mut bytes = Vec::new();
    open_file(path)?.read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn read_json(path: &Path) -> Result<serde_json::Value, String> {
    let raw = read_regular(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::InvalidInput => format!("{} is a link or not a regular file", path.display()),
        kind => format!("{} unreadable ({kind})", path.display()),
    })?;
    serde_json::from_slice(&raw).map_err(|_| format!("{} is not valid JSON", path.display()))
}

// Whether npm leaves this optional package out on the platform npm installs for, which is npm's `os`, `cpu` and
// `libc` settings, or else the platform of the Node.js that runs npm.
fn platform_mismatch(entry: &serde_json::Value, settings: &NpmSettings) -> bool {
    let excludes = |field: &str, here: &str| {
        // npm takes one word for a list of one, and its lockfile keeps the word as the package wrote it.
        let names: Vec<&str> = match entry.get(field) {
            Some(serde_json::Value::String(one)) => vec![one],
            Some(serde_json::Value::Array(list)) => list.iter().filter_map(serde_json::Value::as_str).collect(),
            _ => return false,
        };
        // npm reads a list of exactly `any` as every platform.
        if names == ["any"] {
            return false;
        }
        let negated = names.iter().any(|n| *n == format!("!{here}"));
        let positive: Vec<&&str> = names.iter().filter(|n| !n.starts_with('!')).collect();
        negated || (!positive.is_empty() && !positive.iter().any(|n| **n == here))
    };
    // Where npm knows no C library, as off Linux, it leaves out every package that names one.
    let other_libc = match &settings.libc {
        Some(here) => excludes("libc", here),
        None => entry.get("libc").is_some(),
    };
    excludes("os", &settings.os) || excludes("cpu", &settings.cpu) || other_libc
}

// The lockfile's packages that may be absent on disk because npm leaves them out on this platform: an optional
// package for another platform, and an optional package that only packages left out this way ask for.
fn left_out<'a>(
    project_root: &Path,
    packages: &'a serde_json::Map<String, serde_json::Value>,
    settings: &NpmSettings,
) -> std::collections::BTreeSet<&'a str> {
    let mut asked_by: std::collections::BTreeMap<&str, Vec<&str>> = std::collections::BTreeMap::new();
    for (path, entry) in packages {
        for (from, fields) in [
            (path.as_str(), &["dependencies", "devDependencies", "optionalDependencies"][..]),
            (peer_folder(path), &["peerDependencies"][..]),
        ] {
            let names = fields.iter().filter_map(|field| entry.get(*field)?.as_object()).flat_map(|names| names.keys());
            for at in names.filter_map(|name| placed(packages, from, name)) {
                asked_by.entry(at).or_default().push(path);
            }
        }
    }
    let absent: Vec<(&str, &serde_json::Value)> = packages
        .iter()
        .filter(|(path, entry)| {
            entry.get("optional").and_then(serde_json::Value::as_bool) == Some(true) && is_absent(&project_root.join(path))
        })
        .map(|(path, entry)| (path.as_str(), entry))
        .collect();
    let mut out: std::collections::BTreeSet<&str> =
        absent.iter().filter(|(_, entry)| platform_mismatch(entry, settings)).map(|(path, _)| *path).collect();
    loop {
        let known = out.len();
        for (path, _) in &absent {
            if asked_by.get(path).is_some_and(|by| by.iter().all(|from| out.contains(from))) {
                out.insert(path);
            }
        }
        if out.len() == known {
            return out;
        }
    }
}

// npm's effective settings that decide what `npm ci` leaves on disk: whether package scripts, such as a patch
// step, ran, the platform whose optional packages apply, and whether it installs at all.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NpmSettings {
    pub ignore_scripts: String,
    pub os: String,
    pub cpu: String,
    // `glibc` or `musl`; None where npm knows no C library, as off Linux.
    pub libc: Option<String>,
    // The setting that makes `npm ci` exit 0 without installing: `dry-run` leaves the old tree in place and
    // `package-lock-only` clears node_modules without filling it.
    pub skips_install: Option<&'static str>,
}

impl NpmSettings {
    // `config` is `npm config get ignore-scripts os cpu libc dry-run package-lock-only` output, which prints each
    // value as set, so only `true` and `false` count as read; `platform` is what `npm_platform_spec` prints for the
    // Node.js that runs npm, needed only where one of npm's own three platform settings is unset. None when either
    // answer cannot be read as npm's.
    pub fn parse(config: &str, platform: Option<&str>) -> Option<NpmSettings> {
        let value = |key: &str| {
            config
                .lines()
                .find_map(|line| line.trim().strip_prefix(key)?.strip_prefix('='))
                .map(str::trim)
        };
        let ignore_scripts = value("ignore-scripts").filter(|v| matches!(*v, "true" | "false"))?;
        let mut host = platform.map(str::split_whitespace);
        let mut node = || host.as_mut()?.next();
        let (node_os, node_cpu, node_libc) = (node(), node(), node());
        let word = |chosen: &str| (!chosen.contains(char::is_whitespace)).then(|| chosen.to_string());
        let pick = |configured: Option<&str>, node: Option<&str>| {
            let configured = configured?;
            word(if npm_unset(configured) { node? } else { configured })
        };
        let skips_install = npm_skips_install(config)?;
        let os = pick(value("os"), node_os)?;
        let libc = match value("libc")? {
            unset if npm_unset(unset) => node_libc.filter(|_| os == "linux").map(str::to_string),
            set => Some(word(set)?),
        };
        Some(NpmSettings {
            ignore_scripts: ignore_scripts.into(),
            os,
            cpu: pick(value("cpu"), node_cpu)?,
            libc,
            skips_install,
        })
    }

    // Whether the platform of the Node.js that runs npm is needed to complete these settings.
    pub fn needs_platform(config: &str) -> bool {
        ["os", "cpu", "libc"].iter().any(|key| {
            config
                .lines()
                .find_map(|line| line.trim().strip_prefix(key)?.strip_prefix('='))
                .is_none_or(|v| npm_unset(v.trim()))
        })
    }
}

// npm prints `null` for a platform setting nobody set, and `undefined` for one its version does not know: npm 9 knows
// none of the three, npm 10.2 no `libc`.
fn npm_unset(value: &str) -> bool {
    matches!(value, "null" | "undefined" | "")
}

// npm's own record of the tree it installed (node_modules/.package-lock.json) proves nothing alone: the root
// fields, every required dependency, every lockfile entry, the folders on disk and the inputs QaReN recorded at
// its own install must all agree before an install is skipped.
// `settings` are npm's effective settings for this app, as recorded with the install.
pub fn npm_inventory(project_root: &Path, settings: &NpmSettings) -> NpmInventory {
    match npm_inventory_inner(project_root, settings) {
        Ok(()) => NpmInventory::Matches,
        Err(why) => NpmInventory::Stale(why),
    }
}

// The inventory compares records, not every file, and a commit can bring both: a pull request's own node_modules, or a
// branch that changes a committed one. So a tree Git tracks any part of is never reused. By folder identity, not by
// name: on some file systems a path in another letter case, the app folder's included, is the same folder. There one
// non-ASCII letter also counts as an s, so the query says module and not modules.
pub fn modules_outside_git(runner: &mut dyn Runner, project_root: &Path) -> Result<(), String> {
    use std::io::ErrorKind;
    use std::os::unix::fs::MetadataExt;
    let unknown = |why: &str| format!("QaReN cannot tell whether Git tracks files in node_modules ({why})");
    let identity = |path: &Path| std::fs::symlink_metadata(project_root.join(path)).map(|meta| (meta.dev(), meta.ino()));
    let modules = identity(Path::new("node_modules")).map_err(|e| unknown(&e.kind().to_string()))?;
    // Each of these, when a person exports it, makes Git read this pattern as one that matches nothing.
    let listed = runner.run(
        &CmdSpec::new("git-ls-files-modules", "git", &["ls-files", "-z", "--", ":(top,icase)*node_module*"], 20)
            .cwd(project_root)
            .env_remove("GIT_LITERAL_PATHSPECS")
            .env_remove("GIT_NOGLOB_PATHSPECS")
            .env_remove("GIT_GLOB_PATHSPECS"),
    );
    if !listed.ok() {
        return Err(unknown("git ls-files failed"));
    }
    let tracked: std::collections::BTreeSet<&Path> =
        listed.stdout.split_terminator('\0').flat_map(|path| Path::new(path).ancestors()).collect();
    for path in tracked {
        match identity(path) {
            Ok(found) if found != modules => {}
            Ok(_) => return Err("Git tracks files in node_modules, so a commit can have changed what is installed".into()),
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(e) => return Err(unknown(&e.kind().to_string())),
        }
    }
    Ok(())
}

fn npm_inventory_inner(project_root: &Path, settings: &NpmSettings) -> Result<(), String> {
    let modules = project_root.join("node_modules");
    let meta = std::fs::symlink_metadata(&modules).map_err(|_| "node_modules is absent".to_string())?;
    if !meta.is_dir() {
        return Err("node_modules is not a folder".into());
    }
    let lock = read_json(&project_root.join(NPM_LOCK))?;
    let version = lock.get("lockfileVersion").and_then(serde_json::Value::as_u64);
    if !matches!(version, Some(2 | 3)) {
        return Err("package-lock.json is not lockfile version 2 or 3".into());
    }
    let hidden = read_json(&modules.join(".package-lock.json"))?;
    let package = read_json(&project_root.join("package.json"))?;
    let packages = lock
        .get("packages")
        .and_then(serde_json::Value::as_object)
        .ok_or("package-lock.json has no packages")?;
    let installed = hidden
        .get("packages")
        .and_then(serde_json::Value::as_object)
        .ok_or("node_modules/.package-lock.json has no packages")?;
    let root = packages.get("").ok_or("package-lock.json has no root entry")?;
    for field in ROOT_FIELDS {
        let wanted = package.get(field).filter(|v| !v.as_object().is_some_and(|o| o.is_empty()));
        let locked = root.get(field).filter(|v| !v.as_object().is_some_and(|o| o.is_empty()));
        if wanted != locked {
            return Err(format!("package.json {field} differ from package-lock.json"));
        }
    }
    let left_out = left_out(project_root, packages, settings);
    let mut wanted = std::collections::BTreeSet::new();
    for (path, entry) in packages {
        // Every package the root or an entry requires must have a lockfile entry where npm's layout looks for
        // it; an absent entry is a dependency nothing installs, not one that is proven installed.
        check_required(packages, path, entry)?;
        if path.is_empty() {
            continue;
        }
        // A local folder the app links to keeps its own dependencies, which this check does not follow.
        if !path.starts_with("node_modules/") {
            return Err(format!("{path} is a local package, whose installed tree is not verified"));
        }
        check_locked_source(path, entry)?;
        // Some npm 11 releases, 11.4.2 among them, also record the packages they left out, with no folder on disk.
        if left_out.contains(path.as_str()) {
            continue;
        }
        match installed.get(path) {
            None => return Err(format!("{path} is not installed")),
            Some(have) => {
                for field in ENTRY_FIELDS {
                    if entry.get(field) != have.get(field) {
                        return Err(format!("{path} {field} differs from the lockfile"));
                    }
                }
            }
        }
        check_installed_package(project_root, path, entry)?;
        wanted.insert(path.as_str());
    }
    if let Some(extra) = installed.keys().find(|path| !packages.contains_key(*path)) {
        return Err(format!("{extra} is installed but not in the lockfile"));
    }
    let mut on_disk = Vec::new();
    installed_packages(project_root, "node_modules", &mut on_disk)?;
    if let Some(extra) = on_disk.iter().find(|path| !wanted.contains(path.as_str())) {
        return Err(format!("{extra} is on disk but not in the lockfile"));
    }
    if packages.contains_key("node_modules/expo") && is_absent(&project_root.join(EXPO_CLI)) {
        return Err(format!("{EXPO_CLI} is missing on disk"));
    }
    // File times cannot say which patches an install applied, so only the inputs QaReN recorded at its own
    // install count; a tree installed any other way is reinstalled once.
    let now = npm_inputs_digest(project_root, settings)?;
    match read_regular(&modules.join(NPM_INPUTS_RECORD)) {
        Ok(recorded) if String::from_utf8_lossy(&recorded).trim() == now => {
            match unproven_install_script(&package) {
                Some(name) if settings.ignore_scripts != "true" => {
                    Err(format!("package.json's {name} script may read files QaReN does not record"))
                }
                _ => Ok(()),
            }
        }
        Ok(_) => Err(
            "package.json, package-lock.json, patches or npm's ignore-scripts, os, cpu or libc setting changed after the last install".into(),
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(
            "QaReN did not record the package.json, package-lock.json and patches this install used".into(),
        ),
        Err(error) if error.kind() == std::io::ErrorKind::InvalidInput => {
            Err(format!("node_modules/{NPM_INPUTS_RECORD} is a link or not a regular file"))
        }
        Err(error) => Err(format!("node_modules/{NPM_INPUTS_RECORD} is unreadable ({})", error.kind())),
    }
}

// The Expo CLI QaReN starts for Metro and the iOS build.
const EXPO_CLI: &str = "node_modules/expo/bin/cli";

// The app's own scripts `npm ci` runs, in npm's order: the first three as soon as it has written node_modules,
// although their names do not say install.
const INSTALL_SCRIPTS: [&str; 10] = [
    "predependencies",
    "dependencies",
    "postdependencies",
    "preinstall",
    "install",
    "postinstall",
    "prepublish",
    "preprepare",
    "prepare",
    "postprepare",
];

// Commands that leave nothing in node_modules the inputs digest misses: patch-package reads only the patches
// folder, and husky sets Git hooks outside node_modules.
const RECORDED_COMMANDS: [&str; 3] = ["patch-package", "husky", "husky install"];

// Any other command can run a file of the app, which can read more files, so a change there cannot be ruled out.
fn unproven_install_script(package: &serde_json::Value) -> Option<&'static str> {
    INSTALL_SCRIPTS.into_iter().find(|name| {
        package
            .get("scripts")
            .and_then(|scripts| scripts.get(name))
            .and_then(serde_json::Value::as_str)
            .is_some_and(|script| !script.split("&&").all(|command| RECORDED_COMMANDS.contains(&command.trim())))
    })
}

// Written into node_modules after QaReN's own `npm ci` finished; `npm ci` removes it with the rest of the tree.
const NPM_INPUTS_RECORD: &str = ".qaren-npm-inputs";

// The bytes an npm install reads besides the registry: package.json (its scripts may apply patches),
// package-lock.json and every entry of the patches folder, names included, so a removed or added patch counts.
// npm's ignore-scripts setting decides whether those scripts ran, and its platform which optional packages apply,
// so both are part of the digest too. Only folders and regular files are proven; any other entry makes the digest
// an error.
pub fn npm_inputs_digest(project_root: &Path, settings: &NpmSettings) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    let mut feed = |label: &str, bytes: &[u8]| {
        hasher.update((label.len() as u64).to_be_bytes());
        hasher.update(label.as_bytes());
        hasher.update((bytes.len() as u64).to_be_bytes());
        hasher.update(bytes);
    };
    feed("ignore-scripts", settings.ignore_scripts.as_bytes());
    feed("os", settings.os.as_bytes());
    feed("cpu", settings.cpu.as_bytes());
    feed("libc", settings.libc.as_deref().unwrap_or_default().as_bytes());
    for name in ["package.json", NPM_LOCK] {
        let bytes = read_regular(&project_root.join(name)).map_err(|e| match e.kind() {
            std::io::ErrorKind::InvalidInput => format!("{name} is a link or not a regular file"),
            kind => format!("{name} is unreadable ({kind})"),
        })?;
        feed(name, &bytes);
    }
    let mut stack = vec!["patches".to_string()];
    let mut seen_root = false;
    while let Some(rel) = stack.pop() {
        let path = project_root.join(&rel);
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if !seen_root && error.kind() == std::io::ErrorKind::NotFound => {
                feed("no-patches", b"");
                break;
            }
            Err(error) => return Err(format!("{rel} is unreadable ({})", error.kind())),
        };
        seen_root = true;
        // A link's target can change behind the same link text, and reading a pipe or device can block: neither is
        // read, and the tree counts as unproven.
        if meta.file_type().is_symlink() || !(meta.is_dir() || meta.is_file()) {
            return Err(format!("{rel} is a link or not a regular file, so its contents cannot be proven"));
        }
        if meta.is_dir() {
            feed(&format!("dir:{rel}"), b"");
            let mut names = Vec::new();
            for entry in std::fs::read_dir(&path).map_err(|e| format!("{rel} is unreadable ({})", e.kind()))? {
                let entry = entry.map_err(|e| format!("{rel} is unreadable ({})", e.kind()))?;
                names.push(entry.file_name().to_string_lossy().into_owned());
            }
            names.sort();
            // Popped last-first, so push in reverse to hash in name order.
            stack.extend(names.into_iter().rev().map(|name| format!("{rel}/{name}")));
        } else {
            let bytes = read_file(&path).map_err(|e| format!("{rel} is unreadable ({})", e.kind()))?;
            feed(&format!("file:{rel}"), &bytes);
        }
    }
    Ok(format!("sha256:{:x}", hasher.finalize()))
}

// Records the inputs digest taken before QaReN's own `npm ci` started, once that install succeeded.
pub fn record_npm_inputs(project_root: &Path, digest: &str) -> Result<(), String> {
    let modules = project_root.join("node_modules");
    let staging = modules.join(format!("{NPM_INPUTS_RECORD}.{}", std::process::id()));
    std::fs::write(&staging, format!("{digest}\n")).map_err(|e| format!("cannot write the install record ({})", e.kind()))?;
    std::fs::rename(&staging, modules.join(NPM_INPUTS_RECORD)).map_err(|e| {
        let _ = std::fs::remove_file(&staging);
        format!("cannot write the install record ({})", e.kind())
    })
}

// npm's layout: a package at `from` finds `name` in its own node_modules, then in each enclosing one up to the root.
fn placed<'a>(
    packages: &'a serde_json::Map<String, serde_json::Value>,
    from: &str,
    name: &str,
) -> Option<&'a str> {
    let mut base = from.to_string();
    loop {
        let candidate = if base.is_empty() {
            format!("node_modules/{name}")
        } else {
            format!("{base}/node_modules/{name}")
        };
        if let Some((at, _)) = packages.get_key_value(&candidate) {
            return Some(at);
        }
        if base.is_empty() {
            return None;
        }
        base = base.rfind("/node_modules/").map_or_else(String::new, |at| base[..at].to_string());
    }
}

// A peer must be shared with the consumer's parent, so a copy inside the consumer's own node_modules does not
// satisfy it; the search for it starts at the folder that holds the consumer.
fn peer_folder(path: &str) -> &str {
    path.rfind("/node_modules/").map_or("", |at| &path[..at])
}

fn check_required(
    packages: &serde_json::Map<String, serde_json::Value>,
    path: &str,
    entry: &serde_json::Value,
) -> Result<(), String> {
    // npm installs the root's dev dependencies; an entry's own dev dependencies are never installed.
    let fields: &[&str] = if path.is_empty() {
        &["dependencies", "devDependencies", "optionalDependencies"]
    } else {
        &["dependencies", "optionalDependencies"]
    };
    let who = if path.is_empty() { "the app" } else { path };
    // An optional package gets no pass here: npm records one it skips for another platform where it belongs, and
    // only that entry's platform, or that of all who ask for it, proves the skip. npm installs peers, the root's
    // included, unless their meta marks them optional; with legacy peer handling it skips them, and the tree then
    // counts as stale and is reinstalled.
    let optional_peer = |name: &str| {
        entry
            .pointer(&format!("/peerDependenciesMeta/{}/optional", name.replace('~', "~0").replace('/', "~1")))
            .and_then(serde_json::Value::as_bool)
            == Some(true)
    };
    let required = fields
        .iter()
        .filter_map(|field| entry.get(*field).and_then(serde_json::Value::as_object))
        .flat_map(|names| names.keys());
    for name in required {
        if placed(packages, path, name).is_none() {
            return Err(format!("{who} requires {name}, which package-lock.json does not place"));
        }
    }
    let peers = entry
        .get("peerDependencies")
        .and_then(serde_json::Value::as_object)
        .into_iter()
        .flat_map(|names| names.keys())
        .filter(|name| !optional_peer(name));
    for name in peers {
        if placed(packages, peer_folder(path), name).is_none() {
            return Err(format!("{who} needs the peer {name}, which package-lock.json does not place where {who} can share it"));
        }
    }
    Ok(())
}

// A registry package is proven only by where it came from and the integrity npm checked it against; a package
// bundled inside another comes with its parent.
fn check_locked_source(path: &str, entry: &serde_json::Value) -> Result<(), String> {
    let flag = |field: &str| entry.get(field).and_then(serde_json::Value::as_bool) == Some(true);
    if flag("link") || flag("inBundle") {
        return Ok(());
    }
    let resolved = entry
        .get("resolved")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("{path} has no resolved source in package-lock.json"))?;
    let remote = resolved.starts_with("https://") || resolved.starts_with("http://");
    if remote && entry.get("integrity").and_then(serde_json::Value::as_str).is_none() {
        return Err(format!("{path} has no integrity in package-lock.json"));
    }
    Ok(())
}

// Only a proven absence counts: an unreadable path is not an absent one.
fn is_absent(path: &Path) -> bool {
    matches!(std::fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}

// A lockfile entry is installed only as what it says: a link where it links, otherwise a folder whose own
// package.json carries the locked version.
fn check_installed_package(project_root: &Path, path: &str, entry: &serde_json::Value) -> Result<(), String> {
    let dir = project_root.join(path);
    let meta = std::fs::symlink_metadata(&dir).map_err(|_| format!("{path} is missing on disk"))?;
    if entry.get("link").and_then(serde_json::Value::as_bool) == Some(true) {
        let resolved = entry
            .get("resolved")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| format!("{path} is a link with no recorded target"))?;
        let target = std::fs::canonicalize(project_root.join(resolved));
        let actual = std::fs::canonicalize(&dir);
        return match (meta.file_type().is_symlink(), target, actual) {
            (true, Ok(target), Ok(actual)) if target == actual => Ok(()),
            _ => Err(format!("{path} is not the link to {resolved} that the lockfile records")),
        };
    }
    if !meta.is_dir() {
        return Err(format!("{path} is not a package folder"));
    }
    let manifest = read_json(&dir.join("package.json")).map_err(|_| format!("{path} has no readable package.json"))?;
    // An aliased dependency records its real name; otherwise the folder name is the package name.
    let name = entry
        .get("name")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_else(|| path.rsplit_once("node_modules/").map_or(path, |(_, name)| name));
    if manifest.get("name").and_then(serde_json::Value::as_str) != Some(name) {
        return Err(format!("{path} on disk is not the package {name}"));
    }
    let version = entry
        .get("version")
        .ok_or_else(|| format!("{path} has no locked version"))?;
    if manifest.get("version") != Some(version) {
        return Err(format!("{path} on disk is not the locked version"));
    }
    Ok(())
}

// Every package folder npm's layout can hold under `dir`: `name` and `@scope/name`, and their own nested
// node_modules. Dot entries (.bin, .package-lock.json, caches) are npm's own.
fn installed_packages(project_root: &Path, dir: &str, out: &mut Vec<String>) -> Result<(), String> {
    let entries = std::fs::read_dir(project_root.join(dir)).map_err(|e| format!("{dir} is unreadable ({})", e.kind()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("{dir} is unreadable ({})", e.kind()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if name.starts_with('@') {
            let scope = format!("{dir}/{name}");
            // A linked scope's members live elsewhere; only a scope folder of this tree is listed.
            if !std::fs::symlink_metadata(project_root.join(&scope)).is_ok_and(|m| m.is_dir()) {
                return Err(format!("{scope} is a link or not a folder, so its packages cannot be proven"));
            }
            let members = std::fs::read_dir(project_root.join(&scope)).map_err(|e| format!("{scope} is unreadable ({})", e.kind()))?;
            for member in members {
                let member = member.map_err(|e| format!("{scope} is unreadable ({})", e.kind()))?;
                installed_package(project_root, format!("{scope}/{}", member.file_name().to_string_lossy()), out)?;
            }
        } else {
            installed_package(project_root, format!("{dir}/{name}"), out)?;
        }
    }
    Ok(())
}

fn installed_package(project_root: &Path, path: String, out: &mut Vec<String>) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(project_root.join(&path)).map_err(|e| format!("{path} is unreadable ({})", e.kind()))?;
    let nested = format!("{path}/node_modules");
    out.push(path);
    if !meta.is_dir() {
        return Ok(());
    }
    // A nested node_modules that is a link, or cannot be inspected, could hold packages that shadow locked ones.
    match std::fs::symlink_metadata(project_root.join(&nested)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Ok(m) if m.is_dir() => installed_packages(project_root, &nested, out),
        Ok(_) => Err(format!("{nested} is a link or not a folder, so its packages cannot be proven")),
        Err(error) => Err(format!("{nested} is unreadable ({})", error.kind())),
    }
}

// ---- Launches ----

// The app's own Expo CLI and tools, each change made once, for a start after QaReN's install. Any installed package can
// put a command named `node` or `git` into node_modules/.bin, even with install scripts off, so that folder comes last
// on PATH. pnpm keeps `pnpm exec` and starts them through `pnpm_start`; an npm app runs `node` on the installed package,
// so no manager runs between QaReN and Metro or the build. A pinned Node that the install did not bring stops the run
// here: the computer's own never takes its place.
pub fn app_cli_spec(spec: CmdSpec, manager: Manager, project_root: &Path) -> Result<CmdSpec, Failure> {
    match manager {
        Manager::Npm => Ok(npm_app_cli_spec(spec, project_root)),
        Manager::Pnpm => Ok(pnpm_app_cli_spec(spec, project_root, installed_pin(project_root, "build")?)),
    }
}

// The same command before QaReN's install and in a dry run, where a pin that is not installed yet proves nothing.
pub fn planned_app_cli_spec(spec: CmdSpec, manager: Manager, project_root: &Path) -> CmdSpec {
    match manager {
        Manager::Npm => npm_app_cli_spec(spec, project_root),
        Manager::Pnpm => pnpm_app_cli_spec(spec, project_root, planned_pin(project_root)),
    }
}

pub(crate) fn planned_pin(project_root: &Path) -> Option<PathBuf> {
    match node_pin::read(project_root) {
        NodePin::Folder(folder) => Some(folder),
        NodePin::None | NodePin::Unusable(_) => None,
    }
}

// The folder of the Node that pnpm installed for this app, None when the app asks for none. Only right after an install.
pub fn installed_pin(project_root: &Path, phase: &str) -> Result<Option<PathBuf>, Failure> {
    match node_pin::read(project_root) {
        NodePin::None => Ok(None),
        NodePin::Folder(folder) => Ok(Some(folder)),
        NodePin::Unusable(why) => Err(crate::pnpm_start::pin_not_installed(phase, &why)),
    }
}

fn pnpm_app_cli_spec(mut spec: CmdSpec, project_root: &Path, pin: Option<PathBuf>) -> CmdSpec {
    let argv: Vec<String> = std::iter::once(spec.program.clone())
        .chain(spec.args.iter().cloned())
        .collect();
    spec.app_start = match exec_word(&argv).map(|at| argv[at].as_str()) {
        Some("expo") => Some(AppStart::expo(project_root, pin)),
        Some("node") => Some(AppStart::node(pin)),
        _ => None,
    };
    spec
}

fn npm_app_cli_spec(spec: CmdSpec, project_root: &Path) -> CmdSpec {
    let mut argv: Vec<String> = std::iter::once(spec.program.clone())
        .chain(spec.args.iter().cloned())
        .collect();
    let (Some(at), Some(word)) = (argv.iter().position(|arg| arg == "pnpm"), exec_word(&argv)) else {
        return spec;
    };
    let tool = argv[word].clone();
    let bin = project_root.join("node_modules").join(".bin");
    let mut launch = vec!["node".to_string()];
    match tool.as_str() {
        "node" => {}
        "expo" => launch.push(
            project_root
                .join(EXPO_CLI)
                .to_string_lossy()
                .into_owned(),
        ),
        other => launch.push(bin.join(other).to_string_lossy().into_owned()),
    }
    let tail = argv.split_off(word + 1);
    argv.truncate(at);
    argv.extend(launch);
    argv.extend(tail);
    let mut spec = spec;
    spec.program = argv.remove(0);
    spec.args = argv;
    if spec.label == "expo-prebuild" {
        spec.label = "expo-prebuild-app".into();
    }
    let inherited = spec
        .env
        .iter()
        .rfind(|(key, _)| key == "PATH")
        .map(|(_, value)| value.clone())
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    let path = if inherited.is_empty() {
        bin.to_string_lossy().into_owned()
    } else {
        format!("{inherited}:{}", bin.display())
    };
    spec.env.retain(|(key, _)| key != "PATH");
    spec.env("PATH", &path)
}

// An `npm config get` in the app folder. A Corepack npm there neither downloads the npm the app pins nor writes
// packageManager into its package.json, and npm skips its once-a-week update check, so the read stays offline.
fn npm_config_spec(project_root: &Path, keys: &[&str]) -> CmdSpec {
    let mut args = vec!["config", "get"];
    args.extend_from_slice(keys);
    npm_spec("npm-config", &args, 15, project_root).env("npm_config_update_notifier", "false")
}

// npm's effective install settings for the app, from every place npm reads its configuration.
pub fn npm_settings_spec(project_root: &Path) -> CmdSpec {
    npm_config_spec(project_root, &["ignore-scripts", "os", "cpu", "libc", "dry-run", "package-lock-only"])
}

// The two npm settings that make `npm ci` exit without installing, asked before anything is recorded or installed.
pub fn npm_modes_spec(project_root: &Path) -> CmdSpec {
    npm_config_spec(project_root, &["dry-run", "package-lock-only"])
}

// From `npm config get` output naming dry-run and package-lock-only: the first that is true, or None when both are
// false; None overall when either answer is not true or false.
fn npm_skips_install(config: &str) -> Option<Option<&'static str>> {
    let mut skips = None;
    for key in ["dry-run", "package-lock-only"] {
        let value = config
            .lines()
            .find_map(|line| line.trim().strip_prefix(key)?.strip_prefix('='))
            .map(str::trim)?;
        match value {
            "false" => {}
            "true" => skips = skips.or(Some(key)),
            _ => return None,
        }
    }
    Some(skips)
}

// The platform of the Node.js that runs npm, which npm installs for where its own os, cpu or libc setting is unset:
// the system, the processor and, on Linux where it is known, the C library. That last word is found the way npm finds
// it, from /usr/bin/ldd and without that file from Node.js's own report, so both name the same packages.
pub fn npm_platform_spec(project_root: &Path) -> CmdSpec {
    let words = "process.platform + ' ' + process.arch + (process.platform === 'linux' ? ' ' + (() => { \
        let ldd; \
        try { ldd = require('fs').readFileSync('/usr/bin/ldd', 'utf8') } catch { \
            process.report.excludeNetwork = true; \
            const { header, sharedObjects } = process.report.getReport(); \
            if (header.glibcVersionRuntime) return 'glibc'; \
            return (sharedObjects || []).some((f) => f.includes('libc.musl-') || f.includes('ld-musl-')) ? 'musl' : '' \
        } \
        return ldd.includes('musl') ? 'musl' : ldd.includes('GNU C Library') ? 'glibc' : '' \
    })() : '')";
    CmdSpec::new("npm-platform", "node", &["-p", words], 15).cwd(project_root)
}

// The manager's configured node-options, which its own `exec` would apply.
pub fn node_options_spec(manager: Manager, project_root: &Path) -> CmdSpec {
    match manager {
        Manager::Pnpm => CmdSpec::new(
            "pnpm-node-options",
            "pnpm",
            &["config", "get", "node-options", "--json"],
            15,
        )
        .cwd(project_root),
        Manager::Npm => npm_config_spec(project_root, &["node-options"]),
    }
}

// ---- Registry variables ----

// npm reads any `npm_config_` variable as a setting, a registry login included.
fn npm_login_variable(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.strip_prefix("npm_config_").is_some_and(crate::redact::login_setting)
}

// The way out after a failed pnpm install or fetch when a login was hidden from it, for code that may be given one. The
// variable is named by its ending alone: the rest of the name is the registry's address.
pub(crate) fn hidden_login_advice(runner: &dyn Runner) -> Option<&'static str> {
    let hidden = |name: &String| {
        let lower = name.to_ascii_lowercase();
        lower.ends_with(":_auth")
            && (lower.starts_with("npm_config_") || lower.starts_with("pnpm_config_"))
            && runner.env_var_os(name).is_some_and(|value| !value.is_empty())
    };
    runner.env_names().iter().any(hidden).then_some(
        "a variable whose name ends in :_auth is set here, and QaReN hides it from pnpm like one that ends in :_authToken: if the install needs that login, add a line to your own ~/.npmrc that gives `//<your registry>/:_auth` the value ${REGISTRY_AUTH}, set REGISTRY_AUTH to the login, and list REGISTRY_AUTH in `registryAuthEnv` in .qaren/config.yaml, or in `deps.registry_auth_env` of a scenario file",
    )
}

// What this app's children may receive. `outside` is a pull request from outside the repository.
pub fn child_policy(
    runner: &dyn Runner,
    project_root: &Path,
    manager: Manager,
    registry_auth_env: &[String],
    outside: bool,
) -> ChildPolicy {
    let mut kept = registry_auth_env.to_vec();
    let pnpm = match manager {
        Manager::Npm => {
            kept.extend(runner.env_names().into_iter().filter(|name| npm_login_variable(name)));
            None
        }
        Manager::Pnpm => Some(PnpmChildren {
            outside,
            stand_ins: stand_ins(project_root),
        }),
    };
    ChildPolicy { kept, pnpm }
}

// The commands that find out which app this is run before `select` has an answer. Where the disk already shows a pnpm app,
// its rules hold for them too; everything unclear is left to `select`.
pub fn restrict_early(
    runner: &mut dyn Runner,
    dir: &Path,
    declared: Option<Manager>,
    registry_auth_env: &[String],
) {
    let Some(app) = dir.ancestors().find(|dir| dir.join("package.json").is_file()) else {
        return;
    };
    if matches!(select_manager(app, app, declared), Ok(Manager::Pnpm)) {
        let policy = child_policy(runner, app, Manager::Pnpm, registry_auth_env, false);
        runner.restrict_children(&policy);
    }
}

// `restrict_early` for the app that a check config belongs to. A config that cannot be read lists nothing here; what
// needs it says why.
pub fn restrict_from_config(runner: &mut dyn Runner, config_path: &Path, start: &Path) {
    let config = CheckConfig::load(config_path).ok().map(|(config, _)| config);
    let declared = config.as_ref().and_then(|config| Manager::parse(config.package_manager.as_deref()?));
    let listed = config.map(|config| config.registry_auth_env).unwrap_or_default();
    let app = crate::run::app_root_for(config_path, start).unwrap_or_else(|_| start.to_path_buf());
    restrict_early(runner, &app, declared, &listed);
}

// `restrict_early` for a command that is told no app: a package script starts it in the folder of its own.
pub fn restrict_from_current_dir(runner: &mut dyn Runner) {
    if let Ok(dir) = std::env::current_dir() {
        restrict_from_config(runner, &dir.join(DEFAULT_CONFIG_PATH), &dir);
    }
}

// `restrict_early` for a scenario's app, found where `candidate::resolve` looks for it. The disk tells the checkout,
// because the git that `resolve` asks is one of the commands these rules are for.
pub fn restrict_from_scenario(runner: &mut dyn Runner, scenario_path: &Path) {
    let Ok((scenario, _)) = Scenario::load(scenario_path) else {
        return restrict_from_current_dir(runner);
    };
    let folder = || std::path::absolute(scenario_path).ok()?.parent()?.canonicalize().ok();
    let checkout = match &scenario.candidate.worktree {
        Some(worktree) => Some(PathBuf::from(worktree)),
        None => folder().map(|dir| crate::candidate::checkout_root(&dir).unwrap_or(dir)),
    };
    if let Some(checkout) = checkout {
        let app = checkout.join(&scenario.candidate.project_root);
        restrict_early(runner, &app, None, &scenario.deps.registry_auth_env);
    }
}

const PNPM_SETTINGS: &str = "pnpm-workspace.yaml";

// The names that a pnpm app's own settings files read as a plain `${NAME}`: those of the two .npmrc files, and those of
// pnpm-workspace.yaml. A file that cannot be read names none; pnpm says so itself.
fn settings_names(project_root: &Path) -> (Vec<String>, Vec<String>) {
    let top = node_pin::workspace_root(project_root);
    let names = |path: PathBuf| {
        let text = read_file(&path).ok().and_then(|raw| String::from_utf8(raw).ok()).unwrap_or_default();
        text.lines()
            .filter(|line| !line.trim_start().starts_with(['#', ';']))
            .flat_map(env_reference)
            .collect::<Vec<_>>()
    };
    let mut npmrc = names(project_root.join(".npmrc"));
    if top != project_root {
        npmrc.extend(names(top.join(".npmrc")));
    }
    (npmrc, names(top.join(PNPM_SETTINGS)))
}

// What a child gets for such a name when it is hidden from it. Without the name, pnpm 9 and 10 ignore the whole .npmrc,
// and pnpm 10 and later exit 1 for pnpm-workspace.yaml, there from 12.23 on for an empty value too.
fn stand_ins(project_root: &Path) -> Vec<(String, &'static str)> {
    let (npmrc, workspace) = settings_names(project_root);
    let filled = workspace.iter().map(|name| (name.clone(), "withheld-by-qaren"));
    let empty = npmrc.iter().filter(|name| !workspace.contains(name)).map(|name| (name.clone(), ""));
    filled.chain(empty).collect()
}

// What QaReN sets on the children of an app, in lower case: hiding such a name would take the setting away again.
const SET_BY_QAREN: [&str; 27] = [
    "adb_local_transport_max_port",
    "adb_server_socket",
    "adb_vendor_keys",
    "android_serial",
    "bash_env",
    "ci",
    "corepack_enable_auto_pin",
    "corepack_enable_download_prompt",
    "corepack_enable_network",
    "corepack_enable_project_spec",
    "debug",
    "excluded_archs",
    "expo_no_telemetry",
    "expo_offline",
    "expo_unstable_bonjour",
    "git_literal_pathspecs",
    "gradle_opts",
    "lc_all",
    "no_color",
    "node_options",
    "node_path",
    "npm_config_node_options",
    "npm_config_script_shell",
    "rct_no_launch_packager",
    "react_native_packager_hostname",
    "typesafe_api_key",
    "tz",
];

// A pnpm app's children never see a listed name in a build, so a name they cannot run without must not be listed.
pub fn check_listed_names(manager: Manager, registry_auth_env: &[String]) -> Result<(), Failure> {
    if manager == Manager::Npm {
        return Ok(());
    }
    let why = |name: &String| {
        let lower = name.to_ascii_lowercase();
        if crate::redact::NEVER_KEPT.contains(&name.as_str()) {
            Some("every program needs it")
        } else if SET_BY_QAREN.contains(&lower.as_str())
            || lower == "pnpm_config_verify_deps_before_run"
            || lower.starts_with("qaren_")
        {
            Some("QaReN sets it itself on the programs it starts")
        } else {
            None
        }
    };
    match registry_auth_env.iter().find_map(|name| Some((name, why(name)?))) {
        None => Ok(()),
        Some((name, why)) => Err(Failure::new(
            "validate",
            FailureCode::ScenarioInvalid,
            format!("`registryAuthEnv` lists {name}, which QaReN cannot keep from Metro and the builds of a pnpm app: {why}"),
            format!("remove {name} from `registryAuthEnv` in .qaren/config.yaml and give the registry login a variable of its own, then run the same command again"),
        )),
    }
}

// The variables the app's .npmrc reads registry auth from.
pub fn registry_auth_names(project_root: &Path) -> Result<Vec<String>, Failure> {
    Ok(app_npmrc(project_root)?.map(|text| npmrc_auth_names(&text)).unwrap_or_default())
}

// A pull request that receives no registry variable but whose .npmrc needs one: its install would fail later without
// saying why.
pub fn check_withheld_registry_auth(
    project_root: &Path,
    outside: &crate::worktree::Outside,
) -> Result<(), Failure> {
    let names = registry_auth_names(project_root)?;
    let Some(name) = names.first() else {
        return Ok(());
    };
    Err(Failure::new(
        "validate",
        FailureCode::RegistryAuthWithheld,
        format!(
            "the app's .npmrc reads registry auth from ${{{name}}}, and {}; QaReN gives its npm install no registry variable, because its own .npmrc can send one to any server",
            outside.why
        ),
        outside.next.as_str(),
    ))
}

// The same for a pnpm app, whose settings files may read such a name for anything, not only for a login. A name that is
// not set withholds nothing.
pub fn check_withheld_pnpm_settings(
    runner: &mut dyn Runner,
    project_root: &Path,
    policy: &ChildPolicy,
    outside: &crate::worktree::Outside,
) -> Result<(), Failure> {
    let (npmrc, workspace) = settings_names(project_root);
    let withheld = |names: Vec<String>, runner: &dyn Runner| {
        names.into_iter().find(|name| {
            policy.withholds_from_outside(name) && runner.env_var_os(name).is_some_and(|value| !value.is_empty())
        })
    };
    let found = match withheld(npmrc, runner) {
        Some(name) => Some((name, ".npmrc")),
        // pnpm 9 reads no settings there, and an unknown pnpm proves nothing.
        None => match withheld(workspace, runner) {
            Some(name) if pnpm_major(runner, project_root).is_some_and(|major| major >= 10) => Some((name, PNPM_SETTINGS)),
            _ => None,
        },
    };
    let Some((name, file)) = found else {
        return Ok(());
    };
    Err(Failure::new(
        "validate",
        FailureCode::RegistryAuthWithheld,
        format!(
            "the {file} of this app reads ${{{name}}}, and {}; QaReN gives its pnpm install no registry variable, because its own settings can send one to any server",
            outside.why
        ),
        outside.next.as_str(),
    ))
}

fn pnpm_major(runner: &mut dyn Runner, project_root: &Path) -> Option<u32> {
    let version = runner.run(&CmdSpec::new("pnpm-version", "pnpm", &["--version"], 60).cwd(project_root));
    let major = version.stdout.trim().split('.').next()?;
    major.parse().ok().filter(|_| version.ok())
}

fn env_reference(value: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else { break };
        let inner = &after[..end];
        // Any variable name counts, reserved ones too: whether the install may receive it is decided apart.
        // `${NAME:-default}` and `${NAME-default}` have a fallback, so the variable is not required.
        let mut bytes = inner.bytes();
        let variable = bytes.next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
            && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if variable {
            names.push(inner.to_string());
        }
        rest = &after[end + 1..];
    }
    names
}

fn npmrc_auth_names(text: &str) -> Vec<String> {
    let mut names = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with(['#', ';']) {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let setting = key.rsplit(':').next().unwrap_or(key);
        if matches!(
            setting,
            "_authToken" | "_auth" | "_password" | "username" | "email" | "certfile" | "keyfile"
        ) {
            names.extend(env_reference(value));
        }
    }
    names
}

fn unreadable_npmrc(project_root: &Path, why: &str) -> Failure {
    Failure::new(
        "validate",
        FailureCode::CandidateUnavailable,
        format!(
            "QaReN cannot tell which registry auth {} would need: {}/.npmrc is not usable ({why})",
            project_root.display(),
            project_root.display()
        ),
        "make .npmrc a readable file of the app's own (not a link), then run the same command again",
    )
}

// The app's own registry settings file: absent is no setting; a link, a non-file or an unreadable file proves
// nothing about what the install would read, so it refuses instead of counting as no references.
fn app_npmrc(project_root: &Path) -> Result<Option<String>, Failure> {
    let path = project_root.join(".npmrc");
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(unreadable_npmrc(project_root, &format!("{:?}", error.kind()))),
    };
    if !meta.file_type().is_file() {
        return Err(unreadable_npmrc(project_root, "it is a link or not a regular file"));
    }
    read_file(&path)
        .and_then(|bytes| String::from_utf8(bytes).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidData)))
        .map(Some)
        .map_err(|error| unreadable_npmrc(project_root, &format!("{:?}", error.kind())))
}

// A direct `${NAME}` in the app's own registry auth settings that this run would not pass, or that it would pass
// but the environment does not set: the install would fail later without saying why. Only names are read; values
// are never printed and user files are not opened. A name set to the empty string counts as set.
pub fn check_registry_auth(
    runner: &dyn Runner,
    project_root: &Path,
    manager: Manager,
    registry_auth_env: &[String],
) -> Result<(), Failure> {
    if manager == Manager::Pnpm {
        return Ok(());
    }
    let Some(text) = app_npmrc(project_root)? else {
        return Ok(());
    };
    let names = npmrc_auth_names(&text);
    // Granted exactly as an install child would be: a listed name that the child really receives.
    match names.iter().cloned().find(|name| {
        !crate::redact::registry_grant(
            NPM_INSTALL_LABEL,
            std::ffi::OsStr::new(name),
            registry_auth_env,
        )
    }) {
        Some(name) => {
            // The model key, private QA inputs and QaReN's own test fixtures never reach an install, listed or not.
            let reserved = !crate::redact::valid_registry_auth_env_name(&name)
                || crate::redact::fixture_env(&name.to_ascii_uppercase().into_bytes());
            let (why, next) = if reserved {
                (
                    "a name QaReN keeps for its own use and never passes to an install, even when listed".to_string(),
                    "read the token in the app's .npmrc from another variable, list that name in `registryAuthEnv` in .qaren/config.yaml, then run the same command again".to_string(),
                )
            } else {
                (
                    "which `registryAuthEnv` does not list".to_string(),
                    format!("add {name} to `registryAuthEnv` in .qaren/config.yaml, then run the same command again"),
                )
            };
            Err(Failure::new(
                "validate",
                FailureCode::RegistryAuthNotListed,
                format!(
                    "the app's .npmrc reads registry auth from ${{{name}}}, {why}, so the npm install would not receive it"
                ),
                next,
            ))
        }
        None => match names.into_iter().find(|name| runner.env_var_os(name).is_none()) {
            Some(name) => Err(Failure::new(
                "prereqs",
                FailureCode::PrereqMissing,
                format!(
                    "the app's .npmrc reads registry auth from ${{{name}}}, which `registryAuthEnv` lists but this environment does not set, so the npm install would fail"
                ),
                format!("set {name} in the environment that runs qaren, then run the same command again"),
            )),
            None => Ok(()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{check_listed_names, pnpm_named, Manager};
    use crate::test_tmp::TestDir;

    // A listed name can be hidden from a child, which would undo what doctor sets on its pnpm test.
    #[test]
    fn pnpm_listed_names_cannot_take_the_corepack_project_setting() {
        let listed = ["COREPACK_ENABLE_PROJECT_SPEC".to_string()];
        assert!(check_listed_names(Manager::Pnpm, &listed).is_err());
    }

    #[test]
    fn pnpm_named_takes_the_nearest_plain_version_up_to_the_workspace_root() {
        let root = TestDir::new("qaren-pnpm-named");
        let workspace = root.join("repo");
        let app = workspace.join("apps/app");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(
            workspace.join("pnpm-workspace.yaml"),
            "packages:\n  - apps/*\n",
        )
        .unwrap();
        let package = |dir: &std::path::Path, body: &str| {
            std::fs::write(dir.join("package.json"), body).unwrap();
        };

        let named_for_app = || pnpm_named(&app).unwrap();
        package(&app, r#"{"name":"app"}"#);
        package(&root, r#"{"packageManager":"pnpm@9.0.0"}"#);
        package(&workspace, r#"{"name":"repo"}"#);
        assert_eq!(named_for_app(), None);

        package(&workspace, r#"{"packageManager":"pnpm@10.34.5"}"#);
        assert_eq!(named_for_app().as_deref(), Some("10.34.5"));

        package(&app, r#"{"packageManager":"pnpm@11.5.2"}"#);
        assert_eq!(named_for_app().as_deref(), Some("11.5.2"));

        for named in [
            r#""pnpm@^11""#,
            r#""pnpm@https://example.com/pnpm.tgz""#,
            "11",
            r#""npm@11.6.0""#,
        ] {
            package(&app, &format!(r#"{{"packageManager":{named}}}"#));
            assert_eq!(named_for_app(), None, "{named}");
        }

        // The workspace still names a version, which must not stand in for a file nobody could read.
        package(&app, "{");
        let cause = pnpm_named(&app).unwrap_err();
        assert!(cause.ends_with("apps/app/package.json is not valid JSON"), "{cause}");
        std::fs::remove_file(app.join("package.json")).unwrap();
        std::fs::create_dir(app.join("package.json")).unwrap();
        let cause = pnpm_named(&app).unwrap_err();
        assert!(cause.ends_with("apps/app/package.json: not a regular file"), "{cause}");
        std::fs::remove_dir(app.join("package.json")).unwrap();
        assert_eq!(named_for_app().as_deref(), Some("10.34.5"));
        package(&workspace, "[");
        let cause = pnpm_named(&app).unwrap_err();
        assert!(cause.ends_with("repo/package.json is not valid JSON"), "{cause}");
    }
}
