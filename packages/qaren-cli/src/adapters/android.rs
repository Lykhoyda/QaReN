use crate::exec::{CmdOutput, CmdSpec};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub fn holder(run_id: &str) -> String {
    format!("qaren-{run_id}")
}

pub fn local_serial(adb_port: u16) -> String {
    format!("127.0.0.1:{adb_port}")
}

// Only loopback-tunneled endpoints are legal local serials; anything else
// (USB serials in particular) must never be addressed.
pub fn is_tunneled_serial(serial: &str) -> bool {
    match serial.strip_prefix("127.0.0.1:") {
        Some(port) => port.parse::<u16>().map(|p| p > 0).unwrap_or(false),
        None => false,
    }
}

pub fn adb_path(android_home: &str) -> PathBuf {
    Path::new(android_home).join("platform-tools").join("adb")
}

pub fn emulator_path(android_home: &str) -> PathBuf {
    Path::new(android_home).join("emulator").join("emulator")
}

pub fn list_avds_spec(emulator: &Path) -> CmdSpec {
    CmdSpec::new(
        "emulator-list-avds",
        &emulator.to_string_lossy(),
        &["-list-avds"],
        20,
    )
}

fn ssh_base(host: &str, args: &[String], label: &str, timeout_seconds: u64) -> CmdSpec {
    let mut full = vec![
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=10".to_string(),
        "--".to_string(),
        host.to_string(),
    ];
    full.extend(args.iter().cloned());
    CmdSpec {
        core_log: false,
        withhold_log: false,
        count_lines: false,
        recording_started: None,
        keep_open: None,
        private_terminal: false,
        held: false,
        app_start: None,
        label: label.to_string(),
        program: "ssh".to_string(),
        args: full,
        cwd: None,
        env: Vec::new(),
        unset: Vec::new(),
        registry_auth_env: Vec::new(),
        timeout_seconds,
    }
}

pub fn farm_status_spec(host: &str, farm_path: &str) -> CmdSpec {
    ssh_base(
        host,
        &[format!("~/{farm_path}"), "status".to_string()],
        "farm-status",
        60,
    )
}

pub fn farm_start_spec(
    host: &str,
    farm_path: &str,
    slot: u8,
    holder: &str,
    boot_deadline_seconds: u64,
) -> CmdSpec {
    ssh_base(
        host,
        &[
            format!("~/{farm_path}"),
            "start".to_string(),
            slot.to_string(),
            holder.to_string(),
        ],
        "farm-start",
        boot_deadline_seconds + 60,
    )
}

pub fn farm_stop_spec(host: &str, farm_path: &str, slot: u8) -> CmdSpec {
    ssh_base(
        host,
        &[
            format!("~/{farm_path}"),
            "stop".to_string(),
            slot.to_string(),
        ],
        "farm-stop",
        120,
    )
}

pub fn tunnel_spec(host: &str, adb_port: u16) -> CmdSpec {
    CmdSpec {
        core_log: false,
        withhold_log: false,
        count_lines: false,
        recording_started: None,
        keep_open: None,
        private_terminal: false,
        held: false,
        app_start: None,
        label: "ssh-tunnel".to_string(),
        program: "ssh".to_string(),
        args: vec![
            "-o".to_string(),
            "BatchMode=yes".to_string(),
            "-o".to_string(),
            "ConnectTimeout=10".to_string(),
            "-o".to_string(),
            "ExitOnForwardFailure=yes".to_string(),
            "-N".to_string(),
            "-L".to_string(),
            format!("127.0.0.1:{adb_port}:127.0.0.1:{adb_port}"),
            "--".to_string(),
            host.to_string(),
        ],
        cwd: None,
        env: Vec::new(),
        unset: Vec::new(),
        registry_auth_env: Vec::new(),
        timeout_seconds: 0,
    }
}

// The borrowed server: ADB_SERVER_SOCKET (loopback only), then ANDROID_ADB_SERVER_PORT, then 5037.
pub fn borrowed_server_port(socket: Option<&str>, port: Option<&str>) -> Result<u16, String> {
    let parse = |raw: &str| raw.parse::<u16>().ok().filter(|p| *p > 0);
    if let Some(socket) = socket.filter(|s| !s.is_empty()) {
        return ["tcp:localhost:", "tcp:127.0.0.1:"]
            .iter()
            .find_map(|prefix| socket.strip_prefix(prefix))
            .and_then(parse)
            .ok_or_else(|| {
                format!(
                    "ADB_SERVER_SOCKET {socket:?} is not a loopback adb server (tcp:localhost:<port> or tcp:127.0.0.1:<port>)"
                )
            });
    }
    match port.filter(|p| !p.is_empty()) {
        Some(raw) => {
            parse(raw).ok_or_else(|| format!("ANDROID_ADB_SERVER_PORT {raw:?} is not a TCP port"))
        }
        None => Ok(5037),
    }
}

// One host request to the local adb server, without any client that could start or restart one.
// Request: four hex digits of payload length, then the payload. Reply: OKAY or FAIL, four hex digits of length, that many bytes.
// max_len bounds an OKAY body and 1024 a FAIL message; each read waits at most 500 ms and the whole reply one second.
fn server_query(port: u16, request: &str, max_len: u32) -> Result<Vec<u8>, String> {
    use std::time::{Duration, Instant};
    let mut stream = server_connect(port)?;
    server_send(&mut stream, port, request)?;
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut head = [0u8; 8];
    read_by(&mut stream, deadline, READ_BUDGET, &mut head)
        .map_err(|e| format!("no adb reply from 127.0.0.1:{port}: {e}"))?;
    let not_adb = || format!("127.0.0.1:{port} did not answer as an adb server");
    let refused = match &head[..4] {
        b"OKAY" => false,
        b"FAIL" => true,
        _ => return Err(not_adb()),
    };
    // A refusal is one short line from adb; its own cap keeps the message whatever the success cap.
    let cap = if refused { 1024 } else { max_len };
    let len = parse_hex(&head[4..])
        .filter(|n| *n <= cap)
        .ok_or_else(not_adb)?;
    let mut body = vec![0u8; len as usize];
    read_by(&mut stream, deadline, READ_BUDGET, &mut body).map_err(|_| not_adb())?;
    if refused {
        return Err(refusal(port, request, &body));
    }
    Ok(body)
}

const READ_BUDGET: std::time::Duration = std::time::Duration::from_millis(500);

fn server_connect(port: u16) -> Result<std::net::TcpStream, String> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, READ_BUDGET)
        .map_err(|e| format!("cannot connect to 127.0.0.1:{port}: {e}"))
}

fn server_send(stream: &mut std::net::TcpStream, port: u16, request: &str) -> Result<(), String> {
    use std::io::Write;
    stream
        .set_write_timeout(Some(READ_BUDGET))
        .and_then(|()| stream.write_all(format!("{:04x}{request}", request.len()).as_bytes()))
        .map_err(|e| format!("cannot ask 127.0.0.1:{port} for {request}: {e}"))
}

// Fills buf before the deadline; each read waits at most per_read, and one that times out fails the fill.
fn read_by(
    stream: &mut std::net::TcpStream,
    deadline: std::time::Instant,
    per_read: std::time::Duration,
    buf: &mut [u8],
) -> std::io::Result<()> {
    use std::io::{ErrorKind, Read};
    let mut filled = 0;
    while filled < buf.len() {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err(ErrorKind::TimedOut.into());
        }
        stream.set_read_timeout(Some(left.min(per_read)))?;
        match stream.read(&mut buf[filled..]) {
            Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
            Ok(n) => filled += n,
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn refusal(port: u16, request: &str, message: &[u8]) -> String {
    let message: String = String::from_utf8_lossy(message).chars().take(200).collect();
    format!("the adb server on 127.0.0.1:{port} refused {request}: {message}")
}

// One shell command on one device through the local adb server, still without any client.
// host:transport:<serial> and then shell:<command> each answer a bare OKAY (FAIL carries a hex length and
// a message); the command's output then streams until the device closes it. The output is capped at
// max_len bytes and the whole exchange at three seconds, so a device still starting cannot hold doctor.
pub fn server_shell(
    port: u16,
    serial: &str,
    command: &str,
    max_len: usize,
) -> Result<String, String> {
    use std::io::{ErrorKind, Read};
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut stream = server_connect(port)?;
    let not_adb = || format!("127.0.0.1:{port} did not answer as an adb server");
    // The server answers shell: only once the device has opened its shell service, which a busy
    // emulator may take well over one host read to do: only the exchange deadline bounds these reads.
    let wait = Duration::MAX;
    let status = |stream: &mut std::net::TcpStream, request: &str| -> Result<(), String> {
        server_send(stream, port, request)?;
        let mut head = [0u8; 4];
        read_by(stream, deadline, wait, &mut head)
            .map_err(|e| format!("no adb reply from 127.0.0.1:{port} to {request}: {e}"))?;
        match &head {
            b"OKAY" => Ok(()),
            b"FAIL" => {
                let mut len = [0u8; 4];
                read_by(stream, deadline, wait, &mut len).map_err(|_| not_adb())?;
                let len = parse_hex(&len).filter(|n| *n <= 1024).ok_or_else(not_adb)?;
                let mut message = vec![0u8; len as usize];
                read_by(stream, deadline, wait, &mut message).map_err(|_| not_adb())?;
                Err(refusal(port, request, &message))
            }
            _ => Err(not_adb()),
        }
    };
    status(&mut stream, &format!("host:transport:{serial}"))?;
    status(&mut stream, &format!("shell:{command}"))?;
    let mut output = Vec::new();
    let mut chunk = [0u8; 256];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(format!("{serial} did not finish `{command}` within 3 s"));
        }
        stream
            .set_read_timeout(Some(left.min(READ_BUDGET)))
            .map_err(|e| format!("cannot read `{command}` from {serial}: {e}"))?;
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) if output.len() + n > max_len => {
                return Err(format!(
                    "`{command}` on {serial} printed more than {max_len} bytes"
                ))
            }
            Ok(n) => output.extend_from_slice(&chunk[..n]),
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::Interrupted | ErrorKind::WouldBlock | ErrorKind::TimedOut
                ) => {}
            Err(e) => return Err(format!("cannot read `{command}` from {serial}: {e}")),
        }
    }
    Ok(String::from_utf8_lossy(&output).into_owned())
}

// The server's own host:version reply: proves an adb server listens, without any client that could restart it.
pub fn server_version(port: u16) -> Result<u32, String> {
    let body = server_query(port, "host:version", 8)?;
    parse_hex(&body).ok_or_else(|| format!("127.0.0.1:{port} did not answer as an adb server"))
}

// The server's own device list, in `adb devices` row form without the header; OKAY0000 is an empty list.
pub fn server_devices(port: u16) -> Result<String, String> {
    server_query(port, "host:devices", 0xffff)
        .map(|body| String::from_utf8_lossy(&body).into_owned())
}

fn parse_hex(bytes: &[u8]) -> Option<u32> {
    bytes
        .iter()
        .all(u8::is_ascii_hexdigit)
        .then(|| u32::from_str_radix(std::str::from_utf8(bytes).ok()?, 16).ok())
        .flatten()
}

pub fn client_version_spec(adb: &Path) -> CmdSpec {
    CmdSpec::new("adb-version", &adb.to_string_lossy(), &["version"], 20)
}

// "Android Debug Bridge version 1.0.N": N is the number the server reports.
pub fn parse_client_version(stdout: &str) -> Option<u32> {
    stdout
        .lines()
        .find_map(|l| l.trim().strip_prefix("Android Debug Bridge version "))
        .and_then(|v| v.rsplit('.').next())
        .and_then(|n| n.parse().ok())
}

// Any adb call would start a missing server or restart one of another version; prove neither applies.
pub fn borrowed_server_compatible(
    runner: &mut dyn crate::exec::Runner,
    adb: &Path,
    server_port: u16,
) -> Result<(), String> {
    let server = runner.adb_server_version(server_port).map_err(|_| {
        format!("no adb server answers on port {server_port}; start it, then re-run")
    })?;
    let output = runner.run(&client_version_spec(adb));
    let client = output
        .ok()
        .then(|| parse_client_version(&output.stdout))
        .flatten()
        .ok_or_else(|| format!("cannot read the version of {}", adb.display()))?;
    if client != server {
        return Err(format!(
            "adb at {} is version {client}, the server on port {server_port} is {server}; running it would restart the server",
            adb.display()
        ));
    }
    Ok(())
}

