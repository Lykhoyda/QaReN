// How the `expo` and `node` of a pnpm app start, so that an installed package's own `node` or `git` never answers in place
// of the computer's. `pnpm exec` puts package folders first on the search path, and the start files it writes prefer a
// `node` beside them, so QaReN has pnpm run a small shell script that puts the computer's folders first again.
use crate::exec::CmdSpec;
use crate::failure::{Failure, FailureCode};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

// $1 is the app's start file for Expo, or the word `node`; $2 the folder of the Node that pnpm installed, or nothing; the
// rest are the program's arguments. The path goes in force before the first program, because `ls`, `tr`, `sed` and `cat`
// are looked up on it too. pnpm's own start file runs from its text, without its test for a `node` beside it, so its
// module folders stay pnpm's. A stop prints one line that `StartStop::in_line` reads, before a program of the app runs.
const SCRIPT: &str = r#"no() { echo "qaren-stop $1" >&2; exit 78; }
tool=$1; pin=$2; shift 2; hosts=$QAREN_HOSTS; unset QAREN_HOSTS
[ -n "$hosts" ] || no "search_path_lost: this pnpm did not hand on what QaReN gave it, so QaReN does not start the app"
given=$PATH; PATH=$hosts; more=; last=; IFS=:; set -f
for d in $given; do
  case "$d" in '') continue;; *node_modules/.bin|*node_modules/.bin/) last="$last:$d"; continue;; esac
  case ":$hosts:" in *":$d:"*) continue;; esac
  if [ -z "$pin" ] && [ -x "$d/node" ]; then pin=$d; elif [ "$d" != "$pin" ]; then more="$more:$d"; fi
done
if [ -n "$pin" ]; then for f in $(ls -A "$pin" | tr '\n' :); do case "$f" in node|npm|npx|corepack) ;; *) no "node_pin_mixed: the Node folder of this app also holds $f, so QaReN does not start it";; esac; done; fi
unset IFS; set +f; PATH="${pin:+$pin:}$hosts$more$last"; export PATH
[ "$tool" != node ] || exec node "$@"
[ -f "$tool" ] || no "start_file_missing: pnpm made no start file for $tool"
read -r first < "$tool"; [ ! -L "$tool" ] || first=
case "$first" in '#!/bin/sh'*) ;; *) exec "$tool" "$@";; esac
alone=$(sed 's|\[ -x "$basedir/node" *\]|false|' "$tool"); [ "$alone" = "$(cat "$tool")" ] || exec /bin/sh -c "$alone" "$tool" "$@"
[ ! -e "${tool%/*}/node" ] || no "start_file_unknown: this pnpm writes its start files in a way QaReN does not know, so QaReN does not start $tool"
exec "$tool" "$@""#;

const HOSTS: &str = "QAREN_HOSTS";

// Why the script started nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartStop {
    SearchPathLost,
    StartFileMissing,
    StartFileUnknown,
    NodePinMixed,
}

impl StartStop {
    const ALL: [(&'static str, StartStop); 4] = [
        ("search_path_lost", StartStop::SearchPathLost),
        ("start_file_missing", StartStop::StartFileMissing),
        ("start_file_unknown", StartStop::StartFileUnknown),
        ("node_pin_mixed", StartStop::NodePinMixed),
    ];
    const EXIT: i32 = 78;

    // Only a whole line of the script's. The cause behind the colon can hold a path, so the word is all that is kept.
    pub fn in_line(line: &[u8]) -> Option<Self> {
        let rest = line.strip_prefix(b"qaren-stop ")?;
        Self::ALL.iter().find_map(|(word, stop)| {
            let cause = rest.strip_prefix(word.as_bytes())?.strip_prefix(b": ")?;
            (!cause.trim_ascii().is_empty()).then_some(*stop)
        })
    }

    pub fn word(self) -> &'static str {
        Self::ALL.iter().find(|(_, stop)| *stop == self).expect("listed").0
    }

    pub fn from_word(word: &str) -> Option<Self> {
        Self::ALL.iter().find(|(known, _)| *known == word).map(|(_, stop)| *stop)
    }

