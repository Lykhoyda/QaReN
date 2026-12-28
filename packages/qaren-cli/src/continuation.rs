// Kept-app continuation: a `check --continue-from <run-id>` whose walk starts on the app process an earlier check
// left running on an iOS simulator, an Android emulator or a USB Android device. This module owns what a check
// records about that process, whether a later check may continue on it, and the reasons it may not. Adapters only
// gather the observations.

use crate::failure::{Failure, FailureCode};
use crate::redact::OutputText;
use crate::runrecord::RunRecord;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};

pub const CONTINUE_FROM_FLAG: &str = "--continue-from";
pub const RELAUNCH_FLAG: &str = "--relaunch-if-unproven";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub from_run: String,
    // Launch as today, instead of refusing, when the decision before the walk is not Continue.
    pub relaunch_if_unproven: bool,
}

// The flags a check was given that bear on continuation, for the usage rules.
#[derive(Debug, Clone, Copy, Default)]
pub struct Flags {
    pub continue_from: bool,
    pub relaunch_if_unproven: bool,
    pub fresh_install: bool,
    pub restart_device: bool,
    pub installed_app: bool,
}

// A usage error for a flag set continuation cannot honour, before anything runs.
pub fn usage_conflict(verb: &str, flags: Flags) -> Option<String> {
    if flags.relaunch_if_unproven && !flags.continue_from {
        return Some(format!(
            "{RELAUNCH_FLAG} is only valid with {CONTINUE_FROM_FLAG} <run-id>"
        ));
    }
    if !flags.continue_from {
        return None;
    }
    if verb != "check" {
        return Some(format!("{CONTINUE_FROM_FLAG} is only valid for check"));
    }
    // Each of these replaces, restarts or bypasses the kept app before the walk.
    let ending = [
        (flags.fresh_install, "--fresh-install"),
        (flags.restart_device, "--restart-device"),
        (flags.installed_app, "--installed-app"),
    ];
    ending.iter().find(|(set, _)| *set).map(|(_, flag)| {
        format!("{CONTINUE_FROM_FLAG} keeps the running app; it cannot be combined with {flag}")
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessIdentity {
    pub pid: i32,
    pub birth_seconds: u64,
    pub birth_micros: u64,
    // Holds the simulator's data path and the app's install container.
    pub executable: String,
}

// An Android app process: a pid is reused across boots and start ticks count from boot, so the boot id joins them;
// the base APK says which install the process runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AndroidProcessIdentity {
    pub pid: i32,
    // Field 22 of /proc/<pid>/stat: clock ticks since boot when the process started.
    pub start_ticks: u64,
    pub boot_id: String,
    pub apk_path: String,
    pub apk_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum AppIdentity {
    // An iOS app process; the tag is the one 2.6.0 wrote, so its records still load.
    Known(ProcessIdentity),
    KnownAndroid(AndroidProcessIdentity),
    // The app was running but its identity could not be read consistently.
    Unknown,
    NotRunning,
}

impl AppIdentity {
    pub fn pid(&self) -> Option<i32> {
        match self {
            AppIdentity::Known(identity) => Some(identity.pid),
            AppIdentity::KnownAndroid(identity) => Some(identity.pid),
            AppIdentity::Unknown | AppIdentity::NotRunning => None,
        }
    }

    pub fn is_known(&self) -> bool {
        self.pid().is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceFingerprint {
    pub git_sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lockfile_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_fingerprint: Option<String>,
    // The manager whose lockfile was hashed; absent for pnpm, so a pnpm source compares as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<crate::package_manager::Manager>,
}

impl SourceFingerprint {
    pub fn of(candidate: &crate::candidate::Candidate) -> Self {
        Self {
            git_sha: candidate.git_sha.clone(),
            lockfile_sha256: candidate.lockfile_sha256.clone(),
            worktree_fingerprint: candidate
                .worktree_fingerprint
                .as_ref()
                .map(|fingerprint| fingerprint.digest().to_string()),
            package_manager: candidate.package_manager,
        }
    }
}

// Runtime input names and whether any was SECRET; never their values. verifiers holds a keyed digest of each
// value, so a later check can prove it masks the same values without the record holding them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InputRecord {
    pub names: Vec<String>,
    pub strict: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub verifiers: BTreeMap<String, String>,
}

// The verifier key lives beside the run folders, never inside one: a shared run.json then cannot be checked
// against guessed values, which matters for an email or a short code.
const VERIFIER_KEY_FILE: &str = ".continuation-input-key";
const VERIFIER_KEY_LEN: usize = 32;

pub type VerifierKey = [u8; VERIFIER_KEY_LEN];

// This home's verifier key, created once. None when it cannot be read or made; every value then counts as
// unverified, so a continuation refuses rather than trusting a name alone.
pub fn verifier_key(runs_root: &Path) -> Option<VerifierKey> {
    let path = runs_root.join(VERIFIER_KEY_FILE);
    if let Some(key) = read_verifier_key(&path) {
        return Some(key);
    }
    std::fs::create_dir_all(runs_root).ok()?;
    let mut key = [0u8; VERIFIER_KEY_LEN];
    {
        use std::io::Read;
        std::fs::File::open("/dev/urandom")
            .and_then(|mut random| random.read_exact(&mut key))
            .ok()?;
    }
    // Written whole under a private name, then linked into place: a concurrent reader never sees a partial key,
    // and the first writer's key wins.
    let staged = runs_root.join(format!(
        "{VERIFIER_KEY_FILE}.{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos())
    ));
    let written = {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&staged)
            .and_then(|mut file| file.write_all(&key).and_then(|()| file.sync_all()))
    };
    let linked = written.and_then(|()| std::fs::hard_link(&staged, &path));
    let _ = std::fs::remove_file(&staged);
    match linked {
        Ok(()) => Some(key),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => read_verifier_key(&path),
        Err(_) => None,
    }
}

fn read_verifier_key(path: &Path) -> Option<VerifierKey> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() != VERIFIER_KEY_LEN as u64 {
        return None;
    }
    std::fs::read(path).ok()?.try_into().ok()
}

fn hmac_sha256(key: &VerifierKey, message: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut inner_pad = [0x36u8; 64];
    let mut outer_pad = [0x5cu8; 64];
    for (index, byte) in key.iter().enumerate() {
        inner_pad[index] ^= byte;
        outer_pad[index] ^= byte;
    }
    let inner = Sha256::new()
        .chain_update(inner_pad)
        .chain_update(message)
        .finalize();
    Sha256::new()
        .chain_update(outer_pad)
        .chain_update(inner)
        .finalize()
        .into()
}

pub fn input_verifier(key: &VerifierKey, name: &str, value: &str) -> String {
    let mut message = b"qaren/continuation-input/1\0".to_vec();
    message.extend_from_slice(name.as_bytes());
    message.push(0);
    message.extend_from_slice(value.as_bytes());
    hmac_sha256(key, &message)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

impl InputRecord {
    // The verifiers for every recorded name whose value is known; with no key, none, so no later check can
    // continue from this run with inputs.
    pub fn verify_values(
        &mut self,
        key: Option<&VerifierKey>,
        value_of: impl Fn(&str) -> Option<String>,
    ) {
        self.verifiers = match key {
            None => BTreeMap::new(),
            Some(key) => self
                .names
                .iter()
                .filter_map(|name| {
                    value_of(name).map(|value| (name.clone(), input_verifier(key, name, &value)))
                })
                .collect(),
        };
    }
}

// What a check leaves in run.json about the app process its walk ended on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppProcessRecord {
    pub device: String,
    pub app_id: String,
    pub identity: AppIdentity,
    pub metro_port: u16,
    pub app_root: PathBuf,
    pub source: SourceFingerprint,
    #[serde(default)]
    pub inputs: InputRecord,
    // Value-free: the run saw or typed private text a continued check cannot mask, so that check sends no screen
    // to Jev and withholds media and screen text.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub private_history: bool,
    // Value-free: the run, or one it continued from, answered app requests from fixture files, which the app may
    // still hold and print, so a check continuing from it withholds its logs and command output too.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub answered_requests: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    NoAppRecord,
    SourceNotFinished,
    AppIdentityUnknown,
    OtherDevice,
    OtherApp,
    OtherMetroPort,
    OtherAppRoot,
    SourceChanged,
    AppNotRunning,
    AppProcessChanged,
    BuildChanged,
    // Android: the kept app asked this check's Metro for a bundle, which resets its JavaScript in the same process.
    AppReloaded,
    // Android: this check's Metro request count could not be read, so a reload cannot be ruled out.
    AppReloadUnknown,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::NoAppRecord => "no_app_record",
            Reason::SourceNotFinished => "source_not_finished",
            Reason::AppIdentityUnknown => "app_identity_unknown",
            Reason::OtherDevice => "other_device",
            Reason::OtherApp => "other_app",
            Reason::OtherMetroPort => "other_metro_port",
            Reason::OtherAppRoot => "other_app_root",
            Reason::SourceChanged => "source_changed",
            Reason::AppNotRunning => "app_not_running",
            Reason::AppProcessChanged => "app_process_changed",
            Reason::BuildChanged => "build_changed",
            Reason::AppReloaded => "app_reloaded",
            Reason::AppReloadUnknown => "app_reload_unknown",
        }
    }

    fn explanation(self) -> &'static str {
        match self {
            Reason::NoAppRecord => "the source run recorded no app process to continue",
            Reason::SourceNotFinished => "the source run is still running",
            Reason::AppIdentityUnknown => "the app process could not be identified by pid, start time and installed app",
            Reason::OtherDevice => "this check runs on another device than the source run",
            Reason::OtherApp => "this check's app id differs from the source run's",
            Reason::OtherMetroPort => "this check's Metro port differs from the one the kept app loaded from",
            Reason::OtherAppRoot => "this check runs from another app folder than the source run",
            Reason::SourceChanged => "the app's source (commit, lockfile or working-tree changes) differs from the source run's",
            Reason::AppNotRunning => "the app the source run left is no longer running",
            Reason::AppProcessChanged => "the running app is a different process than the one the source run left",
            Reason::BuildChanged => "the installed app differs from the build this check selected",
            Reason::AppReloaded => "the kept app asked this check's Metro for a new bundle, which resets its JavaScript state",
            Reason::AppReloadUnknown => "QaReN could not read whether the kept app asked this check's Metro for a new bundle",
        }
    }
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Continue,
    Unproven(Reason),
}

