#![cfg(unix)]
// The CI smokes (ci.yml, jobs metro-bind and metro-bind-npm): the dev-server start an iOS or Android run
// makes, on a real Node, package manager and Expo CLI, must answer on 127.0.0.1 and listen on loopback
// only. The manager is the one a run selects for the fixture, pnpm or npm. Ignored by default: it needs an installed Expo project (QAREN_METRO_SMOKE_APP) and an output folder
// (QAREN_METRO_SMOKE_OUT). QAREN_METRO_SMOKE_SHAPE picks the start: ios (the default), android, or
// ios-localhost-v6, an iOS start in a project whose Metro configuration resolves localhost to ::1 first.
// QAREN_METRO_SMOKE_PNPM names the one pnpm release that may start Metro; the run then fails when another one
// did, or when anything it started asked a package registry. CI's pnpm 12 step once passed with the release
// Corepack had just downloaded instead.
//
// The test stops the Metro it started on every outcome it reaches, a caught SIGINT, SIGTERM or SIGHUP
// and a panic of its own included. A test process that is killed before that stop leaves Metro running; nothing here covers
// that. The job therefore runs only on a single-use hosted runner (its first step refuses any other).
mod common;

use qaren::adapters::metro::{
    self, BindClass, BindObservation, BoundAddr, Exposure, Listen, Listeners, StatusProbe,
};
use qaren::adapters::pnpm;
use qaren::commands::cleanup::cleanup;
use qaren::exec::{CmdSpec, RealRunner, Runner};
use qaren::package_manager::Manager;
use qaren::runrecord::{
    capture_pid_identity, probe_pid_identity, MetroResource, Phase, PidLiveness, RunRecord,
};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

const RUN_ID: &str = "metro-smoke";
// The readiness budget: Metro answers /status once its bundler is ready, and the wait ends on the
// first conclusive observation, so a green run uses seconds of it.
const READY_SECONDS: u64 = 300;
const MAX_HOLD_SECONDS: u64 = 600;

// The IPv6-first shape's Metro configuration, written into the installed fixture for one run: it undoes
// --dns-result-order=ipv4first inside the dev server, as an app's own configuration can.
const VERBATIM_CONFIG: &str = "require('node:dns').setDefaultResultOrder('verbatim');\nmodule.exports = require('expo/metro-config').getDefaultConfig(__dirname);\n";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Shape {
    Ios,
    Android,
    IosLocalhostV6,
}

impl Shape {
    fn name(self) -> &'static str {
        match self {
            Shape::Ios => "ios",
            Shape::Android => "android",
            Shape::IosLocalhostV6 => "ios-localhost-v6",
        }
    }
}

enum Seen {
    V4,
    V6Only,
    NotLoopback,
    PinNotApplied,
    OtherPnpm,
    RegistryAsked(String),
    Blind(String),
    Exited,
    NotReady,
    Cancelled(String),
    Setup(String),
}

// A line for the log that cannot panic: after the spawn nothing may skip the stop, and println!
// panics when stdout is closed.
fn say(line: &str) {
    let _ = writeln!(std::io::stdout(), "{line}");
}

// The stop: the product's cleanup on the saved record (it signals only a group whose leader it
// proves), then the product's own read of the port must say that nothing listens on it, on any
// address. Nothing else is ever signalled. Both also run after a caught signal: cleanup uses the
// runner's uninterruptible path, and so does the read.
fn stop_and_prove(runner: &mut dyn Runner, runs: &Path, port: u16) -> String {
    let receipt = cleanup(runner, runs, RUN_ID);
    let metro = receipt
        .cleanup
        .get("metro")
        .cloned()
        .unwrap_or_else(|| "no result".to_string());
    if metro != "removed" && metro != "absent" {
        return format!("unresolved: the stop reported {metro:?}");
    }
    match metro::parse_port_owner(&runner.execute(&metro::port_owner_spec(port), false)) {
        metro::PortOwners::Free => metro,
        other => format!(
            "unresolved: the stop reported {metro:?} but the read of port {port} gave {other:?}, not Free; that listener was not signalled"
        ),
    }
}

