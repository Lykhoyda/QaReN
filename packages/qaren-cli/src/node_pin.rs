// The Node that pnpm installed because an app asks for one in package.json. It counts only when pnpm-lock.yaml, pnpm's
// own record of its last install and the linked folder all say the same version. `use-node-version` and
// `executionEnv` are not read: pnpm fetches and proves that Node itself, inside `exec`.
use crate::package_manager::read_file;
use serde::Deserialize;
use serde_yaml::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodePin {
    // The app asks for no Node: the computer's runs.
    None,
    // The folder that holds the installed `node`.
    Folder(PathBuf),
    // The app asks for a Node that is not proven to be installed, and why.
    Unusable(String),
}

// The folder pnpm treats as the workspace root: the nearest with a pnpm-workspace.yaml, the app's own included.
pub(crate) fn workspace_root(project_root: &Path) -> &Path {
    project_root
        .ancestors()
        .find(|dir| dir.join(WORKSPACE).is_file())
        .unwrap_or(project_root)
}

const WORKSPACE: &str = "pnpm-workspace.yaml";

// A file that is there and cannot be read, which is not the same as one that names nothing.
struct Unreadable;

pub fn read(project_root: &Path) -> NodePin {
    let top = workspace_root(project_root);
    // An app with a lockfile of its own has a record of its own, and the workspace root has another.
    let home = if record(project_root).is_some() { project_root } else { top };
    let key = project_root.strip_prefix(home).unwrap_or(Path::new(""));
    let key = if key.as_os_str().is_empty() { ".".into() } else { key.to_string_lossy() };
    for (dir, at, key) in [(project_root, home, key.as_ref()), (top, top, ".")] {
        match pin_of(dir, at, key, top) {
            NodePin::None => {}
            found => return found,
        }
    }
    NodePin::None
}

fn pin_of(dir: &Path, at: &Path, key: &str, top: &Path) -> NodePin {
    let Ok(said) = requested(dir, top) else {
        return NodePin::Unusable(
            "package.json cannot be read, so it is not known whether it asks for a Node".into(),
        );
    };
    let lock = at.join(crate::package_manager::PNPM_LOCK);
    let have = record(at).map_or(Ok(None), |record| named(&record, key));
    let want = if lock.exists() {
        named(&lock, key)
    } else {
        // pnpm 11 can work without a lockfile; its record is then the only list.
        have.as_ref().cloned().map_err(|_| Unreadable)
    };
    let asked = said
        .as_ref()
        .or(want.as_ref().ok().and_then(Option::as_ref))
        .or(have.as_ref().ok().and_then(Option::as_ref));
    let Some(asked) = asked else {
        return NodePin::None;
    };
    let (Ok(want), Ok(have)) = (&want, &have) else {
        return NodePin::Unusable(format!(
            "{} is wanted, and pnpm-lock.yaml or pnpm's record of the last install cannot be read",
            shown(asked)
        ));
    };
    let Some(version) = have.as_ref().filter(|_| want == have) else {
        return NodePin::Unusable(if want.is_none() && have.is_none() {
            format!("package.json asks for {}, and pnpm-lock.yaml does not name it", shown(asked))
        } else {
            let name = |version: &Option<String>| version.as_deref().map_or("no runtime".into(), shown);
            format!("{} is wanted and {} is installed", name(want), name(have))
        });
    };
    // pnpm 12.30 and later links it into the first of these. The place behind the link differs with each pnpm's store.
    let linked = ["node_modules/.pnpm-tools/node", "node_modules/node"]
        .iter()
        .filter_map(|link| dir.join(link).canonicalize().ok())
        .find(|real| {
            let own = read_file(&real.join("package.json"))
                .ok()
                .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok());
            own.is_some_and(|own| {
                own["name"] == "node"
                    && own["version"].as_str().is_some_and(|own| version.strip_prefix(RUNTIME) == Some(own))
            }) && startable(&real.join("bin/node"))
        });
    match linked {
        Some(real) => NodePin::Folder(real.join("bin")),
        None => NodePin::Unusable(format!(
            "the lockfile's {} is not what node_modules holds, or it cannot be started",
            shown(version)
        )),
    }
}

const RUNTIME: &str = "runtime:";