pub fn devices_spec(adb: &Path, server_port: u16) -> CmdSpec {
    adb_client("adb-devices", adb, server_port, &["devices"], 20)
}

// (serial, state) pairs from `adb devices` or host:devices, skipping the header and blank lines.
// Rows are `serial\tstate`; a serial adb cannot read may contain spaces (`(no serial number)`).
// The state is the first word, except `no permissions (...)`, which keeps both words.
pub fn parse_devices(stdout: &str) -> Vec<(String, String)> {
    stdout
        .lines()
        .filter(|l| !l.starts_with("List of devices") && !l.starts_with('*'))
        .filter_map(|l| {
            let line = l.trim();
            let (serial, rest) = line
                .split_once('\t')
                .or_else(|| line.split_once(char::is_whitespace))?;
            let (serial, rest) = (serial.trim(), rest.trim_start());
            let state = if rest.starts_with("no permissions") {
                "no permissions"
            } else {
                rest.split_whitespace().next()?
            };
            Some((serial.to_string(), state.to_string()))
        })
        .collect()
}

// None when the list could not be read, which says nothing about the device.
pub fn serial_listed(
    runner: &mut dyn crate::exec::Runner,
    adb: &Path,
    server_port: u16,
    serial: &str,
    timeout_seconds: u64,
) -> Option<bool> {
    let mut spec = devices_spec(adb, server_port);
    spec.timeout_seconds = timeout_seconds;
    let listed = runner.run(&spec);
    listed.ok().then(|| {
        parse_devices(&listed.stdout)
            .iter()
            .any(|(row, _)| row == serial)
    })
}

// A listed row that is not an emulator, a host:port endpoint or a wireless connection; an unreadable serial still counts.
pub fn is_physical_serial(serial: &str) -> bool {
    !crate::scenario::is_emulator_serial(serial)
        && !serial.contains(':')
        && !crate::scenario::is_wireless_serial(serial)
}

// (subreason, detail, next step) for an attached device that cannot be used.
pub type DeviceProblem = (&'static str, String, String);

fn device_label(serial: &str) -> String {
    if crate::scenario::is_usb_serial(serial) {
        format!("Android device {serial}")
    } else {
        "an attached device whose serial adb cannot read".to_string()
    }
}

// Shared device-state causes and fixes for doctor and check.
pub fn device_problem(serial: &str, state: &str, linux: bool) -> Option<DeviceProblem> {
    let who = device_label(serial);
    let replug = "replug the USB cable and wake the phone; re-run when it lists as `device`";
    Some(match state {
        "device" => return None,
        "no permissions" => (
            "usb-no-permissions",
            format!("{who}: this account has no USB permission for it (adb: no permissions)"),
            if linux {
                "give this account USB access: add it to the plugdev group (`sudo usermod -aG plugdev $LOGNAME`, then log out and in) and install the Android udev rules (Ubuntu: `apt-get install android-sdk-platform-tools-common`), replug the phone, restart this account's adb server, then re-run"
            } else {
                "replug the phone and check the cable, then re-run"
            }
            .to_string(),
        ),
        "unauthorized" => (
            "usb-unauthorized",
            format!("{who}: USB debugging from this computer is not accepted on the phone (adb: unauthorized)"),
            "unlock the phone and accept 'Allow USB debugging' (tick 'Always allow from this computer'); if no prompt shows, replug the cable; then re-run".to_string(),
        ),
        "offline" => ("device-offline", format!("{who}: offline (adb: offline)"), replug.to_string()),
        other => (
            "device-offline",
            format!("{who}: not ready (adb: {})", shown_state(other)),
            replug.to_string(),
        ),
    })
}

// The state is the server's text: show it only as one short plain word.
pub fn shown_state(state: &str) -> &str {
    if state.len() <= 32
        && state
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        state
    } else {
        "an unrecognized state"
    }
}

// One USB device is held by one adb server: name the one that holds it, never stop it.
pub fn held_by_other_server(serial: &str, port: u16, holder_port: u16) -> DeviceProblem {
    (
        "device-held-by-other-server",
        format!(
            "{} is attached to the adb server on port {holder_port}, not to the one on port {port}",
            device_label(serial)
        ),
        format!("set ANDROID_ADB_SERVER_PORT={holder_port} and unset ADB_SERVER_SOCKET to run through it, or have its owner stop it; QaReN does not stop a server it did not start"),
    )
}

pub fn not_attached(serial: &str, port: u16) -> DeviceProblem {
    (
        "device-not-attached",
        format!(
            "no Android device with serial {serial} is attached to the adb server on port {port}"
        ),
        "attach the phone over USB with USB debugging enabled, then re-run".to_string(),
    )
}

pub const DEVICE_GONE: &str = "device-gone";
pub const METRO_PORT_HELD: &str = "metro-port";

pub fn device_gone(serial: &str, physical: bool) -> DeviceProblem {
    (
        DEVICE_GONE,
        format!("{serial} is no longer connected to adb: the install failed and `adb devices` does not list it"),
        if physical {
            format!("reconnect {serial} over USB and wake it, then re-run")
        } else {
            format!("start {serial} again, then re-run")
        },
    )
}

// The adb server a user's own adb client starts; it may hold a phone another port cannot see.
pub const DEFAULT_ADB_PORT: u16 = 5037;

// Readable USB serials the server on 5037 lists as `device` and the run's port does not, listed there or not.
// One raw host:devices query: no adb client runs and no server starts; no answer means nobody holds one.
pub fn held_on_default_server(
    runner: &dyn crate::exec::Runner,
    port: u16,
    rows: &[(String, String)],
) -> Vec<String> {
    if port == DEFAULT_ADB_PORT {
        return Vec::new();
    }
    let Ok(listed) = runner.adb_server_devices(DEFAULT_ADB_PORT) else {
        return Vec::new();
    };
    parse_devices(&listed)
        .into_iter()
        .filter(|(serial, state)| {
            state == "device"
                && crate::scenario::is_usb_serial(serial)
                && !rows.iter().any(|(s, st)| s == serial && st == "device")
        })
        .map(|(serial, _)| serial)
        .collect()
}

// The one cause for a phone on the run's port (`state` None: not listed there), for doctor and check alike.
// Another server having it as `device` comes before its own state: that next step can be taken at once.
pub fn device_cause(
    serial: &str,
    state: Option<&str>,
    port: u16,
    held: &[String],
    linux: bool,
) -> Option<DeviceProblem> {
    if state == Some("device") {
        return None;
    }
    if port != DEFAULT_ADB_PORT && held.iter().any(|s| s == serial) {
        return Some(held_by_other_server(serial, port, DEFAULT_ADB_PORT));
    }
    match state {
        Some(state) => device_problem(serial, state, linux),
        None => Some(not_attached(serial, port)),
    }
}

pub fn wireless_not_supported(serial: &str) -> DeviceProblem {
    (
        "wireless-not-supported",
        format!("{serial} is a wireless adb connection; QaReN uses a phone over a USB cable only"),
        "attach the phone with a USB cable and pass the serial adb lists for the cable connection, then re-run".to_string(),
    )
}

// For texts that say what was listed and not used; empty when no wireless row is listed.
pub fn wireless_note(rows: &[(String, String)]) -> String {
    match rows
        .iter()
        .filter(|(serial, _)| crate::scenario::is_wireless_serial(serial))
        .count()
    {
        0 => String::new(),
        n => format!("; {n} wireless adb connection(s) listed and not used (USB cable only)"),
    }
}

pub fn getprop_spec(adb: &Path, server_port: u16, serial: &str, prop: &str) -> CmdSpec {
    adb_client(
        "adb-getprop",
        adb,
        server_port,
        &["-s", serial, "shell", "getprop", prop],
        20,
    )
}

pub fn avd_name_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-emu-avd-name",
        adb,
        server_port,
        &["-s", serial, "emu", "avd", "name"],
        20,
    )
}

pub fn parse_avd_name(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && *l != "OK")
        .map(str::to_string)
}

// A positive "nothing listens": only a refused loopback connect; a timeout or any other error is inconclusive.
pub fn server_absent(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    matches!(
        std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(500)),
        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused
    )
}

// adb prefers ADB_SERVER_SOCKET and hands it to the server it launches as `-L`, which rejects an
// explicit host: the bare port binds loopback on exactly the port the run resolved.
pub fn start_server_spec(adb: &Path, server_port: u16) -> CmdSpec {
    CmdSpec::new(
        "adb-start-server",
        &adb.to_string_lossy(),
        &["start-server"],
        30,
    )
    .env("ADB_SERVER_SOCKET", &server_bind_socket(server_port))
}

// getprop ro.product.model as a record-safe name: other characters become `_`, at most 128 bytes.
pub fn sanitize_model(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(128)
        .collect()
}

pub fn dumpsys_power_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-dumpsys-power",
        adb,
        server_port,
        &["-s", serial, "shell", "dumpsys", "power"],
        20,
    )
}

pub fn dumpsys_window_policy_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-dumpsys-window-policy",
        adb,
        server_port,
        &["-s", serial, "shell", "dumpsys", "window", "policy"],
        20,
    )
}

pub fn wake_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-wake",
        adb,
        server_port,
        &["-s", serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"],
        20,
    )
}

// Dismisses only a non-secure keyguard; a PIN or pattern stays, whatever the exit status says.
pub fn dismiss_keyguard_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-dismiss-keyguard",
        adb,
        server_port,
        &["-s", serial, "shell", "wm", "dismiss-keyguard"],
        20,
    )
}

// None is unknown: an unreadable read or a field this Android version does not print.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockState {
    pub awake: Option<bool>,
    pub showing: Option<bool>,
    pub secure: Option<bool>,
    // False while Android prints the values it assumes until its lock-screen service answers
    // (showing and secure: KeyguardServiceDelegate's reset); None when this output cannot tell.
    pub answered: Option<bool>,
}

impl LockState {
    pub fn secure_lock_showing(&self) -> bool {
        self.showing == Some(true) && self.secure == Some(true)
    }

    pub fn unknown(&self) -> bool {
        self.awake.is_none() || self.showing.is_none() || self.secure.is_none()
    }

    pub fn describe(&self) -> String {
        let show = |v: Option<bool>| v.map_or("unknown".to_string(), |v| v.to_string());
        format!(
            "awake={} keyguard showing={} secure={}",
            show(self.awake),
            show(self.showing),
            show(self.secure)
        )
    }
}

// `dumpsys power` mWakefulness=, then `dumpsys window policy`'s KeyguardServiceDelegate block: exact keys only,
// so showingAndNotOccluded= and the nested KeyguardStateMonitor's mIsShowing= never count. Android 7 to 16
// print that nested block only while the lock-screen service is connected. Android 17 prints neither it nor
// secure=, but the assumed values themselves: a SIM PIN prompt is the one real state that reads the same.
pub fn parse_lock_state(power: Option<&str>, window: Option<&str>) -> LockState {
    let awake = power.and_then(|text| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix("mWakefulness="))
            .map(|v| v.trim() == "Awake")
    });
    let mut showing = None;
    let mut secure = None;
    let (mut monitor, mut restricted, mut sim_secure) = (false, None, None);
    if let Some(text) = window {
        let mut lines = text.lines();
        if let Some(head) = lines
            .by_ref()
            .find(|l| l.trim() == "KeyguardServiceDelegate")
        {
            let depth = head.len() - head.trim_start().len();
            for line in lines {
                let indent = line.len() - line.trim_start().len();
                if line.trim().is_empty() || indent <= depth {
                    break;
                }
                let flag = |v: &str| match v.trim() {
                    "true" => Some(true),
                    "false" => Some(false),
                    _ => None,
                };
                if line.trim() == "KeyguardStateMonitor" {
                    monitor = true;
                } else if let Some(v) = line.trim().strip_prefix("inputRestricted=") {
                    restricted = flag(v);
                } else if let Some(v) = line.trim().strip_prefix("simSecure=") {
                    sim_secure = flag(v);
                } else if let Some(v) = line.trim().strip_prefix("showing=") {
                    showing = flag(v);
                } else if let Some(v) = line.trim().strip_prefix("secure=") {
                    secure = flag(v);
                }
            }
        }
    }
    let showing_now = showing == Some(true);
    let answered = match (secure, sim_secure) {
        (Some(secure), _) => Some(monitor || !(showing_now && secure)),
        (None, Some(sim_secure)) => Some(!(showing_now && sim_secure && restricted == Some(true))),
        (None, None) => None,
    };
    LockState {
        awake,
        showing,
        secure,
        answered,
    }
}