    pub(crate) fn may_exit_with(exit: Option<i32>) -> bool {
        exit == Some(Self::EXIT)
    }

    // A word without this exit, or this exit without a word, is the command's own failure.
    pub fn of(word: Option<Self>, exit: Option<i32>) -> Option<Self> {
        word.filter(|_| Self::may_exit_with(exit))
    }

    pub fn failure(self, phase: &str) -> Failure {
        let (code, detail, next) = match self {
            StartStop::SearchPathLost => (
                FailureCode::PnpmLaunchUnsupported,
                "pnpm did not hand on the search path that QaReN gave it, so QaReN cannot tell which programs this app would run and did not start it",
                "use pnpm 9 to 12 itself, not a wrapper that clears environment variables, then run the same command again",
            ),
            StartStop::StartFileMissing => (
                FailureCode::PnpmLaunchUnsupported,
                "pnpm made no start file for Expo in the node_modules folder of this app or of its workspace root",
                "list expo as a dependency of the app or the workspace root, and remove the `modulesDir` setting (`modules-dir` in .npmrc) if pnpm installs into a folder with another name; then run pnpm install, commit the lockfile and run the same command again",
            ),
            StartStop::StartFileUnknown => (
                FailureCode::PnpmLaunchUnsupported,
                "this app's start file for Expo is of a kind QaReN does not know, and an installed package's own node lies beside it, so QaReN did not start it",
                "install the app again with pnpm 9 to 12, or use a newer QaReN, then run the same command again",
            ),
            StartStop::NodePinMixed => (
                FailureCode::PnpmNodePinUnusable,
                "the folder of the Node that this app pins holds something else than node, npm, npx and corepack, so QaReN did not start it",
                "pin an official Node release from nodejs.org, or remove the pin, then run the same command again",
            ),
        };
        stopped(phase, code, detail, next, self.word())
    }
}

// The app asks for a Node of its own that the install did not bring: found by QaReN before the start.
pub fn pin_not_installed(phase: &str, why: &str) -> Failure {
    stopped(
        phase,
        FailureCode::PnpmNodePinUnusable,
        &format!("this app asks for a Node of its own, and it cannot be used after the install: {why}"),
        "run pnpm install with a pnpm that knows this pin, without `runtime: false`, and commit the lockfile, or remove the pin; then run the same command again",
        "node_pin_not_installed",
    )
}

fn stopped(phase: &str, code: FailureCode, detail: &str, next: &str, word: &str) -> Failure {
    let mut failure = Failure::new(phase, code, detail, next);
    failure.subreason = Some(word.into());
    failure
}

// What the script needs for one start. It is filled in when the command starts; until then the command stays the readable
// `pnpm exec expo …`, which a dry run prints.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppStart {
    // The app's start file for Expo; None for `node` itself.
    expo: Option<PathBuf>,
    // The folder of the Node that pnpm installed for the app; None leaves it to pnpm, else to the computer.
    pin: Option<PathBuf>,
    // The command is that start file itself: no pnpm runs before the script.
    direct: bool,
}

impl AppStart {
    pub(crate) fn node(pin: Option<PathBuf>) -> Self {
        AppStart { expo: None, pin, direct: false }
    }

    pub(crate) fn expo(project_root: &Path, pin: Option<PathBuf>) -> Self {
        AppStart { expo: Some(expo_start_file(project_root)), pin, direct: false }
    }

    pub(crate) fn expo_without_pnpm(project_root: &Path, pin: Option<PathBuf>) -> Self {
        AppStart { direct: true, ..Self::expo(project_root, pin) }
    }

    // Whether the script can stop this start with that word; a program of the app can print any of them.
    fn reaches(&self, stop: StartStop) -> bool {
        match stop {
            StartStop::SearchPathLost => !self.direct,
            StartStop::StartFileMissing | StartStop::StartFileUnknown => self.expo.is_some(),
            StartStop::NodePinMixed => true,
        }
    }