// What this check observed just before it would launch the app.
#[derive(Debug, Clone)]
pub struct Observed<'a> {
    pub device: &'a str,
    pub app_id: &'a str,
    pub metro_port: u16,
    pub app_root: &'a Path,
    pub source: &'a SourceFingerprint,
    pub running: &'a AppIdentity,
    // The installed bundle hashes to the artifact this check selected.
    pub bundle_matches: bool,
}

// Ordered from what the check was asked to run, to the process, to the build: the first difference names
// the reason. The process is compared before the build because a reinstall also replaces the process.
pub fn decide(recorded: &AppProcessRecord, now: &Observed) -> Decision {
    let unproven = Decision::Unproven;
    if recorded.device != now.device {
        return unproven(Reason::OtherDevice);
    }
    if recorded.app_id != now.app_id {
        return unproven(Reason::OtherApp);
    }
    if recorded.metro_port != now.metro_port {
        return unproven(Reason::OtherMetroPort);
    }
    if recorded.app_root != now.app_root {
        return unproven(Reason::OtherAppRoot);
    }
    if &recorded.source != now.source {
        return unproven(Reason::SourceChanged);
    }
    match &recorded.identity {
        AppIdentity::Unknown => return unproven(Reason::AppIdentityUnknown),
        AppIdentity::NotRunning => return unproven(Reason::AppNotRunning),
        AppIdentity::Known(_) | AppIdentity::KnownAndroid(_) => {}
    }
    match now.running {
        AppIdentity::NotRunning => return unproven(Reason::AppNotRunning),
        AppIdentity::Unknown => return unproven(Reason::AppIdentityUnknown),
        running if running != &recorded.identity => return unproven(Reason::AppProcessChanged),
        _ => {}
    }
    if !now.bundle_matches {
        return unproven(Reason::BuildChanged);
    }
    Decision::Continue
}