// The address a Node server gets for the host name localhost under these Node options, launched as the
// start goes (pnpm exec for pnpm, node itself for npm): what `expo start --localhost` binds.
// With verbatim, the order is first set back to the resolver's own, as VERBATIM_CONFIG does.
fn localhost_bind(
    runner: &mut dyn Runner,
    manager: Manager,
    app: &Path,
    options: Option<&str>,
    verbatim: bool,
) -> Result<String, String> {
    const LISTEN: &str = "require('node:net').createServer().listen(0, 'localhost', function () { console.log(this.address().address); this.close(); })";
    let script = if verbatim {
        format!("require('node:dns').setDefaultResultOrder('verbatim'); {LISTEN}")
    } else {
        LISTEN.to_string()
    };
    let mut spec = if manager == Manager::Pnpm {
        CmdSpec::new(
            "localhost-bind",
            "pnpm",
            &["exec", "node", "-e", &script],
            60,
        )
        .cwd(app)
    } else {
        CmdSpec::new("localhost-bind", "node", &["-e", &script], 60).cwd(app)
    };
    if let Some(options) = options {
        spec = spec.env("NODE_OPTIONS", options);
        // pnpm exec applies its own node-options over the inherited ones, so it is told them too.
        if manager == Manager::Pnpm {
            spec = spec.env("npm_config_node_options", options);
            spec.args
                .insert(0, format!("--config.node-options={options}"));
        }
    }
    let output = runner.run(&spec);
    match output.stdout.lines().last().map(str::trim) {
        Some(address) if output.ok() && !address.is_empty() => Ok(address.to_string()),
        _ => Err(output.summary()),
    }
}

fn dir_from(name: &str) -> PathBuf {
    let value = std::env::var_os(name).unwrap_or_else(|| {
        panic!("METRO_SMOKE_SETUP: {name} is not set; next: set it to an absolute directory (the metro-bind job in .github/workflows/ci.yml shows both)")
    });
    let path = PathBuf::from(value);
    assert!(
        path.is_absolute(),
        "METRO_SMOKE_SETUP: {name} is not an absolute path; next: set it to an absolute directory"
    );
    path
}

// The package registry of a run that may ask none: a listener that gives no answer. The kernel completes a connection
// into its queue before it is accepted, so a request made between two looks is found by the next one.
struct Registry {
    listener: TcpListener,
    asked: Option<String>,
}

impl Registry {
    // Set for this whole process, so every command the run starts gets it. Corepack reads the first name, pnpm 11 and
    // later the second, older pnpm and npm the third.
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .and_then(|listener| listener.set_nonblocking(true).map(|()| listener))
            .expect("METRO_SMOKE_SETUP: no port on 127.0.0.1 for the watched registry; next: re-run once");
        let url = format!("http://{}", listener.local_addr().unwrap());
        for name in ["COREPACK_NPM_REGISTRY", "pnpm_config_registry", "npm_config_registry"] {
            std::env::set_var(name, &url);
        }
        Registry { listener, asked: None }
    }

    // The first request of the run. A look that fails proves nothing about requests, so it counts as one.
    fn asked(&mut self) -> Option<String> {
        if self.asked.is_none() {
            self.asked = match self.listener.accept() {
                Ok((stream, _)) => Some(request_line(stream)),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => None,
                Err(e) => Some(format!("something that could not be read: {e}")),
            };
        }
        self.asked.clone()
    }
}

fn request_line(stream: TcpStream) -> String {
    let mut line = String::new();
    // macOS hands the listener's nonblocking mode on to the connection.
    let read = stream
        .set_nonblocking(false)
        .and_then(|()| stream.set_read_timeout(Some(Duration::from_secs(2))))
        .and_then(|()| BufReader::new(stream.take(1024)).read_line(&mut line));
    match read {
        Ok(_) if !line.trim().is_empty() => line.trim().to_string(),
        _ => "a connection without a request".to_string(),
    }
}

// The release pnpm names to what it starts, from the environment of the process that listens: the pnpm that ran, not
// the one a search path promises. Nothing else of that environment is kept or printed.
fn pnpm_of(runner: &mut dyn Runner, pid: i32) -> Option<String> {
    let pid = pid.to_string();
    let spec = CmdSpec::new("metro-environment", "ps", &["eww", "-o", "command=", "-p", &pid], 10);
    let read = runner.run_private(&spec, &[]);
    let (_, rest) = read.stdout().rsplit_once(" npm_config_user_agent=pnpm/")?;
    rest.split_whitespace().next().map(str::to_string)
}

fn observed(port: u16, seen: Option<&BindObservation>) -> String {
    match seen {
        Some(seen) => format!(
            "listeners seen: {}; 127.0.0.1 {:?}; [::1] {:?}",
            metro::listener_forms(&seen.listeners, port),
            seen.v4,
            seen.v6
        ),
        None => "no Metro of this run was seen owning the port".to_string(),
    }
}