// pnpm 12's second lockfile format writes `tool:` for what every other file calls `runtime:`.
fn as_node(version: &str) -> Option<String> {
    let number = version.strip_prefix("tool:").or(version.strip_prefix(RUNTIME))?;
    Some(format!("{RUNTIME}{number}"))
}

// A pull request writes these versions, and they reach the receipt.
fn shown(version: &str) -> String {
    let plain = version.len() <= 64
        && version.bytes().all(|b| b.is_ascii_alphanumeric() || b".:-+^~<>=*| ".contains(&b));
    if plain { version.into() } else { "a Node".into() }
}

fn startable(node: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    // SAFETY: access only reads the path, which ends in a zero byte and outlives the call.
    node.is_file()
        && std::ffi::CString::new(node.as_os_str().as_bytes())
            .is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0)
}

const GROUPS: [&str; 3] = ["dependencies", "devDependencies", "optionalDependencies"];

// The Node that package.json asks pnpm to install.
fn requested(dir: &Path, top: &Path) -> Result<Option<String>, Unreadable> {
    // Any other value is the project's wish for the computer's Node.
    let switched_off = yaml(&top.join(WORKSPACE)).is_ok_and(|settings| {
        settings
            .and_then(|settings| settings.get("runtimeOnFail")?.as_str().map(|value| value != "download"))
            .unwrap_or(false)
    });
    if switched_off {
        return Ok(None);
    }
    let own: serde_json::Value = match read_file(&dir.join("package.json")) {
        Ok(raw) => serde_json::from_slice(&raw).map_err(|_| Unreadable)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Unreadable),
    };
    let engine = ["devEngines", "engines"]
        .iter()
        .flat_map(|field| match own.get(field).and_then(|engines| engines.get("runtime")) {
            Some(serde_json::Value::Array(list)) => list.iter().collect::<Vec<_>>(),
            Some(one) => vec![one],
            None => Vec::new(),
        })
        .find(|runtime| runtime["name"] == "node" && runtime["onFail"] == "download");
    if let Some(engine) = engine {
        return Ok(Some(format!("{RUNTIME}{}", engine["version"].as_str().unwrap_or("*"))));
    }
    let dependency = GROUPS.iter().rev().find_map(|group| own.get(group)?.get("node")?.as_str());
    Ok(dependency.and_then(as_node))
}

// pnpm's record of what its last install put into node_modules. pnpm 12 keeps it in another folder when the app moves
// its package store, and .modules.yaml says where.
fn record(dir: &Path) -> Option<PathBuf> {
    let modules = dir.join("node_modules");
    let usual = modules.join(".pnpm/lock.yaml");
    if usual.exists() {
        return Some(usual);
    }
    let moved = yaml(&modules.join(".modules.yaml")).ok().flatten()?;
    let moved = modules.join(moved.get("virtualStoreDir")?.as_str()?).join("lock.yaml");
    moved.exists().then_some(moved)
}

#[derive(Deserialize)]
struct Lock {
    importers: Option<BTreeMap<String, Value>>,
    // The second format's word for the same list.
    projects: Option<BTreeMap<String, Value>>,
}

// The runtime `node` that a lockfile names for the project `key`.
fn named(lock: &Path, key: &str) -> Result<Option<String>, Unreadable> {
    let raw = match read_file(lock) {
        Ok(raw) => String::from_utf8(raw).map_err(|_| Unreadable)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Unreadable),
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    // pnpm 11 and 12 can put a document of their own in front of the app's, so the last one counts.
    let mut last = None;
    for document in serde_yaml::Deserializer::from_str(&raw) {
        last = Some(Lock::deserialize(document).map_err(|_| Unreadable)?);
    }
    let projects = last.and_then(|lock| lock.importers.or(lock.projects)).ok_or(Unreadable)?;
    Ok(projects.get(key).and_then(|project| {
        GROUPS.iter().rev().find_map(|group| {
            let node = project.get(group)?.get("node")?;
            as_node(node.as_str().or_else(|| node.get("version")?.as_str())?)
        })
    }))
}

fn yaml(path: &Path) -> Result<Option<Value>, Unreadable> {
    match read_file(path) {
        Ok(raw) => serde_yaml::from_slice(&raw).map(Some).map_err(|_| Unreadable),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Unreadable),
    }
}