// Two reads, never a change: a failed read leaves its fields unknown.
pub fn read_lock_state(
    runner: &mut dyn crate::exec::Runner,
    adb: &Path,
    server_port: u16,
    serial: &str,
) -> LockState {
    let mut read = |spec: CmdSpec| {
        let output = runner.run(&spec);
        output.ok().then_some(output.stdout)
    };
    let power = read(dumpsys_power_spec(adb, server_port, serial));
    let window = read(dumpsys_window_policy_spec(adb, server_port, serial));
    parse_lock_state(power.as_deref(), window.as_deref())
}

// QaReN neither can nor may pass a PIN or pattern: a lock still showing after one wake and dismiss refuses.
// `tried` says what QaReN already did; a secure lock seen at selection is refused before any attempt.
pub fn device_locked(serial: &str, state: &LockState, tried: &str) -> DeviceProblem {
    (
        "device-locked",
        format!(
            "{serial} shows its lock screen ({}); {tried}",
            state.describe()
        ),
        "unlock the device; for a dedicated test phone set Screen lock to None or Swipe; then re-run"
            .to_string(),
    )
}

// Nothing is known about a lock here, so the next step never names one.
pub fn lock_service_not_ready(serial: &str, waited_seconds: u64) -> DeviceProblem {
    (
        "lock-service-not-ready",
        format!(
            "{serial} has finished booting, but Android's lock-screen service did not answer in {waited_seconds} s, so QaReN cannot tell whether the device is locked"
        ),
        "wait until the device shows its home or lock screen, then try again; if this repeats, restart the device and re-run"
            .to_string(),
    )
}

pub fn several_devices(serials: &[&str]) -> DeviceProblem {
    let listed = serials.join(", ");
    (
        "several-devices",
        format!(
            "{} physical devices are ready ({listed}); qaren check borrows exactly one",
            serials.len()
        ),
        format!("pass --device <serial>: {listed}"),
    )
}

// One start was tried: report what the command said and that the port still does not answer, separately.
pub fn server_not_started(adb: &Path, port: u16, command: &str, probe: &str) -> DeviceProblem {
    (
        "adb-server-not-started",
        format!(
            "no adb server answered on port {port}; QaReN ran `adb start-server` once ({command}) and the port still does not answer ({probe})"
        ),
        format!(
            "QaReN tried once to start the adb server on port {port} and it does not answer; run `ADB_SERVER_SOCKET={} '{}' start-server` and read its error, then re-run",
            server_bind_socket(port),
            adb.display()
        ),
    )
}

// Preserve user options, then apply QaReN's worker cap and daemon policy.
pub fn gradle_opts(
    user: Option<&str>,
    jobs: Option<std::num::NonZeroU32>,
    no_daemon: bool,
) -> Option<String> {
    // The user's text stays verbatim: gradlew parses its quoting.
    let mut opts: Vec<String> = user
        .filter(|u| !u.trim().is_empty())
        .map(str::to_string)
        .into_iter()
        .collect();
    if let Some(jobs) = jobs {
        opts.push(format!("-Dorg.gradle.workers.max={jobs}"));
    }
    if no_daemon {
        opts.push("-Dorg.gradle.daemon=false".into());
    }
    (!opts.is_empty()).then(|| opts.join(" "))
}

fn with_gradle_opts(spec: CmdSpec, gradle_opts: Option<&str>) -> CmdSpec {
    match gradle_opts {
        Some(opts) => spec.env("GRADLE_OPTS", opts),
        None => spec,
    }
}

// --no-daemon so no Gradle JVM outlives the run's build group; ANDROID_HOME is inherited.
pub fn gradle_assemble_spec(
    project_root: &Path,
    abi: &str,
    deadline_seconds: u64,
    gradle_opts: Option<&str>,
) -> CmdSpec {
    let spec = CmdSpec::new(
        "gradle-assemble",
        "./gradlew",
        &[
            ":app:assembleDebug",
            &format!("-PreactNativeArchitectures={abi}"),
            "--no-daemon",
            "--console=plain",
        ],
        deadline_seconds,
    )
    .without_pnpm_install()
    .cwd(&project_root.join("android"))
    .env("CI", "1")
    .env("EXPO_NO_TELEMETRY", "1");
    with_gradle_opts(spec, gradle_opts)
}

// Inside the run's own folder; removed after every Gradle attempt.
pub const NATIVE_CAP_DIR: &str = ".qaren-gradle";
const NATIVE_CAP_FILE: &str = "qaren-native-cap.gradle";
const NATIVE_CAP_MARKER: &str = "marker";
// Only N and the free-space floor are filled in: every other byte is the script the builds were measured with.
pub const NATIVE_CAP_SCRIPT: &str = include_str!("native_cap.gradle.in");
// Below this much free space, a module with a native folder of the developer's keeps its own arguments.
pub const NATIVE_SET_FREE_BYTES: u64 = 5 << 30;
const NATIVE_CAP_MARKER_MAX_BYTES: u64 = 64 * 1024;
const NATIVE_CAP_MARKER_MAX_LINES: usize = 2_000;
const NATIVE_CAP_LINE_MAX_BYTES: usize = 512;
const NATIVE_CAP_SHAPES: [&str; 7] = [
    "agp", "pool", "kept", "ndkbuild", "slot", "unbound", "error",
];
const NATIVE_KEEP_WORDS: &str = "keep this checkout's own native build folders";

pub fn native_cap_script(jobs: std::num::NonZeroU32) -> String {
    NATIVE_CAP_SCRIPT
        .replace("@N@", &jobs.to_string())
        .replace("@FLOOR@", &NATIVE_SET_FREE_BYTES.to_string())
}

// The CMake arguments are part of AGP's native folder hash, so N and the floor are the only per-build values and
// the run's paths reach the script as properties. On error `spec` is unchanged and nothing is left behind.
pub fn cap_native_compile(
    spec: &mut CmdSpec,
    run_dir: &Path,
    jobs: std::num::NonZeroU32,
    pool: bool,
) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let dir = run_dir.join(NATIVE_CAP_DIR);
    let script = dir.join(NATIVE_CAP_FILE);
    let marker = dir.join(NATIVE_CAP_MARKER);
    let (Some(script_text), Some(marker_text)) = (script.to_str(), marker.to_str()) else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "the run folder's path is not UTF-8",
        ));
    };
    std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&script)
        .and_then(|mut file| file.write_all(native_cap_script(jobs).as_bytes()));
    if let Err(error) = written {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(error);
    }
    spec.args.extend([
        "--init-script".to_string(),
        script_text.to_string(),
        format!("-Dqaren.nativeCap.marker={marker_text}"),
    ]);
    if !pool {
        spec.args.push("-Dqaren.nativeCap.pool=off".into());
    }
    Ok(())
}

// Which one retry a capped Gradle build that failed gets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapFailure {
    // Gradle blames the init script itself: retry without it.
    Script,
    // ninja does not know QaReN's job pool (an app's own JOB_POOLS, or CMake older than 3.11): retry slot only.
    PoolRejected,
}

impl CapFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            CapFailure::Script => "the Gradle cap script failed the build",
            CapFailure::PoolRejected => "ninja did not accept QaReN's job pool",
        }
    }
}

// Read from the tail of the failed attempt's Gradle log; any other failure is the app's and is not retried.
pub fn cap_failure(log_tail: &str) -> Option<CapFailure> {
    // Only the location under Gradle's failure heading: a deprecation warning names the script in the same form.
    let lines: Vec<&str> = log_tail.lines().map(str::trim).collect();
    let names_script = lines.windows(2).any(|pair| {
        pair[0] == "* Where:"
            && pair[1]
                .strip_prefix("Initialization script '")
                .and_then(|rest| rest.split_once('\''))
                // Gradle may print a canonical path, so only the file name is compared.
                .is_some_and(|(path, _)| path.ends_with(NATIVE_CAP_FILE))
    });
    if names_script {
        return Some(CapFailure::Script);
    }
    log_tail
        .contains("unknown pool name 'qaren_native'")
        .then_some(CapFailure::PoolRejected)
}

// What the receipt may claim, from the marker the script wrote; `retry` is the retry that ran before this attempt.
pub fn native_cap_applied(
    run_dir: &Path,
    jobs: std::num::NonZeroU32,
    retry: Option<CapFailure>,
) -> String {
    use std::io::Read;
    if retry == Some(CapFailure::Script) {
        return "uncapped (the cap script failed the build; retried once without it)".into();
    }
    let path = run_dir.join(NATIVE_CAP_DIR).join(NATIVE_CAP_MARKER);
    let Ok(file) = std::fs::File::open(&path) else {
        return "uncapped (the Gradle cap script did not run)".into();
    };
    let mut bytes = Vec::new();
    let unreadable = || "uncapped (unreadable cap marker)".to_string();
    if file
        .take(NATIVE_CAP_MARKER_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > NATIVE_CAP_MARKER_MAX_BYTES
    {
        return unreadable();
    }
    let Ok(text) = String::from_utf8(bytes) else {
        return unreadable();
    };
    let lines: Vec<(&str, &str)> = match text
        .lines()
        .map(|line| {
            line.split_once(' ')
                .filter(|(shape, _)| {
                    line.len() <= NATIVE_CAP_LINE_MAX_BYTES && NATIVE_CAP_SHAPES.contains(shape)
                })
                .ok_or(())
        })
        .collect::<Result<Vec<_>, ()>>()
    {
        Ok(lines) if lines.len() <= NATIVE_CAP_MARKER_MAX_LINES => lines,
        _ => return unreadable(),
    };
    if let Some((shape, rest)) = lines
        .iter()
        .find(|(shape, _)| matches!(*shape, "unbound" | "error"))
    {
        return format!("uncapped ({shape} {rest})");
    }
    // A variant line names `<project>:<variant>`; a module counts once however many variants it has.
    let projects = |wanted: &str| {
        lines
            .iter()
            .filter(|(shape, _)| *shape == wanted)
            .map(|(_, rest)| rest.rsplit_once(':').map_or(*rest, |(project, _)| project))
            .collect::<std::collections::BTreeSet<_>>()
            .len()
    };
    let (pooled, kept, ndk_build) = (projects("pool"), projects("kept"), projects("ndkbuild"));
    let slot = lines.iter().any(|(shape, _)| *shape == "slot");
    let tail = if ndk_build > 0 {
        format!("; ndk-build modules uncapped: {ndk_build}")
    } else {
        String::new()
    };
    let words = if retry == Some(CapFailure::PoolRejected) {
        if slot {
            "one CMake module at a time, jobs uncapped (ninja did not accept QaReN's job pool; retried once without the pool)".to_string()
        } else {
            "uncapped (ninja did not accept QaReN's job pool; the retry bound no native task)"
                .to_string()
        }
    } else if pooled == 0 && kept == 0 {
        "none (no CMake build)".to_string()
    } else if !slot {
        // The build stopped while Gradle was configuring, or its task graph held no CMake task.
        "none (no CMake task ran)".to_string()
    } else if kept == 0 {
        format!("at most {jobs} CMake jobs at once ({pooled} modules)")
    } else if pooled == 0 {
        format!(
            "one CMake module at a time, jobs uncapped (under 5 GiB free: {kept} modules {NATIVE_KEEP_WORDS})"
        )
    } else {
        format!(
            "at most {jobs} CMake jobs at once in {pooled} modules; {kept} modules {NATIVE_KEEP_WORDS}, jobs uncapped (under 5 GiB free)"
        )
    };
    format!("{words}{tail}")
}

pub fn server_socket(server_port: u16) -> String {
    format!("tcp:127.0.0.1:{server_port}")
}

// adb's server-side -L rejects explicit hostnames; a bare port binds loopback.
pub fn server_bind_socket(server_port: u16) -> String {
    format!("tcp:{server_port}")
}

pub fn fetch_adbkey_spec(host: &str) -> CmdSpec {
    ssh_base(
        host,
        &["cat".to_string(), "~/.android/adbkey".to_string()],
        "fetch-adbkey",
        30,
    )
}

// The run-scoped adb server: bound to an explicit loopback port, authenticating
// with the farm host's vendor key, never the Mac's global adb server.
// --one-device hard-limits the server to the leased endpoint (USB devices stay
// invisible), and disabling emulator port scanning keeps the tunneled endpoint
// a plain 127.0.0.1:<port> transport instead of a phantom emulator-<console>
// serial whose console port is not tunneled.
pub fn adb_server_spec(adb: &Path, server_port: u16, serial: &str, vendor_key: &Path) -> CmdSpec {
    CmdSpec::new(
        "adb-private-server",
        &adb.to_string_lossy(),
        &[
            "--one-device",
            serial,
            "-L",
            &server_bind_socket(server_port),
            "server",
            "nodaemon",
        ],
        0,
    )
    .env("ADB_VENDOR_KEYS", &vendor_key.to_string_lossy())
    .env("ADB_LOCAL_TRANSPORT_MAX_PORT", "5553")
}

// The run-scoped adb server for an explicitly claimed physical USB device:
// --one-device makes the named serial the only device the server (and every
// client routed through it, expo's included) can ever see. The host's default
// adb key — the one the phone already trusts — is pinned explicitly so an
// ambient ADB_VENDOR_KEYS cannot swap credentials nondeterministically.
pub fn usb_adb_server_spec(adb: &Path, server_port: u16, serial: &str, host_key: &Path) -> CmdSpec {
    CmdSpec::new(
        "adb-usb-server",
        &adb.to_string_lossy(),
        &[
            "--one-device",
            serial,
            "-L",
            &server_bind_socket(server_port),
            "server",
            "nodaemon",
        ],
        0,
    )
    .env("ADB_VENDOR_KEYS", &host_key.to_string_lossy())
    .env("ADB_LOCAL_TRANSPORT_MAX_PORT", "5553")
}

pub fn usb_lock_name(serial: &str) -> String {
    format!("usb-{serial}")
}

// -r replaces an existing install, -d allows a versionCode downgrade: a
// verified cached dev client may legitimately be older than what a physical
// device currently carries.
pub fn adb_install_spec(adb: &Path, server_port: u16, serial: &str, apk: &Path) -> CmdSpec {
    adb_client(
        "adb-install",
        adb,
        server_port,
        &["-s", serial, "install", "-r", "-d", &apk.to_string_lossy()],
        300,
    )
}

// The package manager answered: its codes are a closed vocabulary, so nothing else in the output is needed.
pub fn install_verdict(install: &CmdOutput) -> bool {
    install_code(install, &["INSTALL_FAILED_", "INSTALL_PARSE_FAILED_"]).is_some()
}

// The verdicts about the file itself, which every device of this ABI would repeat. The rest are about the device.
pub fn apk_file_rejection(install: &CmdOutput) -> Option<&str> {
    install_code(
        install,
        &[
            "INSTALL_PARSE_FAILED_",
            "INSTALL_FAILED_INVALID_APK",
            "INSTALL_FAILED_NO_MATCHING_ABIS",
        ],
    )
}

fn install_code<'a>(install: &'a CmdOutput, prefixes: &[&str]) -> Option<&'a str> {
    [&install.stdout, &install.stderr]
        .into_iter()
        .find_map(|text| {
            let start = prefixes.iter().find_map(|prefix| text.find(prefix))?;
            let code = &text[start..];
            let end = code
                .find(|c: char| !c.is_ascii_uppercase() && !c.is_ascii_digit() && c != '_')
                .unwrap_or(code.len());
            Some(&code[..end])
        })
}