    // The stop of a start whose whole output was captured.
    pub(crate) fn stop(&self, output: [&[u8]; 2], exit: Option<i32>) -> Option<StartStop> {
        let word = output
            .iter()
            .flat_map(|stream| stream.split(|byte| *byte == b'\n'))
            .filter_map(StartStop::in_line)
            .find(|stop| self.reaches(*stop));
        StartStop::of(word, exit)
    }

    // The command that starts in place of `program` and `args`. A second call changes nothing: the word it looks for is
    // gone by then.
    fn command(&self, program: &str, args: &[String]) -> Option<Vec<String>> {
        let mut argv: Vec<String> = std::iter::once(program.to_string()).chain(args.iter().cloned()).collect();
        let tool = self.expo.as_ref().map_or("node".into(), |file| file.to_string_lossy());
        let at = if self.direct {
            (argv[0] == tool).then_some(0)
        } else {
            exec_word(&argv).filter(|at| argv[*at] == if self.expo.is_some() { "expo" } else { "node" })
        }?;
        let pin = self.pin.as_ref().map_or("".into(), |folder| folder.to_string_lossy());
        argv.splice(at..=at, ["/bin/sh", "-c", SCRIPT, "qaren", &*tool, &*pin].map(String::from));
        Some(argv)
    }
}

// Where `pnpm exec expo` finds Expo: the app's own start file, else the workspace root's.
pub(crate) fn expo_start_file(project_root: &Path) -> PathBuf {
    let of = |dir: &Path| dir.join("node_modules/.bin/expo");
    let root = of(crate::node_pin::workspace_root(project_root));
    Some(of(project_root)).filter(|own| own.exists() || !root.exists()).unwrap_or(root)
}

// The place of the tool's name in `… pnpm [--config.…] exec <tool> …`, behind any program that starts pnpm.
pub(crate) fn exec_word(argv: &[String]) -> Option<usize> {
    let pnpm = argv.iter().position(|arg| arg == "pnpm")?;
    let exec = pnpm + 1 + argv[pnpm + 1..].iter().take_while(|arg| arg.starts_with("--config.")).count();
    (argv.get(exec)? == "exec" && argv.len() > exec + 1).then_some(exec + 1)
}

impl CmdSpec {
    // The command as it starts. Everything that shows a command to a person uses the spec itself.
    pub fn started(&self) -> CmdSpec {
        let mut spec = self.clone();
        if let Some(argv) = self.app_start.as_ref().and_then(|start| start.command(&self.program, &self.args)) {
            let mut argv = argv.into_iter();
            spec.program = argv.next().expect("a program");
            spec.args = argv.collect();
        }
        spec
    }
}

// The folders of `path` without those of installed packages, and all of them with those of installed packages last.
fn ordered(path: &OsStr) -> (OsString, OsString) {
    let (packages, hosts): (Vec<PathBuf>, Vec<PathBuf>) = std::env::split_paths(path)
        // An empty entry is the folder a command runs in, which is the app's.
        .filter(|dir| !dir.as_os_str().is_empty())
        .partition(|dir| dir.ends_with("node_modules/.bin"));
    let join = |dirs: &[PathBuf]| std::env::join_paths(dirs).expect("parts of a search path");
    let all: Vec<PathBuf> = hosts.iter().chain(&packages).cloned().collect();
    (join(&hosts), join(&all))
}

pub(crate) fn search_path(path: &OsStr) -> OsString {
    ordered(path).1
}

// Gives a child of a pnpm run its search path, and the script the part of it that is the computer's own.
pub(crate) fn order_path(command: &mut std::process::Command, spec: &CmdSpec) {
    let own = command
        .get_envs()
        .find(|(key, _)| *key == "PATH")
        .map(|(_, value)| value.map(OsStr::to_owned));
    let Some(path) = own.unwrap_or_else(|| std::env::var_os("PATH")) else {
        return;
    };
    let (hosts, all) = ordered(&path);
    command.env("PATH", all);
    if spec.app_start.is_some() {
        command.env(HOSTS, hosts);
    }
}