pub fn unproven_failure(
    phase: &str,
    from_run: &str,
    reason: Reason,
    relaunch_offered: bool,
) -> Failure {
    let fix = match reason {
        Reason::NoAppRecord
        | Reason::AppNotRunning
        | Reason::AppProcessChanged
        | Reason::AppReloaded
        | Reason::AppReloadUnknown => {
            "re-run the plan that reaches this screen without --continue-from, then continue from that run"
        }
        Reason::SourceNotFinished => "wait for the source run to finish, then re-run",
        Reason::AppIdentityUnknown => {
            "re-run where the app's process can be read (iOS: an unsandboxed shell; Android: adb answers, and one profile runs the app), or re-run the journey without --continue-from"
        }
        Reason::OtherDevice => "drop --device, or pass the source run's device",
        Reason::OtherApp | Reason::OtherAppRoot | Reason::OtherMetroPort => {
            "run from the same app folder and config as the source run"
        }
        Reason::SourceChanged => {
            "restore the source run's commit and working tree, or re-run the journey without --continue-from"
        }
        Reason::BuildChanged => {
            "re-run the journey without --continue-from so the new build is installed and launched"
        }
    };
    let next = if relaunch_offered {
        format!("{fix}; or add {RELAUNCH_FLAG} to launch the app afresh (the walk then starts on a new app session)")
    } else {
        fix.to_string()
    };
    Failure::new(
        phase,
        FailureCode::ContinuationUnproven,
        format!(
            "cannot continue from run {from_run}: {} ({reason})",
            reason.explanation()
        ),
        next,
    )
}

// A source run this check cannot continue from, with the refusal it gives unless --relaunch-if-unproven.
#[derive(Debug)]
pub struct Unproven {
    pub reason: Reason,
    pub failure: Failure,
}

// The source run, readable and finished, with the app process it recorded.
pub fn source_process(runs_root: &Path, from_run: &str) -> Result<AppProcessRecord, Unproven> {
    let unproven = |reason| Unproven {
        reason,
        failure: unproven_failure("preflight", from_run, reason, true),
    };
    let record = RunRecord::load(runs_root, from_run).map_err(|load| {
        let mut refused = unproven(Reason::NoAppRecord);
        refused.failure.evidence.push(load.detail);
        refused
    })?;
    if record.mock.is_some() {
        return Err(Unproven {
            reason: Reason::NoAppRecord,
            failure: Failure {
                detail: OutputText::from_output(
                    "A mocked check cannot be continued. Start a new check and name its scenario explicitly.",
                ),
                ..crate::mock_scenario::failure(
                    "preflight",
                    crate::mock_scenario::UNSUPPORTED,
                )
            },
        });
    }
    if record.terminal.is_none() && record.held.is_none() {
        return Err(unproven(Reason::SourceNotFinished));
    }
    if record.terminal.as_ref().is_some_and(|terminal| terminal.cancelled) {
        let mut refused = unproven(Reason::NoAppRecord);
        refused.failure.evidence.push(OutputText::from_output(
            "the source run was cancelled, and a cancelled check is never continued from",
        ));
        return Err(refused);
    }
    record
        .app_process
        .ok_or_else(|| unproven(Reason::NoAppRecord))
}

// Every input name the source run declared must be exported for this run, so the values the source run
// put on screen are masked here too. A relaunch never bypasses this.
pub fn missing_inputs(recorded: &InputRecord, exported: impl Fn(&str) -> bool) -> Vec<String> {
    recorded
        .names
        .iter()
        .filter(|name| !exported(name))
        .cloned()
        .collect()
}

// Exported names whose value is not the one the source run typed, or that the source run left no verifier for.
// The source run's values may still be on screen, and only the exported values are masked, so a name alone
// never proves them.
pub fn changed_inputs(
    recorded: &InputRecord,
    key: Option<&VerifierKey>,
    value_of: impl Fn(&str) -> Option<String>,
) -> Vec<String> {
    recorded
        .names
        .iter()
        .filter(|name| {
            let Some(value) = value_of(name) else {
                return false;
            };
            key.is_none_or(|key| {
                recorded.verifiers.get(name.as_str()) != Some(&input_verifier(key, name, &value))
            })
        })
        .cloned()
        .collect()
}

pub fn inputs_changed_failure(from_run: &str, changed: &[String]) -> Failure {
    let vars: Vec<String> = changed
        .iter()
        .map(|name| format!("QAREN_INPUT_{name}"))
        .collect();
    Failure::new(
        "preflight",
        FailureCode::ContinuationInputsChanged,
        format!(
            "the values exported for {} could not be proven the same as the ones run {from_run} typed, so its values left on screen would not be masked",
            changed.join(", ")
        ),
        format!(
            "export {} with the same values as for run {from_run}, or re-run the journey without --continue-from",
            vars.join(", ")
        ),
    )
}