// The dev client reaches this host's Metro through adb reverse, identically on
// tunneled emulators and USB devices.
pub fn adb_reverse_spec(adb: &Path, server_port: u16, serial: &str, metro_port: u16) -> CmdSpec {
    let forward = format!("tcp:{metro_port}");
    adb_client(
        "adb-reverse",
        adb,
        server_port,
        &["-s", serial, "reverse", &forward, &forward],
        30,
    )
}

// A borrowed emulator's existing mapping is someone else's: never rebind it.
pub fn adb_reverse_no_rebind_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    metro_port: u16,
) -> CmdSpec {
    let forward = format!("tcp:{metro_port}");
    adb_client(
        "adb-reverse",
        adb,
        server_port,
        &["-s", serial, "reverse", "--no-rebind", &forward, &forward],
        30,
    )
}

pub fn adb_reverse_remove_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    metro_port: u16,
) -> CmdSpec {
    let forward = format!("tcp:{metro_port}");
    adb_client(
        "adb-reverse-remove",
        adb,
        server_port,
        &["-s", serial, "reverse", "--remove", &forward],
        30,
    )
}

// adb's server ends itself when the device opens a host port that none of its mappings name, and it
// forgets a mapping before the device closes it. This second mapping to the Metro port, under a name
// no app opens, keeps the port known while the real mapping is removed.
fn reverse_guard(metro_port: u16) -> String {
    format!("localabstract:qaren-reverse-guard-{metro_port}")
}

pub fn adb_reverse_guard_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    metro_port: u16,
) -> CmdSpec {
    adb_client(
        "adb-reverse-guard",
        adb,
        server_port,
        &[
            "-s",
            serial,
            "reverse",
            &reverse_guard(metro_port),
            &format!("tcp:{metro_port}"),
        ],
        30,
    )
}

pub fn adb_reverse_guard_remove_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    metro_port: u16,
) -> CmdSpec {
    adb_client(
        "adb-reverse-guard-remove",
        adb,
        server_port,
        &[
            "-s",
            serial,
            "reverse",
            "--remove",
            &reverse_guard(metro_port),
        ],
        30,
    )
}

pub fn adb_reverse_list_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-reverse-list",
        adb,
        server_port,
        &["-s", serial, "reverse", "--list"],
        20,
    )
}

// `reverse --list` lines are `<transport> <device> tcp:<host>`; the device side names the mapping,
// here the Metro mapping or its guard.
pub fn reverse_listed(stdout: &str, port: u16) -> bool {
    reverse_names(stdout, &reverse_guard(port)) || reverse_names(stdout, &format!("tcp:{port}"))
}

pub fn reverse_names(stdout: &str, mapping: &str) -> bool {
    stdout
        .lines()
        .filter_map(|line| line.split_whitespace().nth(1))
        .any(|device| device == mapping)
}

fn tcp_tables_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-tcp-tables",
        adb,
        server_port,
        &[
            "-s",
            serial,
            "shell",
            "cat",
            "/proc/net/tcp",
            "/proc/net/tcp6",
        ],
        10,
    )
}

// The device ports `adb reverse` cannot take, each with the uid that listens on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldPorts {
    // Both tables were read whole: only then does a port missing from `held` count as free.
    pub complete: bool,
    held: Vec<(u16, u32)>,
}

impl HeldPorts {
    pub fn holder(&self, port: u16) -> Option<u32> {
        let row = self.held.iter().find(|(held, _)| *held == port);
        row.map(|(_, uid)| *uid)
    }
}

const TCP_LISTEN: &str = "0A";

// Since Android 11 the device opens a mapping on every address, so a listener on any address stops it. Android 10
// and older open it on the loopback only; a listener elsewhere counts there too, although the mapping would work.
pub fn parse_held_ports(output: &CmdOutput) -> HeldPorts {
    let mut tables = 0;
    let mut held = Vec::new();
    for line in output.stdout.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.first() == Some(&"sl") {
            tables += 1;
            continue;
        }
        let [_, local, _, TCP_LISTEN, _, _, _, uid, ..] = fields[..] else {
            continue;
        };
        let port = local
            .rsplit_once(':')
            .and_then(|(_, port)| u16::from_str_radix(port, 16).ok());
        if let (Some(port), Ok(uid)) = (port, uid.parse()) {
            held.push((port, uid));
        }
    }
    HeldPorts {
        complete: output.ok() && tables == 2,
        held,
    }
}

pub fn read_held_ports(
    runner: &mut dyn crate::exec::Runner,
    adb: &Path,
    server_port: u16,
    serial: &str,
) -> HeldPorts {
    parse_held_ports(&runner.run(&tcp_tables_spec(adb, server_port, serial)))
}

pub fn pm_list_uid_spec(adb: &Path, server_port: u16, serial: &str, uid: u32) -> CmdSpec {
    adb_client(
        "adb-pm-list-uid",
        adb,
        server_port,
        &[
            "-s",
            serial,
            "shell",
            "pm",
            "list",
            "packages",
            "--uid",
            &uid.to_string(),
        ],
        10,
    )
}

// `pm list packages --uid` lines are `package:<name> uid:<uid>`; several packages can share one uid.
pub fn parse_uid_packages(stdout: &str) -> Vec<&str> {
    let mut names: Vec<&str> = stdout
        .lines()
        .filter_map(|line| line.trim().strip_prefix("package:"))
        .filter_map(|line| line.split_whitespace().next())
        .collect();
    names.sort_unstable();
    names
}

// adb joins the arguments of `shell` with spaces and the device shell parses the line.
fn device_shell_quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "'\\''"))
}

// The intent carries the app id as its package constraint so the deep link can
// only resolve into the app this run installed, never a chooser or another
// scheme handler.
pub fn am_start_deeplink_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    url: &str,
    app_id: &str,
) -> CmdSpec {
    am_start_deeplink_spec_with_mock(adb, server_port, serial, url, app_id, None)
}

pub fn am_start_deeplink_spec_with_mock(
    adb: &Path,
    server_port: u16,
    serial: &str,
    url: &str,
    app_id: &str,
    mock: Option<&crate::mock_scenario::MockLaunchSpec>,
) -> CmdSpec {
    let quoted_url = device_shell_quote(url);
    let mut args = vec![
        "-s",
        serial,
        "shell",
        "am",
        "start",
        "-a",
        "android.intent.action.VIEW",
        // Expo's dev menu reads this extra and skips opening itself at launch.
        "--ez",
        "EXDevMenuDisableAutoLaunch",
        "true",
        "-d",
        quoted_url.as_str(),
    ];
    if let Some(mock) = mock {
        args.extend(["--es", "qaren.mock.scenario", mock.name.as_str()]);
        args.extend(["--es", "qaren.mock.nonce", mock.nonce.as_str()]);
    }
    args.push(app_id);
    adb_client("adb-am-start", adb, server_port, &args, 60)
}

fn adb_client(
    label: &str,
    adb: &Path,
    server_port: u16,
    args: &[&str],
    timeout_seconds: u64,
) -> CmdSpec {
    CmdSpec::new(label, &adb.to_string_lossy(), args, timeout_seconds)
        .env("ADB_SERVER_SOCKET", &server_socket(server_port))
}

pub fn adb_connect_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client("adb-connect", adb, server_port, &["connect", serial], 30)
}

pub fn adb_disconnect_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-disconnect",
        adb,
        server_port,
        &["disconnect", serial],
        30,
    )
}

pub fn adb_get_state_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-get-state",
        adb,
        server_port,
        &["-s", serial, "get-state"],
        20,
    )
}

// The core's runner packages and its device port; a core sync test pins both.
pub const RUNNER_PACKAGES: [&str; 2] = [
    "dev.lykhoyda.qaren.androidrunner.test",
    "dev.lykhoyda.qaren.androidrunner",
];
pub const RUNNER_DEVICE_PORT: u16 = 22089;

pub fn forward_list_spec(adb: &Path, server_port: u16) -> CmdSpec {
    adb_client(
        "adb-forward-list",
        adb,
        server_port,
        &["forward", "--list"],
        20,
    )
}

pub fn forward_remove_spec(adb: &Path, server_port: u16, serial: &str, host_port: u16) -> CmdSpec {
    let local = format!("tcp:{host_port}");
    adb_client(
        "adb-forward-remove",
        adb,
        server_port,
        &["-s", serial, "forward", "--remove", &local],
        20,
    )
}

pub fn force_stop_spec(adb: &Path, server_port: u16, serial: &str, package: &str) -> CmdSpec {
    adb_client(
        "adb-force-stop",
        adb,
        server_port,
        &["-s", serial, "shell", "am", "force-stop", package],
        20,
    )
}