// A port nothing listens on in either family, by the read the product uses for the port's owner.
// The error is the last read that failed, so a broken lsof is not reported as a busy host.
fn free_port(runner: &mut dyn Runner) -> Result<u16, String> {
    let mut last = String::new();
    for _ in 0..5 {
        let port = match std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()) {
            Ok(address) => address.port(),
            Err(e) => {
                last = format!("binding 127.0.0.1:0 failed: {e}");
                continue;
            }
        };
        match metro::parse_port_owner(&runner.run(&metro::port_owner_spec(port))) {
            metro::PortOwners::Free => return Ok(port),
            other => last = format!("the owner read of port {port} gave {other:?}"),
        }
    }
    Err(last)
}

// The pin's one bind: this run's listener on 127.0.0.1 and no other row, not even [::1].
fn only_on_ipv4_loopback(listeners: &Listeners, owner: i32) -> bool {
    matches!(listeners, Listeners::Seen(seen)
        if seen.contains(&(owner, BoundAddr::V4Loopback))
            && seen.iter().all(|(_, addr)| *addr == BoundAddr::V4Loopback))
}

fn answered(seen: &BindObservation) -> bool {
    [seen.v4, seen.v6].contains(&StatusProbe::Running)
}

#[test]
#[ignore = "starts a real Expo dev server; the macOS metro-bind job runs it with QAREN_METRO_SMOKE_APP set"]
fn qarens_own_metro_answers_on_ipv4_loopback() {
    let app = dir_from("QAREN_METRO_SMOKE_APP");
    let out = dir_from("QAREN_METRO_SMOKE_OUT");
    let shape = match std::env::var("QAREN_METRO_SMOKE_SHAPE").as_deref() {
        Err(_) | Ok("ios") => Shape::Ios,
        Ok("android") => Shape::Android,
        Ok("ios-localhost-v6") => Shape::IosLocalhostV6,
        Ok(other) => panic!(
            "METRO_SMOKE_SETUP: QAREN_METRO_SMOKE_SHAPE is {other:?}; next: unset it, or set ios, android or ios-localhost-v6"
        ),
    };
    let config = app.join("metro.config.js");
    // The shape replaces nothing of the fixture's: a configuration already there would be lost.
    assert!(
        shape != Shape::IosLocalhostV6 || !config.exists(),
        "METRO_SMOKE_SETUP: {} already exists; next: run the ios-localhost-v6 shape on a fixture without a Metro configuration (the metro-bind job's copy has none)",
        config.display()
    );
    // The selection a run makes for this app (candidate.rs), so the smoke starts Metro as that run would.
    let manager = qaren::package_manager::select(&app, &app, None).unwrap_or_else(|failure| {
        panic!(
            "METRO_SMOKE_SETUP: QaReN selects no package manager for {}: {failure:?}; next: keep exactly one lockfile in the fixture",
            app.display()
        )
    });
    let install = match manager {
        Manager::Pnpm => "pnpm install --frozen-lockfile",
        Manager::Npm => "npm ci",
    };
    // What the start launches: pnpm's `.bin` shim, or for npm the package itself.
    let expo = if manager == Manager::Pnpm {
        "node_modules/.bin/expo"
    } else {
        "node_modules/expo/bin/cli"
    };
    assert!(
        app.join(expo).exists(),
        "METRO_SMOKE_SETUP: {} has no installed expo; next: run {install} there",
        app.display()
    );
    let wanted_pnpm = std::env::var("QAREN_METRO_SMOKE_PNPM").ok();
    let mut registry = wanted_pnpm.is_some().then(Registry::start);
    // The local cancel row only; checked here, before anything can run.
    let hold_seconds = match std::env::var("QAREN_METRO_SMOKE_HOLD_SECONDS") {
        Err(_) => 0,
        Ok(value) => match value.parse::<u64>() {
            Ok(seconds) if seconds <= MAX_HOLD_SECONDS => seconds,
            _ => panic!(
                "METRO_SMOKE_SETUP: QAREN_METRO_SMOKE_HOLD_SECONDS is {value:?}; next: unset it, or set a whole number of seconds up to {MAX_HOLD_SECONDS} (the local cancel row uses 120)"
            ),
        },
    };
    qaren::cancel::install();

    // The record lives in the output folder, so the uploaded artifact holds it. The run folder is
    // claimed exclusively, as a run claims its own (run.rs): two invocations that shared it would
    // overwrite each other's record, and each stop would then signal the other's Metro.
    let runs = out.join("runs");
    let dir = RunRecord::run_dir(&runs, RUN_ID);
    let claimed = std::fs::create_dir_all(&runs)
        .and_then(|()| std::fs::create_dir(&dir))
        .and_then(|()| std::fs::create_dir(dir.join("logs")));
    if let Err(e) = claimed {
        panic!(
            "METRO_SMOKE_SETUP: cannot claim {} for this run: {e}; next: if it already exists, another smoke used or is using this output folder: set QAREN_METRO_SMOKE_OUT to a new empty directory (mktemp -d); otherwise check that it is writable and the disk is not full",
            dir.display()
        );
    }
    let log = dir.join("logs/metro.log");
    let root = std::panic::catch_unwind(common::temp_repo).unwrap_or_else(|_| {
        panic!(
            "METRO_SMOKE_SETUP: cannot create a scratch folder under {}; next: check that the temp folder is writable and the disk is not full",
            std::env::temp_dir().display()
        )
    });
    let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
    let mut last = None;
    let mut waiting = String::from("the port was not read");
    let mut port = 0;
    let mut group = 0;
    let mut command = String::new();
    let mut started_by = String::from("nothing that could be read");
    let mut used_pnpm = String::from("unread");
    let mut seconds = 0;
    let mut used_runs = runs.clone();
    let mut started_metro = false;
    let mut wrote_config = false;

    // Every exit of this block reaches the stop below, a panic included.
    let seen = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Seen {
        // A run proves this before it starts anything (run.rs): a launcher that leaves the group
        // would put Metro outside the group the stop signals. An npm app's start runs node directly, so
        // there is no launcher to prove.
        let proof = (manager == Manager::Pnpm).then(|| pnpm::prove_group(
            &mut runner,
            &pnpm::group_probe_spec(&app),
            pnpm::PROBE_ATTEMPTS,
            120,
        ));
        if let Some(reason) = runner.cancellation() {
            return Seen::Cancelled(reason);
        }
        match proof.as_ref().map(|proof| &proof.outcome) {
            None | Some(pnpm::GroupOutcome::Proved) => {}
            Some(pnpm::GroupOutcome::Unproven) => {
                return Seen::Setup(format!(
                    "pnpm exec did not prove that it keeps the process group; next: {}",
                    pnpm::GROUP_FIX
                ))
            }
            Some(pnpm::GroupOutcome::NoTerminal(reason)) => {
                return Seen::Setup(format!("{reason}; next: {}", pnpm::TERMINAL_FIX))
            }
            Some(pnpm::GroupOutcome::TimedOut) => {
                let proof = proof.as_ref().expect("a timed-out probe ran");
                return Seen::Setup(format!(
                    "the pnpm process-group probe timed out ({} attempts, {} ms); next: re-run once, a loaded host can starve it",
                    proof.attempts.len(),
                    proof.elapsed_ms
                ))
            }
        }

        // The inputs a run gives the start (commands/prepare.rs, spawn_metro_only); the listen pin
        // follows once the port is picked.
        let ios = shape != Shape::Android;
        let runtime_pin = if ios {
            qaren::expo_updates::write_preload(&dir, &app)
        } else {
            None
        };
        let inherited = runner.env_var("NODE_OPTIONS");
        let read = runner.run_private(&qaren::package_manager::node_options_spec(manager, &app), &[]);
        let configured = (read.exit_code() == Some(0) && !read.timed_out())
            .then(|| metro::parse_pnpm_node_options(read.stdout()))
            .flatten()
            .flatten();
        let base = configured.or(inherited);

        // Can this host show the regression? With the base options alone a server on localhost must
        // get ::1, and with IPv4-first added 127.0.0.1; otherwise green would prove nothing. The
        // option is spelled out here, not taken from the product, so this stays a fact about the host.
        // The IPv6-first shape needs ::1 again once the order is set back to verbatim under that option.
        // The Android start passes no host, so its regression is a wildcard listener on any host.
        let ipv4_first = match base.as_deref() {
            Some(base) => format!("{base} --dns-result-order=ipv4first"),
            None => "--dns-result-order=ipv4first".to_string(),
        };
        if ios {
            let binds = (
                localhost_bind(&mut runner, manager, &app, base.as_deref(), false),
                localhost_bind(
                    &mut runner,
                    manager,
                    &app,
                    Some(&ipv4_first),
                    shape == Shape::IosLocalhostV6,
                ),
            );
            if let Some(reason) = runner.cancellation() {
                return Seen::Cancelled(reason);
            }
            let wanted = if shape == Shape::IosLocalhostV6 {
                "::1"
            } else {
                "127.0.0.1"
            };
            let second = if shape == Shape::IosLocalhostV6 {
                "with --dns-result-order=ipv4first and the order set back to verbatim"
            } else {
                "with --dns-result-order=ipv4first"
            };
            match binds {
                (Ok(plain), Ok(first)) if plain == "::1" && first == wanted => {
                    say(&format!(
                        "localhost binds: base options -> {plain}; {second} -> {first}"
                    ));
                }
                (Ok(plain), Ok(first)) => return Seen::Blind(format!(
                    "a Node server on localhost binds {plain} with the base options and {first} {second}"
                )),
                (plain, first) => return Seen::Setup(format!(
                    "the localhost bind check could not run: base options {plain:?}; {second} {first:?}; next: re-run once (a loaded host can time it out); if it repeats, run `node -e 0` (through `pnpm exec` for pnpm) in the installed fixture and fix what it reports"
                )),
            }
        }

        // Picked last, close to the start, and read free in both families.
        port = match free_port(&mut runner) {
            Ok(free) => free,
            Err(_) if runner.cancellation().is_some() => {
                return Seen::Cancelled(runner.cancellation().unwrap_or_default())
            }
            Err(read) => return Seen::Setup(format!(
                "no free TCP port was proven in five tries; last: {read}; next: re-run once; if the last read is Unknown again, lsof fails or times out on this host: run `lsof -nP -iTCP -sTCP:LISTEN` there"
            )),
        };
        let mut record =
            common::base_record(&root, &common::ios_scenario_yaml(port), RUN_ID, Phase::Walking);
        let Some(listen_pin) = qaren::metro_listen_pin::write(&dir, port) else {
            return Seen::Setup(format!(
                "the listen pin could not be written into {}; next: check that QAREN_METRO_SMOKE_OUT is writable, the disk is not full and the path is UTF-8",
                dir.display()
            ));
        };
        let mut preloads = Vec::new();
        if let Some(path) = runtime_pin.as_deref() {
            preloads.push(path);
        }
        preloads.push(listen_pin.as_path());
        let spec = qaren::package_manager::app_cli_spec(
            metro::start_spec(
                &app,
                port,
                if ios { Listen::Loopback } else { Listen::Default },
                metro::expo_online(&runner),
                &preloads,
                base.as_deref(),
            ),
            manager,
            &app,
        )
        .unwrap();
        command = spec.rendered();
        // Checked before any socket opens: this job must never serve beyond loopback. Both iOS shapes
        // pass --localhost, and every shape passes the listen pin, which must be on disk.
        let pinned = format!("--require \"{}\"", listen_pin.display());
        let carries_pin = spec
            .env
            .iter()
            .any(|(key, value)| key == "NODE_OPTIONS" && value.contains(&pinned));
        if (ios && !spec.args.iter().any(|arg| arg == "--localhost"))
            || !carries_pin
            || !listen_pin.is_file()
        {
            return Seen::NotLoopback;
        }
        if shape == Shape::IosLocalhostV6 {
            if let Err(e) = std::fs::write(&config, VERBATIM_CONFIG) {
                return Seen::Setup(format!(
                    "cannot write {}: {e}; next: check that the installed fixture is writable",
                    config.display()
                ));
            }
            wrote_config = true;
        }
        if let Some(reason) = runner.cancellation() {
            return Seen::Cancelled(reason);
        }
        if let Err(e) = record.save(&runs) {
            return Seen::Setup(format!(
                "cannot save the run record under {}: {e:?}; next: check that QAREN_METRO_SMOKE_OUT is writable and the disk is not full",
                runs.display()
            ));
        }
        let spawned = match runner.spawn_group(&spec, &log) {
            Ok(spawned) => spawned,
            // Err proves that nothing was spawned; a caught signal is one such Err.
            Err(_) if runner.cancellation().is_some() => {
                return Seen::Cancelled(runner.cancellation().unwrap_or_default())
            }
            Err(e) => return Seen::Setup(format!(
                "cannot spawn {command}: {e}; next: check that node, and for pnpm also pnpm (corepack enable pnpm), is on PATH and that the fixture is installed"
            )),
        };
        started_metro = true;
        group = spawned.pgid;
        // For a run that is killed before its stop, on a machine that is kept.
        say(&format!(
            "METRO_SMOKE_STARTED: Metro process group {group} on port {port}; log {}; if this test is killed before its stop: read `lsof -nP -iTCP:{port} -sTCP:LISTEN` and `ps -o pgid=,command= -p <that pid>`, and only if that is this run's `expo start --port {port}` in group {group}, end it with `kill -TERM -- -{group}`",
            log.display()
        ));
        let identity = capture_pid_identity(&mut runner, spawned.pid);
        if let Some((program, _)) = identity.as_ref().and_then(|id| id.command.split_once(" --config.")) {
            started_by = program.to_string();
        }
        record.resources.metro = Some(MetroResource {
            port,
            endpoint: format!("http://127.0.0.1:{port}"),
            spawned: spawned.clone(),
            identity: identity.clone(),
            log: log.clone(),
        });
        if record.save(&runs).is_err() {
            // Keep the identity this process holds: a second place for the same record.
            used_runs = root.join("runs");
            if let Err(e) = record.save(&used_runs) {
                return Seen::Setup(format!(
                    "the run record of the started Metro could not be saved under {} or {}: {e:?}; next: check free disk space, then re-run",
                    runs.display(),
                    used_runs.display()
                ));
            }
        }

        // The turn of wait_metro_responding, without its restart: liveness, port ownership, then the
        // bind observation. The budget is checked after each turn's observations, as there.
        let started = runner.monotonic_ms();
        let deadline = started + READY_SECONDS * 1000;
        let mut metro_pid = 0;
        let seen = loop {
            if let Some(reason) = runner.cancellation() {
                break Seen::Cancelled(reason);
            }
            // Before the liveness: a pnpm that asks gets no answer and ends, and that is the cause to name.
            if let Some(request) = registry.as_mut().and_then(Registry::asked) {
                break Seen::RegistryAsked(request);
            }
            if !identity
                .as_ref()
                .is_some_and(|id| probe_pid_identity(&mut runner, id) != PidLiveness::Dead)
            {
                break Seen::Exited;
            }
            let owner = match metro::parse_port_owner(&runner.run(&metro::port_owner_spec(port))) {
                metro::PortOwners::Owned(pid) => match metro::pgid_of(&mut runner, pid) {
                    Some(owner_group) if owner_group == group => Some(pid),
                    Some(owner_group) => {
                        waiting = format!(
                            "port {port} is owned by pid {pid} of another process group ({owner_group})"
                        );
                        None
                    }
                    None => {
                        waiting =
                            format!("the process group of port owner pid {pid} could not be read");
                        None
                    }
                },
                metro::PortOwners::Free => {
                    waiting = format!("nothing listens on port {port}");
                    None
                }
                other => {
                    waiting = format!("the owner read of port {port} gave {other:?}");
                    None
                }
            };
            if let Some(owner) = owner {
                metro_pid = owner;
                waiting = format!("pid {owner} of this run's group owns port {port}");
                let (mut observation, class) = metro::observe_bind(&mut runner, port, Some(owner));
                // The listeners are read before the probes, and Expo CLI opens the port for an
                // instant to test it before Metro listens. So the verdict on the listeners comes
                // from one fresh read made after Metro answered, as a run's own read is; with no
                // answer the wait goes on.
                if !answered(&observation) {
                    last = Some(observation);
                } else {
                    observation.listeners =
                        metro::complete_listeners(&runner.run(&metro::listen_spec(port)), port);
                    let exposure = metro::exposure(&observation.listeners);
                    let listeners = observation.listeners.clone();
                    last = Some(observation);
                    // A [::1] row beside 127.0.0.1 is loopback, but not the pin's one bind.
                    if exposure == Exposure::Wider
                        || (exposure == Exposure::Loopback
                            && !only_on_ipv4_loopback(&listeners, owner))
                    {
                        break Seen::NotLoopback;
                    }
                    match class {
                        // Green needs this run's listener itself on 127.0.0.1 and every listener
                        // there, not only an answer there.
                        BindClass::V4
                            if exposure == Exposure::Loopback
                                && only_on_ipv4_loopback(&listeners, owner) =>
                        {
                            break Seen::V4
                        }
                        BindClass::V6Only => break Seen::V6Only,
                        _ => {}
                    }
                }
            }
            if runner.monotonic_ms() >= deadline {
                // A signal caught in this turn made its reads fail: that is a cancellation.
                break match runner.cancellation() {
                    Some(reason) => Seen::Cancelled(reason),
                    None => Seen::NotReady,
                };
            }
            runner.sleep(Duration::from_secs(2));
        };
        seconds = runner.monotonic_ms().saturating_sub(started) / 1000;
        if !matches!(seen, Seen::V4) {
            return seen;
        }
        // Proof that the pin rewrote this Metro's listen, not only that the address was right.
        if !qaren::metro_listen_pin::applied(&dir) {
            return Seen::PinNotApplied;
        }
        if let Some(wanted) = &wanted_pnpm {
            if let Some(release) = pnpm_of(&mut runner, metro_pid) {
                used_pnpm = release;
            }
            // A signal caught during that read made it fail: that is a cancellation.
            if let Some(reason) = runner.cancellation() {
                return Seen::Cancelled(reason);
            }
            if used_pnpm != *wanted {
                return Seen::OtherPnpm;
            }
        }
        // The local cancel row only: keep the proven Metro up so a signal lands while it runs.
        if hold_seconds > 0 {
            say(&format!(
                "METRO_SMOKE_HOLDING: Metro listens on 127.0.0.1:{port}; test process {}; up to {hold_seconds} s",
                std::process::id()
            ));
            let until = runner.monotonic_ms() + hold_seconds * 1000;
            while runner.monotonic_ms() < until && runner.cancellation().is_none() {
                runner.sleep(Duration::from_secs(1));
            }
        }
        Seen::V4
    }))
    .unwrap_or_else(|_| {
        Seen::Setup(
            "the test panicked; its message is above this line in the log; next: read it, then fix the test or the product function it names"
                .into(),
        )
    });

    let stopped = if started_metro {
        stop_and_prove(&mut runner, &used_runs, port)
    } else {
        "nothing was started".to_string()
    };
    let _ = runner.flush_logs();
    // On every exit path, the fixture gets back the state it was copied in.
    let restored = !wrote_config || std::fs::remove_file(&config).is_ok();
    let marker = if qaren::metro_listen_pin::applied(&dir) {
        "present"
    } else {
        "absent"
    };
    // The only stops that prove this run's Metro gone.
    let gone = !started_metro || stopped == "removed" || stopped == "absent";
    // A signal caught after the last check, during the hold or the stop: a green verdict then is a
    // cancellation. A red verdict already diagnosed is kept.
    let seen = match (seen, runner.cancellation()) {
        (Seen::V4, Some(reason)) => Seen::Cancelled(reason),
        (seen, _) => seen,
    };
    // The last look, after the stop: a request made at any time of the run is the verdict, also where it broke the start.
    let request = registry.as_mut().and_then(Registry::asked);
    let asked = match (&registry, &request) {
        (None, _) => "unwatched",
        (Some(_), None) => "unasked",
        (Some(_), Some(request)) => request,
    };
    let seen = match (seen, request.clone()) {
        (Seen::Cancelled(reason), _) => Seen::Cancelled(reason),
        (_, Some(request)) => Seen::RegistryAsked(request),
        (seen, None) => seen,
    };

    let observed = observed(port, last.as_ref());
    let shape_name = shape.name();
    let upstream = "if this change touched neither the Metro start (packages/qaren-cli/src/adapters/metro.rs, src/metro_listen_pin.rs, src/exec.rs) nor the fixture, compare this job's Versions step with the last green run on develop (Node, the runner image) and the fixture's lockfile history";
    let pnpm_first = "next: if that is Corepack's pnpm, this job's pnpm was not the first one QaReN found: QaReN looks in a folder named node_modules/.bin last (ordered in packages/qaren-cli/src/pnpm_start.rs), so the job must put its pnpm in a folder with another name";
    let (bind, verdict) = match &seen {
        Seen::V4 => ("127.0.0.1", None),
        Seen::V6Only => ("[::1]-only", Some(format!(
            "METRO_SMOKE_IPV6_ONLY: QaReN's Metro, started as an {shape_name} run starts it, answered on [::1]:{port} and never on 127.0.0.1:{port}, which QaReN and the dev client use; {observed}; next: an iOS run with this Node, Expo CLI and Metro configuration, on a Mac whose localhost resolves to ::1 first, would restart its Metro once on all interfaces; check in this order: (1) the start: start_spec and node_options in packages/qaren-cli/src/adapters/metro.rs must pass --dns-result-order=ipv4first and the listen pin three ways, and the pin in packages/qaren-cli/src/metro_listen_pin.rs must rewrite the listen; (2) the Metro configuration of the fixture this job installed: a metro.config.js, or a file it loads, that calls dns.setDefaultResultOrder overrides that option; (3) if neither changed, compare this job's Versions step with the last green run on develop (Node, the runner image) and the fixture's lockfile history"
        ))),
        Seen::NotLoopback => ("not-loopback", Some(format!(
            "METRO_SMOKE_NOT_LOOPBACK: QaReN's {shape_name} Metro start does not listen on 127.0.0.1 alone (command: {command}); {observed}; next: start_spec in packages/qaren-cli/src/adapters/metro.rs must pass the listen pin written by packages/qaren-cli/src/metro_listen_pin.rs (and --localhost for iOS), and the pin must bind every listen on the port to 127.0.0.1; {upstream}"
        ))),
        Seen::PinNotApplied => ("unpinned", Some(format!(
            "METRO_SMOKE_PIN_NOT_APPLIED: QaReN's {shape_name} Metro listened on 127.0.0.1 only but the listen pin left no marker in runs/{RUN_ID}, so it did not rewrite the listen (command: {command}); {observed}; next: check that the dev server received NODE_OPTIONS with the pin (pnpm workspace nodeOptions, a script that drops NODE_OPTIONS) and that packages/qaren-cli/src/metro_listen_pin.rs writes its marker; {upstream}"
        ))),
        Seen::OtherPnpm => ("other-pnpm", Some(format!(
            "METRO_SMOKE_OTHER_PNPM: this run must start Metro with pnpm {}, and the pnpm release in Metro's own environment is {used_pnpm} (started as: {started_by}); {pnpm_first}",
            wanted_pnpm.as_deref().unwrap_or_default()
        ))),
        Seen::RegistryAsked(request) => ("registry-asked", Some(format!(
            "METRO_SMOKE_REGISTRY_ASKED: this run must ask no package registry, and it got: {request} (Metro started as: {started_by}); {pnpm_first}"
        ))),
        Seen::Blind(detail) => ("blind", Some(format!(
            "METRO_SMOKE_BLIND: on this host {detail}; the smoke proves the IPv4-first option only where these are ::1 and 127.0.0.1; next: return the smoke to its plan owner (AI-466 slice 4) with this line"
        ))),
        Seen::Exited => ("inconclusive", Some(format!(
            "METRO_SMOKE_METRO_EXITED: the dev server exited before it answered, or its process could not be read; next: read runs/{RUN_ID}/logs/metro.log in the metro-bind-smoke artifact; if the log shows the port in use, another process took port {port} first: re-run once; {upstream}"
        ))),
        Seen::NotReady => ("inconclusive", Some(format!(
            "METRO_SMOKE_NOT_READY: QaReN's Metro was not proven to answer on 127.0.0.1:{port} within {READY_SECONDS} s; last port read: {waiting}; {observed}; next: read runs/{RUN_ID}/logs/metro.log in the metro-bind-smoke artifact; the wait ends as soon as Metro answers, so without a defect only a host that starves Metro for the whole budget, another process holding port {port}, or a port read that keeps failing (lsof, ps) causes this: re-run once"
        ))),
        Seen::Cancelled(reason) => ("inconclusive", Some(format!(
            "METRO_SMOKE_CANCELLED: {reason}; Metro stop: {stopped}; next: nothing, unless the run was not meant to be cancelled: then re-run"
        ))),
        Seen::Setup(detail) => ("inconclusive", Some(format!("METRO_SMOKE_SETUP: {detail}"))),
    };
    let left = (!gone).then(|| format!(
        "METRO_SMOKE_METRO_LEFT: the stop did not prove this run's Metro gone ({stopped}); process group {group}, port {port}; QaReN signals only a process group whose leader it can prove, so nothing else was signalled; next: on CI the single-use hosted runner ends it; on a machine that is kept, read `lsof -nP -iTCP:{port} -sTCP:LISTEN` and `ps -o pgid=,command= -p <that pid>`, and only if that is this run's `expo start --port {port}` in group {group}, end it with `kill -TERM -- -{group}`; then read the group stop in packages/qaren-cli/src/commands/cleanup.rs"
    ));
    let config_left = (!restored).then(|| format!(
        "METRO_SMOKE_SETUP: {} was written by this run and could not be removed; next: delete it before another shape runs on this fixture",
        config.display()
    ));
    let failure = [verdict, left, config_left]
        .into_iter()
        .flatten()
        .reduce(|all, next| format!("{all}; {next}"))
    .map(|failure| failure.replace(['\n', '\r'], " "));
    let evidence = format!(
        "shape={shape_name}\nbind={bind}\nmarker={marker}\nobserved={observed}\nseconds={seconds}\nport={port}\ncleanup_metro={stopped}\npnpm={used_pnpm}\nregistry={asked}\ncommand={command}\nfailure={}\n",
        failure.as_deref().unwrap_or("")
    );
    // Inside the folder this run claimed, so nothing that was in the output folder is overwritten.
    let written = std::fs::write(dir.join("result.txt"), &evidence);
    say(evidence.trim_end());
    if let Some(failure) = failure {
        panic!("{failure}");
    }
    written.expect("METRO_SMOKE_SETUP: cannot write result.txt in the run folder; next: check that QAREN_METRO_SMOKE_OUT is writable and the disk is not full");
}