pub fn inputs_missing_failure(from_run: &str, missing: &[String]) -> Failure {
    let vars: Vec<String> = missing
        .iter()
        .map(|name| format!("QAREN_INPUT_{name}"))
        .collect();
    Failure::new(
        "preflight",
        FailureCode::ContinuationInputsMissing,
        format!(
            "run {from_run} typed runtime inputs this check must also know to mask them: {}",
            missing.join(", ")
        ),
        format!(
            "export {} with the same values as for run {from_run}, then re-run",
            vars.join(", ")
        ),
    )
}

// What this check would run against, fixed before the build is chosen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Here {
    pub device: String,
    pub app_id: String,
    pub metro_port: u16,
    pub app_root: PathBuf,
    pub source: SourceFingerprint,
}

impl Here {
    pub fn observed<'a>(&'a self, running: &'a AppIdentity, bundle_matches: bool) -> Observed<'a> {
        Observed {
            device: &self.device,
            app_id: &self.app_id,
            metro_port: self.metro_port,
            app_root: &self.app_root,
            source: &self.source,
            running,
            bundle_matches,
        }
    }
}

// A --continue-from check between reading its source run and deciding before launch. source holds the
// reason already known when the source run gave no app record and --relaunch-if-unproven was set.
#[derive(Debug, Clone)]
pub struct Pending {
    pub from_run: String,
    pub relaunch_if_unproven: bool,
    pub source: Result<AppProcessRecord, Reason>,
    pub here: Here,
}

impl Pending {
    pub fn continued(&self) -> Continuation {
        Continuation {
            from_run: self.from_run.clone(),
            state: State::Continued,
            reason: None,
            lost_at_line: None,
            lost_in_walk: false,
        }
    }

    // The opt-in covers only this decision before launch, because QaReN did not launch the kept process: a
    // change found before the walk ran on it still refuses, and one found mid-walk ends the continuation lost.
    pub fn unproven(&self, phase: &str, reason: Reason) -> Result<Continuation, Failure> {
        if self.relaunch_if_unproven {
            Ok(Continuation {
                from_run: self.from_run.clone(),
                state: State::Relaunched,
                reason: Some(reason),
                lost_at_line: None,
            lost_in_walk: false,
            })
        } else {
            Err(unproven_failure(phase, &self.from_run, reason, true))
        }
    }

    pub fn lost_after_continue(&self, phase: &str, reason: Reason) -> Failure {
        unproven_failure(phase, &self.from_run, reason, false)
    }

    pub fn kept(&self) -> Option<&AppIdentity> {
        match &self.source {
            Ok(AppProcessRecord { identity, .. }) if identity.is_known() => Some(identity),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    // QaReN chose the kept app over a fresh launch, and no later read showed it gone or replaced.
    Continued,
    // QaReN chose the kept app, which a later read showed was gone or replaced.
    Lost,
    // QaReN launched the app afresh under --relaunch-if-unproven.
    Relaunched,
}

// The receipt's and run.json's account of a --continue-from run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Continuation {
    pub from_run: String,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lost_at_line: Option<u64>,
    // Lost mid-walk at a line nothing recorded, such as when the events that named it were dropped.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lost_in_walk: bool,
}

impl Continuation {
    // A process change after QaReN chose the kept app: before the walk ran on it, or during the walk at the
    // line when one was recorded.
    pub fn lose(&mut self, in_walk: bool, lost_at_line: Option<u64>) {
        self.lose_for(Reason::AppProcessChanged, in_walk, lost_at_line);
    }

    pub fn lose_for(&mut self, reason: Reason, in_walk: bool, lost_at_line: Option<u64>) {
        self.state = State::Lost;
        self.reason = Some(reason);
        self.lost_at_line = lost_at_line;
        self.lost_in_walk = in_walk && lost_at_line.is_none();
    }