// Recording uses a per-run device path as its identity; the host adb child owns a group.
pub fn screenrecord_spec(adb: &Path, port: u16, serial: &str, path: &Path) -> CmdSpec {
    adb_client(
        "adb-screenrecord",
        adb,
        port,
        &[
            "-s",
            serial,
            "shell",
            "screenrecord",
            "--time-limit",
            "0",
            "--bit-rate",
            "4000000",
            &path.to_string_lossy(),
        ],
        0,
    )
}

pub fn device_pkill_spec(
    adb: &Path,
    port: u16,
    serial: &str,
    signal: &str,
    path: &Path,
) -> CmdSpec {
    adb_client(
        "adb-device-pkill",
        adb,
        port,
        &[
            "-s",
            serial,
            "shell",
            "pkill",
            &format!("-{signal}"),
            "-f",
            &path.to_string_lossy(),
        ],
        20,
    )
}

pub fn device_pgrep_spec(adb: &Path, port: u16, serial: &str, path: &Path) -> CmdSpec {
    adb_client(
        "adb-device-pgrep",
        adb,
        port,
        &[
            "-s",
            serial,
            "shell",
            "pgrep",
            "-f",
            &path.to_string_lossy(),
        ],
        20,
    )
}

pub fn pull_spec(adb: &Path, port: u16, serial: &str, path: &Path, local: &Path) -> CmdSpec {
    adb_client(
        "adb-pull",
        adb,
        port,
        &[
            "-s",
            serial,
            "pull",
            &path.to_string_lossy(),
            &local.to_string_lossy(),
        ],
        60,
    )
}

// Prints `absent` only when the device's own shell found no such file. The exit code cannot say that: adb also exits
// with 1 for its own errors.
pub fn device_absent_spec(adb: &Path, port: u16, serial: &str, path: &Path) -> CmdSpec {
    adb_client(
        "adb-file-absent",
        adb,
        port,
        &[
            "-s",
            serial,
            "shell",
            &format!("[ -e {} ] || echo absent", path.display()),
        ],
        20,
    )
}

pub fn rm_spec(adb: &Path, port: u16, serial: &str, path: &Path) -> CmdSpec {
    adb_client(
        "adb-rm",
        adb,
        port,
        &["-s", serial, "shell", "rm", "-f", &path.to_string_lossy()],
        20,
    )
}

// The runner's process and its instrumentation, in one ActivityManager dump. `scale` multiplies
// the 20 s budget; from Android 8 (API 26) dumpsys takes `-t`, so the service gets the same
// budget instead of its own 10 s, after which it prints only a timeout banner.
pub fn runner_processes_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    scale: u64,
    api_level: u32,
) -> CmdSpec {
    let budget = 20 * scale;
    let service_timeout = budget.to_string();
    let mut args = vec!["-s", serial, "shell", "dumpsys"];
    if api_level >= 26 {
        args.extend(["-t", service_timeout.as_str()]);
    }
    args.extend(["activity", "processes", RUNNER_PACKAGES[1]]);
    adb_client(
        "adb-dumpsys-runner-processes",
        adb,
        server_port,
        &args,
        budget,
    )
}

// dumpsys's own `*** SERVICE '<name>' DUMP TIMEOUT (<n>ms) EXPIRED ***`: the device answered
// but the service did not finish, so whatever precedes it is not a complete dump.
pub fn dump_timed_out(stdout: &str) -> bool {
    stdout.lines().map(str::trim).any(|line| {
        line.starts_with("*** SERVICE ")
            && line.contains(" DUMP TIMEOUT")
            && line.ends_with("EXPIRED ***")
    })
}

// The cheapest round trip to the device's shell: an answer means slow, not gone. 40 s, because a
// starved but live emulator was measured past 20 s; no answer in 40 s means stalled.
pub fn shell_true_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-shell-true",
        adb,
        server_port,
        &["-s", serial, "shell", "true"],
        40,
    )
}

const PROCESSES_HEADER: &str = "ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)";

// Some(listed) only for a recognised processes dump: the instrumentation runs in the runner
// package's process, so any mention of that package is a live runner. Anything else is None,
// which never reads as absence.
pub fn runner_in_processes(stdout: &str) -> Option<bool> {
    let first = stdout.lines().find(|line| !line.trim().is_empty())?;
    (first.trim() == PROCESSES_HEADER).then(|| stdout.contains(RUNNER_PACKAGES[1]))
}

// `forward --list` lines `<serial> <host> tcp:<runner device port>`: the runner's forwards on this serial.
fn runner_forward_lines<'a>(stdout: &'a str, serial: &'a str) -> impl Iterator<Item = &'a str> {
    let device = format!("tcp:{RUNNER_DEVICE_PORT}");
    stdout.lines().filter_map(move |line| {
        let fields: Vec<&str> = line.split_whitespace().collect();
        // Lazy: real output has blank lines, whose fields cannot be indexed.
        (fields.len() == 3 && fields[0] == serial && fields[2] == device).then(|| fields[1])
    })
}

// Host ports of the runner's tcp forwards on this serial.
pub fn runner_forwards(stdout: &str, serial: &str) -> Vec<u16> {
    runner_forward_lines(stdout, serial)
        .filter_map(|local| local.strip_prefix("tcp:")?.parse().ok())
        .collect()
}

// Any forward to the runner's device port on this serial, removable or not.
pub fn runner_forward_remains(stdout: &str, serial: &str) -> bool {
    runner_forward_lines(stdout, serial).next().is_some()
}

pub fn pm_path_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
    budget_seconds: u64,
) -> CmdSpec {
    adb_client(
        "adb-pm-path",
        adb,
        server_port,
        &["-s", serial, "shell", "pm", "path", app_id],
        budget_seconds,
    )
}

pub fn install_reuse_path_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
    budget_seconds: u64,
) -> CmdSpec {
    let mut spec = pm_path_spec(adb, server_port, serial, app_id, budget_seconds.min(10));
    spec.label = "adb-install-reuse-path".into();
    spec
}

pub fn pm_list_packages_spec(adb: &Path, server_port: u16, serial: &str, app_id: &str) -> CmdSpec {
    adb_client(
        "adb-pm-list-packages",
        adb,
        server_port,
        &["-s", serial, "shell", "pm", "list", "packages", app_id],
        30,
    )
}

// -u also names an app that is gone or archived while Android keeps its data, which the next install would bring back.
pub fn pm_list_packages_with_kept_data_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
) -> CmdSpec {
    adb_client(
        "adb-pm-list-packages",
        adb,
        server_port,
        &["-s", serial, "shell", "pm", "list", "packages", "-u", app_id],
        30,
    )
}

pub fn sha256sum_spec(adb: &Path, server_port: u16, serial: &str, apk_path: &str) -> CmdSpec {
    adb_client(
        "adb-sha256sum",
        adb,
        server_port,
        &["-s", serial, "shell", "sha256sum", apk_path],
        60,
    )
}

// No -k: the app's data goes with the package.
pub fn uninstall_spec(adb: &Path, server_port: u16, serial: &str, app_id: &str) -> CmdSpec {
    adb_client(
        "adb-uninstall",
        adb,
        server_port,
        &["-s", serial, "uninstall", app_id],
        120,
    )
}

pub fn pm_path_packages(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(str::to_string)
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
pub enum InstalledBaseApk {
    Single(String),
    NotInstalled,
    Multiple,
    Unrecognised,
    Unreadable,
}

pub fn installed_base_apk(output: &CmdOutput) -> InstalledBaseApk {
    use InstalledBaseApk::*;

    if output.timed_out || output.exit_code.is_none() || !output.stderr.is_empty() {
        return Unreadable;
    }
    let paths = pm_path_packages(&output.stdout);
    match paths.as_slice() {
        [] => NotInstalled,
        _ if !output.ok() => Unreadable,
        [path] if is_user_base_apk_path(path) => Single(path.clone()),
        [_] => Unrecognised,
        _ => Multiple,
    }
}

// Device-provided paths become remote shell arguments, so restrict them to user base APKs.
pub fn is_user_base_apk_path(path: &str) -> bool {
    path.starts_with("/data/app/")
        && path.ends_with("/base.apk")
        && !path.split('/').any(|seg| seg == "..")
        && path.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '~' | '=' | '+' | '-')
        })
}

// Multiple hash records are ambiguous and cannot prove the requested APK's identity.
pub fn parse_sha256sum(stdout: &str, expected_path: &str) -> Option<String> {
    let tokens: Vec<&str> = stdout.split_whitespace().collect();
    let [hash, path] = tokens.as_slice() else {
        return None;
    };
    let well_formed = hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit());
    (well_formed && *path == expected_path).then(|| hash.to_ascii_lowercase())
}

// The device's own unzip (ziptool, Android 9 and later) lists the APK without copying it off the device.
pub fn apk_listing_spec(adb: &Path, server_port: u16, serial: &str, apk_path: &str) -> CmdSpec {
    adb_client(
        "adb-apk-listing",
        adb,
        server_port,
        &["-s", serial, "shell", "unzip", "-l", apk_path],
        60,
    )
}

// React Native's release build embeds its JavaScript as this asset; a development build loads it from Metro.
pub const EMBEDDED_JS_ASSET: &str = "assets/index.android.bundle";

#[derive(Debug, PartialEq, Eq)]
pub enum EmbeddedBundle {
    Present,
    Absent,
    Unreadable,
}

// `unzip -l` ends each entry row with the entry name; the footer row counts the files.
pub fn apk_embedded_bundle(output: &CmdOutput) -> EmbeddedBundle {
    if !output.ok() || output.timed_out {
        return EmbeddedBundle::Unreadable;
    }
    let entries: Vec<&str> = output
        .stdout
        .lines()
        .filter_map(|line| line.split_whitespace().last())
        .collect();
    // Every APK holds its manifest at the root: without it the listing is not of an APK.
    if !entries.contains(&"AndroidManifest.xml") {
        return EmbeddedBundle::Unreadable;
    }
    if entries.contains(&EMBEDDED_JS_ASSET) {
        EmbeddedBundle::Present
    } else {
        EmbeddedBundle::Absent
    }
}

pub fn dumpsys_package_spec(adb: &Path, server_port: u16, serial: &str, app_id: &str) -> CmdSpec {
    adb_client(
        "adb-dumpsys-package",
        adb,
        server_port,
        &["-s", serial, "shell", "dumpsys", "package", app_id],
        30,
    )
}

// The first `versionCode=` and `versionName=` under `Package [<app_id>]`: an updated system
// package prints a second, older block after it.
pub fn parse_package_version(stdout: &str, app_id: &str) -> Option<(String, String)> {
    let header = format!("Package [{app_id}]");
    let block = &stdout[stdout.find(&header)? + header.len()..];
    let block = block.split("Package [").next().unwrap_or(block);
    let value = |key: &str| {
        block
            .split_whitespace()
            .find_map(|token| token.strip_prefix(key))
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    Some((value("versionName=")?, value("versionCode=")?))
}

// The launcher event alone: a keyless AVD aborts monkey with exit 251 while its system-key share is non-zero.
pub fn launcher_launch_spec(adb: &Path, server_port: u16, serial: &str, app_id: &str) -> CmdSpec {
    adb_client(
        "adb-launch-installed",
        adb,
        server_port,
        &[
            "-s",
            serial,
            "shell",
            "monkey",
            "--pct-syskeys",
            "0",
            "-p",
            app_id,
            "-c",
            "android.intent.category.LAUNCHER",
            "1",
        ],
        60,
    )
}

pub fn package_list_has_exact(stdout: &str, app_id: &str) -> bool {
    let wanted = format!("package:{app_id}");
    stdout.lines().any(|l| l.trim() == wanted)
}

pub fn pidof_spec(adb: &Path, server_port: u16, serial: &str, app_id: &str) -> CmdSpec {
    adb_client(
        "adb-pidof",
        adb,
        server_port,
        &["-s", serial, "shell", "pidof", app_id],
        30,
    )
}

// No --device flag: expo matches it against device *names*, not serials. The
// run-owned adb server is started with --one-device <serial>, so the leased
// endpoint is the only device expo can ever see; ANDROID_SERIAL pins every
// direct adb invocation on top of that. Not a finite build, so a niced build
// carries nice itself; Metro then runs at that priority too.
pub fn build_spec(
    project_root: &Path,
    serial: &str,
    server_port: u16,
    port: u16,
    deadline_seconds: u64,
    niced: bool,
    gradle_opts: Option<&str>,
) -> CmdSpec {
    let port = port.to_string();
    let expo = ["exec", "expo", "run:android", "--port", &port];
    let spec = if niced {
        let mut args = vec!["-n", "10", "pnpm"];
        args.extend(expo);
        CmdSpec::new("expo-run-android", "nice", &args, deadline_seconds)
            .private_terminal()
    } else {
        CmdSpec::new("expo-run-android", "pnpm", &expo, deadline_seconds)
    }
    .without_pnpm_install()
    .cwd(project_root)
    .env("CI", "1")
    .env("EXPO_NO_TELEMETRY", "1")
    .env("ANDROID_SERIAL", serial)
    .env("ADB_SERVER_SOCKET", &server_socket(server_port));
    with_gradle_opts(spec, gradle_opts).count_lines()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotStatus {
    pub slot: u8,
    pub avd: String,
    pub serial: String,
    pub adb_port: u16,
    pub lease: String,
    pub state: String,
}

fn farm_field(line: &str, key: &str) -> Option<String> {
    let marker = format!("{key}=");
    let start = line.find(&marker)? + marker.len();
    // split (not split_whitespace) so an empty value stays empty
    // instead of skipping ahead to the next token.
    let value = line[start..]
        .split(char::is_whitespace)
        .next()
        .unwrap_or("");
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

pub fn parse_slot_status(stdout: &str, slot: u8) -> Option<SlotStatus> {
    for line in stdout.lines() {
        let line = line.trim();
        if !line.starts_with(&format!("slot={slot} ")) {
            continue;
        }
        let field = |key: &str| farm_field(line, key);
        let lease = {
            let marker = "lease=";
            let start = line.find(marker)? + marker.len();
            let rest = &line[start..];
            let end = rest.find(" state=")?;
            rest[..end].trim().to_string()
        };
        let serial = field("serial")?;
        if !serial.starts_with("emulator-") {
            return None;
        }
        let adb_port: u16 = field("adb_port")?.parse().ok()?;
        if adb_port == 0 {
            return None;
        }
        return Some(SlotStatus {
            slot,
            avd: field("avd")?,
            serial,
            adb_port,
            lease,
            state: field("state")?,
        });
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartedSlot {
    pub serial: String,
    pub adb_port: u16,
    pub lease: String,
}

pub fn parse_started(stdout: &str, slot: u8) -> Option<StartedSlot> {
    for line in stdout.lines() {
        let line = line.trim();
        if !line.starts_with(&format!("started slot={slot} ")) {
            continue;
        }
        let field = |key: &str| farm_field(line, key);
        let serial = field("serial")?;
        if !serial.starts_with("emulator-") {
            return None;
        }
        let adb_port: u16 = field("adb_port")?.parse().ok()?;
        if adb_port == 0 {
            return None;
        }
        return Some(StartedSlot {
            serial,
            adb_port,
            lease: field("lease")?,
        });
    }
    None
}

// The lease file's first line is the holder; farm status flattens it with
// claimed_at/avd metadata, so match the first token only.
pub fn lease_holder_token(lease: &str) -> &str {
    lease.split_whitespace().next().unwrap_or("")
}

const DEVMENU_PREFS_PATH: &str = "shared_prefs/expo.modules.devmenu.sharedpreferences.xml";
const DEVMENU_PREFS_TEMP_PATH: &str =
    "shared_prefs/expo.modules.devmenu.sharedpreferences.xml.qaren";
const DEVMENU_PREFS_XML_HEADER: &str = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>";
const DEVMENU_SHOW_FAB_FALSE_LINE: &str = "    <boolean name=\"showFab\" value=\"false\" />";

pub fn devmenu_pidof_spec(adb: &Path, server_port: u16, serial: &str, app_id: &str) -> CmdSpec {
    adb_client(
        "adb-devmenu-pidof",
        adb,
        server_port,
        &["-s", serial, "shell", "pidof", app_id],
        10,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessRead {
    Absent,
    Running,
    Unreadable,
}

pub fn devmenu_process_read(output: &CmdOutput) -> ProcessRead {
    if !output.timed_out
        && output.exit_code == Some(1)
        && output.stdout.trim().is_empty()
        && output.stderr.trim().is_empty()
    {
        return ProcessRead::Absent;
    }
    let valid_pid = |token: &str| {
        !token.is_empty()
            && token.bytes().all(|b| b.is_ascii_digit())
            && token.parse::<u32>().is_ok()
    };
    let mut tokens = output.stdout.split_whitespace();
    if output.ok() && tokens.next().is_some_and(valid_pid) && tokens.all(valid_pid) {
        return ProcessRead::Running;
    }
    ProcessRead::Unreadable
}

pub fn devmenu_prefs_read_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
) -> CmdSpec {
    let script = device_shell_quote(&format!(
        "if [ -e {DEVMENU_PREFS_PATH}.bak ]; then exit 5; elif [ -f {DEVMENU_PREFS_PATH} ] && [ -r {DEVMENU_PREFS_PATH} ]; then cat {DEVMENU_PREFS_PATH}; elif [ -e {DEVMENU_PREFS_PATH} ]; then exit 4; else exit 3; fi"
    ));
    adb_client(
        "adb-devmenu-prefs-read",
        adb,
        server_port,
        &["-s", serial, "shell", "run-as", app_id, "sh", "-c", &script],
        10,
    )
}

pub fn devmenu_current_user_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-devmenu-user",
        adb,
        server_port,
        &["-s", serial, "shell", "am", "get-current-user"],
        10,
    )
}

pub fn devmenu_prefs_write_script(bytes: usize) -> String {
    device_shell_quote(&format!(
        "umask 077; rm -f {DEVMENU_PREFS_TEMP_PATH}; mkdir -p shared_prefs && cat > {DEVMENU_PREFS_TEMP_PATH} && [ \"$(wc -c < {DEVMENU_PREFS_TEMP_PATH})\" -eq {bytes} ] && mv -f {DEVMENU_PREFS_TEMP_PATH} {DEVMENU_PREFS_PATH}; r=$?; rm -f {DEVMENU_PREFS_TEMP_PATH}; exit $r"
    ))
}

pub fn devmenu_prefs_write_spec(
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
    bytes: usize,
) -> CmdSpec {
    let script = devmenu_prefs_write_script(bytes);
    adb_client(
        "adb-devmenu-prefs-write",
        adb,
        server_port,
        &["-s", serial, "shell", "run-as", app_id, "sh", "-c", &script],
        10,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevMenuPrefs {
    Hidden,
    Write(String),
    Unrecognised,
}

enum ParsedDevMenuPrefs<'a> {
    SelfClosing,
    Entries {
        lines: Vec<&'a str>,
        show_fab: Option<(usize, bool)>,
    },
}

fn valid_signed_digits(raw: &str) -> bool {
    let digits = raw.strip_prefix('-').unwrap_or(raw);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn valid_float_value(raw: &str) -> bool {
    if matches!(raw, "NaN" | "Infinity" | "-Infinity") {
        return true;
    }
    let rest = raw.strip_prefix('-').unwrap_or(raw);
    let (mantissa, exp) = match rest.split_once(['e', 'E']) {
        Some((m, e)) => (m, Some(e)),
        None => (rest, None),
    };
    let valid_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let mantissa_ok = match mantissa.split_once('.') {
        Some((int_part, frac_part)) => valid_digits(int_part) && valid_digits(frac_part),
        None => valid_digits(mantissa),
    };
    let exp_ok = match exp {
        Some(e) => valid_digits(e.strip_prefix(['+', '-']).unwrap_or(e)),
        None => true,
    };
    mantissa_ok && exp_ok
}

fn parse_devmenu_prefs(document: &str) -> Option<ParsedDevMenuPrefs<'_>> {
    if !document.is_ascii() {
        return None;
    }
    let trimmed = document.strip_suffix('\n').unwrap_or(document);
    let lines: Vec<&str> = trimmed
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    if lines.len() < 2 || lines[0] != DEVMENU_PREFS_XML_HEADER {
        return None;
    }
    if lines.len() == 2 && lines[1] == "<map />" {
        return Some(ParsedDevMenuPrefs::SelfClosing);
    }
    if lines.len() < 3 || lines[1] != "<map>" || *lines.last()? != "</map>" {
        return None;
    }
    let entry_lines = &lines[2..lines.len() - 1];
    let mut seen = std::collections::HashSet::with_capacity(entry_lines.len());
    let mut show_fab = None;
    for (index, &line) in entry_lines.iter().enumerate() {
        let rest = line.strip_prefix("    <")?.strip_suffix(" />")?;
        let (ty, rest) = rest.split_once(" name=\"")?;
        let (name, rest) = rest.split_once("\" value=\"")?;
        let value = rest.strip_suffix('"')?;
        if !matches!(ty, "boolean" | "int" | "long" | "float") {
            return None;
        }
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.')
        {
            return None;
        }
        let value_ok = match ty {
            "boolean" => matches!(value, "true" | "false"),
            "int" => valid_signed_digits(value) && value.parse::<i32>().is_ok(),
            "long" => valid_signed_digits(value) && value.parse::<i64>().is_ok(),
            "float" => valid_float_value(value),
            _ => false,
        };
        if !value_ok || !seen.insert(name) {
            return None;
        }
        if name == "showFab" {
            if ty != "boolean" {
                return None;
            }
            show_fab = Some((index, value == "true"));
        }
    }
    Some(ParsedDevMenuPrefs::Entries {
        lines: entry_lines.to_vec(),
        show_fab,
    })
}

fn render_devmenu_prefs(entries: &[&str]) -> String {
    let mut out = Vec::with_capacity(entries.len() + 3);
    out.push(DEVMENU_PREFS_XML_HEADER);
    out.push("<map>");
    out.extend_from_slice(entries);
    out.push("</map>");
    let mut doc = out.join("\n");
    doc.push('\n');
    doc
}

pub fn devmenu_prefs_fab_hidden(document: &str) -> bool {
    matches!(
        parse_devmenu_prefs(document),
        Some(ParsedDevMenuPrefs::Entries {
            show_fab: Some((_, false)),
            ..
        })
    )
}

pub fn devmenu_prefs_hide_fab(existing: Option<&str>) -> DevMenuPrefs {
    let Some(document) = existing else {
        return DevMenuPrefs::Write(render_devmenu_prefs(&[DEVMENU_SHOW_FAB_FALSE_LINE]));
    };
    let Some(parsed) = parse_devmenu_prefs(document) else {
        return DevMenuPrefs::Unrecognised;
    };
    match parsed {
        ParsedDevMenuPrefs::SelfClosing => {
            DevMenuPrefs::Write(render_devmenu_prefs(&[DEVMENU_SHOW_FAB_FALSE_LINE]))
        }
        ParsedDevMenuPrefs::Entries {
            lines: _,
            show_fab: Some((_, false)),
        } => DevMenuPrefs::Hidden,
        ParsedDevMenuPrefs::Entries {
            mut lines,
            show_fab: Some((index, true)),
        } => {
            lines[index] = DEVMENU_SHOW_FAB_FALSE_LINE;
            DevMenuPrefs::Write(render_devmenu_prefs(&lines))
        }
        ParsedDevMenuPrefs::Entries {
            mut lines,
            show_fab: None,
        } => {
            lines.push(DEVMENU_SHOW_FAB_FALSE_LINE);
            DevMenuPrefs::Write(render_devmenu_prefs(&lines))
        }
    }
}

fn boot_id_spec(adb: &Path, server_port: u16, serial: &str) -> CmdSpec {
    adb_client(
        "adb-boot-id",
        adb,
        server_port,
        &[
            "-s",
            serial,
            "shell",
            "cat",
            "/proc/sys/kernel/random/boot_id",
        ],
        30,
    )
}

fn proc_stat_spec(adb: &Path, server_port: u16, serial: &str, pid: i32) -> CmdSpec {
    let path = format!("/proc/{pid}/stat");
    adb_client(
        "adb-proc-stat",
        adb,
        server_port,
        &["-s", serial, "shell", "cat", &path],
        30,
    )
}

fn process_parents_spec(adb: &Path, server_port: u16, serial: &str, pids: &[i32]) -> CmdSpec {
    let pids = pids
        .iter()
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    adb_client(
        "adb-process-parents",
        adb,
        server_port,
        &["-s", serial, "shell", "ps", "-o", "PID,PPID", "-p", &pids],
        30,
    )
}

// Every pid `pidof` printed, empty when the app is not running. None for a read that did not answer cleanly.
fn listed_pids(output: &CmdOutput) -> Option<Vec<i32>> {
    match devmenu_process_read(output) {
        ProcessRead::Absent => Some(Vec::new()),
        ProcessRead::Unreadable => None,
        ProcessRead::Running => output
            .stdout
            .split_whitespace()
            .map(|pid| pid.parse().ok())
            .collect(),
    }
}

// The parent of each listed pid that still runs. The header line is the answer: with no row to print, Android 11
// exits 0 and Android 14 and later exit 1.
fn process_parents(output: &CmdOutput) -> Option<BTreeMap<i32, i32>> {
    let mut rows = output
        .stdout
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>());
    if output.timed_out || rows.next()? != ["PID", "PPID"] {
        return None;
    }
    rows.map(|row| match row[..] {
        [pid, parent] => Some((pid.parse().ok()?, parent.parse().ok()?)),
        _ => None,
    })
    .collect()
}

// The app among the pids of a first `pidof` look, by the rule of appProcessIds in qaren-core's
// domain/app-process.ts: a short-lived child carries the app's name too, and its parent is the app, another pid of
// that same look, or process 1 once the app that forked it has ended. None unless exactly one is left.
fn single_app_pid(first: &[i32], parents: &BTreeMap<i32, i32>) -> Option<i32> {
    let mut apps = first.iter().filter(|pid| {
        parents
            .get(pid)
            .is_some_and(|parent| *parent != 1 && !first.contains(parent))
    });
    apps.next().filter(|_| apps.next().is_none()).copied()
}

// Field 22 of /proc/<pid>/stat. The command name in field 2 may hold spaces and parentheses, so fields are
// counted after its last `)`, where field 3 begins.
pub fn parse_start_ticks(stat: &str, pid: i32) -> Option<u64> {
    let (head, rest) = stat.trim().rsplit_once(')')?;
    if head.split_whitespace().next()? != pid.to_string() {
        return None;
    }
    rest.split_whitespace().nth(22 - 3)?.parse().ok()
}

fn boot_id(output: &CmdOutput) -> Option<String> {
    let id = output.stdout.trim();
    let well_formed = id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    (output.ok() && well_formed).then(|| id.to_ascii_lowercase())
}

// The app's process on this device, read twice around its start ticks and installed APK. Several pids are looked at
// again after a second, which leaves out a short-lived child of the app; a live app is in every answer, so the last
// read only has to list its pid. A pid no longer listed then, more than one app process, or any read that did not
// answer reads as unknown, never as the app.
pub fn observe_app_process(
    runner: &mut dyn crate::exec::Runner,
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
) -> crate::continuation::AppIdentity {
    use crate::continuation::{AndroidProcessIdentity, AppIdentity};
    // Labels of their own, so a run's other reads of the same commands keep counting only themselves.
    let read = |runner: &mut dyn crate::exec::Runner, mut spec: CmdSpec, label: &str| {
        spec.label = format!("adb-app-identity-{label}");
        runner.run(&spec)
    };
    let Some(boot_id) = boot_id(&read(
        runner,
        boot_id_spec(adb, server_port, serial),
        "boot-id",
    )) else {
        return AppIdentity::Unknown;
    };
    let Some(first) = listed_pids(&read(
        runner,
        pidof_spec(adb, server_port, serial, app_id),
        "pidof",
    )) else {
        return AppIdentity::Unknown;
    };
    let pid = match first[..] {
        [] => return AppIdentity::NotRunning,
        [pid] => pid,
        _ => {
            runner.sleep(Duration::from_secs(1));
            let parents = process_parents(&read(
                runner,
                process_parents_spec(adb, server_port, serial, &first),
                "parents",
            ));
            let Some(pid) = parents.and_then(|parents| single_app_pid(&first, &parents)) else {
                return AppIdentity::Unknown;
            };
            pid
        }
    };
    let stat = read(
        runner,
        proc_stat_spec(adb, server_port, serial, pid),
        "stat",
    );
    let Some(start_ticks) = stat
        .ok()
        .then(|| parse_start_ticks(&stat.stdout, pid))
        .flatten()
    else {
        return AppIdentity::Unknown;
    };
    let InstalledBaseApk::Single(apk_path) = installed_base_apk(&read(
        runner,
        pm_path_spec(adb, server_port, serial, app_id, 30),
        "pm-path",
    )) else {
        return AppIdentity::Unknown;
    };
    let hash = read(
        runner,
        sha256sum_spec(adb, server_port, serial, &apk_path),
        "sha256sum",
    );
    let Some(apk_sha256) = hash
        .ok()
        .then(|| parse_sha256sum(&hash.stdout, &apk_path))
        .flatten()
    else {
        return AppIdentity::Unknown;
    };
    if !listed_pids(&read(
        runner,
        pidof_spec(adb, server_port, serial, app_id),
        "pidof",
    ))
    .is_some_and(|last| last.contains(&pid))
    {
        return AppIdentity::Unknown;
    }
    AppIdentity::KnownAndroid(AndroidProcessIdentity {
        pid,
        start_ticks,
        boot_id,
        apk_path,
        apk_sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Read from an API 30 emulator running the Test App: its stat line, boot id and base APK path.
    const TEST_APP_STAT: &str = "6926 (evagent.testapp) S 300 300 0 0 -1 1077936448 894290 285 119845 1 11072 1285 0 0 10 -10 38 0 56366 20204216320 204354 18446744073709551615 1 1 0 0 0 0 4612 1 1073775864 0 0 0 17 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n";
    const TEST_APP_BOOT_ID: &str = "c3ddc3f6-1eaf-4363-9222-c8aa37183ff0\n";
    const TEST_APP_APK: &str = "/data/app/~~VwHB7-dG3Md1kUF66aM1JQ==/com.rndevagent.testapp-VfkoPaEEbng523I7f_oh1Q==/base.apk";

    #[test]
    fn start_ticks_are_field_22_counted_after_the_last_parenthesis() {
        assert_eq!(parse_start_ticks(TEST_APP_STAT, 6926), Some(56366));
        // A command name may hold spaces and parentheses; the fields after it do not move.
        let odd = TEST_APP_STAT.replacen("(evagent.testapp)", "(a) b (c)", 1);
        assert_eq!(parse_start_ticks(&odd, 6926), Some(56366));
        assert_eq!(
            parse_start_ticks(TEST_APP_STAT, 6927),
            None,
            "another pid's line"
        );
        assert_eq!(
            parse_start_ticks("6926 (evagent.testapp) S 300", 6926),
            None
        );
    }

    fn observe(reads: &[(&str, CmdOutput)]) -> crate::continuation::AppIdentity {
        use crate::exec::Runner;
        let mut mock = crate::exec::MockRunner::new();
        for (command, read) in reads {
            mock.expect_run(command, read.clone());
        }
        let started = mock.now_epoch_ms();
        let seen = observe_app_process(
            &mut mock,
            Path::new("/sdk/platform-tools/adb"),
            15037,
            "emulator-5554",
            "com.rndevagent.testapp",
        );
        assert_eq!(mock.remaining(), 0);
        // A second look comes a second after the first, so a short-lived child has had time to end.
        let looks = reads
            .iter()
            .filter(|(command, _)| command.starts_with("ps "))
            .count();
        assert_eq!(mock.now_epoch_ms() - started, 1000 * looks as u64);
        seen
    }

    // The reads that name the Test App as pid 6926, given what the first ones and the last `pidof` answer.
    fn observe_test_app(
        first: &[(&'static str, CmdOutput)],
        last: &str,
    ) -> crate::continuation::AppIdentity {
        let hash = "ab".repeat(32);
        let mut reads = vec![("boot_id", CmdOutput::success(TEST_APP_BOOT_ID))];
        reads.extend_from_slice(first);
        reads.extend([
            ("/proc/6926/stat", CmdOutput::success(TEST_APP_STAT)),
            (
                "pm path",
                CmdOutput::success(&format!("package:{TEST_APP_APK}\n")),
            ),
            (
                "sha256sum",
                CmdOutput::success(&format!("{hash}  {TEST_APP_APK}\n")),
            ),
            ("pidof", CmdOutput::success(last)),
        ]);
        observe(&reads)
    }

    fn test_app_identity() -> crate::continuation::AppIdentity {
        crate::continuation::AppIdentity::KnownAndroid(
            crate::continuation::AndroidProcessIdentity {
                pid: 6926,
                start_ticks: 56366,
                boot_id: "c3ddc3f6-1eaf-4363-9222-c8aa37183ff0".into(),
                apk_path: TEST_APP_APK.into(),
                apk_sha256: "ab".repeat(32),
            },
        )
    }

    #[test]
    fn the_app_process_is_its_pid_start_ticks_boot_and_installed_apk_read_twice() {
        use crate::continuation::AppIdentity;
        let one = [("pidof", CmdOutput::success("6926\n"))];
        assert_eq!(observe_test_app(&one, "6926\n"), test_app_identity());
        assert_eq!(
            observe_test_app(&one, "7012\n"),
            AppIdentity::Unknown,
            "replaced between the reads"
        );
        let boot = ("boot_id", CmdOutput::success(TEST_APP_BOOT_ID));
        assert_eq!(
            observe(&[boot, ("pidof", CmdOutput::failed(1, ""))]),
            AppIdentity::NotRunning
        );
        assert_eq!(
            observe(&[("boot_id", CmdOutput::failed(1, "error: device offline"))]),
            AppIdentity::Unknown
        );
    }

    // Source: the report that a check could not be continued because its healthy app had just forked a process, which
    // `pidof` lists beside the app until it starts its own program.
    #[test]
    fn a_process_the_app_forked_is_not_a_second_app() {
        use crate::continuation::AppIdentity;
        let several = |parents: CmdOutput| {
            [
                ("pidof", CmdOutput::success("6926 7012\n")),
                ("ps -o PID,PPID -p 6926,7012", parents),
            ]
        };
        let beside = CmdOutput::success("  PID  PPID\n 6926   300\n 7012  6926\n");
        let ended = CmdOutput::success("  PID  PPID\n 6926   300\n");
        for (last, case) in [
            ("6926\n", "ended by the last read"),
            ("6926 7034\n", "another one at the last read"),
        ] {
            for parents in [&beside, &ended] {
                assert_eq!(
                    observe_test_app(&several(parents.clone()), last),
                    test_app_identity(),
                    "{case}"
                );
            }
        }
        assert_eq!(
            observe_test_app(&several(beside), "7034 7050\n"),
            AppIdentity::Unknown,
            "restarted between the reads"
        );
        for (parents, case) in [
            (
                CmdOutput::success("  PID  PPID\n 6926   300\n 7012   300\n"),
                "open in two profiles",
            ),
            (
                CmdOutput {
                    stdout: "  PID  PPID\n".into(),
                    ..CmdOutput::failed(1, "")
                },
                "both ended",
            ),
            (
                CmdOutput::success("  PID  PPID\n 7012     1\n"),
                "only a child of the ended app is left",
            ),
            (
                CmdOutput::failed(1, "error: device offline"),
                "no answer about the parents",
            ),
        ] {
            let [pidof, ps] = several(parents);
            let boot = ("boot_id", CmdOutput::success(TEST_APP_BOOT_ID));
            assert_eq!(observe(&[boot, pidof, ps]), AppIdentity::Unknown, "{case}");
        }
    }

    use std::io::Write;
    use std::process::{Command, Stdio};

    // CLI README, Android installs: only a verdict about the file takes the APK out of the cache.
    #[test]
    fn only_a_verdict_about_the_file_rejects_the_apk() {
        let rows = [
            (
                "Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES: no signature]",
                true,
                Some("INSTALL_PARSE_FAILED_NO_CERTIFICATES"),
            ),
            (
                "Failure [INSTALL_FAILED_INVALID_APK]",
                true,
                Some("INSTALL_FAILED_INVALID_APK"),
            ),
            (
                "Failure [INSTALL_FAILED_NO_MATCHING_ABIS: res=-113]",
                true,
                Some("INSTALL_FAILED_NO_MATCHING_ABIS"),
            ),
            (
                "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]",
                true,
                None,
            ),
            ("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]", true, None),
            ("Failure [INSTALL_FAILED_VERSION_DOWNGRADE]", true, None),
            ("adb: device 'emulator-5554' not found", false, None),
            ("", false, None),
        ];
        for (answer, verdict, rejection) in rows {
            for output in [
                CmdOutput::failed(1, answer),
                CmdOutput {
                    exit_code: Some(1),
                    stdout: answer.to_string(),
                    ..Default::default()
                },
            ] {
                assert_eq!(install_verdict(&output), verdict, "{answer}");
                assert_eq!(apk_file_rejection(&output), rejection, "{answer}");
            }
        }
    }

    // CLI README, Android cache hits: only an unambiguous user base APK is eligible for a hash read.
    #[test]
    fn installed_base_apk_admits_only_a_single_user_base() {
        use InstalledBaseApk::*;

        let base = "/data/app/~~Ab3dEf==/com.rndevagent.testapp-Zy9xWv==/base.apk";
        let line = format!("package:{base}\n");
        let split = format!("{line}package:/data/app/~~Ab3dEf==/com.rndevagent.testapp-Zy9xWv==/split_config.en.apk\n");
        let rows = [
            (CmdOutput::failed(1, ""), NotInstalled),
            (CmdOutput::failed(1, "error: device offline\n"), Unreadable),
            (CmdOutput::default(), Unreadable),
            (
                CmdOutput {
                    timed_out: true,
                    ..CmdOutput::success(&line)
                },
                Unreadable,
            ),
            (
                CmdOutput {
                    stdout: line.clone(),
                    ..CmdOutput::failed(1, "")
                },
                Unreadable,
            ),
            (CmdOutput::success(&line), Single(base.into())),
            (CmdOutput::success(&split), Multiple),
            (
                CmdOutput::success("package:/system/app/TestApp/base.apk\n"),
                Unrecognised,
            ),
            (
                CmdOutput::success("package:/data/app/com.rndevagent.testapp;/base.apk\n"),
                Unrecognised,
            ),
        ];
        for (output, expected) in rows {
            assert_eq!(installed_base_apk(&output), expected, "{output:?}");
        }
    }

    #[test]
    fn apk_embedded_bundle_reads_the_device_unzip_listing() {
        let listing = |names: &[&str]| {
            let mut out = String::from("Archive:  /data/app/base.apk\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n");
            for name in names {
                out.push_str(&format!("     1024  2026-01-01 00:00   {name}\n"));
            }
            out.push_str(&format!("---------                     -------\n     4096                     {} files\n", names.len()));
            out
        };
        let release = listing(&["AndroidManifest.xml", "classes.dex", EMBEDDED_JS_ASSET]);
        let development = listing(&["AndroidManifest.xml", "classes.dex"]);
        let rows = [
            (CmdOutput::success(&release), EmbeddedBundle::Present),
            (CmdOutput::success(&development), EmbeddedBundle::Absent),
            // A nested asset of the same file name is not the embedded bundle.
            (
                CmdOutput::success(&listing(&["AndroidManifest.xml", "assets/x/index.android.bundle"])),
                EmbeddedBundle::Absent,
            ),
            (CmdOutput::success("/system/bin/sh: unzip: inaccessible or not found\n"), EmbeddedBundle::Unreadable),
            (CmdOutput::failed(1, "unzip: bad archive\n"), EmbeddedBundle::Unreadable),
            (
                CmdOutput {
                    timed_out: true,
                    ..CmdOutput::success(&release)
                },
                EmbeddedBundle::Unreadable,
            ),
        ];
        for (output, expected) in rows {
            assert_eq!(apk_embedded_bundle(&output), expected, "{output:?}");
        }
    }

    #[test]
    fn parse_package_version_reads_only_the_named_package_block() {
        let dump = "Packages:\n  Package [com.example.app] (1a2b3c):\n    userId=10123\n    versionCode=1990 minSdk=24 targetSdk=35\n    versionName=19.9.0\n  Package [com.example.app] (4d5e6f):\n    versionCode=1 minSdk=24 targetSdk=35\n    versionName=0.1\n";
        assert_eq!(
            parse_package_version(dump, "com.example.app"),
            Some(("19.9.0".to_string(), "1990".to_string()))
        );
        assert_eq!(parse_package_version(dump, "com.example"), None);
        assert_eq!(
            parse_package_version("  Package [com.example.app] (1a):\n    versionCode=7\n    versionName=\n", "com.example.app"),
            None
        );
        assert_eq!(parse_package_version("Unable to find package: com.example.app\n", "com.example.app"), None);
    }

    const FRESH_PREFS: &str = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n";

    #[test]
    fn devmenu_prefs_grammar_and_hide_transitions() {
        assert_eq!(FRESH_PREFS.len(), 115);
        assert_eq!(
            devmenu_prefs_hide_fab(None),
            DevMenuPrefs::Write(FRESH_PREFS.to_string())
        );
        assert!(devmenu_prefs_fab_hidden(FRESH_PREFS));
        assert_eq!(
            devmenu_prefs_hide_fab(Some(FRESH_PREFS)),
            DevMenuPrefs::Hidden
        );
        // CRLF and a missing final newline are recognised.
        let crlf_no_trailing_nl = FRESH_PREFS.trim_end_matches('\n').replace('\n', "\r\n");
        assert!(devmenu_prefs_fab_hidden(&crlf_no_trailing_nl));
        assert_eq!(
            devmenu_prefs_hide_fab(Some(&crlf_no_trailing_nl)),
            DevMenuPrefs::Hidden
        );

        // Self-closing <map /> form without showFab.
        let self_closing = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map />\n";
        assert!(!devmenu_prefs_fab_hidden(self_closing));
        assert_eq!(
            devmenu_prefs_hide_fab(Some(self_closing)),
            DevMenuPrefs::Write(FRESH_PREFS.to_string())
        );

        // <map> form without showFab preserves existing entries and inserts before </map>.
        let without_show_fab = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"isOnboardingFinished\" value=\"true\" />\n    <int name=\"count\" value=\"-42\" />\n    <long name=\"stamp\" value=\"9223372036854775807\" />\n    <float name=\"ratio\" value=\"1.5e-2\" />\n    <float name=\"nanVal\" value=\"NaN\" />\n    <float name=\"posInf\" value=\"Infinity\" />\n    <float name=\"negInf\" value=\"-Infinity\" />\n</map>\n";
        assert!(!devmenu_prefs_fab_hidden(without_show_fab));
        let expected_inserted = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"isOnboardingFinished\" value=\"true\" />\n    <int name=\"count\" value=\"-42\" />\n    <long name=\"stamp\" value=\"9223372036854775807\" />\n    <float name=\"ratio\" value=\"1.5e-2\" />\n    <float name=\"nanVal\" value=\"NaN\" />\n    <float name=\"posInf\" value=\"Infinity\" />\n    <float name=\"negInf\" value=\"-Infinity\" />\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n";
        assert_eq!(
            devmenu_prefs_hide_fab(Some(without_show_fab)),
            DevMenuPrefs::Write(expected_inserted.to_string())
        );
        assert!(devmenu_prefs_fab_hidden(expected_inserted));

        // showFab=true with two other booleans and two fabPosition floats: only showFab changes.
        let with_true = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"isOnboardingFinished\" value=\"true\" />\n    <boolean name=\"showFab\" value=\"true\" />\n    <boolean name=\"showsAtLaunch\" value=\"false\" />\n    <float name=\"fabPositionX\" value=\"0.5\" />\n    <float name=\"fabPositionY\" value=\"0.75\" />\n</map>\n";
        let expected_replaced = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"isOnboardingFinished\" value=\"true\" />\n    <boolean name=\"showFab\" value=\"false\" />\n    <boolean name=\"showsAtLaunch\" value=\"false\" />\n    <float name=\"fabPositionX\" value=\"0.5\" />\n    <float name=\"fabPositionY\" value=\"0.75\" />\n</map>\n";
        assert!(!devmenu_prefs_fab_hidden(with_true));
        assert_eq!(
            devmenu_prefs_hide_fab(Some(with_true)),
            DevMenuPrefs::Write(expected_replaced.to_string())
        );
        assert!(devmenu_prefs_fab_hidden(expected_replaced));

        // Every unrecognised shape is left alone and never read as hidden.
        for bad in [
            "<?xml nonsense?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <int name=\"other\" value=\"\" />\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <int name=\"other\" value=\"99999999999\" />\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name=\"other\">hello</string>\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name=\"other\"><![CDATA[<boolean name=\"showFab\" value=\"false\" />]]></string>\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name=\"other\">\n    <boolean name=\"showFab\" value=\"false\" />\n    </string>\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <!-- comment -->\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n    <boolean name=\"showFab\" value=\"true\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name='showFab' value='false' />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\"/>\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFäb\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <int name=\"showFab\" value=\"0\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <float name=\"fabPositionX\" value=\"inf\" />\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <float name=\"fabPositionX\" value=\"nan\" />\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <float name=\"fabPositionX\" value=\"+Infinity\" />\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <int name=\"other\" value=\"+1\" />\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n",
            "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"false\" />\n</map>\n\n",
        ] {
            assert_eq!(devmenu_prefs_hide_fab(Some(bad)), DevMenuPrefs::Unrecognised, "{bad}");
            assert!(!devmenu_prefs_fab_hidden(bad), "{bad}");
        }
    }

    #[test]
    fn devmenu_process_read_distinguishes_absent_running_and_faults() {
        assert_eq!(
            devmenu_process_read(&CmdOutput::failed(1, "")),
            ProcessRead::Absent
        );
        assert_eq!(
            devmenu_process_read(&CmdOutput::failed(1, "error: device offline\n")),
            ProcessRead::Unreadable
        );
        assert_eq!(
            devmenu_process_read(&CmdOutput {
                timed_out: true,
                exit_code: Some(1),
                ..Default::default()
            }),
            ProcessRead::Unreadable
        );
        assert_eq!(
            devmenu_process_read(&CmdOutput::success("4242\n")),
            ProcessRead::Running
        );
        assert_eq!(
            devmenu_process_read(&CmdOutput::success("4242 4243\n")),
            ProcessRead::Running
        );
        assert_eq!(
            devmenu_process_read(&CmdOutput::success("")),
            ProcessRead::Unreadable
        );
    }

    #[test]
    fn devmenu_prefs_write_script_replaces_only_after_full_byte_count() {
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let scratch = Scratch(
            std::env::temp_dir().join(format!("qaren-devmenu-write-{}-{nonce}", std::process::id())),
        );
        let prefs_file = scratch.0.join(DEVMENU_PREFS_PATH);
        let temp_file = scratch.0.join(DEVMENU_PREFS_TEMP_PATH);
        std::fs::create_dir_all(prefs_file.parent().unwrap()).unwrap();

        let original = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name=\"showFab\" value=\"true\" />\n    <float name=\"fabPositionX\" value=\"0.5\" />\n</map>\n";
        let quoted = devmenu_prefs_write_script(FRESH_PREFS.len());
        let script = quoted
            .strip_prefix('\'')
            .and_then(|s| s.strip_suffix('\''))
            .expect("outer single quotes");
        assert!(!script.contains('\''));

        let run_sh = |stdin_bytes: &[u8]| {
            let mut child = Command::new("sh")
                .arg("-c")
                .arg(script)
                .current_dir(&scratch.0)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(stdin_bytes)
                .unwrap();
            child.wait_with_output().unwrap()
        };

        // Full 115 bytes: replaces existing file and leaves no .qaren temporary file.
        std::fs::write(&prefs_file, original).unwrap();
        std::fs::write(&temp_file, "stale leftover").unwrap();
        let full = run_sh(FRESH_PREFS.as_bytes());
        assert!(full.status.success(), "{full:?}");
        assert_eq!(std::fs::read_to_string(&prefs_file).unwrap(), FRESH_PREFS);
        assert!(!temp_file.exists());

        // Short transfer (40 bytes): non-zero exit, original file untouched byte-for-byte, no .qaren file.
        std::fs::write(&prefs_file, original).unwrap();
        let short = run_sh(&FRESH_PREFS.as_bytes()[..40]);
        assert!(!short.status.success(), "{short:?}");
        assert_eq!(std::fs::read_to_string(&prefs_file).unwrap(), original);
        assert!(!temp_file.exists());
    }
}