    // The one line a person reads after the verdict.
    pub fn summary(&self) -> String {
        let from = &self.from_run;
        let reload = match self.reason {
            Some(Reason::AppReloaded) => Some(
                "the kept app loaded a new bundle from this check's Metro, so its JavaScript state was reset",
            ),
            Some(Reason::AppReloadUnknown) => Some(
                "QaReN could not read whether the kept app loaded a new bundle from this check's Metro",
            ),
            _ => None,
        };
        match (self.state, self.reason, self.lost_at_line) {
            (State::Lost, _, _) if reload.is_some() && self.lost_in_walk => format!(
                "continued from {from}, but {} during the walk: the walk is not proven to have stayed on the kept app's state",
                reload.unwrap_or_default()
            ),
            (State::Lost, _, _) if reload.is_some() => format!(
                "not continued from {from}: {} before the walk ran on it",
                reload.unwrap_or_default()
            ),
            (State::Continued, _, _) => format!(
                "continued from {from}: QaReN kept that run's app process and its current screen, with no fresh launch; the app runs the JavaScript it loaded in that run"
            ),
            (State::Lost, _, Some(line)) => format!(
                "continued from {from}, but the kept app process was gone or replaced at line {line}: the rest of the walk did not run on the kept app"
            ),
            (State::Lost, _, None) if self.lost_in_walk => format!(
                "continued from {from}, but the kept app process was gone or replaced during the walk at a line QaReN could not place: the walk did not stay on the kept app"
            ),
            (State::Lost, Some(Reason::AppIdentityUnknown), None) => format!(
                "not continued from {from}: QaReN could not tell which process runs the kept app before the walk ran on it"
            ),
            (State::Lost, _, None) => format!(
                "not continued from {from}: the kept app process was gone or replaced before the walk ran on it"
            ),
            (State::Relaunched, reason, _) => format!(
                "relaunched instead of continuing from {from} ({}): the walk started on a fresh app session",
                reason.map_or("unproven", Reason::as_str)
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(pid: i32, birth: u64) -> ProcessIdentity {
        ProcessIdentity {
            pid,
            birth_seconds: birth,
            birth_micros: 7,
            executable: "/sim/data/Containers/Bundle/Application/X/TestApp.app/TestApp".into(),
        }
    }

    fn source() -> SourceFingerprint {
        SourceFingerprint {
            git_sha: "abc".into(),
            lockfile_sha256: Some("lock".into()),
            worktree_fingerprint: Some("tree".into()),
            package_manager: None,
        }
    }

    fn recorded() -> AppProcessRecord {
        AppProcessRecord {
            device: "UDID-1".into(),
            app_id: "com.example.app".into(),
            identity: AppIdentity::Known(identity(41, 1000)),
            metro_port: 8081,
            app_root: PathBuf::from("/repo/app"),
            source: source(),
            inputs: InputRecord::default(),
            private_history: false,
            answered_requests: false,
        }
    }

    struct Now {
        device: &'static str,
        app_id: &'static str,
        metro_port: u16,
        app_root: PathBuf,
        source: SourceFingerprint,
        running: AppIdentity,
        bundle_matches: bool,
    }

    impl Now {
        fn same() -> Self {
            Now {
                device: "UDID-1",
                app_id: "com.example.app",
                metro_port: 8081,
                app_root: PathBuf::from("/repo/app"),
                source: source(),
                running: AppIdentity::Known(identity(41, 1000)),
                bundle_matches: true,
            }
        }

        fn decide(&self, recorded: &AppProcessRecord) -> Decision {
            decide(
                recorded,
                &Observed {
                    device: self.device,
                    app_id: self.app_id,
                    metro_port: self.metro_port,
                    app_root: &self.app_root,
                    source: &self.source,
                    running: &self.running,
                    bundle_matches: self.bundle_matches,
                },
            )
        }
    }

    #[test]
    fn every_difference_names_its_reason() {
        let cases: Vec<(&str, Box<dyn Fn(&mut Now, &mut AppProcessRecord)>, Decision)> = vec![
            ("same", Box::new(|_, _| {}), Decision::Continue),
            (
                "device",
                Box::new(|n, _| n.device = "UDID-2"),
                Decision::Unproven(Reason::OtherDevice),
            ),
            (
                "app",
                Box::new(|n, _| n.app_id = "com.other"),
                Decision::Unproven(Reason::OtherApp),
            ),
            (
                "port",
                Box::new(|n, _| n.metro_port = 8082),
                Decision::Unproven(Reason::OtherMetroPort),
            ),
            (
                "root",
                Box::new(|n, _| n.app_root = PathBuf::from("/other/app")),
                Decision::Unproven(Reason::OtherAppRoot),
            ),
            (
                "commit",
                Box::new(|n, _| n.source.git_sha = "def".into()),
                Decision::Unproven(Reason::SourceChanged),
            ),
            (
                "lockfile",
                Box::new(|n, _| n.source.lockfile_sha256 = None),
                Decision::Unproven(Reason::SourceChanged),
            ),
            (
                "working tree",
                Box::new(|n, _| n.source.worktree_fingerprint = Some("edited".into())),
                Decision::Unproven(Reason::SourceChanged),
            ),
            (
                "package manager",
                // The same commit, lockfile digest and tree, now installed with npm.
                Box::new(|n, _| {
                    n.source = SourceFingerprint::of(&crate::candidate::Candidate {
                        repo_root: "/repo".into(),
                        project_root: "/repo/app".into(),
                        app_root: None,
                        app_id: "com.example.app".into(),
                        git_sha: "abc".into(),
                        git_dirty: false,
                        lockfile_sha256: Some("lock".into()),
                        worktree_fingerprint: serde_json::from_value("tree".into()).unwrap(),
                        package_manager: Some(crate::package_manager::Manager::Npm),
                    })
                }),
                Decision::Unproven(Reason::SourceChanged),
            ),
            (
                "recorded unknown",
                Box::new(|_, r| r.identity = AppIdentity::Unknown),
                Decision::Unproven(Reason::AppIdentityUnknown),
            ),
            (
                "recorded not running",
                Box::new(|_, r| r.identity = AppIdentity::NotRunning),
                Decision::Unproven(Reason::AppNotRunning),
            ),
            (
                "now not running",
                Box::new(|n, _| n.running = AppIdentity::NotRunning),
                Decision::Unproven(Reason::AppNotRunning),
            ),
            (
                "now unknown",
                Box::new(|n, _| n.running = AppIdentity::Unknown),
                Decision::Unproven(Reason::AppIdentityUnknown),
            ),
            (
                "reused pid, new birth",
                Box::new(|n, _| n.running = AppIdentity::Known(identity(41, 2000))),
                Decision::Unproven(Reason::AppProcessChanged),
            ),
            (
                "new pid",
                Box::new(|n, _| n.running = AppIdentity::Known(identity(42, 1000))),
                Decision::Unproven(Reason::AppProcessChanged),
            ),
            (
                "build",
                Box::new(|n, _| n.bundle_matches = false),
                Decision::Unproven(Reason::BuildChanged),
            ),
        ];
        for (name, change, expected) in cases {
            let mut now = Now::same();
            let mut record = recorded();
            change(&mut now, &mut record);
            assert_eq!(now.decide(&record), expected, "{name}");
        }
    }

    fn android(pid: i32, start_ticks: u64, boot_id: &str, apk_sha256: &str) -> AppIdentity {
        AppIdentity::KnownAndroid(AndroidProcessIdentity {
            pid,
            start_ticks,
            boot_id: boot_id.into(),
            apk_path: "/data/app/~~A==/com.example.app-B==/base.apk".into(),
            apk_sha256: apk_sha256.into(),
        })
    }

    // An Android pid is reused after a reboot and its start ticks count from boot: the boot id tells them apart, and
    // the installed APK tells a replaced install apart even where pid and ticks repeat.
    #[test]
    fn an_android_process_is_the_kept_one_only_on_the_same_boot_and_install() {
        const BOOT: &str = "c3ddc3f6-1eaf-4363-9222-c8aa37183ff0";
        let mut record = recorded();
        record.device = "emulator-5554".into();
        record.identity = android(6926, 56366, BOOT, "aa");
        let on = |running: AppIdentity, bundle_matches: bool| {
            let mut now = Now::same();
            now.device = "emulator-5554";
            now.running = running;
            now.bundle_matches = bundle_matches;
            now.decide(&record)
        };
        assert_eq!(
            on(android(6926, 56366, BOOT, "aa"), true),
            Decision::Continue
        );
        let changed = Decision::Unproven(Reason::AppProcessChanged);
        assert_eq!(
            on(android(7012, 61000, BOOT, "aa"), true),
            changed,
            "relaunched"
        );
        let rebooted = "0b9e2d41-7c55-4a36-9e41-5b2f0c7d8e11";
        assert_eq!(
            on(android(6926, 56366, rebooted, "aa"), true),
            changed,
            "rebooted"
        );
        assert_eq!(
            on(android(6926, 56366, BOOT, "bb"), false),
            changed,
            "APK replaced"
        );
        assert_eq!(
            on(android(6926, 56366, BOOT, "aa"), false),
            Decision::Unproven(Reason::BuildChanged),
            "this check selected another build"
        );
        assert_eq!(
            on(AppIdentity::NotRunning, false),
            Decision::Unproven(Reason::AppNotRunning)
        );
    }

    // A run.json that QaReN 2.6.0 wrote after an iOS check, cut to its app_process block.
    #[test]
    fn an_ios_record_written_by_2_6_0_still_loads() {
        let written = serde_json::json!({
            "device": "8A3F7E21-5C44-4B9E-9D0A-2F6B1C7E9A30",
            "app_id": "com.rndevagent.testapp",
            "identity": {
                "state": "known",
                "pid": 48213,
                "birth_seconds": 1781900000,
                "birth_micros": 412233,
                "executable": "/Users/qa/Library/Developer/CoreSimulator/Devices/8A3F7E21-5C44-4B9E-9D0A-2F6B1C7E9A30/data/Containers/Bundle/Application/1D2C/TestApp.app/TestApp"
            },
            "metro_port": 8791,
            "app_root": "/Users/qa/src/test-app",
            "source": {"git_sha": "e29046a0f1c2b3d4e5f60718293a4b5c6d7e8f90"},
            "inputs": {"names": [], "strict": false}
        });
        let record: AppProcessRecord = serde_json::from_value(written.clone()).unwrap();
        assert_eq!(record.identity.pid(), Some(48213));
        assert!(matches!(record.identity, AppIdentity::Known(_)));
        let again = serde_json::to_value(&record).unwrap();
        assert_eq!(again["identity"], written["identity"]);
    }

    #[test]
    fn a_reinstall_reads_as_a_new_process_not_a_build_change() {
        let mut now = Now::same();
        now.running = AppIdentity::Known(identity(90, 3000));
        now.bundle_matches = false;
        assert_eq!(
            now.decide(&recorded()),
            Decision::Unproven(Reason::AppProcessChanged)
        );
    }

    #[test]
    fn usage_rules_keep_continuation_to_a_check_that_keeps_the_app() {
        let on = Flags {
            continue_from: true,
            ..Flags::default()
        };
        assert_eq!(usage_conflict("check", on), None);
        assert_eq!(usage_conflict("check", Flags::default()), None);
        assert!(usage_conflict("pr", on)
            .unwrap()
            .contains("only valid for check"));
        for (flags, named) in [
            (
                Flags {
                    fresh_install: true,
                    ..on
                },
                "--fresh-install",
            ),
            (
                Flags {
                    restart_device: true,
                    ..on
                },
                "--restart-device",
            ),
            (
                Flags {
                    installed_app: true,
                    ..on
                },
                "--installed-app",
            ),
        ] {
            assert!(
                usage_conflict("check", flags).unwrap().ends_with(named),
                "{named}"
            );
        }
        let relaunch_alone = Flags {
            relaunch_if_unproven: true,
            ..Flags::default()
        };
        assert!(usage_conflict("check", relaunch_alone)
            .unwrap()
            .contains("only valid with --continue-from"));
        assert_eq!(
            usage_conflict(
                "check",
                Flags {
                    relaunch_if_unproven: true,
                    ..on
                }
            ),
            None
        );
    }

    #[test]
    fn missing_inputs_names_only_what_is_not_exported() {
        let recorded = InputRecord {
            names: vec!["EMAIL".into(), "PASSWORD".into()],
            strict: true,
            verifiers: BTreeMap::new(),
        };
        assert_eq!(
            missing_inputs(&recorded, |name| ["PASSWORD", "OTHER"].contains(&name)),
            vec!["EMAIL".to_string()]
        );
        assert!(missing_inputs(&recorded, |name| ["EMAIL", "PASSWORD"].contains(&name)).is_empty());
        let failure = inputs_missing_failure("check-1", &["EMAIL".into()]);
        assert_eq!(failure.code, FailureCode::ContinuationInputsMissing);
        assert!(failure.code.is_refusal());
        assert!(failure.next_action.contains("QAREN_INPUT_EMAIL"));
    }

    // The verifier proves the same value without the record holding it: the key stays in this home, so a copied
    // run.json cannot be checked against guessed values, and a damaged key proves nothing.
    #[test]
    fn input_verifiers_prove_the_same_values_under_this_homes_key_only() {
        let root = std::env::temp_dir().join(format!(
            "qaren-verifier-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let key = verifier_key(&root).unwrap();
        assert_eq!(verifier_key(&root), Some(key));
        let key_path = root.join(VERIFIER_KEY_FILE);
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&key_path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let values = |name: &str| match name {
            "EMAIL" => Some("first.user@example.test".to_string()),
            "PASSWORD" => Some("synthetic-password".to_string()),
            _ => None,
        };
        let mut recorded = InputRecord {
            names: vec!["EMAIL".into(), "PASSWORD".into()],
            strict: true,
            verifiers: BTreeMap::new(),
        };
        recorded.verify_values(Some(&key), values);
        assert_eq!(recorded.verifiers.len(), 2);
        let json = serde_json::to_string(&recorded).unwrap();
        assert!(!json.contains("first.user") && !json.contains("synthetic-password"));
        assert!(changed_inputs(&recorded, Some(&key), values).is_empty());
        let changed_password = |name: &str| match name {
            "PASSWORD" => Some("another-password".to_string()),
            other => values(other),
        };
        assert_eq!(
            changed_inputs(&recorded, Some(&key), changed_password),
            ["PASSWORD"]
        );
        // The name keys the digest too, so two inputs with swapped values do not pass.
        let swapped = |name: &str| match name {
            "EMAIL" => values("PASSWORD"),
            "PASSWORD" => values("EMAIL"),
            _ => None,
        };
        assert_eq!(
            changed_inputs(&recorded, Some(&key), swapped),
            ["EMAIL", "PASSWORD"]
        );
        assert_eq!(
            changed_inputs(&recorded, None, values),
            ["EMAIL", "PASSWORD"]
        );
        let unverified = InputRecord {
            verifiers: BTreeMap::new(),
            ..recorded.clone()
        };
        assert_eq!(
            changed_inputs(&unverified, Some(&key), values),
            ["EMAIL", "PASSWORD"]
        );
        let mut without_key = recorded.clone();
        without_key.verify_values(None, values);
        assert!(without_key.verifiers.is_empty());

        std::fs::write(&key_path, b"short").unwrap();
        assert_eq!(verifier_key(&root), None);
        std::fs::remove_file(&key_path).unwrap();
        let fresh = verifier_key(&root).unwrap();
        assert_ne!(fresh, key);
        assert_eq!(
            changed_inputs(&recorded, Some(&fresh), values),
            ["EMAIL", "PASSWORD"]
        );
        let failure = inputs_changed_failure("check-1", &["PASSWORD".into()]);
        assert_eq!(failure.code, FailureCode::ContinuationInputsChanged);
        assert!(failure.code.is_refusal());
        assert!(failure.next_action.contains("QAREN_INPUT_PASSWORD"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Reference value from OpenSSL: printf 'Hi There' | openssl dgst -sha256 -mac HMAC -macopt hexkey:<32 0x0b bytes>.
    #[test]
    fn hmac_matches_openssl_for_a_32_byte_key() {
        let mac: String = hmac_sha256(&[0x0bu8; 32], b"Hi There")
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(
            mac,
            "198a607eb44bfbc69903a0f1cf2bbdc5ba0aa3f3d9ae3c1c7a3b1696a0b68cf7"
        );
    }

    #[test]
    fn an_unproven_refusal_is_typed_and_offers_the_relaunch_only_where_allowed() {
        let failure = unproven_failure("build", "check-1", Reason::BuildChanged, true);
        assert_eq!(failure.code, FailureCode::ContinuationUnproven);
        assert!(failure.code.is_refusal());
        assert!(failure.detail.as_str().contains("(build_changed)"));
        assert!(failure.next_action.contains(RELAUNCH_FLAG));
        let without = unproven_failure("build", "check-1", Reason::AppProcessChanged, false);
        assert!(!without.next_action.contains(RELAUNCH_FLAG));
    }

    fn save_source(root: &Path, terminal: bool, app_process: Option<AppProcessRecord>) {
        let mut json = serde_json::json!({
            "schema": crate::runrecord::RUN_SCHEMA, "run_id": "check-1",
            "created_at": "2026-12-09T08:15:00Z",
            "scenario": {"schema": "qaren/1", "name": "test", "platform": "ios",
                "candidate": {"project_root": ".", "app_id": "test", "revision": "HEAD"}},
            "scenario_path": "scenario.yaml", "scenario_sha256": "0", "plan_sha256": "plan",
            "candidate": {"repo_root": ".", "project_root": ".", "app_id": "test",
                "git_sha": "abc", "git_dirty": false, "lockfile_sha256": null},
            "phase": "walking", "prepare": null
        });
        if terminal {
            json["terminal"] = serde_json::json!({"verdict": "PASS", "cancelled": false,
                "finalVerification": {"tested": "abc", "match": true}, "ownershipProven": true});
        }
        let mut record: RunRecord = serde_json::from_value(json).unwrap();
        record.app_process = app_process;
        record.save(root).unwrap();
    }

    fn refused_reason(root: &Path) -> String {
        let refused = source_process(root, "check-1").unwrap_err();
        assert_eq!(refused.failure.code, FailureCode::ContinuationUnproven);
        refused.failure.detail.as_str().to_string()
    }

    #[test]
    fn the_source_run_must_exist_be_finished_and_carry_an_app_record() {
        let root = crate::test_tmp::TestDir::new("qaren-continuation-source");
        let missing = source_process(&root, "check-1").unwrap_err();
        assert_eq!(missing.reason, Reason::NoAppRecord);
        assert!(missing.failure.detail.as_str().contains("(no_app_record)"));
        assert_eq!(
            missing.failure.evidence.len(),
            1,
            "the load failure stays as evidence"
        );

        save_source(&root, false, Some(recorded()));
        assert!(refused_reason(&root).contains("(source_not_finished)"));

        save_source(&root, true, None);
        assert!(refused_reason(&root).contains("(no_app_record)"));

        save_source(&root, true, Some(recorded()));
        assert_eq!(source_process(&root, "check-1").unwrap(), recorded());
    }

    #[test]
    fn records_round_trip_without_values() {
        let mut record = recorded();
        record.inputs = InputRecord {
            names: vec!["EMAIL".into()],
            strict: false,
            verifiers: BTreeMap::from([("EMAIL".into(), "ab".repeat(32))]),
        };
        let json = serde_json::to_value(&record).unwrap();
        assert_eq!(json["identity"]["state"], "known");
        assert_eq!(json["identity"]["pid"], 41);
        assert_eq!(json["inputs"]["names"][0], "EMAIL");
        let back: AppProcessRecord = serde_json::from_value(json).unwrap();
        assert_eq!(back, record);
        let continuation = Continuation {
            from_run: "check-1".into(),
            state: State::Relaunched,
            reason: Some(Reason::AppNotRunning),
            lost_at_line: None,
            lost_in_walk: false,
        };
        assert_eq!(
            serde_json::to_value(&continuation).unwrap(),
            serde_json::json!({"from_run": "check-1", "state": "relaunched", "reason": "app_not_running"})
        );
    }

    fn pending(relaunch_if_unproven: bool) -> Pending {
        Pending {
            from_run: "check-1".into(),
            relaunch_if_unproven,
            source: Ok(recorded()),
            here: Here {
                device: "UDID-1".into(),
                app_id: "com.example.app".into(),
                metro_port: 8081,
                app_root: PathBuf::from("/repo/app"),
                source: source(),
            },
        }
    }

    #[test]
    fn the_opt_in_covers_only_the_decision_before_launch() {
        let refusing = pending(false);
        let refused = refusing
            .unproven("build", Reason::BuildChanged)
            .unwrap_err();
        assert_eq!(refused.code, FailureCode::ContinuationUnproven);
        assert!(refused.next_action.contains(RELAUNCH_FLAG));

        let relaunching = pending(true);
        let relaunched = relaunching
            .unproven("build", Reason::AppNotRunning)
            .unwrap();
        assert_eq!(relaunched.state, State::Relaunched);
        assert_eq!(relaunched.reason, Some(Reason::AppNotRunning));

        let changed = relaunching.lost_after_continue("attach", Reason::AppProcessChanged);
        assert_eq!(changed.code, FailureCode::ContinuationUnproven);
        assert!(changed.detail.as_str().contains("(app_process_changed)"));
        assert!(
            !changed.next_action.contains(RELAUNCH_FLAG),
            "a process QaReN did not launch is never relaunched over"
        );
    }

    #[test]
    fn only_a_known_recorded_process_is_kept() {
        assert_eq!(
            pending(false).kept(),
            Some(&AppIdentity::Known(identity(41, 1000)))
        );
        let mut unknown = pending(false);
        unknown.source.as_mut().unwrap().identity = AppIdentity::Unknown;
        assert_eq!(unknown.kept(), None);
        let mut absent = pending(true);
        absent.source = Err(Reason::NoAppRecord);
        assert_eq!(absent.kept(), None);
    }

    #[test]
    fn the_summary_says_whether_the_walk_ran_on_the_kept_app() {
        let with = |state, reason, lost_at_line| {
            Continuation {
                from_run: "check-1".into(),
                state,
                reason,
                lost_at_line,
                lost_in_walk: false,
            }
            .summary()
        };
        assert!(with(State::Continued, None, None).starts_with("continued from check-1: "));
        assert!(with(State::Lost, Some(Reason::AppProcessChanged), Some(4)).contains("at line 4"));
        assert!(with(State::Lost, Some(Reason::AppProcessChanged), None)
            .starts_with("not continued from check-1"));
        let unread = with(State::Lost, Some(Reason::AppIdentityUnknown), None);
        assert!(unread.starts_with("not continued from check-1"));
        assert!(!unread.contains("replaced"), "{unread}");
        assert!(
            with(State::Relaunched, Some(Reason::BuildChanged), None).contains("(build_changed)")
        );
        let reloaded = |in_walk| {
            let mut lost = Continuation {
                from_run: "check-1".into(),
                state: State::Continued,
                reason: None,
                lost_at_line: None,
                lost_in_walk: false,
            };
            lost.lose_for(Reason::AppReloaded, in_walk, None);
            lost.summary()
        };
        assert!(reloaded(false).starts_with("not continued from check-1"));
        assert!(reloaded(false).contains("new bundle"));
        assert!(reloaded(true).contains("during the walk"));
    }

    #[test]
    fn a_reload_ends_the_continuation_without_offering_a_relaunch() {
        for reason in [Reason::AppReloaded, Reason::AppReloadUnknown] {
            let refused = pending(true).lost_after_continue("prove", reason);
            assert_eq!(refused.code, FailureCode::ContinuationUnproven);
            assert!(refused.detail.as_str().contains(&format!("({reason})")));
            assert!(!refused.next_action.contains(RELAUNCH_FLAG));
        }
    }
}
