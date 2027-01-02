# qaren — plan-based React Native QA CLI

`qaren check` owns a QA run against the current app worktree: it leases a
borrowed iOS simulator, Android emulator or USB Android phone, prepares the app and Metro,
starts the TypeScript screen child, walks a Markdown plan, writes evidence,
and cleans up owned resources under the [iOS admission and cleanup contract](#ios-admission-and-cleanup).
This file is the CLI reference; the product introduction and the agent path are in the [root README](../../README.md).
The scenario-based preparation verbs remain available for explicit iOS,
NUC Android and USB Android setup experiments.

## Set up an app

Start with [Set up QaReN](../../README.md#set-up-qaren) for installation and
Claude Code plugin loading. The [`setup` skill](../qaren-plugin/skills/setup/SKILL.md)
owns the guided onboarding procedure; [Check a plan](#check-a-plan) covers manual runs.

## Doctor

```sh
qaren doctor [--json] [--config .qaren/config.yaml] [--device <simulator-UUID | android-serial>]
```

On macOS, `ios-toolchain-match` compares the selected Swift compiler with public
simulator interfaces in installed `expo-modules-core` and `expo-modules-jsi`
XCFrameworks, including hoisted packages and packages resolved through the app's
Expo installation. An XCFramework that CocoaPods extracted into the app's
`ios/Pods/<Pod>/` is read first, because that copy is the one linked; the
package is read only when the Pods copy has no interface.
Failed or conflicting package resolution remains unknown.
A newer compiler produces a warning, not a compatibility verdict;
incomplete or ambiguous evidence remains unknown. Doctor skips the
`expo-modules-core` interface comparison only when installed Pods prove source
linkage; an export alone is insufficient. Requested source mode with unproven
installed linkage warns to regenerate Pods. `expo-modules-jsi` interfaces are
still checked. A `SKIP` means compiler compatibility was not assessed.
Doctor reads static app config
without executing it. See [native build recovery](#native-fingerprint-build-selection)
for the remedies. The check neither installs Pods nor changes storage.
It reads the Swift version with a new private temporary folder as `TMPDIR` and
then removes that folder with the Swift driver's own temporary folder inside it.
If the private folder cannot be created, the probe uses the inherited `TMPDIR` as
before; if it cannot be removed, it stays in the system temp folder. The version
reading is used either way.

Doctor prints the running binary's version, path, build, runtime and the
[`QAREN_HOME`](#release-and-source-builds-side-by-side) in use, then one
`PASS`, `WARN`, `FAIL` or `SKIP` row per check, each problem with its manual fix.
It reads files and runs bounded version, package-resolution, process-group,
inventory, host-statistics, Git and Watchman probes. The Git probes inspect
checkout metadata and saved-block status without refreshing the Git index.
When an app config is valid, the five-second `watch-project` probe may establish a watch on its candidate directory;
the subsequent [cookie sync](#ios-simulator-lifecycle) writes a cookie in the resolved watch root and may leave it there on timeout.
Doctor never starts a Watchman service, starts a device or resets a service. It does not run ADB
or start an ADB server. In text and JSON output, Doctor never prints
file contents, credentials or unrelated config values;
it may name the configured iOS runtime and Android AVD. Android device rows also
report device serials, adb server ports, invalid adb server settings and server
error replies. It also prints diagnostic
paths, key names and environment variable names. The saved-block diagnostics
may name a block identifier, its first-screen selector, and runtime input
names. They do not print the values supplied for those inputs. Doctor exits 1
when any row fails, 0 otherwise, and 2 on a usage error. `--json` prints
`{identity, checks: [{id, status, detail, fix?}], verdict}` and nothing else.

`FAIL` means a host prerequisite or an explicitly selected device check failed.
`WARN` is anything
that can conflict with a session or is hygiene; `SKIP` means the check is not
applicable or its subject was not assessed, as explained in the row's detail.

| Row | Checks |
|---|---|
| `xcode`, `ios-runtime` | `xcodebuild -version`; an available iOS simulator runtime, and the configured `ios.runtime` by name or identifier |
| `ios-toolchain-match` | Expo interface compiler comparison described above |
| `node` and the app's package manager | `QAREN_NODE` or `node` on `PATH` is 24 or newer; with `nodePath` set, the row says it is not used. One row for the [package manager](#package-managers) the app selects: `pnpm` or `npm` runs `--version`; `package-manager` fails with the selection's refusal. The `npm` row also warns as `PRIVATE_TERMINAL_UNAVAILABLE` on a computer that cannot open a private terminal |
| `pnpm-source` | Only for a pnpm app. The first executable `pnpm` on `PATH` and its resolved source; an offline exec probe in a folder of its own, with the pnpm version the app or its workspace names, or this computer's default, which the row then says (the row warns without a test when a `package.json` it reads for that version cannot be read or the folder cannot be made, and warns when the folder cannot be removed), must prove process-group preservation to pass, otherwise the row warns with the fix for `PNPM_PROCESS_GROUP_UNSUPPORTED`; a probe that times out warns as `PNPM_PROBE_TIMED_OUT` with a re-run step instead of version advice, and a computer that cannot open a private terminal warns as `PRIVATE_TERMINAL_UNAVAILABLE` |
| `corepack`, `cocoapods` | `corepack` and `pod` run (warnings) |
| `disk` | The volumes holding the current directory and your home have the roughly 10 GiB free a clean iOS build needs (warning) |
| `kvm`, `java`, `lsof` | Linux only: `/dev/kvm` opens for reading and writing, as the Android emulator needs; `java -version` and `lsof -v` run (warnings) |
| `host-memory`, `host-devices` | Free memory, memory pressure, booted simulators and running Android emulators; conservative concurrent lane headroom on macOS and Linux |
| `device-helpers` | Android SDK emulator helpers and their safety classes; [explains automatic orphan recovery](#emulator-helper-processes) |
| `simulator-service` | A five-second `simctl list devices -j` probe on macOS; attributable uninterruptible simulator process evidence when unresponsive |
| `expo-offline` | Metro-only Expo commands start offline by default; warns when `EXPO_OFFLINE=0` enables account lookups |
| `watchman-health` | A read-only, five-second watch-list probe without starting Watchman |
| `watchman-volume-probe` | Candidate watch admission and [cookie sync](#ios-simulator-lifecycle); admission timeout, rejection or a confirmed cookie timeout fails, while unavailable or invalid responses warn |
| `candidate-volume-speed` | A bounded small-file read sample on the candidate volume; warns about slow reads, with unknown results disclosed |
| `metro-bind` | With a configured candidate: who listens on its `metroPort` and whether `/status` answers on `127.0.0.1` and `[::1]`; passes on `127.0.0.1`, fails when a Metro answers on `[::1]` only, warns for another service or a read that failed or answered nothing, and skips when nothing listens or no candidate is configured |
| `host-load` | One-, five- and fifteen-minute load averages, logical CPU count and sampled CPU idle; warns about readiness deadlines under load |
| `native-build-lock` | Read-only iOS lock and shared [build-slot observation](#native-fingerprint-build-selection); never claims or reclaims a lock |
| `native-cache` | Read-only: the folder for reusable iOS builds follows the [rules a check applies](#native-fingerprint-build-selection), or does not exist yet; never creates or changes a folder. It warns when you cannot write to that folder, or to the nearest existing one above a missing folder, because a check then runs but stores no build. A failing row names the folder and, where one command repairs it, that command. Skipped off macOS, except that an invalid `QAREN_NATIVE_CACHE_ROOT` fails on every host |
| `android-sdk`, `android-avd` | When `android` is configured: `ANDROID_HOME`, an executable `adb` file (never run; its version is not checked), the emulator binary and the configured AVD via `emulator -list-avds` |
| `android-devices` | When `android-sdk` passes or warns: the physical devices the running adb server lists, described [below](#android-device-rows); an unusable device warns, no answering server skips unless the default-server inventory finds a ready phone |
| `ios-device-target` | Only with `--device <physical iPhone UDID>`: the same read-only admission [`check --installed-app`](#on-a-physical-iphone) runs on that iPhone (paired, cabled, Developer Mode, unlocked, tunnel); anything but ready fails with the refusal code `check` would give |
| `android-target` | Only with `--device <android-serial>`: that phone or emulator, read [the same way](#android-device-rows); anything but ready fails |
| `qaren-path` | The first `qaren` on `PATH` is this binary and the installed build; later copies warn, and so does a separate install that `PATH` runs instead (another `QAREN_HOME` or the other release or source-build line) |
| `installed-build` | The runtime under `$QAREN_HOME/runtime/<version>/` and the runtime `check` would use (`QAREN_RUNTIME` when set) are complete; a binary outside it that `PATH` runs instead of an install fails |
| `runtime-dirs` | Interrupted installs and other versions under `$QAREN_HOME/runtime/` |
| `source-checkout` | From a QaReN checkout [marked as a source install](#update): its source version (`<version>-dev.<commit>`) matches this binary |
| `config` | `.qaren/config.yaml` (or `--config`) loads and validates; a file it cannot see (including a missing one) is skipped; a failing row gives the code and, for the stated parse faults and value rules of the [configuration refusal contract](#check-a-plan), the statement and next step; it never prints a value from the file |
| `login` | For each configured platform, checks a saved login block and its first-screen marker, or suggests a likely saved sign-in block; warns when a login block is configured and this checkout's saved blocks are not used |
| `saved-blocks` | Skips an app folder that is not in a checkout; reports a primary checkout; in a linked worktree, warns about an unsupported corpus path even without a valid app config, skips when there is no corpus or no valid app config, and otherwise distinguishes a committed or uncommitted local corpus from an approved link to the main copy; warns when Git tracks that link, because QaReN then does not use it |
| `recovery-fixture` | Only when present: warns about recovery test settings without showing their values. Unset `QAREN_RECOVERY_FIXTURE`, `QAREN_RECOVERY_LEDGER` and names starting with `RN_QAREN_FIXTURE` or `TEST_RUNNER_RN_QAREN_FIXTURE` before a normal check. |
| `ios-lane` | Only with `--device <simulator-UUID>`: read-only check of that simulator against the [warm-lane contract](#warm-lane) |
| `ios-simulator-log` | Reports the [simulator system-log policy](#ios-admission-and-cleanup); this policy row does not inspect or clear a log |
| `raw-logs` | Reports the process-log policy (see **Process logs** under [iOS admission and cleanup](#ios-admission-and-cleanup)); this policy row does not inspect any log |
| `ios-lane-log` | Only with `--device <simulator-UUID>`: warns that this simulator keeps typed field text in its system log, with the command that clears its checked log store; it removes nothing |
| `1x-claude-plugin`, `1x-codex-plugin` | The rn-dev-agent 1.x plugin, marketplace and caches in Claude Code, Codex and Cursor |
| `1x-mcp` | A hand-registered 1.x MCP server in `~/.claude.json`, `.mcp.json`, `~/.cursor/mcp.json` or `$CODEX_HOME/config.toml` |
| `1x-binaries`, `1x-home-dirs` | The 1.x npm bins on `PATH`; `~/.rn-dev-agent/`, `~/.cache/rn-dev-agent/`, `~/Library/Caches/rn-dev-agent/`, `~/Library/Application Support/rn-dev-agent/` (or `$XDG_STATE_HOME/rn-dev-agent/`) and `~/.claude/rn-agent/` |
| `1x-project`, `1x-env` | The app's `.rn-agent/`, rn-dev-agent template blocks in `CLAUDE.md`/`AGENTS.md`, `.rn-agent/dev-bridge.ts` in `tsconfig.json`; `RN_DEV_AGENT_*`, `RN_AGENT_*` and the other 1.x environment variables |

Config failures report the file path and failure category; inspect the file locally
against the [configuration schema](src/config.rs). A `VERSION` mismatch reports
the binary's expected version without echoing the file's contents.

With `CLAUDE_CONFIG_DIR` set to a non-empty path, Doctor reads Claude's settings
and plugins there, and its user MCP configuration from
`$CLAUDE_CONFIG_DIR/.claude.json`; an unset or empty variable uses the default
locations above. Legacy rn-dev-agent state is always checked at
`~/.claude/rn-agent/`. A missing custom directory is treated as having no leftovers
and is never created. Project-local `.mcp.json` remains relative to the app.

The pnpm version probe runs outside any project with Corepack's network access disabled, so a
pnpm that Corepack enabled but has not yet downloaded fails until you run
`(cd / && pnpm --version)` once with network access; the fix line says so.

For a pnpm app, before claiming resources, `qaren check` runs a finite `pnpm exec`
probe in the app directory. pnpm 11.27.1 and later and 12.6.0 and later move each command they
start into a process group of its own when there is no terminal. QaReN therefore
starts pnpm on a private terminal, so `qaren` works with or without one, such as in
CI or an agent's shell. Nobody can answer on that terminal: a prompt gets end of
input. A completed probe that still fails to prove group preservation refuses with
`PNPM_PROCESS_GROUP_UNSUPPORTED` (exit 4): that pnpm, or a bootstrap shim in front of
it, moves the command by itself. Select another pnpm version, or put the matching
installed executable ahead of the shim on that command's `PATH`. When the computer
cannot open a private terminal, the refusal is `PRIVATE_TERMINAL_UNAVAILABLE`
(exit 4) and changing pnpm does not help. `qaren prepare` and `qaren prewarm` run no
probe, but refuse with the same code when their pnpm install cannot get one.

`npm ci` starts on a private terminal too. A run for an npm app asks for one before it
creates its run record and refuses with `PRIVATE_TERMINAL_UNAVAILABLE` when there is none.
One lost after that refuses with `HOST_UNDER_PRESSURE` (exit 4) and the subreason
`no-private-terminal`, because QaReN 2.6.0 cannot read the other code in a run record.

QaReN ends the process group it started, including what a finished `pnpm install`
leaves in it. It does not signal a process outside that group. pnpm 12 gives the
workers of `pnpm -r` groups of their own, and before 12.7.0 they go on when an
install is stopped half-way. If such a process is still running at the end,
`outcomes.left_running` in the receipt names its pid and the command it came from,
or says `unknown` and why when the process list could not be read. The verdict and the
cleanup do not change. A daemon with a session of its own, such as Gradle's or
Watchman's, is not listed.

Timeouts do not establish incompatibility. The probe's retries are bounded by
`deadlines.install_deps_seconds`
(a separate clock from the dependency install, which keeps its full allowance):
a timed-out probe is retried up to three times in total with a doubled nominal
bound (30, 60, 120 s, each floored to the whole seconds remaining) and a short
pause, and a retry is only admitted while at least a second remains; command
cleanup can add a few seconds beyond that. A probe that still times out refuses
with `PNPM_PROBE_TIMED_OUT` (exit 4); it proves nothing about the launcher, and a
busy host is the likely cause, so re-run when the machine is less loaded or run
`qaren doctor`. A run that continues after more than one attempt records each as
`outcomes.pnpm-group-probe_attempt_<n>` and `timings_ms.pnpm-group-probe_attempt_<n>`;
the refusal lists the attempts in `failure.detail`. Doctor makes one offline
attempt with a 30 s bound and no retries; a timeout warns in `pnpm-source` with
the measured duration and `PNPM_PROBE_TIMED_OUT`, without recommending a different
pnpm version. Host load alone never refuses `check`. Metro still must belong to
the exact group QaReN started.

### Android device rows

`android-devices` requires Android configuration and an executable SDK `adb`
file; `android-target` runs whenever an Android serial is selected,
even without Android configuration. Select a phone by a plain serial containing only
letters, digits, `.`, `_` or `-`, not starting with `-` or `emulator-`, or an
emulator by its `emulator-NNNN` serial (four or five digits);
`booted` and `host:port` endpoints are not accepted, and a simulator UUID
selects `ios-lane` instead.

`android-devices` and `android-target` ask the running adb server for its device
list over the adb protocol, on the port `check` would borrow (`ADB_SERVER_SOCKET`,
else `ANDROID_ADB_SERVER_PORT`, else 5037). They run no adb client and start no
server. Every listed device that is not an emulator, a `host:port` endpoint or a wireless connection
counts, including one whose serial adb cannot read; that one is described
rather than named. A phone connected over wireless adb is not used:
`android-devices` appends its count to pass texts without listing its name or warning
about its state; `android-target` fails for a wireless name before querying any
adb server. Wireless names contain `._adb-tls-connect._tcp` or `._adb._tcp`; attach
the phone with a USB cable. For each device that is not ready the row gives the cause and
the fix: `no permissions` (on Linux, the account lacks USB access: the
`plugdev` group and the Android udev rules), `unauthorized` (USB debugging from
this computer not yet accepted on the phone) or `offline`. When the run's server
is not on 5037 and the server on 5037 lists a phone as ready that the run's
server does not, the row names that server's port, even if the run's server is
absent or its device list cannot be read; QaReN never stops it. That is then the
phone's one cause, whatever the run's server lists it as. An
unusable attached device makes `android-devices` warn rather than fail, so a
phone left charging does not fail doctor; `--device <android-serial>` fails
unless that device is ready. `check` and `pr` refuse the same causes with the
same texts when they select a phone.

For an `emulator-NNNN` serial, `android-target` passes only when `check --device`
would admit that emulator: the run's adb server lists it as `device` and its
`sys.boot_completed` reads `1`. Doctor reads that property through the same
adb server protocol, still without an adb client, and gives up after three
seconds. An emulator the server does not list, one listed in another state or
one still booting fails with the cause and the next step; the server on 5037 is
not consulted for an emulator.

### Host budget

Setup runs Doctor before its smoke run. Host capacity is a conservative snapshot,
not a hardware guarantee: each concurrent simulator/emulator lane needs about 4 GiB
of headroom for the device, the app and its share of Metro. The recommendation is
`floor(headroom / 4 GiB)` more lanes beyond those already booted,
whose memory is already in use. Doctor warns when pressure is elevated or unknown,
or headroom is below one lane's need. Recheck after closing lanes or apps: memory
usage changes during builds.

On macOS, headroom is available memory: `vm_stat` free, speculative and inactive
pages, using its reported page size; purgeable pages already sit on those queues
and compressed pages are excluded. Doctor also reports compressed bytes and the
kernel memory-pressure level (normal, elevated for warn or critical, or unknown). On Linux it uses `/proc/meminfo`'s `MemAvailable`, which includes reclaimable
memory, and labels pressure elevated below 10% of `MemTotal`. These pressure signals
are platform-specific; either elevated signal warns regardless of lane count.

All booted Apple simulators count, including other simulator platforms. Android
inventory counts local `qemu-system-*` processes with `-avd`, including starting
emulators, without contacting ADB; custom emulator launchers that omit `-avd` and
remote emulator hosts are outside this inventory. A failed inventory probe makes
`host-devices` report unknown and warn instead of treating it as zero devices;
the `simulator-service` row separately reports simulator inventory failures below.

#### Emulator helper processes

An Android emulator starts helper processes that can keep running, sometimes at
several cores' worth of CPU, after the emulator itself has exited. The
`device-helpers` row on macOS and Linux reads the same process list as
`host-devices` (pid, parent pid, user id, CPU, state, start time, name and command line) and looks at
`netsimd` and `crashpad_handler` processes whose command line starts with an
absolute path to the helper. The classes below determine which helpers are listed. Any `qemu-system-*` or
`emulator*` process of any user, in any state, counts as a running emulator.
Before naming a helper, doctor reads the first 4 KiB of `source.properties` in
the helper's folder when it is a regular file (two-second limit, once per
folder, at most four folders per scan; later folders stay unproven); only the SDK's
emulator package, with the line `Pkg.Path=emulator`, proves it. Another app's
program with the same name, or a folder whose package file cannot be read, is
never reported.

Each listed helper is named by executable, pid, CPU share and class. A complete
process list, no running or starting emulator, parent pid 1 and the same user
prove an `orphan`. An incomplete list is `unproven`; other-user orphans are
`other-user`. Helpers with a parent (`has-parent`) or a running emulator
(`serving`) are listed only above 100% CPU. Any emulator, of any user and in any
state, protects every helper. A crash reporter also follows any SDK `netsimd`
that is not an orphan, including one below the display threshold.

Doctor reads and explains these classes. It sends no signals. At the start of
`check`, `pr` and `prepare` (except `--dry-run`), and after the run's own
teardown in command-line `cleanup <run id>`, even when that teardown refuses,
QaReN stops up to four proven orphans with TERM, a shared
five-second wait, then KILL if needed. A refused `--confirm-remove-app` runs no
command. Every signal requires a fresh complete
process list, the same pid, name and start time, and a fresh orphan
classification. The step has a 15-second deadline, plus the last command's
termination time, and never changes the run's verdict. An unavailable list
produces no findings for a run and a warning in doctor. An incomplete list
allows no signal.

Connections are not inspected. An SDK network helper deliberately used without
an emulator can be stopped if its parent is gone. Processes can also change
between the final list and the signal; start times have one-second precision.
`survived-kill` adds `DEVICE_HELPER_SURVIVED`: the next run tries again; a machine
restart requires the user's approval. Other classes carry their own next step.

Load warns when the one-minute load is at least the logical CPU count or sampled
CPU idle is below 10%: readiness deadlines may expire, so use fewer concurrent
lanes and wait for CPU-heavy work to finish. macOS uses the second one-second `top`
sample; Linux computes idle from two `/proc/stat` samples one second apart, excluding
guest counters from the total and treating I/O wait as busy. Historical five- and
fifteen-minute load is reported without independently triggering a warning.

Host commands have three-second budgets, except helper package-file reads
(two seconds), `top` and the simulator inventory (five seconds each);
subprocess termination can add up to five seconds per timeout. Missing, malformed
or timed-out host statistics warn with a manual
next step. Doctor makes one simulator inventory read and reports measured latency
for every simulator-service diagnosis, using the shared
[inventory validity rule](#ios-simulator-lifecycle). An unreadable response warns;
a simulator inventory timeout alone also warns: it does not identify a
wedged device. A `simctl` command failure shows its error and points to
`sudo xcodebuild -runFirstLaunch` or an Xcode update; the corresponding
`ios-runtime` or `simulator-service` row fails. `ios-runtime` warns on a timeout.
A device inventory timeout together with an uninterruptible `launchd_sim` whose argv
names a simulator UUID fails and reports that UUID as observed evidence. Ask the
device owner to shut down that simulator and recheck; restarting CoreSimulatorService
stops **every simulator on the machine**. Doctor and setup perform neither action.

A cold first `check` builds the app from scratch. One measured cold iOS build
used about 8 GiB for Xcode DerivedData (under
`~/Library/Developer/Xcode/DerivedData`, even when `HOME` is redirected), the
app's Pods, the CocoaPods cache and QaReN's native cache; with `node_modules` and
the pnpm store, setting up an app from nothing used about 11 GiB.

Detected 1.x leftovers produce warnings with manual fixes. QaReN ignores the
files `1x-project` reports, so its fix applies only to an app repository you
maintain; elsewhere, leave them in place. Follow the
[upgrade guide](#upgrading-from-rn-dev-agent-1x-1014-to-20) before retiring state
that may contain your only copy of learned actions.
Doctor has no `--fix`: each removal deletes user data or edits host
configuration, so it stays manual.
Fix commands containing control characters use ANSI-C quoting; paste them into Bash or zsh.

## Watch a run

```sh
qaren watch <run-id>
qaren watch --latest
ssh -t host qaren watch --latest
ssh host qaren watch <run-id> --plain
qaren watch <run-id> --json
```

The viewer reads one run from the [run storage root](#ios-admission-and-cleanup) and takes no lock or device
lease. `--latest` selects the newest `run.json` modification time. It shows
explicit stages from preflight through cleanup, step outcomes and act/capture/Jev
timings, recording, and the verdict with its expected check exit code.
An unobserved stage stays unobserved; a skipped stage says “not needed” in full rows.
The Build queue row appears only after contention; see the
[build-slot waiting contract](#native-fingerprint-build-selection). The Host memory
row appears only when the run waited for memory; see
[waiting for memory](#waiting-for-memory-before-a-native-build).
TTY redraws read the current terminal size, keep every stage visible, and fit
step rows into the remaining space with an omitted-row count. Unfinished rows
take priority, followed by completed rows with the latest observed event sequence,
including plan completions after login recovery. Selected rows appear in operation
order. Below 64 columns or 22 rows, compact rows show stage status names and step
outcomes; below 32 columns or 18 rows (or when the size is unavailable), the viewer
switches to plain output for the rest of that invocation. Resize is checked on
each redraw. JSON includes every folded step; plain output omits running,
retry and unfinished rows. The bounded TTY view does not change the stored run
or ledger.
The TTY footer's `now:` label shows the most recently started command without
an observed end event. Piped and grouped children emit an end event on failed
spawn or when reaped, including signal termination; sending a signal alone
does not end the command. Ending it reveals any earlier command still running,
or clears the label when none remain.
Preflight and dependencies pass when their work completes; verify runs after
every build decision, including reuse. Reuse skips prebuild and native compile.
On iOS and on a borrowed Android device, native compile (including any
prebuild of an absent native directory) ends before install/launch/ready.
On iOS, install/launch/ready streams its substages in order: `install_cached`,
`metro_ready`, `dev_client_manifest`, `dev_menu_defaults`, `app_launch` and
`ready_probes`. The run record keeps the one in flight, so `qaren status` and a
cancel or failure receipt name it as the `substage` outcome; the watch view
shows only the parent stage.
Recording can overlap steps. Requested recording starts as running and
stays failed after a startup failure, even if retained-resource cleanup succeeds;
recording is skipped when it was not requested or is unavailable for the platform
(see [Test a pull request](#test-a-pull-request)). Failures close running stages.
Only `check` and `pr` produce the local `logs/events.jsonl` stream.
Run identity recording is on by default and stays local; nothing is sent.
The `run` event records the QaReN package version, the build commit from
`QAREN_BUILD_COMMIT` when set at compile time, the harness claimed by its own
environment markers, all matching harness markers, opt-in flag names, and
`PI_MODEL` only when Pi is the selected harness.
Harness session keys are never recorded, nor are flag values, except the scenario name of
[`--mock-scenario`](#launch-in-a-named-mock-scenario), which the event keeps as `mock`. Every identity string
passes through a 64-character identifier filter; this bounds its shape rather
than anonymising it. Markers can be inherited or spoofed, so multiple markers
make attribution ambiguous. A failed `steps` stage preserves the core's specific
refusal code. These events are never uploaded or included by `qaren publish`.
The startup progress hint names the command to watch that run.
Telemetry uses a bounded, nonblocking writer queue with a reserved final-event
slot and at most 500 ms of draining. Writer startup or I/O failure disables
telemetry without changing the run's receipt or verdict; queue drops are counted
in the final event and disclosed by the viewer. W1 does not read `core.log`.

Steps fold by value-free numeric operation identity, keeping login and plan
operations distinct even when line numbers match. Replay-to-walk retries retain
the same identity. The latest event in sequence order determines the outcome,
including recovery that resets the attempt number. Startup line zero is ignored.
A `declared` row shows `·` and counts in neither side of the passed total.
A plain Scroll that [moved nothing](#occluded-taps-and-focus) shows `? … unproven`, is
counted apart from the passed steps and adds `· 1 unproven Scroll step` to a PASS verdict.
`--json` gives the step `unprovenScroll: true` and its `origin`, and the end event
`unprovenScrolls`. When the terminal is too small to show all of that, the viewer switches
to plain output for the rest of that invocation.
Each plan line streams a value-free start (operation identity, line and kind)
before it runs, so its TTY and JSON row shows as running until its outcome
arrives; a started line that never reports before the run ends is shown as
unfinished.

A check started with `--mock-scenario` is marked from its `run` event on, also when it ends without a
final event. The TTY view keeps the
[`MOCKED` line](#results-saved-plans-and-privacy) under the steps, cut at the terminal's width while the
run is live, and above the verdict once it ends. `--plain` prints it under the header and again above the
verdict, and `--json` has it as a top-level `mock`. Until the end event, `requested` means that the app has
not confirmed the scenario yet, and `confirmed` that it had when the walk began. A mark the viewer cannot
read shows as `UNQUALIFIED (malformed mock provenance)`, in JSON as `mockInvalid`.

On a TTY, the view redraws every 250 ms; Ctrl-C exits only the viewer.
The owner's identity is checked at most every two seconds and never after the
end event, so a finished run's snapshot does not wait on a process probe.
`--plain`, non-TTY stdout, `CI` or `NO_COLOR` prints each observed final stage
and each passed, failed or declared step attempt once, without escape codes or stdin reads;
build queue updates follow the [waiting contract](#native-fingerprint-build-selection).
`--json` prints a single folded snapshot and exits without following the run;
a live snapshot still performs the initial owner check.
Step text and reasons never come from live events. They appear only after an
end event or a terminal run record, from the final privacy-projected ledger;
all dynamic terminal prose has control characters removed.
The final ledger projection also applies to completion rows arriving after the
terminal record. Live events exclude plan and screen text, reasons, selectors,
refs, block names and screenshots; cleanup exposes only allowlisted resource
names and status kinds. The one exception is a
[person step](#ask-a-person-to-act): its start carries the quoted request and the
time limit, with any value of three or more characters that the plan types or an
[Open link line](#open-an-app-link) carries shown as `•••`. The view shows them under
`YOUR TURN` while the step waits, `--plain` prints them once, and `--json` adds them
to the step as `cue`.

| State | Meaning |
| --- | --- |
| Live | No end event and the owner is alive or its identity is unknown |
| Finished | The final end event is present |
| Ended without final event | The recorded owner is dead or replaced; telemetry is incomplete even if `run.json` still says `walking` |
| Telemetry unavailable | The events file is absent, including runs made before watch support |

The viewer exits 0 for finished or incomplete runs, independently of the test
verdict, 1 for no such run, 2 for usage errors, and 3 for unavailable telemetry.
When it cannot write or flush its output, it stops with one line on stderr and exits 0.
Running `qaren watch` without an id or `--latest` is a usage error in W1.
Interactive controls, lanes and timed replay remain later slices.

## Build

For the supported source installation, follow [Install from source](../../README.md#install-from-source);
`qaren update`, run from the root of the clone you installed from, repeats it after a
`git pull --ff-only` and refuses a checkout with local changes or a pull that cannot fast-forward
(see [Update](#update)).

For development builds:

```sh
corepack yarn install --immutable
corepack yarn build:core
cargo build --manifest-path packages/qaren-cli/Cargo.toml --locked
```

Run these commands from the repository root with Node satisfying the
[core package's engines requirement](../qaren-core/package.json) and Rust/Cargo
available. The binary is
`packages/qaren-cli/target/debug/qaren`; it locates the generated screen child in
`packages/qaren-core/dist/` relative to the resolved binary path, independently
of the working directory. `QAREN_RUNTIME` overrides that runtime directory.
See [Check a plan](#check-a-plan) for when
`TYPESAFE_API_KEY` is required.

### Update

```sh
qaren update [--check] [--force] [--link] [--verbose] [--json]
```

`qaren update` builds only from a QaReN source install: a folder that holds
`scripts/install-qaren-from-source.sh` and whose own clone has `qaren.sourceInstall` set to
`true` in its Git settings. `bash scripts/install-qaren-from-source.sh` sets it after a
successful install. Git does not copy these settings on clone, and linked worktrees share them.
`qaren update`, the doctor's `source-checkout` row and the source installer ignore `GIT_DIR`,
`GIT_WORK_TREE` and `GIT_COMMON_DIR`, so every step uses the clone you run it in.

- A clone you have not installed from since this rule, or a checkout you keep beside a release
  install: run `git pull`, then `bash scripts/install-qaren-from-source.sh`, once.
- A fork whose installer script does not set the mark: run
  `git config --local qaren.sourceInstall true` in your clone.

In any other folder that holds the script, `qaren update` runs nothing from it, says why, and
behaves as it does outside a checkout.

In a source install, `qaren update` runs these phases and prints one line per phase on stderr,
with its time:

| Phase | What it does |
| --- | --- |
| preflight | Reads the checkout's version, commit, branch and upstream with read-only git (no index refresh, no on-demand object fetch). Refuses, changing nothing, when the working tree has local changes (with staged, modified and untracked counts), HEAD is detached or unreadable, or the branch tracks no upstream. |
| pull | `git pull --ff-only`, stopped after 120 s with credential prompts off. Shows the commits before and after, the new version and up to five pulled subjects. A diverged branch, an unreachable remote or another git failure refuses with git's last lines and a next step. |
| build | Runs `scripts/install-qaren-from-source.sh` in its own process group. Skipped when HEAD did not move and that commit's runtime is complete: a runtime root (which may be a link) that resolves to a directory you own in a parent you own, a version directory you own that is not a link, an owned executable `bin/qaren` in a real `bin` directory, a `.tarball-sha256` of exactly 64 hex characters, a matching `VERSION` and a regular `runtime/qa/walk.js`, both yours, and no leftover `.staging-<version>.*` directory. `--force` rebuilds anyway. |
| verify | The tarball's name, bytes, SHA-256 and archive entries, read from the installer's install report. After the installer exits 0, `qaren update` checks the build record and the same completeness rules, and that the report's version, binary and SHA-256 and the path printed on stdout name this commit's runtime, before it reports any phase as passed; a disagreement fails with `install-incomplete` and keeps the log. When the installer reused an installed build, verify and install read `skipped`. When the build is skipped, this phase checks the installed runtime instead. |
| install | The installed binary path. |
| link | Whether the first `qaren` on PATH runs this build, read after the installer finishes; a link the installer wrote that PATH does not reach first is named beside it. `--link` passes `--link` to the installer, so `$HOME/.local/bin/qaren` points at this build; without it a release link is kept, as in [Plugin runtime installation](#plugin-runtime-installation). When the commit is already installed, `--link` links it without rebuilding, through the checkout's own `ensure-qaren.sh --install --link` on that build. Only an absent `$HOME/.local/bin/qaren` or a link into some install's `runtime/` is replaced, so `--link` is suggested only then; a regular file is never replaced. |

The build's output goes to a log under `$QAREN_HOME/logs/update-<time>-<pid>.log` (mode 0600;
`logs` is created 0700 and an existing one keeps its mode) under the project's subprocess log
policy: each line is redacted, a line over 64 KiB is dropped, and the whole output is withheld
once private key material appears, on the terminal too. It is deleted after a successful build
and kept, with its last lines and path printed, when the build or the runtime check fails;
a log that could not be written is reported as unavailable. `--verbose` also streams it on
stderr and keeps it. A helper the installer leaves holding its output gets 2 s after the
installer exits before its process group is stopped. When the log cannot be written, the output is not shown either. SIGINT, SIGTERM, SIGHUP or the exit of the calling process stops the running git command or release read with its whole process group, and no later step starts. The installer's process group gets SIGTERM first, so the installer can put back a runtime it was replacing and remove its staging folder; any of it still running 10 seconds later is killed. A second signal does not cut this short. The install report is removed and the log keeps the installer's output; `qaren update` exits 1 with error kind `cancelled`, and its error (the last lines on stderr, or `error.detail` with `--json`) names the phase that stopped and what it left installed.

stdout carries the result: `updated qaren <old> → <new>`, `rebuilt`, `installed` or
`already current`, the build's short SHA-256, the elapsed time and the binary path.
`QAREN_PROGRESS=off` drops the phase lines. `--json` prints only one `qaren/update/1`
document on stdout with `mode`, `outcome`, `before`, `after`, `upstream`, `changes`,
`artifact`, `link`, `release`, `stages`, `error` (`kind`, `detail`, `tail`, `log`, `next`)
and `elapsed_ms`.

`--check` changes nothing. In a marked source install it compares HEAD with the upstream branch through
`git ls-remote`, without fetching, and says whether the commit's runtime is installed (`installed` in `--json`). A tip
already fetched is compared both ways: `up-to-date`, `update-available` with the commits it
would pull, `ahead` when the branch has commits its upstream lacks, or a `diverged` refusal. A
tip not fetched here is reported as `update-available`; `qaren update` fetches it and pulls
only if it fast-forwards.

Outside a source install, `qaren update` compares its own version with the latest published
release, read from GitHub's releases API (or, when that API's rate limit is used up, from the
release page's redirect) over HTTPS within 5 s in total. It prints up to five notes of the latest release, also when this binary is already current, and
the commands that update the plugin in Claude Code, Codex and Cursor, install the latest
release's CLI for a Claude Plugin Directory install, and update a source checkout. It installs nothing there and exits 2; with `--check` it exits 0,
with outcome `unknown` when the latest release could not be read. `QAREN_OFFLINE=1` skips the
network read. With `--json`, a QaReN home path refused before the clone is examined, such as a
relative `QAREN_HOME`, is answered with one document whose error kind is `home-unavailable` and
which leaves `mode` out.

Exit codes: 0 for a finished update or check, 1 when the build or install failed after work
began (`build-failed`, `no-build-record`, `install-incomplete`) or the update was stopped (`cancelled`), 2 for a refusal or usage error.

### Plugin runtime installation

The plugin's [runtime installer](../qaren-plugin/scripts/ensure-qaren.sh)
supports Apple silicon Macs and x86_64 Linux with glibc 2.35 or newer, each with
Node 24 or newer on PATH. It picks the manifest row for the host (`darwin-arm64`
or `linux-x64-gnu`) and refuses arm64 Linux, musl, older glibc and root by name;
`ensure-qaren.sh --check-host` runs the same checks, and the source install asks it before
building. Releases carry no Linux row yet, so on Linux it names the source install from the
`develop` branch (`bash scripts/install-qaren-from-source.sh --link`) instead; see
[Run QaReN in Linux CI](https://github.com/Lykhoyda/QaReN/blob/develop/apps/docs-site/src/content/docs/linux-ci.mdx).
`check --platform ios` on Linux refuses with `PLATFORM_UNSUPPORTED` (exit 4)
after the plan checks a dry run makes and before it reads the app or takes a device lease.
Once the matching release asset is available, run it from the installed plugin directory:

```sh
bash scripts/ensure-qaren.sh --install
bash scripts/ensure-qaren.sh --print-bin
```

`--install` verifies the tarball's SHA-256 and byte length against the plugin's
[`runner-manifest.json`](../qaren-plugin/runner-manifest.json) before installing
under `$QAREN_HOME/runtime/<version>/`. The tarball carries the release's
Android runner APKs, which provisioning verifies again before each install (see
[Android runner provisioning](#android-runner-provisioning)). `--install --from-file <tarball>` uses a
local asset with the same verification. Re-run `--install` to recover an
interrupted installation. The installed binary discovers its adjacent runtime;
it does not require the source checkout's `dist/` or `QAREN_RUNTIME` override.

Without the plugin, a release's `install.sh` runs the same installer:

```sh
curl -fsSL https://github.com/Lykhoyda/QaReN/releases/latest/download/install.sh | bash
```

The release workflow attaches `install.sh`, which holds that release's runner manifest and
installer; releases up to and including 2.7.0 have none. It passes its arguments to
`--install`, so `bash -s -- --from-file <tarball>` and `bash -s -- --link` work when piping.
See [Install the CLI from a release tag](../../README.md#install-the-cli-from-a-release-tag)
for one exact release, what is verified and removal.

The SessionStart hook runs `--print-bin` and prints a reminder to load the QA
entry skill before running a selected plan once; it never downloads. The
`--print-bin` mode always exits 0 and prints either the verified binary path,
an install or repair instruction, or nothing. Its exit status alone does not
prove installation.
Without `--link`, `--install` also links `qaren` into the first standard user bin directory that is
on PATH, exists and is writable: `~/.local/bin`, `~/bin`, `/opt/homebrew/bin` or
`/usr/local/bin`, so an earlier IDE or toolchain bin is passed over. With none of
those on PATH it uses the first writable absolute PATH directory, so the bare
command still works at once; empty and relative entries are skipped. When a `qaren`
is already on PATH, only the first one is considered, so an install never shadows
another. That link is replaced when it points into this `QAREN_HOME`'s runtime at the
same line: a release replaces a release, and a source build (`<version>-dev.<commit>`)
replaces a source build. A link into another `QAREN_HOME`, or a working link of the
other line, is kept with a notice; any other file is left alone with a notice.
If no PATH directory qualifies, it links `~/.local/bin/qaren` and prints
`export PATH="$HOME/.local/bin:$PATH"`; run that line to use the bare command.
With `--install --link`, the only link written is `$HOME/.local/bin/qaren` for the
current `HOME`, even if another `qaren` appears on PATH. An install link there can
be replaced across `QAREN_HOME` or release/source-build lines; other files are kept.
Links elsewhere are never changed by `--link`. A different `qaren` earlier on PATH
than the new link produces a shadow warning naming its path and this build's
absolute command; put `$HOME/.local/bin` first on PATH to use this build by name. The source installer
accepts the same `--link` option, so it can switch this HOME's link between a release
and a development build.
Every successful link step reports the written link and its target on stderr.
`--install` also reports on stderr, as `qaren:` lines, the runtime directory it installs
into, the download (or the local file), the verified byte count, SHA-256 prefix, archive
entries and unpacked size, and the installed binary, or that the version is already
installed and verified. When `QAREN_INSTALL_REPORT` names an existing regular file you own,
`--install` overwrites it with one JSON object: `status` (`installed` or
`already-installed`), `version`, `name`, `bytes`, `sha256`, `entries` and `unpacked_bytes`
(null when nothing was unpacked), `binary`, `link_status` (`linked`, `kept`, `failed` or
`none`), `link_path`, `link_target` and `link_notice`. `qaren update` reads it.
It never edits shell rc files. Link problems are stderr notices and do not fail
installation; stdout remains exactly the installed binary path, which you can
use directly if linking fails.
This development checkout's manifest does not imply that a QaReN release asset
has been published; use the [source installation](../../README.md#install-from-source)
while that asset is unavailable.

### Release and source builds side by side

`QAREN_HOME`, an absolute path that defaults to `~/.qaren`, holds runs, state,
native-suite records, installed runtimes and the prebuilt runner cache; every `qaren`
command and the installer read it, and a relative value refuses. Its parent directory
must already exist. When `QAREN_HOME` is set, state lives under `QAREN_HOME/state`;
otherwise state keeps using `XDG_STATE_HOME/qaren` when `XDG_STATE_HOME` is set,
or `~/.qaren/state`. Device locks and the native build cache never follow it, so
installs in two homes still refuse each other's simulators.

`scripts/install-qaren-from-source.sh` and `qaren update` name a source build
`<plugin version>-dev.<12-character commit>`. It installs into its own runtime
directory beside any release, never matches a published runner manifest (its runners
build from the shipped source; the installer packs it with `--local-android-runner`)
and `qaren --version` prints that version. A build
from a checkout with local changes takes its HEAD's version and replaces that build.

To keep a source build fully apart from a release install, give it its own home and
run it by path with that home set for every command:

```sh
export QAREN_HOME=/path/to/dev-home/.qaren
bash scripts/install-qaren-from-source.sh
"$QAREN_HOME/runtime/<version>-dev.<commit>/bin/qaren" doctor
```

## Upgrading from rn-dev-agent 1.x (1.0.14) to 2.0

QaReN 2.0 replaces the rn-dev-agent 1.x plugin. It has no compatibility layer:
2.0 never converts or reuses 1.x plugins, configuration, caches or learned
actions; [Doctor](#doctor) only inspects them for leftovers. Remove 1.x first
and install 2.0 as a new product.

| 1.x (rn-dev-agent 1.0.14) | 2.0 (QaReN) |
|---|---|
| Plugin `rn-dev-agent@rn-dev-agent` from marketplace `rn-dev-agent`, with its bundled MCP server (`cdp_*`, `device_*` tools) | Plugin `qaren@qaren` from marketplace `qaren`, and the `qaren` CLI; no MCP server |
| `.rn-agent/config.json` and `.rn-agent/actions/` learned actions in the app | `.qaren/config.yaml` and `.qaren/actions/` saved blocks written from passing plan blocks |
| `~/.cache/rn-dev-agent/` (maestro-runner pin cache), `~/.rn-dev-agent/` (action database, device helper state), `~/.claude/rn-agent/` | [Per-user storage](#release-and-source-builds-side-by-side) and device locks in the [machine lock root](#ios-admission-and-cleanup) |

A `.qaren/config.yaml` carrying `savePlans` needs a 2.0 CLI; an earlier CLI refuses it as an
unknown key. Existing `.qaren/plans/*.md` files are listed and run as [saved plans](#saved-plans).

1. **Remove the 1.x plugin and its MCP registration.** The MCP server ships
   inside the plugin, so uninstalling the plugin removes its registration.

   ```sh
   # Codex
   codex plugin remove rn-dev-agent@rn-dev-agent
   codex plugin marketplace remove rn-dev-agent
   # Claude Code
   claude plugin uninstall rn-dev-agent@rn-dev-agent
   claude plugin marketplace remove rn-dev-agent
   ```

   In Cursor, remove the rn-dev-agent plugin and marketplace from its plugin
   settings. A 1.0.14 Codex install writes `[marketplaces.rn-dev-agent]` and
   `[plugins."rn-dev-agent@rn-dev-agent"]` to `$CODEX_HOME/config.toml` (default
   `~/.codex`), the plugin under `$CODEX_HOME/plugins/cache/rn-dev-agent/` and the
   marketplace clone under `$CODEX_HOME/.tmp/marketplaces/rn-dev-agent/`; confirm
   none remain. Removal can leave the empty
   `$CODEX_HOME/plugins/cache/rn-dev-agent/` folder behind; remove it only while
   it is empty:

   ```sh
   rmdir "${CODEX_HOME:-$HOME/.codex}/plugins/cache/rn-dev-agent"
   ```

   If `rmdir` reports the folder is not empty, stop and inspect it rather than
   deleting it. If you registered the 1.x MCP server by hand, delete that entry
   from the host's MCP configuration as well.
2. **Preserve project files; optionally archive unused 1.x user state.** No 2.0 QA run uses
   `~/.cache/rn-dev-agent/`, `~/.rn-dev-agent/`, `~/.claude/rn-agent/` or an
   app's `.rn-agent/` directory, and learned actions are not converted: QaReN
   saves its own blocks as plans pass. Leave tracked `.rn-agent/` files and 1.x
   instruction/configuration references in app repositories in place; removing
   them is not required to upgrade. Only maintainers should choose to remove
   those files in a separate repository change. Archive each app's `.rn-agent/actions/`
   and the action database `~/.rn-dev-agent/actions.db` first if those flows
   matter to you, since they may be their only copy. Unset
   any `RN_DEV_AGENT_*` environment variables from your shell profile, and delete
   unused 1.x directories under your home once step 4 passes, if you want to
   reclaim that space. Keep app repository files unchanged during the upgrade.
3. **Install 2.0.** Until a QaReN release asset is published, use the
   [source build](#build). Once it is, add the marketplace, install the plugin
   and run the [runtime installer](#plugin-runtime-installation) from the
   installed plugin directory:

   ```sh
   # Codex
   codex plugin marketplace add Lykhoyda/QaReN
   codex plugin add qaren@qaren
   # Claude Code
   claude plugin marketplace add Lykhoyda/QaReN
   claude plugin install qaren@qaren
   # then, from the installed plugin directory
   bash scripts/ensure-qaren.sh --install
   ```

4. **Verify a clean 2.0 install.**
   - `codex plugin list` or `claude plugin list` shows no `rn-dev-agent` entry,
     and `codex plugin marketplace list` or `claude plugin marketplace list`
     shows no `rn-dev-agent` marketplace.
   - Released plugin: the plugin list shows `qaren@qaren`, and
     `bash scripts/ensure-qaren.sh --print-bin` prints a binary path whose
     `--version` reports `qaren 2.0.0` or later.
   - Source install: use the binary path printed by
     `scripts/install-qaren-from-source.sh`; its version follows the
     [source-build contract](#release-and-source-builds-side-by-side). The installed
     runtime needs no `QAREN_RUNTIME` override; see [Build](#build) for development binaries.
   - Run [Doctor](#doctor) to check the known 1.x leftover locations.
   - In the app, follow [Set up an app](#set-up-an-app), or write configuration
     and run a plan manually as in [Check a plan](#check-a-plan); a PASS receipt with its
     artifact paths completes the upgrade.

## Check a plan

Malformed plans refuse with `PLAN_UNPARSEABLE` before device access. The refusal
names the plan file, source line and problem, then gives the edit needed before
re-running `qaren check` or `qaren pr`; an empty plan points to line 1. Diagnostics omit source
text and user-supplied block names.

Even saved plans now refuse a Tap (including `Open`), Double tap or Wait on a whole
quoted `scheme://` link, or a `starts on:` link with or without quotes; use in-app taps
or quote the control's testID instead of its displayed link. To open one of the app's own
links, use an [Open link line](#open-an-app-link). Saved plans also refuse a line
whose words beyond the quoted target QaReN would ignore; see
[one quoted target per line](#one-quoted-target-per-line).

From the app's directory, supply `.qaren/config.yaml` and a Markdown plan:

```sh
qaren check --plan-file plan.md --device <simulator-UUID> --json
qaren check --platform android --plan-file plan.md --device emulator-5554 --json
```

A run reads Git state only from a checkout: a main copy, a linked worktree or a
submodule. It refuses an app folder that is itself a bare repository with
`CANDIDATE_GIT_UNAVAILABLE`, before it creates the device lease and the run
folder.

`qaren check` reports progress on stderr. Metro readiness prints
`✓ metro_ready` or `✗ metro_ready` with its duration; `▸ expo-start` only
announces the server launch. Stopping that process during cleanup does not
change a passed readiness mark. Set `QAREN_PROGRESS=plain` to force line output
or `QAREN_PROGRESS=off` to disable progress. The request of a
[person step](#ask-a-person-to-act) prints in every mode.

The configuration keys, defaults and validation are owned by
[`src/config.rs`](src/config.rs). Both platforms require `appId` and
`devClientScheme`; `packageManager` picks pnpm or npm as
[Package managers](#package-managers) describes.
`--config` selects another configuration file.

When the configuration file does not load, `check` and `pr` stop with result
`failed` and exit code 1 before the Node check, before the plan is read, before
a pull request is looked up or fetched, before a device is selected, and before
a run record or a device lease exists.

| Fault in the file | Code | What `failure.detail` says |
|---|---|---|
| The file is missing | `SCENARIO_UNREADABLE` | the path and the read error; `next_action` says to create it with `appId` and `devClientScheme` (`qaren doctor` skips a config file it cannot see, which includes a missing one) |
| The path exists and cannot be read as UTF-8 text | `SCENARIO_UNREADABLE` | the path and the read error; `next_action` says to make it a readable text file |
| YAML the reader cannot follow, such as a tab used to indent or an unclosed bracket or quote | `SCENARIO_INVALID` | the line and column where the reader stopped; the fault is at or before it |
| A key that reads as a key of its own block in another case or with other separators: `attachSeconds` under `deadlines:` | `SCENARIO_INVALID` | the block and the key as this build spells it: `deadlines:` has a key for `attach_seconds` in another spelling |
| A key that reads as a key of exactly one other block: a top-level `attach_seconds` or `attachSeconds` | `SCENARIO_INVALID` | where the key is and where that name is read: the top level has a key for `attach_seconds`, which is read only under `deadlines:` |
| Any other key its block does not read, such as `build` under `android:` (a name read in two other blocks) | `SCENARIO_INVALID` | its position in its block (`key 3 of 4 at the top level`) and the `qaren` version that read the file; `next_action` also says to update QaReN if a newer version reads that key, and that `qaren update --check` looks for one |
| A value that fails its rule: `ios.build`, `registryAuthEnv`, `packageManager`, `metroPort`, a deadline outside 30 through 7200 seconds, a blank `appId`, `nodePath`, `loginBlock`, `loginMarker` | `SCENARIO_INVALID` (`ios.build` in phase `validate`) | the key and the rule, never the value; `next_action` gives the rule to meet |
| Anything else: a missing `appId`, a value of the wrong type (a quoted or fractional deadline, a bad `video` value), a key written twice, a number too large to read, more than one YAML document | `SCENARIO_INVALID` | "does not parse as check configuration"; `next_action` lists the main keys and says that `qaren update --check` looks for a newer version if a key comes from documentation newer than this QaReN |

A key fault is stated as a fact about the file. The refusal does not say how
to edit it: whether to move, respell or remove a key is the author's call, and
there is one next step for every stated parse fault, listing every key this
build reads and where. Only a key its block does not read adds that updating
QaReN may be the fix. The two comparisons ignore case, `_` and `-`. A key
inside a block that is itself stated as misplaced, respelled or unread is not
looked at until that block is corrected. At most three statements are shown;
further faults are counted, not described. Only the first stage that stops the
load is reported (the YAML reader, then keys, then value rules), so a file with
faults at several stages takes more than one run to clear.

Key faults are stated when the file contains no `!` (the mark of a YAML tag,
even inside a comment or a text value) and the second, untyped read of it
succeeds; that read fails for a key written twice and for a number too large to
read, wherever they are in the file. When either condition does not hold, key
faults are not stated and the last row of the table applies instead. A YAML
reader stop is stated in any file. Value rules are checked after the file
loads, in a fixed order, and the first that fails is reported; they are
reported for any file that loads, with or without `!`.

For the stated parse-fault rows and the value-rule row, `qaren doctor` prints
the same statement and the same next step on its `config` row, passed through
the same output redaction as the failure. It skips a config file it cannot see,
which includes a missing one; for a path it can see and cannot read, and for
the last row of the table, it prints the code and the loader's next step. With
`--config`, it reads the file that flag selects.

A refusal never quotes the file: not a value, and not the file's own spelling
of a key. A key added by a newer release can read as a key this build knows
and is then stated as misplaced or respelled.

A file that loads can still be refused afterwards for what the run needs: a
missing or malformed `devClientScheme` refuses with `DEV_CLIENT_SCHEME_REQUIRED`
(result `refused`, exit code 4), and an `ios.build` workspace that does not
exist is refused by the iOS build check.

No second name is read for any key: a misplaced or respelled key is refused,
never accepted. No configuration key has been removed, renamed or moved since
2.0.0. These keys were added later, and a `qaren` older than the release shown
refuses a file that carries one with the general refusal of that release:

| Key | First release |
|---|---|
| `video` | 2.0.3 |
| `proofInDescription` | 2.0.4 |
| `deadlines.manifest_warmup_seconds` | 2.0.6 |
| `depsCache` | 2.1.2 |
| `build` (`jobs`, `priority`, `arch`) | 2.2.1 |
| `installedApp` (`screenContent`, `interaction`, `navigationTargets`) | 2.7.0 |
| `keepBlocksLocal` | 2.7.0 |
| `privateOnScreen` (`texts`) | 2.8.0 |

For optional preparation budgets, see the
[deadline defaults and validation](src/scenario.rs).

For private registries whose credentials use other environment names, declare the
names in the operator-selected configuration (empty by default):

```yaml
appId: com.example.fixture
devClientScheme: exp+fixture
registryAuthEnv:
  - PRIVATE_REGISTRY_TOKEN
```

The existing `qaren/1` scenario form puts the same list under `deps`:

```yaml
deps:
  policy: install
  registry_auth_env: [PRIVATE_REGISTRY_TOKEN]
```

Use environment **names only**, never credential values. Entries match inherited
names exactly, including case, with no expansion or wildcards. Each must match
`[A-Za-z_][A-Za-z0-9_]*` and be at most 128 ASCII bytes; the list has at most 64
entries, with duplicates accepted. `TYPESAFE_API_KEY` and all `QAREN_INPUT_`
prefixes are reserved case-insensitively. Missing variables stay missing and
empty values stay empty. Invalid lists refuse as `SCENARIO_INVALID` without
echoing entries. A pnpm app's list may also not name `HOME`, `LOGNAME`, `PATH`, `SHELL`,
`TMPDIR` or `USER`, which every program needs, nor a variable that QaReN sets itself on
what it starts, such as `NODE_OPTIONS` or `CI`: QaReN could not keep those from Metro and
the builds. Such a list refuses as `SCENARIO_INVALID`, naming the entry, before any
program of the app starts, and `qaren doctor` reports it without running the app's
package manager.

Treat this list as authorization to disclose those inherited variables to the
children listed in the [child environment contract](#plan-checks-and-screen-evidence)
and their descendants, including installer
lifecycle scripts and Expo config plugins. Use trusted, reviewed configuration;
`--config` can select an operator-controlled file outside the candidate. QaReN
uses that selected list rather than reloading candidate configuration. The
package manager keeps its own configuration: QaReN does not rewrite it or
validate credentials. Output withholding does not contain what
those processes can write themselves or send over the network.

### Check a plan without a device

```sh
qaren check --dry-run --plan-file <plan.md> [--platform android] --json
qaren check --installed-app --dry-run --plan-file <plan.md> [--device <iPhone UDID> --team <TEAMID>]
```

`--dry-run` checks the flags, `.qaren/config.yaml`, the runtime inputs, the
signing team's format and the plan as the run does, including the rules for a
physical iPhone when `--device` names one, then stops before any device is read.
The host platform, the native build cache folder and the `--app` file are checked
only by the run. The device does not need to be connected or booted. The dry run starts
no device, install, build, Metro or npm command, takes no lease, sends nothing to
the model, creates no run folder and lists a leftover device helper without
stopping it. A configured `loginBlock` is read as in the run, so its inputs must
be set.

QaReN takes Node from `QAREN_NODE` or else `node` on `PATH`, in a dry run as in every
other command; it must be version 24 or newer. An empty `QAREN_NODE` counts as not set.
`nodePath` in the config is no longer used.

A plan that passes gives result `planned` and exit 0. It is not a test result. A
refusal of a flag, the config, an input or a plan line is the one the run itself
gives, with the same code and plan line numbers, and exit 4. A missing,
unreadable or invalid config file gives result `failed` and exit 1, as in a real
run ([configuration faults](#check-a-plan)).

`outcomes.not_checked` in the receipt, and a `not checked:` line on stderr, name
what only the run can check:

| Check | Not checked |
| --- | --- |
| iOS development build | The simulator, the Git worktree, the Xcode tools, the dependencies, the native build, Metro |
| Android development build | The Android device, the Git worktree, the Android tools, the dependencies, the native build, Metro |
| Installed app | The device, the installed app, its version, the Git worktree (with its `package.json` and lockfile), the Xcode or Android tools and, on a physical iPhone, signing |

A development build list also names the APK file when `--app` is given, and the
saved sign-in when a `loginBlock` is configured.

**Lines that need the model.** A development build plan may hold lines that only
the model can read: a line the grammar does not know, an unquoted target, or a
`✓` line that is not one quoted text (a numbered `✓` line is one). With a usable
`TYPESAFE_API_KEY` set, the result is `planned`, exit 0, and
`outcomes.needs_model`, also printed as `needs the model:` on stderr, names
those lines by number. The key is not used, so the run can still refuse one of
them. Without a usable key the result is `JEV_UNREACHABLE`, exit 4, as in the
run, and its detail names the lines. An installed app plan never uses the model,
so such a line is refused with `PLAN_UNPARSEABLE`.

The dry run and the run can differ for a development build:

| Case | Run | Dry run |
| --- | --- | --- |
| A line for the model, no usable key, and another line that is wrong | `JEV_UNREACHABLE` | Refuses the wrong line |
| A line for the model that the model would refuse or misread | Can refuse | `planned`, with the line in `needs_model` |
| An iOS plan on Linux | `PLATFORM_UNSUPPORTED` | `planned` |
| An unusable native build cache folder (iOS) | Refuses before it reads the device | `planned` |
| An unsuitable `--app` file (Android) | `APP_FILE_UNSUITABLE` | `planned` |

With `--hold`, `--continue-from`, `--mock-scenario`, or a simulator or emulator
target and `--boot-device`, `--restart-device` or `--shutdown-device-on-exit`,
`check --dry-run` is a usage error (exit 2). `--no-hold` is accepted.

### Package managers

QaReN installs and starts an app with the package manager that app uses: pnpm or
npm. It picks one in this order and records npm in the run record and receipt:

1. `packageManager` in `.qaren/config.yaml`: `pnpm` or `npm`.
2. A `pnpm-lock.yaml` in the app folder: pnpm, so a pnpm app keeps every command,
   record and fingerprint it had before.
3. The `packageManager` field of the app's `package.json`.
4. The only lockfile in the app folder: `package-lock.json`.

An app with none of these stays pnpm, unless a `package-lock.json` in a folder
above it, up to its Git checkout root, makes it part of a monorepo, which refuses
as below.

These refuse with `PACKAGE_MANAGER_UNSUPPORTED` (exit code 4) before anything
installs, naming the file and the fix: `package-lock.json` beside `yarn.lock` with no
declaration, a `yarn.lock` as the only lockfile or Yarn named in `package.json`
(QaReN does not install with Yarn yet), an `npm-shrinkwrap.json`, a lockfile only in a parent
folder (a monorepo; an npm app needs its own lockfile beside `package.json`),
another tool in `package.json`, npm's `dry-run` or `package-lock-only` turned on
(`npm ci` would exit without installing; see below for when npm cannot answer),
an npm app whose `package.json` lists `workspaces` or that a parent folder's
`package.json` lists among its workspaces (npm would install from and write the
workspace root), and `qaren prewarm` or `deps.policy: require-prewarm` for an npm
app. A declared manager without its lockfile fails as `CANDIDATE_PATH_INVALID`, and
so does an npm app whose `package-lock.json` is a link instead of a file.

An npm app installs with `npm ci`, which never writes the lockfile. A failed
`npm ci` gives `DEPS_INSTALL_FAILED`. When npm's own error code is `EUSAGE`, as for a
dependency in `package.json` that the lockfile lacks, the next step says that the
lockfile must match `package.json`; after any other failure, such as an unreachable
registry, a wrong checksum or a failing `postinstall` script, it points at npm's own
error in the run's `npm-install.log` and gives the lockfile as one possible cause.

QaReN skips the install only when every installed package has the lockfile's name and
version, every linked package points at the target the lockfile records, no
other package is on disk, every package the app or another package requires has a
lockfile entry where npm looks for it, every entry records where it came from (and,
for a registry download, its integrity), and QaReN's own last `npm ci` recorded the
same `package.json`, `package-lock.json` and `patches` folder contents. A tree that
npm installed outside QaReN therefore installs once more. None of this compares every
file inside a package, and a commit, such as a pull request's, can bring changed files
with matching records. So an app that has any part of `node_modules` in Git installs on
every run, and one that differs after `npm ci` from what is committed refuses as
[candidate drift](#candidate-provenance). An app with a script that
`npm ci` runs, such as `postinstall`, `prepare` or `dependencies`, installs on every
run unless that script runs only `patch-package` or `husky`, or npm's `ignore-scripts` is on:
QaReN cannot tell which files such a script reads. Inside a package QaReN checks only
its `package.json` and the Expo CLI it starts, `node_modules/expo/bin/cli`, so delete
`node_modules` after deleting other files there by hand. Anything it cannot prove
counts as stale; the receipt's `npm_install` and `npm_install_outcome` then say that
`npm ci` replaces `node_modules` and how it ended.

One run installs an app folder at a time, whatever path reaches it and whichever
package manager installs it: a second run refuses `BUILD_CONTENDED` while the first
is alive. The checkout's install lock is recorded as the run's build lock while the
install runs, and is released once the installer's process group is proven gone.
`qaren cleanup` releases it under the same rule and refuses while the installing
`qaren` process is alive or not proven gone. QaReN 2.6.0's `qaren cleanup` can also
release it but has no such guard, so run it only after the installing `qaren`
process has exited. The lock is taken over only from a run proven gone whose
installer group is proven gone; otherwise the run refuses `OWNERSHIP_UNPROVEN`. A
pnpm run and `qaren prewarm` hold the same lock only while pnpm installs, so the
run's commands and final records stay as they were: pnpm's process group is
recorded before pnpm starts, and the lock stays held, with the run refusing
`OWNERSHIP_UNPROVEN`, until that group is proven gone. A prewarm keeps no run
record, so a lock a stopped prewarm left is released by the next claim once that
prewarm's process is proven gone, including one stopped before its first pnpm group
started. A run stopped between starting its npm installer and recording that
installer's group never lets the installer start, so `qaren cleanup` settles it and
the next run installs once. A run or prewarm whose own process identity `ps` cannot
read refuses `OWNERSHIP_UNPROVEN` before installing and leaves the lock alone; a check
or `qaren pr` refuses even before it claims the device.

npm's `ignore-scripts`, `os`, `cpu` and `libc` settings (with Node's own platform
where one of the last three is unset) are part of what QaReN's last `npm ci`
recorded, so a tree installed with scripts skipped, or for another platform,
installs again. An optional package npm leaves out for the platform, and one that
only such packages need, may be absent; any other package that is missing leads to
an install. When `npm config get` cannot read them, or `dry-run` or
`package-lock-only` is not plainly true or false, the run refuses
`DEPS_INSTALL_FAILED` and starts no install.
QaReN also asks npm for `dry-run` and `package-lock-only` earlier, while it
validates the app in `qaren prepare` (its dry run included), `qaren check`, `qaren pr`
and `qaren doctor`, and in `qaren prewarm` before it refuses an npm app as
pnpm-only; `qaren check --dry-run` stops before that read.
Either one on refuses there, before anything is recorded, and leaves
`node_modules` as it was. When npm cannot answer that early read, QaReN does not
refuse on it, and doctor reports npm by its version alone. The install's own read
above then decides: it refuses with `DEPS_INSTALL_FAILED` before `npm ci` starts
only when it cannot read the settings either or finds a mode on, as it does for a
mode turned on after the early read. A `package.json` or lockfile that is not a
regular file, such as a pipe, refuses instead of being read. A non-regular file
among what npm installed (`node_modules/.package-lock.json` or an installed
`package.json`) or in QaReN's own install record proves nothing, so `npm ci` runs
again.

QaReN never downloads a package manager: npm is the one on `PATH`, and Corepack runs
with its network turned off. For an npm app, Metro and the iOS build run the app's own
Expo CLI with `node node_modules/expo/bin/cli`, with the app's `node_modules/.bin` last
on `PATH`. A command that the computer already has, such as `node` or `git`, therefore
never comes from an installed package: a Node version the app pins through a package is
not used, so put that version on the `PATH` that runs `qaren`. The dependency cache
stays pnpm-only, and the receipt's `deps_cache_manager` names the manager it was skipped
for. A native build is reused only for the same selected lockfile bytes and manager,
even when Git ignores the lockfile.

For a pnpm app, the prebuild, the iOS and Android builds, Metro and the fingerprint run the
app's own tools through `pnpm exec`, with the computer's programs first: every
`node_modules/.bin` folder comes last on `PATH`. A `node` or `git` that an installed
package brings therefore never runs in place of the computer's, in those commands and in
the plain `node` or `git` they start, while a tool that only the app has is still found. A
Node that the app pins through pnpm still runs its tools: `use-node-version` or
`pnpm.executionEnv.nodeVersion` on pnpm 9 and 10, and Node as `devEngines.runtime` or
`engines.runtime` with `onFail: download` on a pnpm that knows it (10.14 and later). The npm
package called `node` is no such pin. Direct Gradle builds and an explicit `ios.build`
workspace never get the pinned Node. A dry run and every log show the plain
`pnpm exec expo …` command.

For such an app this order, and which variables a command receives, hold from the first
command QaReN runs, also when one of the app's own package scripts starts `qaren`.
`qaren check`, `qaren pr` and `qaren doctor` take the app that the config belongs to,
`qaren prepare` and `qaren prewarm` the scenario's app, and `cleanup`, `status`, `complete`,
`publish`, `actions` and `watch` the app in the folder they start in.

The order ends where a build starts pnpm itself. `pnpm exec`, `pnpm run` or `pnpm <tool>` in a
Gradle or Xcode script keeps pnpm's own order, in which the packages' commands come first,
and so does a script that runs `npx`, puts `node_modules/.bin` first itself or names a file
in it.

When QaReN cannot tell which program would run, it stops before the app's tool starts. Each
stop is exit code 4 and names its cause and the next step:

| Code | `failure.subreason` | Meaning |
|---|---|---|
| `PNPM_LAUNCH_UNSUPPORTED` | `search_path_lost` | pnpm, or a wrapper around it, cleared the search path that QaReN gave it |
| `PNPM_LAUNCH_UNSUPPORTED` | `start_file_missing` | pnpm made no start file for Expo in the `node_modules` folder of the app or its workspace root: neither lists `expo`, or `modulesDir` names another folder |
| `PNPM_LAUNCH_UNSUPPORTED` | `start_file_unknown` | the start file is of a kind QaReN does not know, and a package's own `node` lies beside it |
| `PNPM_NODE_PIN_UNUSABLE` | `node_pin_mixed` | the pinned Node's folder holds more than `node`, `npm`, `npx` and `corepack` |
| `PNPM_NODE_PIN_UNUSABLE` | `node_pin_not_installed` | the app asks for a Node that the install did not bring, or that differs from the lockfile |

The computer's Node never takes the place of a pinned one after the install. A dry run
installs nothing, so it uses the computer's Node when the pinned one is not there yet, and
`outcomes.node_pin` says why. When `pnpm install --frozen-lockfile` fails because the
lockfile lacks the pin, the run keeps `DEPS_INSTALL_FAILED` and `failure.detail` names the
missing pin.

Registry credentials for npm: the `npm-install`, `npm-config` and `expo-prebuild-app`
children receive only the names listed in `registryAuthEnv`, with none added
automatically. Two `npm-config` reads need no registry token and receive none: the one
of `dry-run` and `package-lock-only` made while QaReN validates the app, which
`qaren doctor`, `qaren prewarm` and `qaren prepare --dry-run` also make, and the one of
`node-options`, because Metro starts with npm's answer. A `${NAME}` of a listed variable
in the app's `node-options` therefore reaches Metro unfilled. Once QaReN has selected
npm, every other child runs without the listed variables, whatever their names look
like: Metro, the native builds, the app's config and the screen child. A build that
needs one of them fails; give it a separate variable that you do not list. Only `HOME`,
`LOGNAME`, `PATH`, `SHELL`, `TMPDIR` and `USER` still reach every child when listed, and
QaReN's own `gh` commands keep `GH_TOKEN` and `GITHUB_TOKEN`. The output of the three
registry children is withheld while a listed variable is present in their environment,
so after a failed `npm ci` QaReN cannot tell a registry fault from any other: check the
listed names and the app's registry setup, or run `npm ci` in the app folder to see
npm's own error. When the app's `.npmrc` reads registry auth from `${NAME}` and
`registryAuthEnv` does not list `NAME`, the run refuses with `REGISTRY_AUTH_NOT_LISTED`
(exit code 4) before the install, naming the variable and never a value. When it is
listed but the environment does not set it, the run refuses `PREREQ_MISSING` the same
way; set to the empty string, it counts as set. `qaren doctor` gives each of these
refusals in its npm row, before it runs npm.

npm also takes a login from its own setting variables. No child of an npm app, npm
included, inherits `npm_config__auth`, `npm_config_key` or any setting for one registry
(`npm_config_//<host>/:…`, such as `:_auth`, `:keyfile` or `:certfile`), in any letter
case. The first two names can be listed like any other variable; a name with `/` or `:`
cannot. A private install that used one of those fails until you move the login: put the
value in a variable such as `REGISTRY_AUTH`, list that name in `registryAuthEnv`, and
read it in the app's `.npmrc`, as in `//registry.example.com/:_auth=${REGISTRY_AUTH}`.

Registry credentials for pnpm: the `pnpm-install`, `expo-prebuild`, `deps-cache-pnpm` and
`deps-cache-config` children receive the names listed in `registryAuthEnv` and the six
automatic ones of the [child environment contract](#plan-checks-and-screen-evidence). The
`pnpm-fetch` of `qaren prewarm` receives a listed variable unless its name is one that the
contract removes, such as `NPM_TOKEN`. Every other child runs without the listed variables,
whatever their names look like: Metro, the native builds, `expo run:ios` and
`expo run:android` also when they create the native folder, the app's config, the
fingerprint and `qaren doctor`'s tools. A build or an app config that needs one gets
nothing; give it a separate variable that you do not list. pnpm would ignore
a whole `.npmrc` or exit when a variable that it reads there is missing. So a listed
variable that is set, and that the `.npmrc` or the `pnpm-workspace.yaml` of the app or its
workspace root reads as `${NAME}`, is empty in those children, or holds the word
`withheld-by-qaren` when `pnpm-workspace.yaml` reads it.

pnpm takes a login from its own setting variables too, with the prefix `npm_config_` or
`pnpm_config_` in any letter case. A name that ends in `:_auth`, `:_authToken` or
`:_password` reaches no child of a pnpm app, pnpm included. `_auth`, `key` and any other
setting for one registry (`//<host>/:…`, which pnpm 9 and 10 hand to a package script as
`npm_config___<host>__…`) reach `pnpm install` and `pnpm fetch` alone, and
never a pull request from outside the repository. The install scripts that pnpm runs can
read them, so the output of an install that receives a login or a client's key is withheld
as with a list. pnpm 11.6.0 and later, 12 included, sign in with a variable that ends in
`:_auth`, so an install, or a prewarm's fetch, that relied on one fails now, and its next
step says how to give the login instead: put it in a variable such
as `REGISTRY_AUTH`, list that name in `registryAuthEnv`, and read it in your own
`~/.npmrc`, as in `//registry.example.com/:_auth=${REGISTRY_AUTH}`. That works on pnpm 9 to
12; newer pnpm ignores a login that the project's own `.npmrc` reads from a variable.

`qaren pr` selects the manager from the pull request's head only after its worktree
proves to be exactly that head, and always with the caller's `.qaren/config.yaml`:
the head's own `packageManager` and `registryAuthEnv` are never read.

A pull request receives registry variables only when it comes from a branch of the
repository that `origin` names. Any other receives none, because its own settings choose the
server a token is sent to, and its package scripts can read one: a fork, a pull request of
another repository, and one you name by an address whose server is not `origin`'s, since
that server answers whose pull request it is. For an npm app, none means none but the six
that reach every child. For a pnpm app, it means neither the listed names nor the automatic
ones nor pnpm's own login settings, with or without a list, in the install, the prebuild and
the dependency cache.

When such a pull request needs one, the run refuses with `REGISTRY_AUTH_WITHHELD` (exit
code 4) before the install: for an npm app, when its `.npmrc` reads registry auth from any
`${NAME}`; for a pnpm app, when its own or its workspace root's `.npmrc`, or on pnpm 10 and
later its `pnpm-workspace.yaml`, reads a withheld variable that is set here, also when every
package is public. When only your own `~/.npmrc` or a package script needs a variable, the
install can fail instead; its next step then says that QaReN gave the package manager none,
and `outcomes.registry_auth` in the receipt says why.

To test a fork's change, review it, push its commit to a branch of the repository, open
a pull request from that branch and run `qaren pr` on the new pull request. When the
pull request is your own repository's, correct what QaReN compares. It reads `origin` as
an address such as `https://github.com/owner/app.git` or `git@github.com:owner/app.git`,
so after a rename set `origin` to the new address. When `origin` uses an SSH host alias,
name the pull request by its number, not by its address. None of this is a sandbox: the
code of every pull request you test runs as you and can read what you can, so review it
first.

For every pull request, a `package.json`, `package-lock.json`, `npm-shrinkwrap.json`,
`yarn.lock` or `pnpm-lock.yaml` present in the worktree but not committed at the head,
even one Git ignores, or whose bytes differ from the file the head commits, refuses with
`CANDIDATE_UNAVAILABLE` (exit code 4) before QaReN reads it, and the worktree is
removed. Installed-app mode installs nothing, so it reads no registry or install
settings and does not run npm.

The automated tests cover `qaren pr` for npm with scripted Git and device adapters
and a fresh clone, not with a live pull request on a hosting service.

`--platform android` borrows one booted emulator, or one physical USB phone, on
the host's adb server: `ADB_SERVER_SOCKET` (loopback only), else
`ANDROID_ADB_SERVER_PORT`, else 5037. `qaren` reads `adb version` under
`ANDROID_HOME`, then asks that server for its version over the adb protocol.
Only when the port refuses the connection (nothing listens) do `check` and `pr`
run `adb start-server` once through that endpoint and probe again: a server
that now answers is used, left running, and named in the receipt's `adb_server`
outcome; one that still does not answer refuses `DEVICE_UNAVAILABLE` with
`subreason` `adb-server-not-started`, giving what the command reported. A probe
that times out or gets a malformed reply starts nothing and refuses. `qaren`
does not restart a server it finds and never stops one; doctor, status and
cleanup never start one. A client whose version differs from the server's
refuses `DEVICE_UNAVAILABLE`, because it would restart the server. This
admission check does not continuously monitor the server; another
tool restarting it mid-run is outside `qaren`'s control. If it exits during the
build or walk, a subsequent adb call can start a new server. Status and cleanup
recheck compatibility as described below.

An emulator in adb's `device` state is eligible. While one is, automatic
selection counts only eligible emulators whose `sys.boot_completed` is `1`, and
exactly one must qualify; a phone is never picked then, and the refusal counts
the physical devices also attached. With no eligible emulator, the one attached
phone in `device` state that has finished booting is chosen; several refuse
`several-devices` and list their serials. `--device` names an emulator
(`emulator-NNNN`) or a phone by serial; an explicitly selected device still
booting refuses without waiting or switching devices. A phone that cannot be
used refuses `DEVICE_UNAVAILABLE` (exit 4) with the `subreason` and fix the
[Android device rows](#android-device-rows) give: `usb-no-permissions`,
`usb-unauthorized`, `device-offline`, `device-not-attached` for a named phone
that is not listed, and `device-held-by-other-server` when the run uses another
port and the server on 5037 lists the phone as `device`. That is then the
phone's one cause, whatever the run's server lists it as; with no `--device` and
nothing else to report, it replaces "no booted emulator". An offline or unlisted
phone is re-read up to five times, 2 s apart, before its refusal, and only then
is 5037 asked. When the run has just started the server and names no
`--device`, a list with no device in `device` state is re-read the same way
before "no booted emulator". A device whose serial adb cannot read is described, never
selected or addressed. A wireless adb connection is never used: `--device` with
its name refuses `wireless-not-supported` before any adb command, and a listed
one is only counted in the refusal's text.

Before any build, selection reads `dumpsys power` and `dumpsys window policy`
and refuses `device-locked` when a secure lock screen is showing. Just before
the install, and again before a retried install, it reads again: a sleeping device is woken once
(`input keyevent KEYCODE_WAKEUP`), a showing keyguard dismissed once
(`wm dismiss-keyguard`), and only the read back decides, because both commands
exit 0 while a PIN or pattern stays; a keyguard still showing, or a device still
asleep, refuses `device-locked`. An emulator gets the same two reads. A state
these reads cannot tell proceeds with a `device_lock` note. QaReN never enters
a credential and never sends a sleep, lock or settings command, and does not
keep the screen on: for unattended runs, turn on Stay awake in Developer options
and leave the phone unlocked, or use a test phone without a secure lock. The
one-time steps a person does are accepting "Allow USB debugging" on the phone
and, on Linux, an administrator's udev rule for the account whose server opens it.

Android sets `sys.boot_completed` before its lock-screen service has answered, and
until then `dumpsys window policy` prints a showing, secure lock on every device,
with or without one. Android 7 to 16 leave out the service's
`KeyguardStateMonitor` block meanwhile; Android 17 prints `showing`,
`inputRestricted` and `simSecure` all as `true`. A lock read that meets this state
sends nothing and repeats every 2 seconds, for up to 180 seconds. Android corrects
the values one at a time once the service answers, so a state that would refuse
`device-locked` does so only after it has read that way for 10 seconds.
The receipt's `lock_service` outcome says how long selection waited. A service
that has not answered at the limit refuses `lock-service-not-ready`, whose next
step is to try again. On Android 17 a SIM PIN prompt reads like a service that
has not answered and gets that refusal too.

A phone run also takes the `usb-<serial>` claim that `prepare`'s `android_usb:`
route and its handoff take, so the two never drive one phone: a held claim
refuses `DEVICE_CLAIM_CONTENDED`. Its record names the phone under
`android_device` (serial and sanitized model) instead of `android_emulator`.
This build reads every older record; an older build refuses a phone run's
record `RUN_RECORD_INVALID`, so clean up a phone run with a build that supports
phones. Prefer a dedicated test phone: the app under test is installed or
replaced and stays installed, `--fresh-install` deletes its data, and
notifications can appear in screenshots.
See [iOS simulator lifecycle](#ios-simulator-lifecycle) for power options and
[Fresh install](#fresh-install) for app reset.
`ANDROID_HOME` must name
the SDK whose `platform-tools/adb` reaches that server. The build is a Gradle
`:app:assembleDebug` limited to the device's ABI, preceded by
`expo prebuild --platform android --clean` when `android/` is absent.
With automatic build selection, a borrowed emulator and phone targeting the
same ABI can share a cached APK, including after `--fresh-install`. Reuse
requires state for the same worktree, platform and app, a matching complete
native fingerprint (including the ABI),
an APK whose SHA-256 matches the recorded hash, and a configured dev-client
scheme. If the ABI differs, QaReN compiles incrementally over an existing
QaReN-generated `android/` when the fingerprint is complete and all recorded
native input parts match. An older emulator cache without an ABI can use that
same incremental path on its first run after upgrading.
An absent `android/` must be git-ignored. If Git would track it, the build fails
with `BUILD_FAILED` before generating it, since generation would change the
candidate's native inputs. Add `android/` to `.gitignore`, or generate and commit
it before the run. The APK is installed with `adb -s <serial>`. The run keeps
the app and the device. An install refused with
`INSTALL_FAILED_UPDATE_INCOMPATIBLE` means the device holds the app from another
signer; the next step names `--fresh-install`, which deletes that app's data.

The app reaches Metro through the Metro port of the device, so right after the
lease, before dependencies and the native build, the run reads which ports the
device already listens on (`/proc/net/tcp` and `/proc/net/tcp6`). The Metro port
counts as used when something listens on it on any address, because Android 11
and later open an adb mapping on every address. The run then refuses
`DEVICE_BUSY` with subreason `metro-port`, stops nothing on the device, and names
the cause and the next step:

| What uses the port on the device | `failure.detail` | `failure.next_action` |
|---|---|---|
| A process of the device or an app, for example Android's own Bluetooth on port 8872 of an API 36 emulator image | its uid, and the packages of that uid when the device lists them: up to three by name, or one name and the number of others | set `metroPort` to a port that is free on the device and on this computer; QaReN looks at the next five ports and names the first free one, or none when all five are taken or the tables were read only in part |
| A mapping that something else made with `adb reverse` | that the port is already reversed | remove that mapping, or choose another Metro port |

When the tables cannot be read, the run goes on and records
`outcomes.device_metro_port`. The Metro reverse itself is created after the
install with `adb reverse --no-rebind`; a port taken since the first look ends
the run there with the same refusal, in phase `build`, and leaves the port and
any mapping alone. Teardown, and `qaren cleanup <run-id>` after a crash
or `SIGKILL`, release what the run put on the device, and only while the run
still holds the device lease; otherwise those legs are refused and no adb
command runs. On a phone, device commands also require the run's matching USB
claim. Proven phone cleanup is persisted before releasing its claims,
independently of the overall run phase: failed readiness or remaining host
cleanup does not discard that proof. A later `qaren cleanup <run-id>` skips
device commands and retries remaining host cleanup, reporting `cleaned` only
when every obligation is resolved. Borrowed runs already saved `Cleaned` with
no recorded lease also skip device release; without either proof, ownership
is still required. Before the release sequence, the borrowed server must answer with
the version of the recorded `adb`; a missing or incompatible server leaves the
release unresolved. The adb server forgets a mapping before the device closes it,
and ends itself when an app opens the port in between, as a development build
redialing the stopped Metro does. The `adb_reverse` leg therefore first adds a
guard, a second mapping named `localabstract:qaren-reverse-guard-<port>` to the
same host port, and removes it only after the device answered the Metro mapping's
removal. When the guard cannot be added, the Metro mapping is left in place; when
the removal is not answered, the guard stays. Both leave the leg unresolved for
`qaren cleanup <run-id>`, which starts the leg over. A successful removal is
verified with `reverse --list`, which must show neither mapping; adb's explicit
listener-not-found response for the Metro mapping counts as `absent`.
The `android_runner` leg requires proven core and runner-driver shutdown, then
removes the runner's forwards on the selected device, force-stops both runner
packages, and verifies absence through `forward --list` and the runner package's
entry in `dumpsys activity processes`; output that is not a recognised processes
dump leaves the leg unresolved. The runner port and packages are defined in
[`src/adapters/android.rs`](src/adapters/android.rs) and checked against the core by
the [runner sync test](../qaren-core/test/unit/qaren-cli-android-runner-sync.test.ts).

Both automatic teardown and explicit cleanup retry timed-out reverse changes and
listing, forward listing and runner-process reads up to three attempts,
using the original, twice and three times the original command budget. From
API 26 the runner-process read passes that budget to `dumpsys -t`, so the service
is not cut at its own 10 seconds; output carrying dumpsys's
`DUMP TIMEOUT ... EXPIRED` banner counts as a timeout, never as a dump. Before
each retry, the selected device must answer `adb shell true` within 40 seconds;
a failed or timed-out probe stops retries for that command. Non-timeout command
failures are not retried. Probes and retries share a 240-second extra allowance
across the release sequence; a retry starts only if that allowance covers both
the probe and retry budgets. Initial attempts do not consume this allowance.
Unresolved timeout diagnostics report attempt budgets and durations, liveness
answers, whether the device was slow, unresponsive or the allowance could not
cover another retry, and how much of the allowance the cleanup used; a retry that
answers but cannot be read keeps the attempts before it. Forward removal and
runner force-stop run once with their original budgets, so the allowance stays
with the reads that follow them; successful absence verification is still
required to release the lease.

A walk that never started a runner reads as `absent`; a run that never reached
the walk needs no runner release. On a phone, once that leg proves the runner
stopped, the `android_runner_packages` leg decides what happens to the two runner
packages (they are QaReN's own and hold no user data; emulators keep them). After
a passing, uncancelled walk whose cleanup legs are all clean so far, it reads both
exact packages with `pm list packages`; when both are installed it records them
as kept in the run record before any claim or lease is released and reports
`kept`, so the next run can reuse the pair. A failed, refused or cancelled run, a
held or retained lease, an unclean leg, a missing package or a disposition that
cannot be saved instead uninstalls both packages and proves them absent;
cancellation is read again after that package read, just before the disposition
is saved, and a signal after the save leaves the kept pair in place. Then
`usb_device_claim` releases the claim. An unproven leg keeps the claim and the
lease, so a later `qaren cleanup <run-id>` can finish; for a kept pair that retry
reports `kept` again and releases only what is left, without uninstalling.
`qaren cleanup --remove-runner --device <serial>` removes a kept pair on demand;
see [Android runner provisioning](#android-runner-provisioning). Cleanup preserves the adb server, installed
app and running device: `--remove-app` on a borrowed Android device refuses
`APP_REMOVAL_NOT_CONFIRMED` (uninstall the app yourself), and `qaren status`
probes the device only through the borrowed adb server, rechecking compatibility
before device probes and reporting them as inconclusive if that check fails.

### App-owned native alerts on Android

A quoted Android Wait uses the usual matching and recovery rules while an app's
native alert is open. If the Wait reaches a terminal miss and the latest
admitted read proves the app alert is in front, QaReN reports
`PLAN_STEP_FAILED` with subreason `app-alert-in-front`. Its `failure.seen` names
the alert instead of the last observed screen text, and its suggestion and
`next_action` say that QaReN can retry the Wait once the app closes its alert
and the target is visible. A [repeat](#plan-checks-and-screen-evidence) appends
the earlier run after that sentence.

A `Scroll ... until` line whose target is already on screen passes without a
drag. Otherwise it sends no drag while such an alert is in front, because a drag
there can press one of its buttons. It fails with the same subreason and
`failure.seen`, and suggests answering the alert in a step before it. The one
exception is a list inside the alert that can scroll: when that is the area the
drag would use, it is scrolled. The alert is looked at before each drag: when an
alert takes away a list the line had already dragged, the line refuses
`SCROLL_NAVIGATED` instead. A plain `Scroll down` or `Scroll up` stops the
same way when the area it would drag lies in the alert, cannot scroll and holds
a button. A custom dialog or a `Modal` is not recognised
as such an alert.

### App-owned native alerts on iOS

An app's own alert or action sheet on iOS is modal. While one is open, a quoted
Wait counts only the alert's own title, message and buttons as present: a
control or text behind it is not present, even where the alert's box leaves
its centre clear. If a quoted Wait reaches a terminal miss while the latest
usable read still shows an app alert in front, it fails as on Android: subreason
`app-alert-in-front`, a `failure.seen` that names the alert instead of the last
observed screen text, and the same suggestion. A forgotten tap on the second of
two stacked alerts therefore fails on the next Wait, naming the alert. A Scroll
until line does not count a target behind the alert as found either. An
`Expect field` line that still finds its control behind the alert at the
deadline reports `FIELD_PRESENCE_UNSURE` with the `covered` gap. Recovery never
taps a button of that alert, so a Wait never answers it; tap one of its buttons in the plan first.
The alert's own text counts as present over content of the app that the
capture lists after it, such as a bottom sheet.

A Tap on the only button of an app alert, such as the OK of a React Native
`Alert.alert` error, is sent only when the runner's live read proves that
button hittable, and passes only when exactly that alert closed. The runner
counts the open app alerts before the tap and again at the first drop after
it, so a drop of one passes even when the alert's button opens a system
permission prompt or a different alert; without those counts the line passes
only when no app alert is left on the app's screen. When an app shows the same
alert more than once, the alerts stack and only the front one can be answered:
the runner binds the Tap to the front alert's button, and the line passes with
the reason `the alert closed; N identical alert(s) remain in front`, or `N app
alert(s) remain open` when the alert now in front differs. Write one Tap per alert; a forgotten
second Tap fails on the next Wait, naming the alert. A Tap after which as many
alerts are open as before, or after which more than one closed, fails with
subreason `app-alert-not-closed` and is never sent again. A Tap on a button of
an alert with two or more buttons keeps the `UNVERIFIED_PRESS` rule.

Once the runner has found the front one of identical stacked alerts, it allows
one second to find the button there again. If it cannot, it sends no tap, and its
reply refuses `LIVE_HIT_UNPROVEN` with the reason, such as `deadline` when the time
ran out, or `unavailable` for a Tap on an alert's only button. Outside
[navigation-only mode](#navigation-only-mode), the Tap then fails with
`ACTION_OUTCOME_UNCERTAIN`, and its text [names that refusal](#refused-ios-tap).

`Dismiss the alert` and `Accept the alert` answer an app alert only when it
has one button and that button's label is `OK`, `Close`, `Dismiss`, `Got it`,
`Done` or `Continue`. They press it once under the same rules as the Tap, and
the passing row names the label. Any other app alert, an action sheet, or an
alert whose one button cannot be pressed refuses before anything is tapped,
with subreason `app-alert-unanswered` and the suggestion to tap the intended
button by its label. On iOS, with
neither a system dialog nor such an alert in front, a dialog step refuses
`NO_SYSTEM_DIALOG`, and a two-button app alert is answered only by a Tap.

Both subreasons carry `failure.app_alert` in the receipt: the alert's `kind`
(`alert` or `action-sheet`), its button count `actions`, the open alert count
`stack` when the runner read it, and `missing`, the words naming what was not
proven (`front`, `single-action`, `acknowledgement`, `outcome`). It holds no
label, title, message or frame, so it is kept in runs with secret inputs too.

### Double tap

`Double tap "<target>"` (also `Double-tap`, `Doubletap` and `Double tap on the`)
is a press: the target is resolved, checked for a live hit and proven the same way
as for `Tap`, and the line is one ledger row. The difference is the gesture. The
iOS runner sends two ordinary taps back to back in one command: QaReN reads no
screen and does not settle between them, and settles once after the pair.
XCTest's own double-tap gesture is not used, because a React Native control
receives it as one press. XCTest still takes about a third of a second on a
simulator to send the second tap, so by then the app has usually drawn the
first tap's result. The step therefore catches a control that acts on two
separate taps, for example `Double tap "Save"` followed by `✓ "Saved: 1"` on a
save button that should ignore a repeat. It does not reproduce two taps landing
within one frame, so a guard that fails only when both taps arrive before the
next render still passes. A control that recognizes a double tap only when the
taps fall closer together may treat the pair as two single taps.

A Double tap line needs two things to pass: the runner's read-back that it sent
two taps, and the [evidence of an effect](#occluded-taps-and-focus) that a Tap
needs, such as a changed screen. After two confirmed taps without that evidence,
the line fails as a Tap would, usually with
[`ACTION_OUTCOME_UNCERTAIN`](#uncertain-outcome-reasons). With the read-back,
the row reads `2 taps sent back to back` and the ledger row carries
`taps: 2`, and the receipt's `ledger.double_taps` lists the line. A changed
screen never stands in for that read-back, because one tap on a guarded control
looks the same as two. Without it the line refuses (exit 4) and is never sent
again, so a double tap is never repeated and never becomes a single tap. The one
exception is an iOS system prompt that opens before the first tap: neither tap was
sent, so QaReN [declines the prompt and runs the step again](#ios-late-prompt).

| Code | When | Taps sent |
|---|---|---|
| `DOUBLE_TAP_UNSUPPORTED` | an Android plan holds the line (refused at preflight, before any device work); the target is a keyboard key or has no coordinates; on iOS, the target is a button of the app's own alert or action sheet, whose first tap can close it and leave the second to land on what it uncovered; on iOS, the target is a button of a system prompt, which closes on the first tap | none |
| `RN_FAST_RUNNER_STALE` | the iOS runner does not report capability `DOUBLE_TAP_V1` | none |
| `DOUBLE_TAP_UNCONFIRMED` | the runner's reply did not confirm both taps, as when the first tap opens the app's own alert, which stops the second | none, one or both may have landed |

A passed block saves the line as `doubleTapOn` with the target's stored identity
and replays it as a double tap. A stored `tapOn` under a Double tap line, or a
`doubleTapOn` under any other line, is an invalid block and is walked again.

### Open an app link

`Open link "<scheme>://…"` asks the system to open a link in the app while the app is open,
on an iOS simulator or on Android. The first release with this line is 2.7.0; 2.6.0 reads it
as a Tap and finds nothing to tap. The line is matched exactly and asks no
[Jev](#check-a-plan) question. Use it when the link is what the case tests, never to skip a
journey.

QaReN sends the link once the app shows text. If the app shows a loading screen with text
first, put a Wait for the ready screen before the link line. On a screen with no text, such as
a map or a camera, QaReN waits 15 s and then sends the link only if an earlier line found
something in the app, for example `Wait for "<testID>"`. On Android, after
[`Wait for the app to restart`](#restart-the-app-on-android), only a line after the restart
counts: put such a Wait between the restart line and the link line. The restart line itself
cannot stand directly after a link line, because the link must open in the same process.

QaReN sends the link once and never again. On iOS it answers the system's `Open in "App"?`
question with Open. It knows that question only in English: on a simulator in another
language the line can pass while the question is still open, and the next line then meets it.
QaReN answers only the question that names the app under test, and its iOS runner compares the
whole title in the command that taps. The name is the one iOS shows for the installed app, as
`simctl appinfo` prints it, so a localized name works too. When iOS asks about an app with
another name, for example because two installed apps take the same link, QaReN leaves the
question alone and the line refuses with `LINK_NOT_DELIVERED`. iOS keeps that question on screen
even after the other app is removed, so press Cancel on it as well before the next run. Two apps
with the same name look alike to QaReN. Any other system question, also one with an Open button, is
left to the next line, which treats it like any other system prompt.

When the link's own question first shows after the line has passed, QaReN presses Cancel once,
and the line that meets it refuses with `LINK_NOT_DELIVERED` and names the link line, unless a
dialog step answers it. The same refusal, without a tap, follows a late question that names
another app. This holds until the plan answers such a question or the next link line passes.

The line passes once QaReN then sees the app in front in the same process; an app that leaves
a moment later is met by the next line. The system does not report whether the app used the
link, so check the screen it opens on the next line.

When that next line fails (exit 1), `next_action` names the link line as a possible cause, unless
it already names another one, such as an app alert in front, a control behind the keyboard or
a duplicate testID. When the run refuses there instead (exit 4), for example because the home
screen or another app came in front on Android, `next_action` gives the advice for that refusal
and does not name the link; only `BLOCK_START_MISSING` also names it, unless a
[system dialog covers the start](#saved-blocks). The link can still be the
cause, so check what the app does with it.

These lines refuse with `PLAN_UNPARSEABLE` before a device is leased: an `http` or `https`
link, a link outside quotes, a link that controls the Expo development build, more than 2,048
characters, white space, a control character, a character that does not show or a
quotation mark of any style in the link, anything before the link inside the quotes, such
as `<`, Markdown marks or other words around the step, and `Close the app and open link "…"`, which this version does not run. A title,
heading or other line that repeats the whole link refuses too, because QaReN prints those.
A link needs `://`: `Open link "myapp:/orders"` and `Open link "myapp:orders?id=42"` refuse
too, while a label such as `Open link "Note: open"` or `Open link "myapp:orders"`, with a
space, or with no slash or question mark, after the colon, stays a Tap. To tap a control whose
text holds a link, such as `Visit https://example.com`, quote its testID. A physical iPhone
and [navigation-only mode](#navigation-only-mode) refuse the line.

The other refusals (exit 4) are:

| Code | When | Link sent |
|---|---|---|
| `LINK_SCHEME_NOT_REGISTERED` | the installed app does not take this link; on Android that includes an app that takes it only from other apps and not from a browser, or only with certain values after `?` or `#`, because QaReN asks about the link without them | no |
| `LINK_SCHEME_UNREADABLE` | QaReN could not read which links the installed app handles | no |
| `LINK_WARM_UNSUPPORTED` | an iOS development build on Expo SDK 55 or older, or one whose Expo launcher version cannot be found; a link may not reach the open app there | no |
| `LINK_NOT_DELIVERED` | the app showed no text for 15 s and no earlier line, or none since a planned restart, found something in it | no |
| `LINK_NOT_DELIVERED` | the command that opens the link failed, or the app was not in front afterwards | once, at most |
| `LINK_NOT_DELIVERED` | iOS asked to open the link in an app with another name than the app under test | once |
| `LINK_NOT_DELIVERED` | on the later line that meets it: iOS asked about the link only after the link line had passed | once |

A link can carry a token, so never put a live one in a plan. QaReN writes the link itself only
as `myapp://…`. When the app shows a value of the link on screen, or another line of the plan
repeats it, results, reports, run files and [requests to a person](#ask-a-person-to-act) show `•••` and Jev questions a placeholder, as for the text of a literal Fill. That
covers every value after an `=` sign and each path part that holds more than letters and
hyphens, such as `4821`, raw and percent-decoded. It has these limits:

- A common value is hidden everywhere: with `?from=email`, the word `email` reads `•••`.
- Values of one or two characters stay readable, and so does a path part made only of letters
  and hyphens, such as `orders` or a person's name.
- A value the app changes, such as one it shows in capitals or cuts short, stays readable.
- Video and screenshots are not masked. Under the default `video: non-strict` they can show
  the values; under [`strict`](#video-publication) and with `--installed-app` they are
  withheld once a hidden value is on screen.
- A check that [continues](#continue-a-check-on-the-kept-app) from such a run withholds screen
  text and pictures as `continued-private`, as after a typed literal.
- A later block that holds one of the values in its title, a line, a check or a stored testID is
  not saved (`contains a protected value`), so it is walked each time.

The plan file and the app's own Metro output can still hold the whole link. A plan with an
Open link line is not saved, and neither is a block that contains one.

### Fail or delay an app request

A plan step can shape the app's own network requests, so a retry message or a
save that lands late can be checked like any other screen. The step names the
request by a quoted, case-sensitive part of its URL and applies to requests
the app starts after the step:

```markdown
1. Fail the next POST request to "/policies" with status 503
2. Tap "Save"
3. ✓ "Something went wrong. Try again"
4. Delay the next PUT request to "/save" by 4 seconds
5. Fail every request matching "/cards" with a network error
6. Fail the next PATCH request to "/address" with status 500 after 10 seconds
```

The form is `Fail` or `Delay`, then `the next` (one request), `the next N`
(N from 1 to 20) or `every`, an optional method (`GET`, `POST`, `PUT`,
`PATCH`, `DELETE`, `HEAD` or `OPTIONS`), `request` or `requests`, then `to`,
`for` or `matching` and the quoted URL text (1 to 200 characters). `Fail`
ends `with status N` (400 to 599) or `with a network error`, and either can add
`after N ms` or `after N seconds` (up to 60 seconds); `Delay` ends
`by N ms` or `by N seconds` (up to 60 seconds). The line is matched exactly;
no [Jev](#check-a-plan) reading becomes this step, and a line outside these
bounds refuses the plan with `PLAN_UNPARSEABLE` and the bound it broke.

QaReN shapes the request inside the app's JavaScript, through the same
debugger connection the walk uses, so only the app under test is affected.
A failed request never leaves the app: `fetch` resolves with the status and a
`{}` JSON body, or rejects the way an offline request does, and
`XMLHttpRequest` completes through its own callbacks with that status or an
error event. A delayed request that still has time is sent unchanged once the
delay ends, or at once when the walk ends first. The delay counts against an
`XMLHttpRequest`'s own `timeout`, as a slow network would: once that timeout
has run out, the request times out through its own timeout event and is never
sent, even when the walk ends later; otherwise it goes out with only the time
left. A `fetch` built over `XMLHttpRequest` is
shaped once. Rules only shape while the run renews them (every 2 seconds,
holding for 8), so a run that ends without reaching the app stops shaping on
its own within 8 seconds. When a renewal, a later fault step or the walk's last
read finds those 8 seconds ran out while a rule could still shape a request, or
while a request a `Fail` line with `after` took was still held, the walk stops with `REQUEST_FAULT_LAPSED` (exit 4), and the same refusal
replaces a pass or fail verdict, or a fault step's `REQUEST_FAULT_UNAVAILABLE`,
since any request the app made in that gap went out without its fault, or the held
request never got its failure. The app
shapes nothing more after the lapse, so each total the app confirmed then stays
exact, even when a later read gets no answer; a total already unknown after an
earlier restart stays unknown. Because a save made in the gap may have reached
the server, check the app's data before running the plan again. If the app's JavaScript
restarts during the walk, QaReN sets unspent `every` rules again, except a `Fail` line
with `after`, which stops the walk as described below. A restart
while a `next` rule is unspent stops the walk with `REQUEST_FAULT_COUNT_UNKNOWN` (exit 4), since a
request may have used the rule just before the restart; QaReN does not guess
how many requests the rule still shapes. The same refusal replaces a pass or
fail verdict, or a fault step's `REQUEST_FAULT_UNAVAILABLE`, when the walk's last read of the counts finds the restart, leaves
out an unspent `next` rule, or gets no answer it can trust after two tries. Only requests made from the app's
JavaScript through `fetch` or `XMLHttpRequest` are shaped; native requests,
such as image loads, native SDK calls and WebSocket traffic, are not. When
several unspent rules match one request, the earliest armed rule takes it,
so an earlier `every` rule on the same URL text leaves a later rule nothing
to shape.

From the first `Fail`, `Delay` or `Answer` line to the end of the walk, QaReN keeps
React Native's LogBox bar off the screen, so it cannot cover the error view the app
draws for the failure. The plan needs no step for it, and the app no setting or
change. The app's own setting comes back when the walk ends, or within 8 seconds when
the run died. An app that had the bar off before the first such line is left alone.
QaReN does not see an app turn it off later in the walk: the bar is then on again at the
end, until the app turns it off again or its JavaScript restarts. After the app's
JavaScript restarts, the bar goes off again as soon as a line is set again. With only
used-up `next` lines there is none to set, so the bar can show until another such line
runs. Crashes still stop the run with `DEV_REDBOX`. So does an error that an error
boundary caught, because React Native covers the app with its full-screen error, so an
error view drawn by an error boundary cannot be checked this way. From React Native
0.82, an unhandled promise rejection appears only in the bar, so pictures of such a run
no longer show it; `unhandledRejections` in the receipt counts it. A rejection React
Native has not reported when the walk ends is not counted, because it waits up to 2
seconds. A check that continues on the kept app (`--continue-from`) meets the bar again,
with the messages stored meanwhile.

Expo's `fetch` and React Native's own `fetch` fail, delay and reuse a request
differently, so QaReN shapes a `fetch` request only when the app's global
`fetch` itself carries the mark of exactly one of the two, not one it inherits. When
the app put a function of its own there, such as a mock or a monitoring layer, QaReN cannot tell whether that
function forwards to Expo's `fetch`, to React Native's, or answers the call
itself. Each call goes on exactly as the app made it; QaReN reads only its URL
and method, and only where they are plain data fields. When a rule matches
that call, or may match it because its URL or method sits behind a getter or a
`URL` object, or matches an `XMLHttpRequest` the function sends before that call
returns (as React Native's own `fetch` does), the walk stops with
`REQUEST_FAULT_FETCH_UNKNOWN` (exit 4) at the next renewal, fault step or final
read, replacing a pass or fail verdict or a fault step's
`REQUEST_FAULT_UNAVAILABLE` as above. QaReN does not see a request the function
sends through Expo's `fetch` kept aside, which goes straight to native code, and
treats an `XMLHttpRequest` it sends after that call returned like any other. Nothing is shaped after that
call, through `fetch` or `XMLHttpRequest`, and the receipt leaves out the total
of each rule that call or a later request matched. Because the unshaped request may have saved something,
check the app's data, then turn that function off in the development build,
send the request with `XMLHttpRequest`, or remove the step.

A `Fail` line with `after` holds the request in the app, never sends it, and
fails it once that time has passed. Use it to leave a screen while a write is
pending and see what a failed answer does: `Delay` would send the write, and a
`Fail` without `after` fails it before the next step. The time starts when the app
makes the request, and each request has its own, so two held requests can end in
another order than they started. The rule counts a request when it takes it, not
when it fails, so a count does not show the order of what the app did; check that
on screen. A request the app aborts ends as aborted, and an `XMLHttpRequest`
whose own `timeout` runs out first times out; both still count.

Put the line before the step that sends the request, and end the plan with a
step that waits for what the app shows after the failure:

```markdown
1. Fail the next PATCH request to "/address" with status 500 after 10 seconds
2. Tap "Save"
3. Go back
4. Wait for "Could not save your address" to appear
```

A Wait for quoted text lasts at most 15 seconds from its own start, while a hold can
last 60. Keep the hold short enough to end inside that Wait; otherwise the Wait fails
and reads as a failure of the app while QaReN still holds the request.

The walk refuses `REQUEST_FAULT_UNAVAILABLE` rather than pass when such a request
is still held at its end, or when the last read of the rules gets no answer it can
trust. A step that already failed keeps its verdict. When the walk ends early, or the
8 seconds above run out, the app sees a held request end as an abort: not the planned
failure, and still not sent.

If the app's JavaScript restarts, or another run takes the app over, after QaReN last
saw the request held, the same refusal replaces a pass or fail verdict, since the app
may never have got the failure. The renewals look every 2 seconds, so a restart right
after the failure can refuse too. A failure of a `next` rule that QaReN saw delivered
before the restart still counts. An `every` rule with `after` stays set until the walk
ends, so any restart or takeover while it is set gives this refusal, even when QaReN saw
no request held or saw one fail: a request may have been held and lost between two
renewals. In a plan that reloads the app, use `next` and let each such line fail all its
requests before the reload, or put it after the reload.

The same refusal stops the walk
when an earlier QaReN run left request hooks in the app that cannot hold a request
this way (reload the app), or when the app's `XMLHttpRequest` cannot take the
answer; the app then gets a network error and the request is still not sent.

React Native's own `fetch` reads a call's URL, method and abort signal itself,
so QaReN reads them only where they are plain data fields, never through a
getter, and a call no rule shapes reaches it exactly as the app made it. When
one of them is behind a getter, or is not plain data in another way, QaReN
does not convert a `URL` object either. When a rule matches that call or may
match it, the call goes on unshaped in the same way and the walk stops with
`REQUEST_FAULT_FETCH_UNKNOWN` as above, since React Native's `fetch` could read
a different URL, method or signal than QaReN matched. Its `next_action` asks
you to give that request its URL, method and signal as plain values in the
development build. A call whose plain URL or method no rule can match goes on
and the walk continues. A request the app starts while React Native's `fetch`
reads a call, such as from a getter, is matched like any other.

The step runs on an iOS simulator against a development build with Metro. An
Android plan or an [installed release build](#test-an-installed-release-build) (`--installed-app`) refuses at preflight,
before Check selects, boots, builds or installs anything, with `CORE_REFUSED`
carrying `REQUEST_FAULT_PLATFORM_UNSUPPORTED` or `REQUEST_FAULT_UNAVAILABLE`.
A plan with such a step cannot run with `--mock-scenario`: Check refuses it the same way,
with `MOCK_REQUEST_FAULT_CONFLICT`, on [both platforms](#launch-in-a-named-mock-scenario).
An app QaReN cannot reach, or one that cannot be failed this way, refuses
`REQUEST_FAULT_UNAVAILABLE` at the step, before the next step runs. A block
holding the step is never saved; the plan itself is, unless it holds an
[`Answer` line](#answer-an-app-request-from-a-file).

The receipt's `ledger.request_faults`, the report's Request faults section
and a `request faults:` line on stderr name each rule by its plan line, never
its URL text, with what it did (`held to fail with 500 after 10000 ms` for a late
failure), how many requests it shaped and how shaping ended:
`cleared` in the app, `lapsed` when the end got no answer it could trust (any
rules still in the app stop within 8 seconds), or `reloaded` when the app's
JavaScript had restarted and held no rules. A rule whose count is unknown has
no total: the receipt says it shaped an unknown number of requests. That
includes an `every` rule set again after a restart or missing from the last
read; such a rule stops the walk only when its `Fail` line has `after` and the app
restarted. When a `next` rule's count is unknown,
the run's `core.log` says whether a read during the walk or the final read found
it, and the same for a lapse. Both refusals are the receipt's `failure.code`.
After a lapse, the `request faults:` line says the app stopped applying the
rules, and a confirmed total counts only the requests shaped before the gap.
No rule then adds the unmatched hint, whatever refusal the run ends with, since
a matching request may have gone out in the gap. Otherwise a rule that shaped
nothing adds the `REQUEST_FAULT_UNMATCHED` hint, which names the URL text, the
request's timing and an earlier matching rule as the possible causes.

`ledger.request_faults.logBox` says what became of the LogBox bar, in numbers and never
message text, and the `request faults:` line says the same in words. With `bar: hidden`,
`hiddenLogs` counts the development log messages behind the bar while it was off, and
`unhandledRejections` the part of them that are unhandled promise rejections, each up
to 9,999. `bar: unavailable` means QaReN could not turn the bar off, so it may cover part of
a screen; the rules worked all the same. The field is absent when the app keeps the bar
off itself, and when QaReN got no reading from the app.

### Answer an app request from a file

An `Answer` line gives the app a response you wrote, so a plan can show a list, an
empty state or a record the test account cannot hold. Every other request stays real:

```markdown
1. Answer the next GET request to "/policies" with fixture "held-three.json"
2. Tap "Policies"
3. ✓ "Household"
4. Answer every GET request to "/policies" with fixture "none.json" with status 404
5. Tap "Refresh"
6. ✓ "No policies yet"
```

The count, method and URL text follow the
[request step above](#fail-or-delay-an-app-request), as do the order of overlapping
rules, renewal, restarts, lapses, unknown `fetch` functions and the platform limits.
`with status N` is optional: 200 unless given, from 200 to 599 except 204, 205 and
304, which have no body. `HEAD` is refused for the same reason, and so is a matching
`HEAD` request a line without a method takes. The app gets the file's text with that
status and a JSON content type, through `fetch` or `XMLHttpRequest`, and the request never
leaves the app. An `XMLHttpRequest` that asks for anything but text or JSON is
not answered: the app gets a network error and the walk refuses
`REQUEST_FAULT_UNAVAILABLE`. React Native's LogBox bar stays off the screen here too, as
[described above](#fail-or-delay-an-app-request).

Put the files in the app's `.qaren/fixtures/`, next to its `.qaren/config.yaml`. A line names
a file only, never a folder: letters, digits, `_` and `-`, up to 96 characters with
`.json`. Each file holds one JSON value in UTF-8 of at most 64 KiB. A plan holds at most 16
`Answer` lines and 256 KiB of fixtures, counting each use. A link, a hard link or a linked
folder on the path is refused. QaReN reads the files once, before it selects a device, and
answers from that copy, so a later edit does not change the answers. Still, leave the files alone
during a run: when the app sits inside a larger repository, such an edit ends the run as
`CANDIDATE_DRIFTED`. `qaren pr` reads them from
the pull request's exact commit, never from your checkout. A file it cannot use refuses
`REQUEST_FIXTURE_INVALID` (exit 4) with the plan line, the file name and the reason.

Use invented data. No QaReN output carries a fixture's content, in dev mode or with `video: strict`:

- The receipt, report and stderr line name the file and plan line only, such as
  `line 1: 1 of 1 GET request matched fixture held-three.json (200)`.
- The whole run records no video and keeps no screenshots, with or without `--record`,
  because QaReN cannot tell which text on a screen came from the file. The receipt gives
  the reason `request-fixture-withheld`. For pictures, run a plan without `Answer` lines.
- Text read from the screen, and the output of the build, Metro and other tools, are withheld as
  in a run with a secret input. When a build fails, run a plan without `Answer` lines to read its output.
  A check that [continues from this run](#continue-a-check-on-the-kept-app) withholds them too.
- Nothing goes to [Jev](#check-a-plan), so every line needs a quoted target or a quoted check.
  Any other line refuses at preflight.
- No block or recipe is saved: a passing draft reports `recipe` as `not_saved` (`contains an Answer step`).

### Hide the keyboard on Android

The plan line `Hide the keyboard` is matched exactly; no other wording and no
[Jev](#check-a-plan) reading becomes this step. It runs on Android only. An iOS
plan that holds the line refuses at preflight, before Check selects, boots,
builds or installs anything on a device, with `CORE_REFUSED` carrying
`KEYBOARD_PLATFORM_UNSUPPORTED`. No earlier step of the plan runs, and the
receipt advises to tap a control QaReN can press with the keyboard open to close
it, or plain text, such as a heading, if that closes it in the app. A plan that
also holds `Keyboard Enter` or `Keyboard Done` keeps their refusal and advice.
If the line is reached on iOS any other way, it refuses with the same code
before anything is read or sent.

When the plan holds the line, `check` admits the feature once the session has
opened and before the first step runs, and again when the line starts.
Admission needs the QaReN Android runner apps that ship with this QaReN
version. An older or different runner pair refuses with
`KEYBOARD_RUNNER_PAIR_REQUIRED`, and QaReN never uses it for this line.

Each read on the line is a pair: the app's process, one complete screen read,
a separate read-only keyboard read of the app window the screen read found in
focus, then the app's process again. Both process readings must be the same
app process; a [short-lived child](#android-process-check) beside it does not
count. The keyboard read counts only when the window list and the
system input method agree; if another window, such as an app alert, has taken
focus, the pair proves nothing: it refuses before a send and leaves the
outcome uncertain after one. If the first pair proves the keyboard
is already hidden, a second pair must agree, and the step passes as `Keyboard
already hidden` with nothing sent. Otherwise QaReN sends at most one action: a
blur of the focused input in a development build, or the runner's native clear
of focus. The native route ships disabled, so on a device it refuses before
acting. The step passes only when a later pair proves the keyboard is gone.
The row then reads `Keyboard hidden`, or `Keyboard hidden; app screen changed`
when the app's own elements differ. No Back, Escape, tap or submit is ever
sent, and nothing is sent twice.

Before anything is sent, a problem refuses with a typed code and exit 4:
`KEYBOARD_HIDE_UNAVAILABLE`, `ACTION_CONTEXT_CHANGED` when the app is not
proven in front in the same process, the usual screen-read codes or, instead of
them, [the window in front](#android-failure-front), or the development-overlay
refusal. After an action may have been sent, a failure is
`PLAN_STEP_FAILED` with `ACTION_OUTCOME_UNCERTAIN` and one of the subreasons
`keyboard-visible`, `deadline-expired`, `context-unverified` or
`app-process-changed`. The last applies only when a timely check after the
possible send confirms that the original app process changed or stopped.
The failure also names `APP_PROCESS_CHANGED` and the ledger records an
`app-process-changed` event on that line. Losing the reader alone proves
neither a process change nor a hidden keyboard. In either case, inspect the
evidence without repeating Hide. Older receipts can still say
`context-unverified` alongside `APP_PROCESS_CHANGED`; QaReN does not rewrite
them. A cancelled run still ends as `RUN_CANCELLED`. A saved block stores the line with
the comment `# qaren: keyboard-hide` and replays it only on Android. A
[login block](#saved-blocks) never holds it.

### Restart the app on Android

An Android check fails when the app crashes or restarts partway (see the
[process check](#android-process-check)). When the plan restarts the app on
purpose, for example with a button that applies a new language, put the exact line
`Wait for the app to restart` directly after the step that does it:

```markdown
1. Tap "Restart now"
2. Wait for the app to restart
3. Wait for "Home"
```

The line works on Android only, with and without `--installed-app`. It takes no time
limit and no other wording. It may follow a Tap, `Accept the dialog`, `Dismiss the
dialog`, a Wait (a [person step](#ask-a-person-to-act) included) or a `✓` check, in the
same block or as the first line of the next one. Any other wording or place, and an iOS
plan that holds the line, refuse with `PLAN_UNPARSEABLE` before device work. So does a
check that [continues on the kept app](#continue-a-check-on-the-kept-app), because it must
stay on one app process: run such a plan as a check of its own. `--relaunch-if-unproven`
changes that in one case only: when the source run cannot be read, for example because its
files are gone or it was cancelled, there is no kept app to continue on, so QaReN launches
the app afresh and accepts the line. A check [in a named mock scenario](#launch-in-a-named-mock-scenario)
refuses the line the same way, because the scenario lives only in the app process that
confirmed it: run such a plan without `--mock-scenario`.

**What it proves.** The old process ended, exactly one new process runs the app, and the
app shows a screen of its own again. On a development build React must also be connected to
this run's Metro. The new process must appear within 30 seconds; its screen may take as
long as the app may take to attach, 120 seconds by default.

**What it does not do.** QaReN never opens the app at this line; it only reads the screen
until the app is back. It cannot tell a crash at that moment from a restart that was meant.
A recorded run of such a plan has no video to share, and the report of a recorded
`qaren check` says that the plan restarted the app. A Tap or dialog step directly before the
line passes once it was sent, and its row is marked as not verified, because only the
restart line judges it. A block that holds the line, or whose last step is such a Tap or
dialog step, is not saved. If the app restarts during a Wait or check that stands before
the line, that step fails: move the line directly after the step that restarts the app.

| The line ends because | Result |
|---|---|
| the old process is still there after 30 seconds, as after a reload of the JavaScript alone | the check fails: the process did not change; such a reload needs no restart line |
| the old process ended, and no single new one was proven in 30 seconds | the check fails and says so |
| the processes could not be read, now or when the walk was admitted | the check fails: the restart is not proven |
| the new process ended before its screen showed | the check fails with `APP_PROCESS_CHANGED` |
| no text or control of the app showed in time | the check fails: the app restarted but showed no content |
| the Expo dev launcher is in front at the limit | the check fails and names the launcher |
| the app shows, but React is not connected to this run's Metro | refuses `REACT_COVERAGE_LOST` with the Metro address the app must load from |

**Where the app comes back.** That is up to the app and its build:

| Build | After the app's own restart | The line |
|---|---|---|
| installed release build (`--installed-app`) | Android starts the app again | passes |
| development build, Expo SDK 51 to 55, or 57 and later | the dev launcher reopens the last address, which is this run's Metro | passes |
| development build, Expo SDK 56, no default address | the dev launcher stays in front | fails and names the launcher |
| development build, Expo SDK 56, default address equal to this run's Metro | the dev launcher loads that address | passes |
| development build with the default address of another Metro (on SDK 56; later SDKs use it only when the last address does not answer) | the dev launcher, or the app from the other Metro | fails and names the launcher, or refuses `REACT_COVERAGE_LOST` |
| development build with `launchMode: "launcher"`, or with the launcher's own switch for reopening the last app turned off | the dev launcher stays in front | fails and names the launcher |

On Expo SDK 56 the Android dev launcher does not reopen the last app after a restart. Expo
repaired this for SDK 57. On SDK 56, in this order:

1. Run the plan on an installed release build with `--installed-app`.
2. Use Expo SDK 57 or later.
3. Set `defaultLaunchURL` in the `expo-dev-client` plugin to
   `http://127.0.0.1:<metroPort>` and build again. QaReN's default `metroPort` is 8791, not
   Expo's 8081. The address then also applies when the app is started outside QaReN.

### Draw and sign

`Sign "area"` and `Sign on "area"` draw the letters QA; `Draw "area"` and
`Draw on "area"` draw a short zig-zag line. Both run on iOS and Android, and the
quoted area names the drawing view by its testID or label, such as a signature
pad in a WebView. The line is matched by grammar, never by
[Jev](#check-a-plan). `Sign in`, `Sign up`, `Sign out` and `Sign off` lines keep
their usual reading; any other line that starts with `Sign` or `Draw` and does
not name one quoted area refuses as `PLAN_UNPARSEABLE`, so it never becomes a
tap.

The area binds when one native element carrying the quote contains every other
one: its own children, or plain text, views or images carrying the same quote
that QaReN has not proven pressable, such as a "Sign here" prompt. Strokes may
cross the area's own children, such as the inner view a bordered pad repeats its
label on, but stay clear of those prompts. A prompt counts as a control by its
native type or a press handler QaReN ties to it; a React role alone, such as the
button role of the area's own wrapper that shares its label, does not make it
one, and strokes stay clear of it either way. Two areas side by side, a control
carrying the same quote, or a backdrop covering almost the whole screen refuse
`TARGET_AMBIGUOUS`. The strokes stay inside the part of the area shown on
screen and in any scroll view around it, with a margin of 8% (at least 6
points), clear of controls inside it, the keyboard with an app's bar docked on
it and the system gesture edges.
On iOS a keyboard as wide as the screen counts down to its bottom edge,
because an iPhone without a Home button draws the globe and the microphone below
the frame it reports. With an iPhone's keyboard open in landscape, or iOS's
typing tip in its place, QaReN cannot tell which part of the screen is covered,
so the line refuses before the first stroke even when the area looks free. If
the area is ready and the order still tests the same thing, move the drawing and
its check before the keyboard opens. Keep the two together, because the step
after a drawing proves it when screenshots are withheld. Otherwise close the
keyboard first, with a Tap that has an effect while the keyboard is open. A Tap
without one ends the run as `FAIL`. Plain text closes an iOS keyboard only where
the app does so, such as in a scroll view that uses the first touch for it. In
such a scroll view QaReN closes the keyboard itself before it presses a control,
so a button that only closes the keyboard has no effect there. For a one-line
field, `Tap "return"` on the iOS keyboard can close it. On Android the gesture
edges are 24 dp at each side and the same top and bottom edges a scroll keeps
clear: 48 dp, or down to the bottom of a taller status bar. A child that covers
everything inside that margin, such as a pressable wrapper around the canvas, is
the drawing layer itself: strokes go onto it even when it is a control, while
smaller controls are still avoided. A view drawn after the area and over it
blocks the strokes when the screen reading marks it touchable, even if it lets
touches through, such as a full-screen toast host.

iOS 27.2 lists an empty `Toolbar` over each whole page of a native stack, the
usual page with a navigation bar. It takes no touch, but iOS then may list a
real cover before the area, or not at all. So in an iOS development build QaReN
asks React what it draws over the area, before it plans the strokes and before
each one. A view drawn after the area that can take a touch blocks the strokes
at its own frame, even without a testID, and so does a named native view that
React does not hold, or holds at another place because an animation moved it. A
view that lets touches through blocks only when iOS lists it after the area. The
line refuses when QaReN cannot prove what lies there (`cover-unproven`): in an
installed release build, where React cannot be asked; when React has several
views with the area's testID, or, for an area without one, with its frame; when
React and iOS place the area differently, as in a sheet that does not fill the
window; or when a view that may lie over it has no known place or order. Two
kinds of view stay unseen: a native view React does not hold that has no testID,
label or text, or that has no testID and exactly the frame of a React view; and a
view without a testID that a native animation has moved away from the place React
gave it.

Each stroke is one touch sent by QaReN's own runner (a drag of
300 ms on Android), drawn right to left or straight up or down, so it never
starts the iOS back gesture a rightward drag can start anywhere on a pushed
screen. Before each one a fresh read proves the area is still
the same one in the same place, still shown wherever the strokes go, with the
app in front, and finds its prompts again, so a prompt that moved onto the
strokes stops them: nothing is sent when it did so before the first one, and
nothing more when it did so later. A stroke is sent at
most once; nothing is retried or resent, also on replay of a
[saved block](#saved-blocks), which stores the line as
`# qaren: draw sign|line id|text "<value>"`.

The line passes when ink appears in the area, judged on two stable pictures
after the strokes, or when the area's native contents changed. Neither counts
once a scroll view hides part of where the strokes went, and the contents are
compared only in the part shown at both reads, so a scroll that hides a hint
is not such a change. A child present at both reads never counts, whatever
hides or shows it; one that appears or goes away counts only when a read shows
it and could not be one already there coming into view, so a child hidden by
its own scroll view, reported hidden by Android, or of no size does not.
Elements carrying the area's quote that are not the area's own children, such
as a prompt drawn over it or a heading elsewhere, are never its contents,
wherever they move. When a prompt or hint moves or comes into view inside the
pictured part before the first stroke, or the iOS keyboard opens there, QaReN
takes the area's state and picture again, at most twice. Only when that keyboard
or an app's bar docked on it comes into the pictured part does it also plan the
strokes again, on the same area and clear of both. After any other change the
strokes stay as planned, so a prompt that moved onto them stops the line before
anything is sent.
After the strokes, a prompt or hint that moved or came into view leaves the
pictures no proof when the read after the strokes or the read at the pictures
shows it there. On iOS the read at the pictures comes between the two: what comes
and goes between the reads is in one picture at most, so the pictures differ. On
Android it comes after both, and only once they show a change, so what comes and
goes between the reads is not seen. At the read at the pictures, only the area's
own children count as its contents changing; anything else drawn inside it is
judged as such a move. An all-black picture counts as one the screen
withheld, as Android does for a secure window, so pictures never prove ink on
an area that is fully black before the strokes: unless its native contents
changed, its line refuses `DRAW_PROOF_UNAVAILABLE`. Its row says
how many strokes were sent. Drawing stops as soon as a read between strokes
shows that the area's contents changed: the strokes so far are proven, and the
rest are not sent to an area that is no longer the one QaReN read. A pad that
swaps its prompt for a Clear button at the first ink therefore passes with
`1 of 8 strokes sent` and holds one stroke, not the letters QA.

On iOS, a key that a read shows inside the area, or a change in the windows iOS
lists, does not count as the pad responding.
If the keyboard opens across the remaining strokes, QaReN plans them again only
as above: before the first stroke, for a keyboard in the pictured part. Otherwise
it stops and names the keyboard in `DRAW_SURFACE_CHANGED` (`blocker-on-path`)
unless the pad itself responds, for example by showing its own Clear button.
In the JSON receipt, `failure.code` is `CORE_REFUSED`, `failure.detail` starts
with `DRAW_SURFACE_CHANGED:` and `failure.subreason` is `blocker-on-path`.
When QaReN cannot place the open keyboard, only the pad and its native
children can prove a change, not a control drawn beside the pad in the tree.

When the read after the strokes or the one between the pictures shows that the
keyboard, or an app's bar docked on it, opened over the
pictured part without crossing a stroke still to come, as it can after the last
one, the pictures prove nothing, even where they also show ink. The line then
passes only when the pad itself responds, and otherwise refuses
`DRAW_PROOF_UNAVAILABLE` (`contents-moved`). A keyboard that closes again soon
is no ink either: one that both pictures show is there for the read between them.
A keyboard does not affect this
proof when QaReN can tell that it leaves the pictured part free. When no view
iOS lists shows how high the keyboard is drawn, QaReN also counts the 48 points
above the frame iOS reports. When it cannot place the keyboard, it counts the
whole area.

The strokes and the pictures leave out an app's bar on the open iOS keyboard, so
a bar that changes its colour, or still slides in as the line starts, is no ink.
That includes a scrolling bar, where iOS can omit the view that holds the bar
and keyboard together, and a bar with nothing else listed on it. QaReN cannot
leave out a bar that its reading of the screen does not list at all, which can
happen to a plain one without a label, a testID or anything on it. An area that
stands on the bar itself is drawn on as usual.

When iOS identifies an app bar as docked on the keyboard, a change on that bar
does not count as the pad responding.
QaReN names its controls separately if they block a stroke. If iOS
omits the view that holds the bar and keyboard together, as it can for a
scrolling bar, a text or control of the bar that appears or goes away inside the
area still counts as a pad response. A blank area that reaches behind such a bar
can therefore pass with `the drawing area changed after the strokes`, for example
when the keyboard opens or closes together with the bar after the first stroke,
or when the keyboard stays open and only the bar goes away. An area too narrow to
hold a whole text or control of the bar is not affected.

When screenshots are withheld for privacy, such as
in a plan with runtime inputs, the line passes with reason `UNVERIFIED_DRAW`
and the row flag `unverifiedDraw`; the receipt's `ledger.unverified_draws`
lists it beside `unverified_presses`. The next step must then be a Tap, Fill,
Wait or check that passes with its own proof; if it fails, its reason names
the drawing's line. An `Expect input NAME on screen` declaration checks
nothing, so the step after it proves the drawing instead. A
`✓ "…" is not on screen` check proves the drawing only when its text was on
the screen the first stroke was sent against; text already gone then refuses `DRAW_NOT_PROVEN`. A drawing inside a saved login
block must be proven by a later step of that block, never by the plan step
the login replay ran for. Its refusal opens with the block's own number for
the line that refused, as `in the saved login block, line N`; when that line
is a later step, the reason then names the drawing's line. Except for
`DRAW_NOT_PROVEN`, the receipt keeps that drawing's `subreason`, and its next
action starts with `in the saved login block:`. It never asks for a step that
hides the keyboard, because QaReN does not replay a block that holds
`Hide the keyboard`.

| Code | When | Next step |
| --- | --- | --- |
| `DRAW_NOT_REGISTERED` | Every stroke reached the area, the pictures were available, and neither ink nor the area's contents changed | Check that the area accepts drawing by touch, then re-run |
| `DRAW_SURFACE_CHANGED` | Before a stroke or after the last one, another view came in front (`front-changed`), the area moved (`surface-moved`), another view, a control, a prompt or the keyboard came onto the remaining strokes (`blocker-on-path`, which names up to three of them), or QaReN could no longer prove what lies over the area (`cover-unproven`); no more strokes are sent | Per subreason: open and wait for the area before the line, wait for the screen to settle, or wait for the prompt to settle, clear what covers the area or name an area without controls; for `cover-unproven` as in the next row |
| `DRAW_AREA_TOO_SMALL` | No free part of the area of at least 40x20 points is left; subreason `keyboard` when the keyboard alone, its own buttons and an app's bar docked on it included, causes it, or `keyboard-unplaced` when an open iOS keyboard's place on the screen is unknown, or `keyboard-and-others` when the keyboard is one of several elements that leave no room, or `cover-unproven` when iOS lists an empty `Toolbar` over the page and QaReN cannot prove what else lies over the area; nothing is sent. With `keyboard-and-others` or no subreason, the reason ends with `blocked by` and up to three elements that leave no room: an open keyboard as `the keyboard`, however many views iOS lists for it, and any other with its kind, testID or `no-id`, frame and why it blocks: a control inside or overlapping the area, a view drawn after the area and over it, or an element carrying the area's name drawn over it. An area too small by itself names none | If the area is ready and the order still tests the same thing, move the drawing and its check before the keyboard opens. Otherwise close the keyboard with a step before the line: tap a control QaReN can press with the keyboard open, or plain text if that closes it in the app, or use [`Hide the keyboard`](#hide-the-keyboard-on-android) where that line runs, which is only an Android development build and never a saved login block; remove what the reason names, or name a larger area; for `cover-unproven` close any sheet, message or overlay over the area, give the area a testID of its own, or use a development build |
| `DRAW_PROOF_UNAVAILABLE` | QaReN could not take a stable picture for a reason privacy did not cause (a failed or unstable screenshot, or an all-black picture, from a secure window or an area that is fully black), the area kept changing before the first stroke and nothing was sent, React's layout under an empty iOS `Toolbar` could not be read twice in a row (`layout-unread`), or the iOS keyboard, a prompt or other contents of the area moved or came into view inside the pictured part after the strokes (`contents-moved`) | For `contents-moved`, wait for the area to settle before the line, or name an area the keyboard does not cover; otherwise re-run once, and if it repeats, report the code with the run id. For `layout-unread` a re-run does not help while a text on the page has no size, since one such text makes every read of the layout incomplete ([examples](#ios-wait-cover-check)) |
| `DRAW_NOT_PROVEN` | Screenshots are withheld and the next step after any `Expect input` declaration is not a Tap, Fill, Wait or check (refused before any stroke, or after the strokes when screenshots became withheld during the line), or that step passed only unverified, or it is an absence check whose text was already gone before the strokes | Follow the line with a step that only works once the area is signed, such as `Tap "Continue"` |

Each is a typed refusal with exit 4. A stroke whose outcome is unknown ends
the line as `ACTION_OUTCOME_UNCERTAIN` without sending another. A stroke the
runner refuses before sending ends the line with that refusal's own code and
the count of strokes already sent. A change inside the area before the first
stroke is the area still settling, never proof: QaReN takes the area's state
and picture again, up to twice, and an area that keeps changing refuses
`DRAW_PROOF_UNAVAILABLE` before any stroke.

### Refuse instead of building

```sh
qaren check --no-build --plan-file plan.md --json
qaren check --platform android --no-build --plan-file plan.md --json
```

`--no-build` makes `check` refuse rather than start a native build. The run
selects and leases the device, installs dependencies and makes the usual
[build decision](#native-fingerprint-build-selection). The dependency install
still runs, because the native fingerprint reads `node_modules`. When the
decision is `reuse`, the run goes on exactly as without the flag. When it is
`incremental` or `clean`, the run stops with `NATIVE_BUILD_REQUIRED` (result
`refused`, exit 4) before the build lock, `expo prebuild`, the native build, the
install and the [continuation](#continue-a-check-on-the-kept-app) decision; the
app on the device is left as it was and the device lease is released.

A run that reuses the stored build keeps the app and its data from earlier runs,
so the plan must also work on an app that has already been used, such as one
past onboarding.

`failure.detail` names the decision and its reason, and `failure.evidence`
carries the decision's evidence, such as the recorded and current worktree.
`next_action` says to run the same check once without `--no-build`: that run
builds and stores the app, and later runs with `--no-build` reuse it. On iOS the
next action starts with the run's `qaren cleanup` command.

The flag never runs a plan against a build QaReN cannot prove matches the source;
it only refuses. These are usage errors (exit 2) before any device command:

| With | Why |
|---|---|
| `qaren pr` | Its Android build lives in a worktree removed after the run, so no stored build is ever reused |
| `--installed-app` | Installed-app mode never builds |
| `--fresh-install` | It removes the app before the build decision, so a refusal would leave the device without the app |

### Pace a run for a person

```sh
qaren check --plan-file plan.md --pace 4
```

`--pace <seconds>` slows a check so a person at the device can follow it. Before
each Tap, Double tap, Scroll, Swipe, Back, Open link or dialog step, QaReN waits until
that many seconds have passed since the last step that acted or waited. It takes a
whole number from 1 to 10. Without it a run goes as fast as before.

- Checks run at once, and so do Fills; a Fill restarts the time for the step after
  it. A Wait line restarts it too, once an action has passed; so does Android's
  [`Wait for the app to restart`](#restart-the-app-on-android). The time carries from
  one block to the next, and saved blocks are paced like the plan's own lines.
- Nothing waits before the first action or after the last line. A saved sign-in and
  QaReN's own recovery steps run at full speed.
- The step reads the screen again after the wait and still has its whole time to
  find its target. One exception, the same as without the option: a Tap whose
  target is absent fails at once when QaReN cannot read the screen completely, such
  as while the app reloads its JavaScript. See [Step recovery](#step-recovery).
- On iOS, when a Fill left the keyboard open and the next Tap needs it closed, the
  keyboard stays open through the wait and closes just before the Tap.
- The time counts from the moment the last step passed, not from the moment the next
  screen is drawn. After a Tap that opens a slow screen, add a Wait line for that
  screen, so a person sees it for the whole time.
- It works with `--continue-from` and `--record`; the video is longer by the added
  time. A described step after a described check asks the model once more, because
  QaReN decides it again on the screen after the wait.
- The waits count toward the whole-walk limit, `QAREN_WALK_SECONDS`, which is 1,200 s
  by default and includes attaching to the app. Sixty steps that each wait 10 s use up
  to 600 s of it. Raise the limit for a long plan, or split the plan. The device lease
  and Metro stay taken for the added time as well.

`run.json`, the receipt (`pace_ms`), `ledger.json` (`paceMs`) and `report.md` name
the pace, and the report says beside a step how long it waited. The verdict rules do
not change. A run whose walk did not confirm the pace, as with an older core, is
refused with `CORE_REFUSED` after the walk; run `qaren update`, or build the core
that `QAREN_RUNTIME` names again.
Any other value is a usage error (exit 2) before a run is created, as is `--pace` on
any verb but `check`. Do not use it in CI, where it only adds time.

### Run a development APK you name

```sh
qaren check --platform android --app ./app-debug.apk --plan-file plan.md --json
```

`--app <path.apk>` runs an Android check on a development build you already
have, such as one built on another machine or by CI, instead of building one.
QaReN makes no build decision: it computes no native fingerprint, runs no
`expo prebuild` or Gradle, and never reads or writes `.qaren/native-cache`. The
JavaScript still comes from this checkout through QaReN's Metro.

Before it borrows a device, QaReN hashes the file and reads its package,
debuggable flag, native ABIs and the link schemes of its activities with `aapt2`
from the newest Android SDK build-tools under `ANDROID_HOME`. Once the device is
selected, and before anything on it changes (`--fresh-install`'s removal
included), the run refuses with `APP_FILE_UNSUITABLE` (result `refused`, exit 4)
when the file:

| `failure.subreason` | Cause |
|---|---|
| `aapt2-missing` | `ANDROID_HOME` has no build-tools with `aapt2`; install the build-tools package |
| `unreadable` | The path is not a readable file, or `aapt2` cannot read it as an APK |
| `package` | It is an APK of another package than the config's `appId` |
| `not-development` | It is not debuggable, or no activity takes the config's `devClientScheme`; on an emulator with API 28 or later the next step also names `--installed-app` for testing a release build as it is |
| `abi` | It carries native code, but none for the device's primary ABI |
| `changed` | The file changed while QaReN read or copied it |

QaReN then copies the file into the run folder, checks the copy's SHA-256
against the one it read, and installs only that copy, so a file replaced during
the run never reaches the device. The named file is never changed, moved or
deleted, and the copy is removed when the run ends. When the same APK is already
installed, byte for byte, QaReN does not install it again; this is how a
development build that is already on the device is used.

The receipt's `build` has `decision: reuse`, `source: supplied`,
`fingerprint: supplied:<sha256>`, `supplied_path` and
`native_source_proof: none: you supplied this APK; its native code is not proven
to match this checkout`. The stage event and the report say `supplied`, and the
report's Supplied APK section names the file and its hash. A run that installed
the file and then fails, or refuses for a cause the app's own code can raise
(the app exits at launch, stops responding or never gets ready, the attach ends because the app
crashed, never showed its first views or never proved development mode, its
bundle does not load, a dev error overlay, a missing dev target, a step target
the app does not show or a press it does not register (the `TARGET_*` and
`PRESS_NOT_REGISTERED` refusals), a failed step or walk deadline), adds to its
next action and report that an APK built from older or other native code than
this JavaScript can cause the failure. A cancellation, a lost or busy device and
a Jev outage do not name the APK. When the package manager rejects the file
itself, `ARTIFACT_INSTALL_FAILED` names the file you supplied; nothing is
withdrawn from the native cache.

`--no-build` is accepted beside `--app` and changes nothing, because the run
never builds. These are usage errors (exit 2) before any device command:

| With | Why |
|---|---|
| `qaren pr` | It tests the build of the pull request head |
| iOS, or no `--platform android` | `--app` takes an Android APK |
| `--installed-app` | Installed-app mode tests the app on the device without installing anything |
| `--continue-from` | A continued check never installs |

### Test an installed release build

```sh
qaren check --installed-app --plan-file <plan.md>
```

`qaren check --installed-app` requires a release build of the app that you
installed yourself, on an iOS simulator, a physical iPhone (see
[On a physical iPhone](#on-a-physical-iphone)) or an Android emulator
(`--platform android`). The checkout still needs `package.json`, the app's own
lockfile (`pnpm-lock.yaml` or `package-lock.json`), and
`devClientScheme` in `.qaren/config.yaml`. QaReN checks
for `git`, `node` and `ps`, plus `xcrun` on iOS or `adb` under `ANDROID_HOME`
on Android. It launches the installed app without replacing it or attaching a
debugger.

On Android the app must be installed as one universal APK, for example
`bundletool build-apks --mode=universal` followed by `adb install` of the APK
inside, on an emulator running Android 9 or later. QaReN reads the APK in place
with the device's `unzip`, records its `versionName` as the version and
`versionCode` as the build, stops the app with `am force-stop` (its data stays)
and starts it from its launcher. A physical Android phone is not supported in
this mode.

QaReN taps and types as the plan directs, so a run can change the app's data,
including data on its servers. Use an account and environment where those changes
are acceptable, or run in [navigation-only mode](#navigation-only-mode), which
limits what QaReN sends to the app. Strict media rules always apply in this mode.

Use quoted action targets and quoted `✓` literals; an [absence check](#absence-checks)
reads only the native tree in this mode. Targets must be readable in
the native accessibility tree by `testID` or exact visible label. A secure-field
fill passes with `UNVERIFIED_FILL` because the value reads back masked. Verify
the result with a subsequent step or check. QaReN can handle system dialogs,
but an unplanned app screen or login wall stops the step and leaves the app in
place. Add those screens to the plan, including any sign-in steps.

To test one exact build, name it in the plan on a line of its own, before the
first step:

```md
## QA

requires app version "7.42.0" build "1234"

### Pay an invoice
1. Tap "Pay"
```

Either part can stand alone: `requires app build "1234"`. Both are compared as
exact text with the installed app's version (`CFBundleShortVersionString` or
`versionName`) and build (`CFBundleVersion` or `versionCode`), so `7.42` does not
match `7.42.0`. QaReN compares them as soon as it has read the installed app,
before it starts or stops the app and, on a physical iPhone, before it builds its
runner. Another version or build ends the run with
`INSTALLED_APP_VERSION_MISMATCH` (exit 4), which names both. A match is recorded
in the receipt as `outcomes.required_app`.

When the plan has a `## QA` section the line belongs inside it; anywhere else in
the plan, or written as a heading, it is refused instead of being skipped. An
`--installed-app` run also refuses other text outside `## QA` that starts with
`requires app version` or `requires app build`, also in a list, because a
misspelt line there would let a wrong build pass. Without `--installed-app`, such
text is skipped like any other note. An HTML comment is ignored.

The line names the installed release, not its JavaScript: an app that loaded an
over-the-air JavaScript update keeps its version and build, so QaReN cannot see
the update and the line still matches.

To check the plan of an installed app without the device, see
[Check a plan without a device](#check-a-plan-without-a-device).

#### Installed-app refusals

| Case | Result | Next step |
| --- | --- | --- |
| `--installed-app` on a verb other than `check`, including `pr` | Usage error (exit 2) | Use `qaren check`. |
| An Android phone | `INSTALLED_APP_UNSUPPORTED` | Install the release APK on an Android emulator, or omit `--installed-app`. |
| An Android emulator below Android 9 (API 28) | `INSTALLED_APP_UNSUPPORTED` | Install the release APK on an emulator running Android 9 or later, or omit `--installed-app`. |
| The Android app is installed as split APKs | `INSTALLED_APP_UNSUPPORTED` | Install the universal APK. |
| `--fresh-install` | `INSTALLED_APP_UNSUPPORTED` | Omit `--fresh-install` to keep the installed app, or omit `--installed-app`. |
| `--record` | `INSTALLED_APP_UNSUPPORTED` | Omit `--record`. |
| The core in use is older than the command and cannot hide the screen text | `CORE_REFUSED` before any device work | Reinstall this QaReN release so the command and its core match. |
| A missing `devClientScheme`, `package.json` or lockfile | Standard configuration or checkout refusal | Supply the required configuration and checkout files. |
| A plan line starts with `Ask the person` in another form, or states a limit below 5 s or above 120 s | `PLAN_UNPARSEABLE`, with an entry for that line before device access | Follow `next_action`; see [Ask a person to act](#ask-a-person-to-act). |
| A plan line needs model interpretation or does not match the grammar | `PLAN_UNPARSEABLE`, with an entry per invalid line before device access | Quote each target and `✓` literal, use supported plan syntax, or omit `--installed-app`. |
| A dead run holds the lease for a simulator it created | `DEVICE_BUSY` | Use a simulator QaReN did not create, or clean up the earlier run if its simulator can be deleted. |
| The app is missing | `INSTALLED_APP_MISSING` | Install the build to test or omit `--installed-app`. |
| The installed app's version or build is not the one the plan's `requires app` line names | `INSTALLED_APP_VERSION_MISMATCH`, before the app is started or stopped | Install the build the plan names, or edit the line if the installed build is the one to test. |
| The `requires app` line is outside `## QA`, after a step or a `starts on:` line, repeated or not in the form above | `PLAN_UNPARSEABLE`, with an entry for that line before device access | Follow the entry's `nextAction`. |
| A plan with a `requires app` line runs without `--installed-app`, including with `pr` | `PLAN_UNPARSEABLE`, with an entry for that line before device access | Run `qaren check --installed-app`, or remove the line. |
| QaReN's core is older than the command and does not say whether the plan names a build | `CORE_REFUSED` before device access | Run `qaren update`; with `QAREN_RUNTIME` set, build that core again. |
| The bundle has no `main.jsbundle` (iOS), or the APK has no `assets/index.android.bundle` (Android) | `INSTALLED_APP_NOT_STANDALONE` | Install a release build or omit `--installed-app` to test a development build with Metro. |
| The Android APK, its version or its listing cannot be read | `APP_PRESENCE_UNKNOWN` | Check that the emulator answers `adb` and the app is still installed, then rerun. |
| The selected app is one of QaReN's own runner apps | `CORE_REFUSED` | Choose another app. |
| The launched app exited or its process identity cannot be proven | `CORE_REFUSED` with `INSTALLED_APP_PROCESS_UNPROVEN` | Start the app by hand on the device and check that it stays open, then rerun. |
| The Android app shows no process within 10 seconds of its launcher start | `CORE_REFUSED` | Start the app by hand on the emulator and check that it stays open, then rerun. |
| The runner cannot bind or read the app | `CORE_REFUSED` with `INSTALLED_APP_BIND_FAILED` or `INSTALLED_APP_READ_FAILED` | Rerun once. If it repeats, report the code and run ID. |
| QaReN's own iOS runner does not finish starting within the start deadline | `CORE_REFUSED` with `RN_FAST_RUNNER_START_TIMEOUT` | Follow `next_action`; see [iOS admission and cleanup](#ios-admission-and-cleanup). |
| Startup exhausts the attach budget (120 seconds by default) or the remaining walk budget | `CORE_REFUSED` with `INSTALLED_APP_OPEN_TIMEOUT` | Rerun once. On iOS, a first start may build or download the runner; on Android, QaReN normally prepares its runner before this deadline starts. If it repeats, report the code and run ID. |
| An Android plan holds `Hide the keyboard` | `PLAN_UNPARSEABLE`, with an entry for that line before device access | Tap a control in the app that closes the keyboard, or omit `--installed-app`. |
| A quoted target is visible only to React | `PLAN_STEP_FAILED` | Give the control a `testID` or exact visible label. |
| An unplanned app screen or login wall covers the target | `PLAN_STEP_FAILED` | Add the missing steps to the plan. |
| A tap target matches a labelled container of unproven role and a control inside it | `TARGET_AMBIGUOUS` | Quote the inner control's own identifier. |
| A fill target does not appear as an input in the native tree | Fill refusal | Use an input exposed in the native tree, or omit `--installed-app`. |
| The installed app's JavaScript (iOS) or base APK (Android) changes during the walk | `CANDIDATE_DRIFTED` | Rerun against an unchanged build. |
| A physical iPhone UDID without `--installed-app`, or with `--fresh-install`, `--record`, `--boot-device`, `--restart-device` or `--shutdown-device-on-exit` | `INSTALLED_APP_UNSUPPORTED` before any device command | Add `--installed-app`, or omit the named flag. |
| `--team` without `check` and a physical iPhone UDID | Usage error (exit 2) | Pass `--team` only with `check --device <physical iPhone UDID>`. |
| No team, or a team ID that is not 10 uppercase letters or digits | `IOS_RUNNER_SIGNING_FAILED` | Pass `--team` or set `ios.device.team`. |
| The iPhone is not listed by `xcrun devicectl list devices` | `IOS_DEVICE_NOT_FOUND` | Check the UDID, connect and unlock the iPhone. |
| The device list, lock state, installed apps or running processes cannot be read | `IOS_DEVICE_STATE_UNKNOWN` | Keep the iPhone connected and unlocked, check `xcrun devicectl list devices`, then rerun. |
| The device is not an iPhone | `INSTALLED_APP_UNSUPPORTED` | Use a physical iPhone or a simulator. |
| The iPhone is not paired with this Mac | `IOS_DEVICE_UNPAIRED` | Connect it with a cable, unlock it and tap Trust. |
| The iPhone has no connection, is reached over the network instead of a cable, or its cable connection stays closed or connecting for 10 seconds (QaReN opens an idle cable connection once with a read-only lock-state request) | `IOS_DEVICE_UNAVAILABLE` | Connect it with a data cable and unlock it. |
| Developer Mode is off | `IOS_DEVELOPER_MODE_OFF` | Turn on Developer Mode on the iPhone. |
| The iPhone needs its passcode | `IOS_DEVICE_LOCKED` | Unlock the iPhone and keep it unlocked during the run. |
| Another UI test runner, WebDriverAgent or an `xcodebuild` test on this Mac is driving the iPhone, or another QaReN run holds its lease | `DEVICE_BUSY` | Stop the other driver or wait for the other run. QaReN never stops it or reclaims the lease. |
| The app's process cannot be found running from the installed app | `IOS_APP_PROCESS_UNPROVEN` | Open the app on the iPhone by hand, check that it stays open, then rerun. |
| Xcode cannot sign QaReN's runner for the team | `IOS_RUNNER_SIGNING_FAILED`, before the app is launched | Follow `next_action`: it names the missing account, the unregistered iPhone or the profile problem. |
| QaReN's runner build for the iPhone does not finish within `deadlines.build_seconds`, or fails for a reason other than signing | `BUILD_FAILED`, before the app is launched | Raise `deadlines.build_seconds`, or check that Xcode can build for iOS devices, then rerun. |
| The plan taps, types, scrolls or goes back on a physical iPhone, outside navigation-only mode or with no listed testID | `INSTALLED_APP_UNSUPPORTED` before any device work | Keep only quoted checks, waits and person steps in the plan, or use [navigation-only mode](#navigation-only-mode) with the testIDs the app's owner lists. |
| `--navigation-only` without `--installed-app` | Usage error (exit 2) | Add `--installed-app`, or omit `--navigation-only`. |
| In navigation-only mode, a plan line types, asks a person to act, answers a dialog, uses the keyboard, double-taps or taps a target that is not listed, or the plan declares an input | `PLAN_NOT_NAVIGATION_ONLY` before any device work, with an entry per refused line; a declared input is refused first, without naming a line | Remove the line, or every line that uses an input. Only the app's owner adds a testID to `installedApp.navigationTargets`. |
| Navigation-only mode with `--platform android`, or a runtime that does not confirm the mode | `CORE_REFUSED` | Run on iOS, with the runtime that ships with this `qaren`. |
| In navigation-only mode, a system dialog is in front of the app on a simulator, at any line but a [`starts on:` line it covers](#saved-blocks) | `NAVIGATION_ONLY_DIALOG` | Answer the dialog by hand, then rerun. |
| In navigation-only mode, a step tried to send an input the mode does not allow | `INTERACTION_POLICY_VIOLATION`; nothing was sent | Report the code and run ID; this is a QaReN defect. |
| A system prompt is in front of the app on the iPhone | `IOS_OWNER_PROMPT_PRESENT`, or `BLOCK_START_MISSING` at a [`starts on:` line it covers](#saved-blocks) | Answer the prompt on the iPhone yourself, then rerun. |
| The app on the iPhone is replaced, updated or removed during the run | `CANDIDATE_DRIFTED` | Rerun against an unchanged install. |
| The app on the iPhone cannot be read after the walk | `CANDIDATE_UNAVAILABLE` | Keep the iPhone connected and unlocked, then rerun. |

The report identifies the installed version and build when that information
is available. It identifies that build as tested only when the final check
proves it unchanged: the sha256 of `main.jsbundle` on iOS, recorded as
`installed_app_js_sha256`, or of the base APK on Android, recorded as
`installed_app_apk_sha256`.

Installed-app mode always uses strict media rules and records
`video_policy_source: installed-app mode`. A `non-strict` declaration produces
an override notice on stderr. There is no recording and no model call. A plan
with protected inputs takes no screenshots, and typed values are redacted from
run text. Without protected inputs, screenshots stop when a secure field or
input value is observed. Text the app displays, such as a name or balance, is
[kept out of the run's output](#screen-text-of-an-installed-app) by default, but
screenshots still show it. Protected values travel locally over the private input channel and in the runner's typing and
verification commands. The simulator's or emulator's system log can contain typed
and displayed field text. For runs with inputs, see `platform_log` for clearing guidance.
When QaReN taps a system dialog button, its label is written to the run log. If a
Tap chose the button and the plan does not quote its label, for example because
it names the button by testID, a run that keeps no screen text writes `•••`
instead.

This mode skips Metro, the app build, and all pnpm commands. The checkout can
omit `node_modules`.

#### Ask a person to act

A plan for `--installed-app` can hand one action to a person, for example a tap on a
physical iPhone, where QaReN only reads the screen:

```md
1. Ask the person to "open the Orders tab" and wait for "Order history" within 90 s
```

Both parts are quoted. The first is the request shown to the person; the second is
the text or `testID` that proves the screen arrived. The step waits 60 s, or the time
the line states, from 5 s to 120 s. An ordinary quoted Wait keeps its
[15 s limit](#plan-checks-and-screen-evidence).

When the step starts, QaReN prints the request on stderr and rings the bell if stderr
is a terminal, also with `QAREN_PROGRESS=off`:

```text
▸ line 3 · your turn: open the Orders tab (up to 90 s)
```

[`qaren watch`](#watch-a-run) shows the same request, so the person can follow the run from
another terminal. The step passes on the first read that shows the target and fails when
the time runs out. QaReN asks once: a recovery that starts the step again keeps its
deadline, apart from time QaReN spends restarting its own runner, and a
[saved block](#saved-blocks) waits for the plan's own quoted target rather than the stored one.

- Quote a target that only the next screen shows. If it is already there when the step
  begins, the step passes and its row says that the target was already on screen.
- The request is shown as written, except that a value of three or more characters that the plan types or an
  [Open link line](#open-an-app-link) carries appears as `•••`,
  also with other digit spacing. Do not put personal data in it.
- Keep a phone unlocked while it waits, and have the person stay in the app. If the tap
  opens a system prompt on a physical iPhone, the run still ends with
  `IOS_OWNER_PROMPT_PRESENT`. On a simulator or an emulator QaReN leaves a prompt to the
  person: it dismisses nothing during this step, and the step fails if the time runs out first.
- Without `--installed-app` the plan is refused with `PLAN_UNPARSEABLE` before any device
  work, because QaReN can act itself there. For the same reason a saved block that holds a
  person step is not used as a login block.
- [Navigation-only mode](#navigation-only-mode) refuses a person step.
- A person step does not prove an unverified [Sign or Draw](#draw-and-sign) before it.

#### Screen text of an installed app

A run with `--installed-app` keeps the app's screen text, labels and testIDs out
of everything it prints or writes: stderr, the receipt, `report.md`,
`ledger.json` and the diagnostics. This is the default on a physical iPhone, an
iOS simulator and an Android emulator, because QaReN cannot tell a production
build from a staging one. A failed step still names its plan line, its failure
code, the words your plan quotes and fixed system words such as `Allow`; where the screen's text would stand it says
`[screen text withheld: this run does not keep text from the app's screen]`.

Choose another rule in `.qaren/config.yaml`:

```yaml
installedApp:
  screenContent: hide-all
```

| Value | Text, labels and testIDs | Screenshots |
| --- | --- | --- |
| `hide-text` (default) | Withheld | Taken on a simulator or emulator, and they show the app |
| `hide-all` | Withheld | None |
| `show` | Reported as in a development run | Taken on a simulator or emulator |

There is no command-line flag for it, so the choice stays in a reviewed file.
Another value refuses as `SCENARIO_INVALID`. The receipt records the rule as
`screen_content_policy`, and the config file or `installed-app default` as
`screen_content_policy_source`. Other runs ignore the key.

What the rule changes besides the text:

- With `hide-text`, screenshots still show whatever the app shows. Use
  `hide-all` when those must not be kept either. A physical iPhone run takes
  none under any value.
- With `hide-all`, a Tap has no before-and-after picture comparison, and a
  drawing passes only as `UNVERIFIED_DRAW`, which the next step must prove. On
  Android a Tap or Fill can also miss
  [a sheet that hides its control](#android-covers-without-a-screenshot), and Scroll
  until, a quoted Wait or a quoted check
  [a view over a list](#views-over-an-android-list).
- A message from QaReN's device runner that could quote the screen is replaced
  by a fixed sentence. Failure codes and QaReN's own explanations stay.
- An installed-app run saves no plan blocks under any value, because it reads no
  React tree, so it finds each line afresh. Blocks that other runs saved still
  replay, and they keep their testIDs in `.qaren/actions`; review or delete them
  if those testIDs hold customer data.

QaReN's command and its core must come from the same release. When the core does
not confirm the rule, the run refuses with `CORE_REFUSED` before any device work.

#### Navigation-only mode

```sh
qaren check --installed-app --navigation-only --plan-file <plan.md>
```

Use this mode for a TestFlight or production build, where a tap could buy
something or change a customer's data. QaReN then sends three kinds of input:

- a single tap on a control whose `testID` the app's owner listed;
- a scroll;
- `Go back`, as a tap on the one back button in the iOS navigation bar.

On a simulator, QaReN may also close an open keyboard that covers a listed
control. Before each tap QaReN checks that iOS reports the listed control as
hittable. When that check fails or gives no answer within a second, QaReN sends
no tap and the step fails with the reason. It types nothing, answers no dialog
and double-taps nothing.
Quoted `✓` checks and waits work as usual.

A plan with a [person step](#ask-a-person-to-act) is refused with
`PLAN_NOT_NAVIGATION_ONLY` before any device work, because QaReN cannot limit what
the person taps. Have the person act before the run instead.

The app's owner lists the controls in `.qaren/config.yaml`:

```yaml
installedApp:
  interaction: navigation-only
  navigationTargets:
    - tab-home
    - tab-profile
```

Each entry is an exact `testID`, up to 200 of them. A control that only carries
the same word as its visible label is not tapped. `--navigation-only` turns the
mode on for one run, and no flag turns a declared `navigation-only` off. Without
the flag or the key, the mode is `full`.

To test every control on a staging build, keep a second file and pass it with
`--config`:

```yaml
installedApp:
  interaction: full
```

The receipt states the mode in `outcomes.interaction_policy` and what chose it in
`outcomes.interaction_policy_source`; the report repeats both.

Know the limits before you run it on a real account:

- The mode limits what QaReN sends. It cannot prove that the app writes nothing
  when a screen opens.
- A listed `testID` is tapped on every screen that has it. List only controls that
  navigate, and never reuse such a `testID` for a control that buys, sends or
  confirms.
- A button inside a listed card or row can receive the tap, because the check does
  not prove which view takes the touch. List the control that navigates, never a
  container that holds another control.
- Sign in by hand before the run, and answer system prompts by hand. The sentence
  above about handling system dialogs does not apply in this mode.
- A scroll is a real drag and is not hit-checked. It can refresh a list, move a
  picker or leave the screen.
- A tap can be sent twice when QaReN cannot tell whether the first one arrived.
- The launch ends a copy of the app that is already running on a simulator. There,
  QaReN also turns off keyboard autocorrection and prediction.
- Saved blocks are neither used nor saved.
- Whether QaReN can see an Apple purchase or Apple Pay sheet, or notices one
  covering a control, is not proven. No purchase control is tapped unless the
  owner lists it.
- A prompt raised by the plan's last tap stays open and does not change the
  verdict.
- A system prompt that appears between QaReN's read and its gesture may, rarely,
  be dismissed by Apple's test framework.
- Android is not supported yet.

#### On a physical iPhone

```sh
qaren check --installed-app --device <iPhone UDID> --team <TEAMID> --plan-file <plan.md>
```

The iPhone must be paired with this Mac, connected by cable, unlocked, and
have Developer Mode on; `qaren doctor --device <iPhone UDID>` reads those
without changing the phone. `--team` (or `ios.device.team` in
`.qaren/config.yaml`) names the Apple development team that signs QaReN's
runner, and Xcode must be signed in to an account in that team. Automatic
provisioning may create or update App IDs, provisioning profiles and a
development certificate in that team. QaReN never registers devices, and it
never installs, replaces or terminates the app under test: it uses the app's
running process, or launches it once.

Before it changes anything, QaReN reads the iPhone's state and the installed
app's version, build and install location. A plan's `requires app` line is
compared here, so a wrong build is refused before the runner is built. QaReN
then builds and signs its runner for the team, before it launches the app,
within `deadlines.build_seconds` rather than the session's start deadline. The signed build is kept per team and
reused while the Xcode version, the team, the runner's version and IDs are
unchanged and its provisioning profiles have not expired; otherwise it is
rebuilt. One runner build runs at a time on this Mac: a run that finds another
build under way waits for it within the same deadline, then reuses its result
when it matches. Immediately before the runner goes onto the phone, QaReN checks again
that no other driver is using it and reads whether its own runner is already
installed. At the end it removes only the runner apps it installed
and reads back that they are gone; a runner that was on the phone before the
run stays. If removal cannot be proven, the device lease stays and
`qaren cleanup <run-id>` retries once the iPhone is connected and unlocked.
The result describes the tested build only when the app's install identity is
unchanged after the walk.

The receipt and report name the phone by model and iOS version only. They
leave out its UDID, name and network address, and the app's install location.
They give the app's version and build, and `app.developer_install` as the
phone reports it: `true` for a development, ad hoc or TestFlight install,
`false` for an App Store install. It does not tell a TestFlight build from an
ad hoc one, so read the build number to know which build was tested.
No screenshots or recordings are taken on a physical iPhone.

On a physical iPhone QaReN only reads the screen: a plan may hold quoted `✓`
checks, waits and [person steps](#ask-a-person-to-act), and a line that taps, types, scrolls or goes back is refused
before any device work. `interaction: full` does not change that. The one opening
is [navigation-only mode](#navigation-only-mode) with at least one listed testID:
it adds single taps on those testIDs, scrolls and `Go back`. QaReN's runner on the
phone holds its own copy of the list and refuses any other input. QaReN never
types on the phone and never answers a system prompt there; a prompt in front of
the app ends the run with `IOS_OWNER_PROMPT_PRESENT`. A [`starts on:` line that it
covers](#saved-blocks) can refuse with `BLOCK_START_MISSING` instead.

**Untested on a physical iPhone:** whether QaReN reports `IOS_OWNER_PROMPT_PRESENT`
when the 15-second `Wait for` deadline interrupts a slow screen read with a
system prompt open. We verified recovery from a slow read on the iOS simulator,
which handles system prompts differently.

A default iOS `check` or `pr` still replaces the installed app with QaReN's
development build. After simulator admission and boot, before any
`--fresh-install` reset, build or install, it looks the app up once with
`simctl get_app_container`. When the installed bundle contains a regular
`main.jsbundle` file, stderr prints a `▸` notice naming
`qaren check --installed-app`, and the receipt's `outcomes` record the same
text under `non_development_app_installed`, whether or not the run then
succeeds. A missing file, a directory of that name, or a failed or timed-out
lookup gives no notice. `--installed-app` and `qaren prepare` skip the lookup.

### Continue a check on the kept app

```sh
qaren check --plan-file <first.md>
qaren check --continue-from <run-id> --plan-file <second.md>

# On Android, both checks name the platform; the second inherits only the device.
qaren check --platform android --plan-file <first.md>
qaren check --platform android --continue-from <run-id> --plan-file <second.md>
```

A plain `qaren check` relaunches the app, which ends any state held only in
memory. Use `--continue-from <run-id>` when a journey spans two plans on one
app session, for example two users signing in one after the other. The second
check walks on the app process the first check left running. It starts on that
app's current screen, and the app keeps running the JavaScript it loaded in the
first check.

A development `qaren check` on an iOS simulator, an Android emulator or a USB
Android device records the app process it walked on in its `run.json` before
teardown. A `qaren pr` run, an `--installed-app` check and a check on a physical
iPhone record none, so no check continues from them. That record holds the
device, app id, Metro port, app folder and source commit, the process id with
its start time, and the names of any runtime inputs. On Android it also holds
the device's boot id, because a process id and its start time in clock ticks
repeat across boots, and the path and SHA-256 of the installed APK. It never holds input values. A cancelled check records
nothing, even when the cancellation arrives after its report, and no check
continues from it.

Before it changes anything on the device, a continued check proves the
recorded process is still the one running. If the proof fails, the check refuses
with `CONTINUATION_UNPROVEN` (exit 4), and `failure.detail` names the reason:

| Reason | What differs |
| --- | --- |
| `no_app_record` | The source run is missing, unreadable, or recorded no app process. |
| `source_not_finished` | The source run is still running. |
| `app_identity_unknown` | QaReN could not tell which process runs the app, or could not read its start time, then or now. On Android also when the app runs in two profiles at once. |
| `other_device`, `other_app`, `other_metro_port`, `other_app_root` | This check targets something else than the source run. |
| `source_changed` | The commit, lockfile or working tree differs from the source run. |
| `app_not_running` | The app is not running. |
| `app_process_changed` | Another process runs the app, for example after a crash or relaunch. On Android also after a reboot, or when another APK was installed. |
| `build_changed` | The installed app differs from this check's build, or a native build is needed. |
| `app_reloaded` | Android only: the kept app asked this check's Metro for a JavaScript bundle, which reloads its JavaScript in the same process. |
| `app_reload_unknown` | Android only: QaReN could not read whether the kept app asked Metro for a bundle. |

When the proof holds, QaReN skips the install, keeps the dev-menu settings, and
starts Metro on the recorded port. It brings the running app to the front
without relaunching it. The session opens without bringing the test runner to
the front, so the app is never sent to the background. QaReN rebuilds its own
in-app helpers and clears the network data it captured in the first check. If
the app's inspector does not reach the new Metro, admission refuses with its
usual code and does not relaunch the app. A kept app that exits or runs as a
different process before the walk starts, whether at the foreground, while
QaReN waits for it to be ready, while the session opens or at the first screen,
refuses with `CONTINUATION_UNPROVEN` (`app_process_changed`, or `app_not_running`
when nothing runs the app any more) and records the continuation as lost. If
QaReN cannot tell which process runs the kept app at the foreground, once the app
is ready, while the session opens or at the first screen, the reason is
`app_identity_unknown` and `failure.evidence` says what it could not read;
while it waits, it asks again instead. A process change later in the walk ends
the continuation as lost at the first line where the app left the kept process,
whatever the verdict. The step at that line, a Wait or a check included, fails
with exit 1 and names `APP_PROCESS_CHANGED`, unless another refusal ends the
walk first.

On Android, QaReN brings the kept app to the front with the launcher intent,
never the development client's link, and gives the walk no launch URL, since
either would load a new bundle into the kept process. It leaves Fast Refresh as
the first check set it, because turning it off again reloads the JavaScript.
The new Metro counts the bundle requests it serves. Any request from the kept
app, before step 1 or during the walk, means its JavaScript reloaded in the same
process, so its in-memory state is gone: the check refuses with
`CONTINUATION_UNPROVEN` (`app_reloaded`), or (`app_reload_unknown`) when QaReN
cannot read the count, records the continuation as lost and keeps the walk's
own failure, if any, as evidence. An Android capture names no process, so
QaReN reads the app's process id with `adb shell pidof` beside each capture and
stops at the first change, as on iOS. A process the app has just started carries
the app's name for a moment, so `pidof` can list two ids for one healthy app.
QaReN then looks again a second later and leaves out ids that have ended and
children of the app. Once it knows the app's process, it only asks whether that
process is still listed.

`--relaunch-if-unproven` covers only the proof before launch. With it, a failed
proof launches the app as a plain check would, and the walk's verdict stands.
It never covers a process change or a reload found after QaReN chose to
continue.

Values the first check typed can still be on screen. Export every runtime input
the source run declared, as `QAREN_INPUT_<NAME>` with the same value, even when
the second plan does not use it. A missing name refuses with
`CONTINUATION_INPUTS_MISSING` (exit 4) before any device work, with or without
`--relaunch-if-unproven`. `run.json` keeps no value: it keeps a keyed
HMAC-SHA256 digest of each one, under a random key that QaReN creates once as
`runs/.continuation-input-key` in the QaReN home (mode `0600`). A value that
does not match its digest, a source run with no digest, or a missing or damaged
key refuses with `CONTINUATION_INPUTS_CHANGED` (exit 4) before any device
work, also with `--relaunch-if-unproven`. The second check masks those values
as declared inputs and withholds media as the source run's input tier
requires. An input the source run held as `secret`, declared so or promoted
when it filled a secure or private field, stays `secret` in the second check,
even when the second plan declares the same name `test-pii`. A source run that
ended without the walk's own PASS or FAIL result, such as a refusal or a walk
deadline, counts its inputs as `secret`, since it cannot show none was promoted.

The second check cannot mask other private text the source run learned, such as
a typed literal, a value of an Open link line, a secure field's value or a value an
editable field showed, because it never saw those values. Runtime input values, the bullets iOS or
Android reports for a secure field the run typed into, and text a field reads
equal to its own placeholder while the field is shown to be empty do not count;
the first check still masks them. Bullets of [a secure value the run did not type](#secure-values-the-run-did-not-type)
do count. iOS reads an empty field's placeholder as its value, or as a secure
field's label, exactly as it reads typed text equal to the placeholder, so the
field counts as empty only when the field's own React `TextInput` holds its
controlled value as empty and the visible native input host it renders, bound to the
native field by the same unique `testID`, holds no text (the capture sends that
fact, never either value), or a secure field's own value shows nothing or the
placeholder. Any other value on the field's React components,
and native text other than nothing or the placeholder, such as a secure
field's bullets, means the field is not shown to be empty.
A secure field's label likewise counts as a possible value, since iOS reads an
unlabelled one's placeholder there, unless the label is the field's own name: the
field's React `TextInput` and the visible native input host it renders, bound by
the same unique `testID`, both carry that `accessibilityLabel` while holding a
controlled value and text other than it, and no other layer of the field names
it otherwise or holds a value equal to it (the capture sends that fact, never
the value or the text). The native field must itself be shown: one that is off
screen, not visible to the user, without a finite frame of nonzero width and
height, or placed by a frame its container contradicts keeps its label a
possible value. The first check still masks that label.
When the source run learned any, ended without the walk's own PASS or FAIL
result, or left no readable app record for `--relaunch-if-unproven` to read,
`run.json` records `app_process.private_history` with no values, and the second
check (continued or relaunched) sends no screen to Jev, withholds screenshots and
screen text with the cause `continued-private`, even when it also holds runtime
inputs, withholds the text of errors QaReN did not write itself, such as a test
runner's own message, masks every control identifier in `failure.screen`, target-miss
candidates and the candidate lists of failure reasons, lets only the quoted words of the plan's lines leave as a selector in
step rows, the ledger and saved blocks (a replayed step keeps the selector its
saved block already holds, lines walked again after a replay miss store only
plan words, and failure reasons mask the identities a replay or saved login
block acts on, in quotes at any length), names an app alert's or a decline
control's button by its role in `failure.suggestion` instead of quoting its
label, records no video with or without `--record`
(`videoReason` `private-history-withheld`, also when the walk is interrupted),
and passes the flag on to a check continuing from it. Literal steps (Tap, Type, Wait for and quoted-text checks) still run; a step
that needs a judgment refuses with `CORE_REFUSED` naming `JEV_WITHHELD`. On
Android that refusal comes in preflight, before any device is borrowed, and
names each such plan line. That preflight starts without the Jev key, so
neither the Jev probe nor the plan's classification is sent.

When the source run [answered app requests from a file](#answer-an-app-request-from-a-file), the app may
still hold that file's content and print it. The second check (continued or relaunched) therefore also
withholds its logs and the output of the build, Metro and other tools. `run.json` records
`app_process.answered_requests` with no content, which passes this on to a check continuing from it. A
relaunch that cannot read the source run's app record withholds the same output. To read that output, run
a check without `--continue-from` or `Answer` lines.

The receipt and `run.json` carry `continuation`, which `qaren status` shows:
`from_run`, `state` (`continued`, `lost` or `relaunched`), and, when one
applies, `reason` and `lost_at_line`. `lost` means the kept process was gone or
replaced after QaReN chose it; `lost_at_line` names the walk line, and is absent
when the change was found before the walk ran on it. A change found during the
walk at a line nothing recorded sets `lost_in_walk` instead. A continued check prints
one line saying whether it kept the app.

| Case | Result |
| --- | --- |
| `--continue-from` on a verb other than `check`, or with `--fresh-install`, `--restart-device`, `--installed-app`, `--app` or `--dry-run` | Usage error (exit 2) |
| `--relaunch-if-unproven` without `--continue-from` | Usage error (exit 2) |
| `--device` names another device than the source run's | `CONTINUATION_UNPROVEN` (`other_device`) |
| No `--device` | The source run's device |

### Launch in a named mock scenario

`--mock-scenario <name>` starts a development build in a mock scenario the app
itself implements, so a plan can walk a state no test account holds:

```sh
qaren check --mock-scenario empty-list --plan-file plan.md --json
qaren check --platform android --mock-scenario empty-list --plan-file plan.md --json
```

The app owns its mocks, their data and their state. QaReN passes the name, waits
for the app to confirm it and marks every result as mocked. Such a verdict says
how the app behaves on its own mocks; it is never a check of a real server.

The name is 1 to 63 lowercase letters, digits and hyphens, starting with a
letter. Receipts and reports show it, so keep it free of private words. A
missing, invalid or repeated name, `--mock-scenario=<name>` and any verb other
than `check` are usage errors (exit 2).

#### Read the launch in the app

QaReN passes the name and a random value made for this check, the nonce, to the
app process it starts:

| Platform | Passed as | Name | Nonce |
| --- | --- | --- | --- |
| iOS simulator | Process arguments, each followed by its value | `--qaren-mock-scenario` | `--qaren-mock-nonce` |
| Android emulator | String extras on the start Intent | `qaren.mock.scenario` | `qaren.mock.nonce` |

QaReN stores no mock setting on the device, and an ordinary check passes
neither. Read them in native code, in development builds only, and keep the
first pair for the life of the process:

```swift
#if DEBUG
func mockLaunchValue(_ name: String) -> String? {
  let arguments = ProcessInfo.processInfo.arguments
  guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
  return arguments[index + 1]
}
#endif
```

```kotlin
object MockLaunch {
  var pair: Pair<String, String>? = null
    private set

  // Call from the main Activity's onCreate, before super.onCreate.
  fun keep(intent: Intent?) {
    if (!BuildConfig.DEBUG || pair != null) return
    val name = intent?.getStringExtra("qaren.mock.scenario") ?: return
    val nonce = intent.getStringExtra("qaren.mock.nonce") ?: return
    pair = name to nonce
  }
}
```

Give the pair to JavaScript through a native module. Before the app sends its
first request, start the mocks, then publish the marker QaReN reads:

```ts
if (__DEV__ && scenario && nonce) {
  startMocks(scenario); // throws when the app has no scenario of that name
  Object.defineProperty(globalThis, '__QAREN_MOCK_READY', {
    value: `v1:${scenario}:${nonce}`,
  });
}
```

Written this way the marker is a plain value that nothing can change or list.
QaReN refuses a getter, a property that is writable, enumerable or configurable,
and any other text. Every JavaScript start must do this again, because a reload
begins with a new `globalThis`.

A mock should answer as the server does, so a plan can still find a bug in the
app. After a save, only the next list request should return the item: an app
that adds the row to its own list would otherwise pass without saving.

#### What QaReN proves

QaReN confirms the JavaScript it will walk, not the first one that starts. It
lets the development overlays settle, which on Android includes the reload from
turning Fast Refresh off, then reads the app process, the marker and the process
again before step 1. If it has to start the app again before that, it passes the
same pair. From then on it checks the process and the JavaScript before every
action and never starts the app. When its own runner stops, it may attach a new
one, at most twice in a run and only to the same process and JavaScript.

| Refusal (exit 4) | When | What to do |
| --- | --- | --- |
| `MOCK_SCENARIO_UNSUPPORTED` | A physical device, `--installed-app`, `--continue-from`, or an Android run with no booted emulator to borrow | Use a development build on an iOS simulator or a booted Android emulator |
| `MOCK_REQUEST_FAULT_CONFLICT` | The plan has a `Fail`, `Delay` or `Answer` [request line](#fail-or-delay-an-app-request); refused before a device is chosen | Remove those lines, or run the plan without a scenario |
| `PLAN_UNPARSEABLE` | The plan has a [restart line](#restart-the-app-on-android); refused before a device is chosen | Run the plan without a scenario, or remove the line and the step that restarts the app |
| `MOCK_PROTOCOL_UNAVAILABLE` | The CLI and its screen runtime do not match, or the system gave no random value | Follow `next_action`: reinstall QaReN, or restore the random source |
| `MOCK_SCENARIO_PROCESS_UNPROVEN` | The app process could not be proven before the walk | Find out why the app exited or restarted while starting |
| `MOCK_SCENARIO_UNCONFIRMED` | The marker was absent, wrong or unreadable | Check that the app has the scenario and publishes the marker on every JavaScript start |
| `MOCK_SCENARIO_LOST` | After the proof, the app process or its JavaScript changed | Find the crash or reload, then start a new check |

#### Results, saved plans and privacy

The JSON receipt, `run.json`, `ledger.json`, `qaren status` and
`qaren watch --json` carry `mock` with `mocked: true`, the `scenario` and a
`confirmation`: `requested` (never confirmed), `confirmed` or `lost`. The report,
the terminal summary and `qaren watch` say
`MOCKED · empty-list · confirmed (not a real-server check)`, also on a failure or
refusal; `qaren watch` [says it while the check runs](#watch-a-run) too. An ordinary run has no `mock`.

A mocked check neither replays nor saves blocks, except that a configured
`loginBlock` still runs. It leaves `.qaren/plans/` alone, compares a repeated
failure only with runs of the same scenario, and cannot be continued with
`--continue-from`. Inspection holds and cleanup work as in any check; a held app
keeps its mock state until its process ends.

The nonce, the launch command's output and Metro's output are kept out of
receipts, reports and logs. Other accounts on the computer can still read the
nonce in the process list. Mock data the app shows is ordinary screen text and
follows the usual screenshot, video and [runtime input](#runtime-inputs) rules.
The marker is the app's own statement: it does not prove that the mocks are
right, or that no request left the app before they started.

The text of `logs/core.log` is withheld. When a passed iOS Wait is marked
[`unchecked`](#absence-checks), `logs/core-diagnostics.jsonl` keeps which reading failed,
without app text. The file as a whole can hold app text: a failed Wait or scroll-until adds
[labels and testIDs of nearby elements](#plan-checks-and-screen-evidence), as in any check.

### Record a check

`qaren check` records no video by default. Once a check reaches the walk, its
receipt and stderr summary say
`video: not recorded; pass --record to qaren check to record this walk`
(`video: not recorded: installed-app mode makes no recording` with
`--installed-app`, which refuses `--record`). A check continuing from a run that
typed or saw private text says
`video: unavailable(inherited private history withholds recording)` instead,
with or without `--record`, and its receipt adds `videoReason`
`private-history-withheld` and `video_next_step` (record the journey in one
check, without `--continue-from`). A check refused earlier (preflight, build)
carries no video line. `report.md` says the same in one line: `Video not recorded`,
`Video unavailable` with the reason and the next step, or `Video available` with the
file's name and, when the privacy verdict keeps it local, why.
`qaren check --record` records the walk through the same recorder, start rules,
encode and trimmed copy as `qaren pr`, including the runtime-input rule and the
Android API 34 requirement. `--record` on `qaren pr` changes nothing, because `pr`
always records; any other verb rejects it with the usage text.

Nothing is uploaded from `check`; `qaren publish` refuses a check run because it
has no pull request record. A recorded check can leave these files in the run directory:

- `media/video-published.mp4`: the trimmed copy, starting at admission (or, after
  a login replay before the first plan step passes, no earlier than the first frame
  recorded after that replay) and ending at the last row, or one second later when
  `video_end_picture` applies. After such a replay it lasts at least one second,
  and it can be a plan line's own screenshot, as `video_frame_not_held` says. A
  [listed text](#private-texts-on-screen) seen before the plan has the same effect as
  such a replay, with admission as its end. This is the only file the receipt names.
- `media/video.mp4`: the full recording, including setup and any login replay.
  It stays private: no policy verdict applies to it; do not share it.
- `media/raw.mov` (iOS) or `media/raw.mp4` (Android): the raw capture, kept
  when encoding did not succeed or the run ended before the video was finalized.

The receipt's `outcomes` gains these keys:

- `video`: the final status, `available`, `too-large` or `unavailable(<reason>)`.
  A check that ends after the recorder started, before the video was finalized,
  carries `unavailable(recording started; the run ended before it was finalized; the raw capture is kept in media/)`.
  When an Android recording was not copied yet, the end reads `the recording can still be on the device; see cleanup.recorder in the receipt`,
  and without any recording it reads `no raw capture was kept`.
  A walk that was refused after the app was admitted gets no video, whatever became of its recording: the status
  names that refusal (`videoReason` `walk-refused`), or the interruption when the app's process also changed. A run
  cancelled while the video was made names the cancellation (`cancelled`).
  On iOS the recorder counts as started once it prints its start line, which the
  log drain notes even when the run's runtime inputs withhold `logs/recorder.log`.
  A recorder that exits first, or stays silent for 10 s, is stopped and started
  once more, and the trimmed copy is then measured from that second start; when
  that fails too, the status names the cause, for example
  `unavailable(recording did not start after 2 attempts: the recorder exited before it reported recording (stop: removed))`.
  When nothing could be recorded, as here or below API 34, the status keeps that
  reason even if the app also restarted.
- `video_held_frame`: in two cases. The recorder writes a frame only when the screen
  changes, so a screen that stays still can leave no frame in the trimmed copy's
  window. When the recording ended before the copy's start, the whole copy shows the
  last recorded frame, held still, and this line says where the recording ended and
  where the copy starts, both measured from the recording's start. That frame can be
  from before admission, but never from before the end of a login replay, and never when
  a listed text showed before the plan. After such a
  replay or text, a copy whose window is shorter than one second holds its last frame until it
  is one second long, and this line says how short the window was.
- `video_end_picture` (iOS): only when the trimmed copy's last frame was not
  proven to show the last plan line's screen. The simulator's recorder can drop
  frames on a busy computer. The copy then closes with one second of that line's
  own screenshot, and this line names the plan line, or says that QaReN could not
  add the picture. The two pictures are compared by brightness; the Dynamic Island
  is left out, because only the video shows it. A line without a kept screenshot,
  because it was withheld or never taken, is not compared, and neither is a failing
  line whose picture a [listed text](#private-texts-on-screen) keeps back. No earlier
  line's screenshot is used instead; so a receipt without `video_end_picture` does not
  prove how the copy ends.
- `video_late_start`: only after such a login replay, or a listed text from before the
  plan; for that text, read admission for the end of the replay here and in the next
  entry. The recorder wrote no frame between the end of the replay and the trimmed
  copy's usual start, so the copy
  starts at the first later frame. A frame from before the end can still show the
  login screen or the listed text, so it is never shown, and a screen that stayed still
  after that is missing from the copy until its first change. This line gives both
  moments, measured from the recording's start, and appears only when there is a copy.
- `video_frame_not_held`: such a login replay or text came first and QaReN found no frame
  recorded between its end and the last row, as when the plan only checks a
  still screen. The same holds when the last row ended sooner after the replay than
  the recorder took to start: a later frame can then come from after that row, and
  this line says so. The last recorded frame can still show the login screen or the
  listed text, so it is not shown. The copy is then one second of the first plan line's
  own screenshot
  that was taken wholly after the replay, and this line names the plan line. A
  screenshot is used only when the run's [video verdict](#video-publication) is
  eligible, the row's timing proves when it was taken and no listed text keeps it back.
  Without one, the status is
  `unavailable` with `videoReason` `no-frame-after-login`, or `no-admitted-frame` for a
  listed text. When QaReN could not read
  the recording's frame times, this line says so, no screenshot is used and the reason
  is `trim-failed`, as it is when the screenshot could not be made into a clip.
- `video_file`: `media/video-published.mp4`, only when the status is `available`
  and that file exists.
- `video_policy_verdict`: present only with `video_file`. It is the effective
  [media policy](#video-publication)'s privacy verdict for that file alone
  (`eligible`, or a withheld value with the reason that `report.md` gives and
  `keep this file local`), not permission from `qaren publish`.
- `video_next_step`: when there is no video, what to change: shorten or split the
  plan, install ffmpeg and ffprobe, record runs with runtime inputs (this requires non-strict rules, a TEST-PII-only
  inventory, and private output mode off; a standard run uses non-strict rules with
  no video key or with video: non-strict; keep real secrets classified as SECRET), use an API 34+ emulator, add a step
  after the login that changes the screen, or run the check again. A refused walk
  (`walk-refused`) has no such step, because another refused walk gets no video either. When the privacy
  verdict would keep a video of such a login run local, it names that cause first. When the
  app's process changed or could not be read (`videoReason` `interrupted`), it follows from
  what happened: read the app's crash log, record a plan that does not restart the app, or
  report the gap to QaReN; `report.md` names the event and its plan line.

The stderr summary prints the `video:` and `video file:` lines. Recording adds a
recorder process and an encode and trim after the walk (each ffmpeg step is
limited to 900 seconds). An encoded file over 100 MB is reported as `too-large`;
the full and trimmed files coexist, and an oversized `media/video.mp4` can remain
when its size reduction fails. Recording is
best effort: a recorder, ffmpeg or trim problem never changes the verdict or the
exit code.

### Host samples in run reports

`check`, `pr` and `prepare` receipts include `host.start` and `host.end`,
including refusals before setup; command-line errors and failures
opening the state directory occur before sampling. Each sample contains
`load_1m`, `cores`, `free_bytes`, `available_bytes`, `total_bytes`, `pressure` (`normal`, `warning` or `critical`)
and `swap_used_bytes` when readable. Linux pressure follows the same available
memory estimate as doctor; macOS preserves the system pressure level.
Unreadable values are absent, never replaced with zero.

The start sample precedes setup commands; the end sample follows teardown and
any PR-worktree removal. On macOS and Linux, each sample uses two commands, each
limited to three seconds, without doctor's CPU-idle sampling or its one-second
wait. Other hosts have empty samples. Missing or malformed statistics do not
change the run's verdict. Cancellation can leave the end sample unavailable.

The local `report.md` includes one line with both samples, including free and
available memory and swap in GiB; unreadable values say `unavailable`. For a
walked run, host load appears in the receipt's `host` samples and that report
line, not in the refusal detail. A refusal without a walk ledger includes the
end host state in its detail when load reaches the logical CPU count or memory
is constrained, except `HOST_UNDER_PRESSURE`, which already names its admission
reading or the missing private terminal, and an Android device that ran out of its own memory (`subreason:
device-low-memory`), which the host's load does not explain. These end samples
are observations, not a diagnosis of the refusal's cause.
Refusals before a run directory exists carry the samples in the receipt only.
`qaren publish` does not include these samples in PR comments or descriptions.
Sampling starts no device or service and introduces no cleanup resource.

For each finite build command, the receipt records
`outcomes["build_host_peak:<command label>"]` and the local report includes
a `Host during <command label>` line. QaReN reads the host in-process at
build start, every five seconds, and when the command ends. The line shows
peak one-minute load and logical CPU count, the worst memory pressure,
estimated seconds at warning and critical pressure, and maximum swap growth
from the start in GiB.
Unreadable measurements say `unavailable`. If no measurements are readable,
the outcome is omitted. This covers iOS builds, Gradle builds in `check` and
`pr`, and finite Expo prebuilds. The `prepare` route that runs
`expo run:android` for build and Metro has no build peak measurement.

Right after the start sample on macOS and Linux, the run checks the
[emulator helper processes](#emulator-helper-processes). Each finding is recorded
in `device_helpers` with `name`, `pid`, whole-percent `cpu`, `class`, `outcome`
and the `signals` sent (`TERM` or `KILL`). Outcomes are `listed`, `stopped-term`,
`stopped-kill`, `survived-kill`, `left-alone` or `unknown`. Older receipts without
the additional fields remain readable. No helper path or command line is stored.
`report.md` gains one line naming each finding and outcome. With no findings,
the array and report line are omitted. Command-line cleanup records the same
facts in its receipt; dependency-cache cleanup does not inspect helpers.

### Waiting for memory before a native build

Before a native build claims its build lock, `check`, `pr` and `prepare` take
an admission sample. A run that reuses its build takes no admission sample.
Memory is constrained when
pressure is `warning` or `critical`, or less than 4 GiB is available. On
macOS, when the kernel reports `normal` pressure, the build waits only while
a readable sample shows 2 GiB or less available, and goes on when available
memory is unreadable; Linux keeps the 4 GiB rule even at `normal`. Load
alone never makes a run wait or refuse. A constrained host waits in the
`host_wait` stage (code `memory_low` or `memory_critical`), polling every
5 s with one 10-minute allowance per build admission, including probe time.
The final sample can overrun that allowance by up to 6 s (two 3 s probes).
`check` shows the wait as `host-wait` in its live progress.
The initial admission runs before the build budget starts. A build queued
behind the platform lock or the machine slot (`native-build-slot`) rechecks
memory at most every 5 s while the allowance remains; these checks share the
same allowance, and their actual duration is excluded from the build budget,
including the iOS build window the slot is claimed in. Once the allowance is
spent, a queued build takes no further samples. A recheck in the slot queue
keeps the platform lock, as the slot wait itself does. Lock contention itself
still counts against each wait's own `deadlines.build_seconds` bound; the
platform lock wait is outside the build window and the slot wait inside it.
When memory recovers the build goes on. When memory is still constrained
but not critical when the allowance is spent, the build goes on with its
remaining build budget.
Memory still constrained after 10 minutes, with a readable final reading of `critical`
pressure (macOS level 4), refuses `HOST_UNDER_PRESSURE` (exit 4). The refusal names load, available memory,
pressure, swap and the time waited, and says to re-run once pressure clears.
The pending command claims no build slot and does not start; earlier build
commands in the run may already have completed. A run that already holds
resources, such as an iOS device, names `qaren cleanup` as its next action,
as for any other refusal after allocation. Linux has no critical level, so a Linux host
waits but never refuses. An unreadable first sample never waits or refuses.
During each wait, a reading counts only when it reads every memory signal
(pressure and available bytes) observed so far in that wait, including newly
readable signals. A probe that fails or times out keeps the last full
reading and the wait goes on within the remaining allowance. An incomplete final reading
goes on to the build instead of refusing. An
unreadable first sample, a wait that recovered and a wait that went on
constrained each leave a `host_wait` note in the receipt's `outcomes` and a
line in `report.md`; the refusal's numbers are in its `failure.detail`. The stage event carries no host
numbers. `qaren watch` shows a **Host memory** row only for a run that waited:
`waiting <time> (<code>)` while it runs, timed from the event, then the
outcome; plain output prints `Host memory: waiting (<code>)` when the wait
starts and the outcome when it ends.

### Android runner provisioning

An installed release runtime carries the runner's two APKs in
`runtime/android-runner-apks/`, and its `runner-manifest.json` records their
SHA-256 hashes and byte lengths (`androidRunnerMode: embedded`). Before starting
instrumentation, provisioning checks that both files are regular files of the
recorded length and hash, and checks again after reading them. A missing,
linked, resized or changed APK, or a manifest that does not name exactly the two
APKs for this runtime's version, refuses `DEVICE_UNAVAILABLE` with `subreason:
runner-artifact-unavailable` before anything is installed. That runtime never
falls back to building the runner; reinstall the release, or extract the
verified tarball again into a new directory. Do not edit the APKs or their
recorded hashes.

A source build (`<version>-dev.<commit>`, packed with `--local-android-runner`)
and a source checkout build the runner from the shipped source instead: Gradle
refreshes the main and test APKs, which needs the Android SDK and a JDK on PATH;
unchanged source uses Gradle's incremental build. A release version cannot be
packed that way.

That build runs once per run, before launch admission, so the attach deadline
(`deadlines.attach_seconds`) does not include it, unless the session open has
to build again (see below). It counts against the walk
budget under its own bound: 600 s, or less when the walk is short, so that at
least half of the walk left (up to the attach budget) stays for attaching the
app. A device held by another automation driver refuses `BUSY_FOREIGN_FLOW`
before the build starts. A failed Gradle run refuses `ANDROID_RUNNER_BUILD_FAILED`
with Gradle's message, and a build that reaches its bound refuses
`ANDROID_RUNNER_BUILD_TIMEOUT`, naming the phase (driver check, fence wait or
Gradle build), the bound, the time spent and the last Gradle task seen; both are
`CORE_REFUSED` refusals that end the run before the app is attached. Before a
timeout refuses, QaReN stops its own Gradle processes. It then releases the
outputs lock once they are proven gone, or keeps its hold marked as retained
when they are not (the outputs lock below says when a later run may take it); a
wait on another run's lock leaves that run's hold untouched. Once preparation
returns, and only when the run's private-output rules let it log, `core.log`
records one line, `android-runner-build status=<built|embedded|deferred>
seconds=<s> ended_at_ms=<run-relative ms>`; a refusal records none, and
`qaren check` progress lines do not show it.
The session open then installs the pair it built without running Gradle again
(`android-open gradle=skipped` in `core.log`) only while both APKs still hold
the exact bytes that build hashed; otherwise it runs Gradle inside the attach
deadline as before, and so does a rebuild of a stale runner. A runtime that
embeds verified runner APKs builds nothing and starts no timer; a packed local
build without them still runs Gradle.

Either way, provisioning then compares the APKs' SHA-256 hashes with both
installed packages. It reuses only a matching pair; a mismatch or unreadable
installed identity reinstalls both expected APKs. Package versions and the
launch-supplied runner version do not prove freshness.

`am instrument` exits 0 even when Android's low-memory killer ends the runner, so
when the runner's instrumentation exits before it answers, QaReN reads the
runner's newest process exit record (`dumpsys activity exit-info`, Android 11
and later) with the device's clock and memory, in one shell read repeated up to
four times while the record is not yet written. A record from this start with
reason `LOW_MEMORY` refuses `DEVICE_UNAVAILABLE` with `subreason:
device-low-memory`; the detail names the device's total and available memory,
and the next action says to give the emulator more memory (`-memory 8192`, or
`hw.ramSize` in the AVD's `config.ini` and a cold boot), since more host memory
does not help. Any other reason, an older record, an unreadable clock or an
older Android keeps the `RN_ANDROID_RUNNER_DOWN` refusal. The read takes no
logs and no app data. Owners:
[`android-runner-exit`](../qaren-core/src/domain/android-runner-exit.ts) and
`startAndroidRunner` in
[the Android runner client](../qaren-core/src/runners/qaren-android-runner-client.ts).

A phone keeps the stopped runner pair after a passing run (see
[Android cleanup](#check-a-plan)), so the next run on that phone with the same
runtime reuses it without installing. To remove the pair, run
`qaren cleanup --remove-runner --device <serial> [--json]`. It borrows the phone
like a check, takes the same device lease and `usb-<serial>` claim before it
touches anything, stops only `dev.lykhoyda.qaren.androidrunner` and
`dev.lykhoyda.qaren.androidrunner.test` with read-back, uninstalls exactly those two
and proves them absent, then releases the claim and the lease. It refuses an
emulator serial, a held lease (`DEVICE_BUSY`) or a claim held elsewhere
(`DEVICE_CLAIM_CONTENDED`) without stopping or uninstalling anything. It never
touches the app under test, device settings or the adb server, apart from
starting one when none runs, as a check does. Its receipt names a
`remove-runner-<time>` run id; when a leg stays unproven, it keeps the claim and
the lease and `qaren cleanup <run-id>` finishes the removal.

The runner apps are `dev.lykhoyda.qaren.androidrunner` (QaReN Android Runner)
and `dev.lykhoyda.qaren.androidrunner.test` (QaReN Android Runner Tests).

An outputs lock in the resolved Android runner directory covers refresh, hash
comparison and both installs; stale-retry APK invalidation takes the same lock.
On a source build the refresh and its hashes are one hold of that lock before
launch admission; the session open takes the lock again for the hash comparison
and both installs.
Retries acquire the existing
rebuild-budget lock first, then the outputs lock, without changing the budget
or its cleanup transitions. Instrumentation and the walk run after the outputs
lock is released. Source worktrees with separate runner directories have
independent locks; callers sharing an installed runtime or an explicit runner
root share its lock (see
[runner directory resolution](../qaren-core/src/runners/runtime-paths.ts)).
The `app/build/.qaren-apk-lock` SQLite fence records the owner PID, process
birth identity and process group, independently of the rebuild budget. A
contender waits while that owner is proven alive, reporting its identity and
the fence path; the existing 15-minute bound remains a hung-owner backstop
(`ANDROID_RUNNER_APK_LOCK_TIMEOUT`). An owner that three readings in a row cannot
settle, retained cleanup while the owner remains alive, or surviving orphan writer
group refuses without waiting, with `ANDROID_RUNNER_APK_LOCK_UNPROVEN`. Both
refusals identify the fence and owner and provide verification/recovery steps.
A run that cannot read its own identity in three readings refuses with the same
code before it opens the fence. That refusal names the reading step that failed
and no owner, because there is none to stop.

Cancellation or a forced subprocess stop triggers cleanup of the core's own
provisioning group children; ownership is released only after they are proven
absent. A process reading that fails or takes over 2 seconds is repeated until the
cleanup's 30-second bound; past it, the lock stays retained. On macOS, a process
that is still ending counts as absent once the kernel no longer gives its identity.
Provisioning uses a single-use Gradle daemon
and in-process Kotlin compilation, so no persistent build daemon owns these
outputs. After a crash, the next start reclaims only when the recorded owner and
its process group are proven gone; it never takes over by age or PID alone.
If shutdown cannot be proven, keep the fence. Verify the recorded owner and
its group with `ps` and stop only their Gradle/adb writers. If cleanup retained
the fence, the recorded owner must also exit before a retry can reclaim it;
stopping its writers alone does not clear retained ownership. For a corrupt
or legacy empty-directory fence, prove all provisioning callers and writers
for this runner directory stopped before removing that fence and any SQLite
sidecars. Separate runner directories remain independent.

A runner build is signed with the debug key of the Android user home that built
it. Runner apps left by another host or another working home
block the install when their signing key differs (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`),
as does a newer runner version (`INSTALL_FAILED_VERSION_DOWNGRADE`). On physical
Android devices and emulators, provisioning then replaces them once on the
selected device: it confirms the runner is stopped,
uninstalls `dev.lykhoyda.qaren.androidrunner` and
`dev.lykhoyda.qaren.androidrunner.test`, proves both absent with
`pm list packages`, installs again and writes `runner-apps-replaced
reason=signature|downgrade` to `core.log`. It removes whatever is installed under
those two names, which hold no user data; the device lease is local to this
host, so another host driving the same device at the same moment is not
excluded and is unsupported. A surviving runner, an unproven removal or a
second failed install refuses `DEVICE_UNAVAILABLE` with `subreason:
runner-install-blocked`, the original install reason and the failed replacement
step's cause, and manual removal as the next step, to take only if nothing else
is using the device. The walk's advisory scan on the borrowed device refuses
`BUSY_FOREIGN_FLOW` with the process scan's message when another UIAutomator or
agent-device process runs there (`adb -s <serial> shell ps -A`). The scan does
not recognise every driver and fails open when `ps` cannot run, so borrow a
device no other automation uses. The separate [fresh-install admission](#fresh-install)
must succeed before app reset.

On a device with Google Play, Android hands every `adb install` to Google Play
Protect's verifier and `adb install` waits for its answer. When Play Protect
asks to send an app for a security check while QaReN installs its runner (on a
phone this happens on the first run, and again after a run that did not keep the
runner pair), QaReN answers the prompt itself by default. It reads only the focused window over adb;
when that window is the Play Store's `PlayProtectDialogsActivity`, it reads the
prompt's controls with `uiautomator dump` and presses "Don't send" once, only
when exactly one control carries that label and a send control sits beside it.
In the same command as the tap, the device checks that the same prompt window
is still in front and reads it again, and taps the centre of the "Don't send"
label only if it is still the one such label and in the same place. QaReN then
waits up to 3 seconds for the prompt to go. It never presses a send control or
any other control, changes no Play Protect setting, takes no screenshot and
keeps none of the prompt's text; the dump file is removed from the device at
once. It shares the [run's prompt allowance](#android-play-protect-recovery)
and writes
`play-protect: pressed prompt=<n> at=<x>,<y> during=<look|install>` and
`play-protect: declined prompt=<n>` to `core.log`. A prompt it cannot answer
(labels in another language, another kind of Play Protect prompt, a device it
cannot read, a press the device rejects, a prompt that stays, or a fifth
prompt) while it holds the runner install stops that install at once and refuses
`DEVICE_UNAVAILABLE` with `subreason: play-protect-prompt` and the reason in the
detail, instead of running out the attach deadline as `CDP_NOT_CONNECTED`. The
install guard leaves a prompt that holds no install in front and logs
`play-protect: left prompt`. Only the English labels are recognised.

With [auto-decline disabled](#android-play-protect-recovery), QaReN does not
read or press the prompt's controls. A runner install waits for the operator
within its existing deadline. If the prompt still holds the failed install,
QaReN reports `DEVICE_UNAVAILABLE` with `subreason: play-protect-prompt`.

Plans contain a `## QA` section, named `###` blocks, numbered actions and
`✓` checks. See the executable
[literal](../qaren-core/test/fixtures/plans/literal.md) and
[phrase](../qaren-core/test/fixtures/plans/phrases.md) fixtures and the
[parser](../qaren-core/src/qa/plan.ts) for accepted grammar.

Check recognizes `Keyboard Enter` and `Keyboard Done` as standalone numbered
steps, ignoring case. A plan containing either step refuses at preflight, before
Check selects, boots, builds or installs anything on a device, with `CORE_REFUSED`
carrying `KEYBOARD_ENTER_UNAVAILABLE` on Android or
`KEYBOARD_PLATFORM_UNSUPPORTED` on iOS. No earlier step of the plan runs. Use a
Tap on the app's own submit control in the plan. Any other numbered step that
starts with the word `Keyboard` refuses `PLAN_UNPARSEABLE` at that line.

Quoted press and fill targets resolve observed labels or test IDs locally. A Fill also accepts an input's
React placeholder. For an unnamed positional input on iOS, dispatch uses one additional
bounded React confirmation read to re-confirm that placeholder against the live tree
and the sole native input of a complete snapshot. Its positional ref, native type
and frame must still match the captured input. An empty native input without an ID
or label receives that name only with complete native acquisition and React coverage
and attested host evidence proving a sole native input and a sole React input host,
including ordinary captures without platform presence.
Separately emitted React layers count as one input only when they attest to the
same single input host. A non-wrapper layer must supply the placeholder; other
layers may omit it, but any placeholders they expose must agree.
A second native input anywhere in the capture, including off screen or hidden,
keeps the placeholder withheld; no competitor exclusion is performed.
When React coverage is unknown or incomplete, a missed Fill with one unnamed
on-screen input reports `evidence-incomplete`, names that coverage class, and
suggests targeting the field by test id. Quoted targets count distinct identities
before kind, disabled, hittability or offscreen eligibility checks, subject to the
identity and reach proofs below. Two or more remaining matches refuse with
`TARGET_AMBIGUOUS`, without a Jev tie-break. Positional words, as in
`Tap "Save" at the bottom`, never pick one of them: that line refuses before the run
([one quoted target per line](#one-quoted-target-per-line)). For a press, nested-match collapse runs first; a
press or fill then narrows the count only on proof of what a user can reach.
A press counts an outer match as the innermost same-label match inside it when
the matches inside it form one chain by native ancestry, the innermost is a
pressable control, hittable, enabled and on screen in the same window, strictly
inside the outer's frame, and the outer is either a control itself (a button,
switch or link, with or without a press handler of its own and whatever else it
holds, such as a full-screen backdrop around a sheet's close button) or a wrapper
whose React host, anchored by its own unique testID, has no press handler and
holds nothing but that chain. A tap on the innermost control lands inside every
match of the chain. A labelled container of unproven role, two same-label
branches inside one outer, and an inner control that is offscreen, disabled or
not hittable never collapse, and the outer match is never chosen. When a quoted press or fill still has multiple matches,
a match whose whole frame is off screen, outside its list's
clip or under the keyboard is set aside unless it is nested with another match; a
later window or an inferred overlay sets nothing aside. On iOS, when every remaining
match is uniquely identifiable, the first four are considered for a read-only live
hit read inside the observation's expiry, skipping nested candidates; only
`not-hittable` sets one aside. Partial exposure or missing geometry alone never
excludes a candidate, nor does an unavailable or late read. A frame contradicted by
its own on-screen descendant proves no reach and cannot set a candidate aside
without live evidence. If all candidates are
set aside, the step refuses `TARGET_NOT_FOUND`. The refusal marks a candidate
"nested inside candidate N" and lists each one set aside with its reason;
the row records `collapsed` and `candidateExclusions`. These selection facts survive
clearance scrolling and retry attempts. Outside fills,
a React-only element whose testID equals the quoted value is not counted while a
native element carries that testID, so a quoted press, wait or scroll reaches
the native element; remaining native duplicates follow the counting rules above.
A fill counts text-entry candidates plus every element carrying its testID, so a form label
naming an input is not a twin, while a button sharing the input's testID is. A
React-only projection collapses into the one native input only when complete
React host evidence and digest ancestry prove it represents the same input host:
either its composite ancestor forwarding the same testID, or the host entry left
after the native input joined that ancestor. With no native input, React-only
composite wrappers proven by the same ancestry to contain that same input host
(whatever role their handler props suggest) collapse into the one React-only
input; a fill then reaches it only through an eligible observed pressable
wrapper, and refuses `TARGET_NOT_FOUND` without one. A separate element sharing the
ID remains a twin, and each ambiguity candidate is listed as native or
React-only and, where proven, as a wrapper of an input, as covered by the
[forwarding-proof tests](../qaren-core/test/unit/qa/identity.test.ts). A merged composite
input keeps its placeholder for quoted fill resolution. The refusal is terminal:
it is never recovered, retried or re-walked, including when a handler finds twins
at dispatch. Stored-selector resolution follows the [saved-block contract](#saved-blocks). A text element
that is the sole text descendant of matching labelled ancestors links to the
nearest action candidate: enabled and either hittable or offscreen for scrolling.
If none qualifies, it links to the nearest same-label button, link, switch or
control with supported press semantics, even when disabled or not hittable.
A quoted press then reports that control's eligibility instead of twin ambiguity;
an untyped child needs text provenance to collapse.
On Android, this also applies when an ancestor has other text descendants but
exactly one same-label heading re-kinded from `other` to `text` by the
[native heading fact](#plan-checks-and-screen-evidence), as on a titled card.
When that candidate is among the matches, the text and other same-label ancestors
collapse into it, including layout and press-capable but non-hittable wrappers.
This applies to quoted presses and stored text-selector replay; it does not grant
native tap eligibility to a wrapper. A differently labelled heading stays distinct,
and a heading's own unique testID still names that heading. A native container without a
testID that encloses (by tree or frame) exactly one same-label action candidate is
that control's echo only when native presence proves its label comes from descendants.
With the same proven descendant provenance, quoted label presses can also collapse
an identified native container into a smaller, enabled, visible, hittable descendant
control when tree ancestry, frame containment and whole label segments agree.
Quoted label presses first use an ordinary capture with the full native privacy
admission. A potential merged-label container candidate then requests label
provenance metadata only for the named candidates. This read takes no screenshot,
reads no React tree, and cannot authorize media or replace the ordinary privacy
observation. It retains that snapshot's references, generation and dispatch
expiry. The native provenance deadline is 1.5 seconds earlier than the walker
deadline, leaving time for samples or timeout diagnostics to return. Both native
producers re-read the named candidates and require them to match the ordinary identities and agree across their last two samples; changes to unrelated
nodes do not invalidate that agreement. On iOS, candidate indices and parent
indices use the ordinary snapshot's retained filtering and deduplication options,
rather than raw-tree positions. iOS sample stability compares label source,
parent link and frame; ordinary identity guards remain mandatory for every candidate.
Candidates with an identifier or their own label also require a live hit check.
A candidate with neither is identified by the baseline guards across both samples,
because its live query would match every such wrapper. Unrelated value or enabled-state changes between samples
do not invalidate provenance. Only an explicit `deadline-clean` native outcome
can enable containment fallback before the ordinary observation expires; exactly
two native candidates can then resolve by strict frame containment: one enabled, visible, hittable interactive control inside one
non-interactive container (such as Other, group, cell or scroll container). Both
frames must be finite, and every inner edge must lie strictly inside the outer
frame. Distinct twins, two interactive candidates, additional candidates and an
unhittable inner candidate remain `TARGET_AMBIGUOUS`. A fallback requires bounded
direct-label facts from the producer and no direct outer-container label in any
completed sample; a direct inner-control label is allowed. Each producer emits
`deadline-clean` only when its between-sample polling deadline expires after a
complete checked sample. Root reads, partial enumeration, live-read timeouts,
legacy `deadline`, missing and unknown outcomes cannot enable fallback. Available
provenance keeps its existing authority; identity/process mismatches and expired observations do
not use the fallback. Other missing or changing candidate provenance fails as
`TARGET_AMBIGUOUS`, with no press and no `PRIVATE_INPUT_CAPTURE_UNKNOWN` from the
metadata read. Ordinary privacy failures
still refuse that capture. A subsequent ordinary capture must pass admission
before screenshots can resume. A private `label-provenance` diagnostic records
whether a read was requested, the sample count, candidate index, differing field
names, deadline state and a fixed outcome code, without labels, identifiers,
values or pixels; unavailable counts and deadline state are `null`. These events
are retained in `core-diagnostics.jsonl` even without runtime inputs. A containment
fallback retains the `deadline-clean` outcome and records `resolvedBy: containment`;
a quoted wait or scroll-until can also confirm one on-screen native container carrying a
whole comma-separated label segment on an ordinary capture without requesting candidate provenance.
Segment matching trims surrounding whitespace and preserves case; substrings within a
segment do not qualify. This requires complete native coverage on the app surface,
a finite positive frame, no secure or value-derived label, no keyboard or overlay
covering the target, and no contradictory provenance or visibility. Stored exact
selectors do not use this fallback. An enclosing
container with the same full label as an enclosed matching container is collapsed
when its label source is absent or descendant-derived, even if it has its own
identifier. Matching siblings, differing full labels and observed contradictory
provenance still refuse as `TARGET_AMBIGUOUS`. This confirms visibility only and records
`resolvedBy: aggregate-visibility` without labels or references;
it adds no provenance and does not change capture comparisons or media admission.

Unique quoted targets that ordinary capture resolves need no provenance read.
Post-action effects use the ordinary projection on both sides of a quoted press,
so metadata alone cannot prove navigation or an alert callback. Semantic
phrase-action readbacks retain their existing full presence and privacy admission.
Available direct or none label
provenance keeps differently framed candidates distinct. A native ancestor and
hittable descendant with the exact same label and frame are one tap target and
resolve to the inner control without a provenance read, including repeated merged
labels. Multiple distinct children remain ambiguous.
Android's blank containers with proven descendant provenance acquire a bounded label
from visible observed children during screen projection; input and secure content
is excluded, and a container's own label is never reclassified.
An explicit identifier selector still names the container. The
[container regression tests](../qaren-core/test/unit/qa/target-container-miss.test.ts)
cover these boundaries on both platforms through target resolution and `runPlan`.
When nothing matches exactly, a quoted press target equal to one whole
comma-separated segment of exactly one actionable element's merged label (for
example `Item 2` in `Item 2, Status 2`) names that element; two such elements
refuse as ambiguous. A label-only native row keeps its accessibility-label
evidence even when its React role re-kinds it. Separate controls in distinct
subtrees with the same label still refuse as ambiguous. The
[label-echo tests](../qaren-core/test/unit/qa/label-echo.test.ts) cover these cases.
The refusal lists
each candidate without its label or value: kind, testID or `no-id`, and the
rounded frame.

For an ordinary quoted Tap that refuses on a label shared by caption text and a
control, QaReN suggests quoting the intended control's unique testID. A
provably passive caption is reported with the `static-text` exclusion reason.
An ordinary target-not-found refusal for a comma-delimited quote receives the
same advice only when a fully observed, visible label holds the quote's
comma-separated parts as consecutive segments of a longer label, ignoring
whitespace differences. This reporting leaves the action's candidate
set and standard recovery in place.

### Text hidden from accessibility on iOS

When a quoted Tap target is absent and interruption recovery takes no action,
QaReN can resolve one exact hidden text or hidden child's testID to its containing
button. The same admitted read must prove one hidden host, its nearest non-hidden
pressable with its own unique testID, and one associated native button that is
enabled, hittable and on screen; the hidden host's frame must fit inside the
button's frame. QaReN rebinds that button on the next read before pressing it.
An executed press spends that line's one-tap allowance, including later retries
if the text becomes accessible. A passing step stores the button's testID rather
than the hidden child's identity.
A press still needs the usual verification; dispatch alone does not pass the step.

When the button has neither a label nor a testID, only the hidden text's exact
words can name it, not a hidden child's testID; its frame is the only tie. The
read must hold exactly one native button whose frame equals the button host's
frame, and that button must have no label and no identifier and must be observed
by the read. Every native button at that frame is counted, including labelled or
identified buttons and those whose presence was not proven. Every window is
counted, each under its own origin. A compatible non-button native node at that
frame is accepted only when it is an ancestor of the button in the native tree;
a sibling or a node in another window stops the press.
No other pressable host may have that frame,
and no pressable inside the button, hidden or not, may cover its centre, where
the tap lands. React's own hit test at that centre must also reach the button,
so nothing painted over it, and no sibling of unknown paint order, takes the
tap. For this frame-only proof, the centre hit test treats a non-text host without
a measured frame as a possible interceptor, including when its paint position
is unknown. A measured descendant that takes the hit decides it before its
unmeasured parent; an unresolved hit cannot authorize a press.
Every pressable host must have a measured frame, except inline text
spans, which are never measured. An unmeasured pressable inline span inside the
button, in text whose frame overlaps it, or without a measured containing text
also stops the press. That press has no identity to find again, so QaReN takes a
new full read just before each press, proves the button
on it again, and presses that read's element. If the proof no longer holds,
nothing is tapped. The runner cannot re-check an unnamed element at the moment of
the tap, so the proof on that read stands in for it. A passing step stores no
selector, so its block is reported not saved and later runs walk the step afresh.

Partial clipping alone does not prevent a press: an observed, hittable button
whose centre is clear and on screen can still be proven and pressed without a
scroll. When the press proof fails, clipping by its scroll area or a centre hit
on a host outside the button can still locate it. The frame tie, hidden-text
containment and enabled-button checks must still hold. Clipping can locate it
even when the centre hit is unresolved; unknown presence or a failed hit test
alone does not locate it. Locating allows a scroll, never a tap.
QaReN then sends the step's one clearance scroll from the button's own scroll
area. When the button's centre lies outside that area, the button gets the same
scroll a named element in that place gets: toward the area, within its visible
part, with no free-ground check. This holds even when something is also drawn
over the centre. A drag is not a tap, and the full proof still guards the press.
When the centre lies inside the area but something is drawn over it, the scroll
runs under the usual free-ground checks. A view outside the list that crosses
the top or bottom edge of that area, such as a fixed row reaching a few points
into it, is trimmed off first. Both the proof's React touch owner at the centre
and any separately associated native cover count, including text or a
non-hittable view hidden from accessibility. These trims use
the original band edges in one pass, so the drag starts and ends on free ground.
A view across the middle of the area or across both its edges, or an area left
lower than 50 points, still withholds the scroll. After the scroll, QaReN takes a settled full read and proves
the button again; only then does it press, once. A step gets one such scroll,
including across recovery passes, and a runner refusal of the press after it
ends the step. When the button is still not proven, or no scroll is allowed,
nothing is tapped and the failure names the cause the read shows first: cut off
by its scroll area, or its centre under another element, with "after one
scroll" when the scroll was sent, or why no scroll was sent (no scroll area
holds it, or no part of its scroll area is free). The app change comes second.
The run log records each such decision as a value-free `located-clearance` note:
whether the button was located, the cause, the path taken (offscreen or
covered), whether a scroll area holds it, the band and direction of the drag, the trimming views by kind and frame (including
cuts from the shared clearance check), and why it was withheld. A card that
needs two scrolls is refused, so the plan adds a scroll step before the Tap.

Without that proof, QaReN does not tap through the hidden text. When the current
line's latest admitted read proves the hidden text, a failed Tap, quoted Wait or
literal check explains that the app hides it from accessibility. When known, the
failure identifies its containing button by frame and testID and suggests the
button's own label or testID, or adding an `accessibilityLabel` in the app.
Hidden text alone never makes a Wait or literal check pass. This fallback does
not support Android or a testID button inside a popup, and a text carried by more
than one hidden element presses nothing. The
[hidden-text walker tests](../qaren-core/test/unit/qa/hidden-text-walker.test.ts)
cover the tap and failure behavior.

### Occluded taps and focus

On iOS, a quoted Tap whose target is proven absent (`TARGET_NOT_FOUND` carrying
`missing`) gets one keyboard-dismissal attempt before failing when the keyboard is
visible, the app is in front, and React capture proves no presented modal. Only
after an otherwise eligible absent-target refusal does QaReN request an extra
capture with React typography for modal proof, then recheck target absence,
keyboard visibility and the front surface before dismissing. This uses the keyboard
guard's dismissal chain described below, without a native platform-presence read.
QaReN takes fresh settled captures after dismissal and resolves the target
again on the same attempt, acting on the resulting screen: blurring the field can
validate or navigate in the app. This path records `keyboardCleared` only when the
dismissal reports a successful tier and the settled capture explicitly reports
`keyboardVisible: false`.
The absent-target dismissal allowance survives recovery retries and is spent at
most once per plan item; it also prevents another keyboard dismissal in that attempt.

If the target is still absent, the failure adds “the keyboard was hidden and the
target is still not found” when the fresh capture proves it hidden, or “the keyboard
could not be hidden” otherwise. Authorization of the dismissal counts as dispatch;
ordinary missing-target recovery still requires proof of a separate surface.
This path does not run while the step's own first [launch-target wait](#step-recovery) is armed,
after another keyboard dismissal in the attempt, or without proof that no modal is
present. Disabled or otherwise ineligible targets, candidates all set aside,
name mismatches, ambiguity, stored-selector replay misses, system dialogs, Fill
and Android keep their existing paths. `RN_KEYBOARD_GUARD=0` disables this clearance.
The [absent-target regression tests](../qaren-core/test/unit/qa/keyboard-absent-target.test.ts)
cover these boundaries.

iOS can leave a button out of its list when the button stands in a view without a height,
also when a person sees it. A Tap on such a button fails with `TARGET_NOT_FOUND`.

For a resolved quoted iOS Tap, a runner `KEYBOARD_DISMISS_FAILED` refusal with
`mutation: none` can use the same per-item allowance. QaReN dismisses the keyboard,
settles the original target, and resolves again. A different identity or a frame
that changes after settling refuses the Tap. The pixel baseline is taken again
after dismissal so keyboard disappearance cannot count as the Tap's effect. A
second refusal keeps the runner's reason and adds “the keyboard covers the target
and could not be hidden”. Proactive row-choice clearance also spends this allowance,
so a subsequent keyboard refusal fails without another dismissal. Live-hit presses,
recovery and dialog presses,
`KEYBOARD_RELAYOUT_REQUIRED`, and refusals without proof of no mutation retain
their existing handling.

Before an iOS tap or exact fill, the runner resolves the retained target by
native type and identifier (or label when unidentified) in the same snapshot
generation. A unique live match whose frame no longer approximately matches
the retained frame refuses with `TARGET_MOVED_BEFORE_DISPATCH`, mutation `none`,
and no tap or typing; the refusal records both elements' frames (x,y,w,h),
type, label length, whether each has an identifier, and whether their labels
and identifiers match (never label or identifier text), their delta and the
1 pt tolerance. A label-only target retained as the label inside its control
may resolve live to that control: it agrees only when the same-type,
same-label owning ancestor in the retained snapshot contains the label and the
live frame equals that owner's frame; the tap goes to the unchanged point. A later
screen change cannot turn a proven no-mutation refusal into a passing action.

For a planned Tap whose first readback leaves its effect unproven, QaReN can
observe the screen for up to four seconds and eight extra captures, plus in the
case below one confirming capture, within the remaining run budget. The generic
path sends one Tap request. This includes a
runner refusal that proved the target moved before it tapped. If the Tap could
have taken effect, two consecutive observations of the immediate next plan
item's marker can pass the original Tap with “The planned transition appeared
after the first readback.” When the window's last capture is the first of
those two observations, one more capture at the same 500 ms spacing can complete
the pair. It must finish within six seconds of the window's start (the
post-action settle budget) and within the remaining run budget. Unlike a capture
inside the window, it never passes the Tap on an unplanned system dialog: that
ends the Tap as described below. The marker can be a newly visible literal Check or
quoted Wait, an eligible exact native testID for a quoted Tap or Fill, or a
stable planned system dialog. On iOS the dialog also needs positive app-process
continuity. On Android 10 and later the window in front must belong to Android's
own permission controller, which shows the permission prompts. Its other windows
count too, such as the Permission manager page and the default-app request. When
one of them opens this late, a Tap without effect can pass. A next step that
cannot answer that window fails on its own line. One that can, such as a dismiss
step on the default-app request, passes. Any other planned Android dialog that
appears this late, and any on Android 9 or older, leaves the Tap uncertain.
The next item takes its own observation and runs independently.
A proven Tap, or a Tap that could have taken
effect and whose first readback already shows a new system dialog, does not
enter this window; that dialog reaches the next item's interruption handling.
A Tap on a button of an iOS system prompt never enters this
window either: it passes only on [the runner's proof](#ios-prompt-tap).
When the Tap could have taken effect, an unplanned system dialog that first
appears during the window ends it the same way: the Tap passes without another
send. In a saved login block replayed by
[recovery](#step-recovery), the step that recovery retries is the next item for
the block's last Tap.

If the window ends without that proof, the failure stays on the original Tap
line with one of the five `press-retry-*` reasons below. In a saved login
block, the retried step reports that detail after
`the login block did not pass:`. The receipt records whether the first action
could have taken effect or the runner confirmed it never sent the action. Review the evidence before deciding whether the action
took effect. The `press-retry` diagnostic contains closed outcomes, counts,
and evidence flags; `confirmingRead` records whether the capture after the
window started. Network idle is recorded as unknown.

If an onboarding pager keeps the same Next button and the page turns after
QaReN's first reading, seeing Next again doesn't prove the Tap worked.
QaReN may stop with `ACTION_OUTCOME_UNCERTAIN` without tapping again. Between
the two Taps, add a line for a heading unique to the new page, such as
`2. Wait for "Explore" to appear` or `✓ "Explore"`.

<a id="refused-ios-tap"></a>
When the iOS runner refused the Tap before sending it, the failure in the output,
the receipt and the report also names the runner's code, for example `The iOS
runner refused the Tap: LIVE_HIT_UNPROVEN: deadline. The original action was never
sent.` Only `LIVE_HIT_UNPROVEN` carries a second word, which says why. QaReN shows
only codes and words from its own fixed list, also in a run with secret inputs. It
never shows the rest of the runner's message, because that can hold positions or
text from the app. For any other code the text stays without this sentence.
In this sentence a [runtime input](#runtime-inputs) that only shares letters with such
a code or word does not hide it: a secret `liveLINE9` leaves `LIVE_HIT_UNPROVEN: deadline`
readable. A whole private value is still hidden there, and so is a code or word that the
value contains whole, such as `deadline` in `Deadline-77`; the second word may then be missing.

An ordinary Tap is judged by comparing the screen before and after it. Android's own
text cursor handle goes by itself a few seconds after a touch, and a selection handle
goes with its selection, so a handle that went away is no sign that the Tap worked, in
the first readback and in the window above. A handle that appears counts, as it can be all that a Tap on a
focused field shows, and so does any change of the app's own screen.

For an iOS native-backed button outside an alert, not reported selected, inside
a scroll container no taller than three times the target's height and with a visible enabled button
beside it on the same row, QaReN requires the target to be re-identified as
described below and report selected after the press,
while that identity remains on screen. Identity is kind plus testID when present,
otherwise kind plus label on an element without a testID. If no element
with that identity remains after the tap, the existing screen-change contract
applies, allowing navigation or replacement to pass. The walker also accepts
authoritative effect proof, but the current iOS press adapter does not supply it;
selection readback is the supported evidence for these controls. After the first
post-tap capture, if the identity remains without bound selection or effect proof,
it takes one additional immediate read-only capture for delayed selection
within the pre-tap observation's remaining lifetime: the earlier of 10 seconds
after that capture completes and 32 seconds after it starts. Neither readback
renews this window. While the identity remains, an unrelated screen change or
pixel highlight cannot pass this candidate. Otherwise it refuses `PRESS_NOT_REGISTERED` (exit 4), with
closed `pressEvidence` describing identity/selection uncertainty, outside-target
semantic change, one or two capture attempts, and `heldPress: not_tried_unsafe`.

This is a structural heuristic: capture does not prove horizontal scrolling,
its responder behavior, or a selected-state contract. iOS omits false selected
state, so an invisible successful toggle and a swallowed tap look alike. QaReN
sends no held press or second tap. The refusal does not prove that the app callback
failed. The fixed next action is
`rerun_then_ask_app_team_expose_selection_in_row_list`. The refusal names what
was observed, with N post-tap observations and M milliseconds from tap dispatch
to the final readback. When the tapped control was re-identified:

> The tapped control reported no selected state after the tap (N observations over M ms); one tap was sent.

When it was not (`target_identity_unavailable`):

> The tapped control could not be re-identified after the tap (N observations over M ms), so its selected state was not read; one tap was sent.

After a tap the runner reports as dispatched successfully without error,
React-only entries are excluded from identity matches. Exactly one remaining
match re-identifies the control, even under a new element reference when the
target has a testID; a target without a testID must retain its original reference.
Multiple native matches, or only a React-only entry remaining, leave the control
unbound. A tap not reported as dispatched successfully without error keeps the
stricter rule: exactly one identity match under the same element reference.

On iOS, before tapping a candidate matching the row-choice heuristic above, QaReN
attempts to dismiss a visible keyboard through the keyboard guard's dismissal chain
(a native hide control, then the app's own `Keyboard.dismiss()`). It then requires the
same native target identity and frame across two consecutive captures, excluding
React-only twins from this settle check, re-resolves the target
and taps it once. The row records `keyboardCleared: native-control | js` only when a
dismissal tier reports success and the settled capture no longer reports a visible
keyboard. An unsuccessful dismissal still permits one tap after the target settles;
it records no clearance. A target that does not settle, changes identity or moves
from its settled frame before dispatch fails without that tap.
An unsettled-target refusal lists each capture's frame or `absent`, `ambiguous:N`
or `no-frame`, and the keyboard state after dismissal (`hidden`, `visible` or `unknown`).
`RN_KEYBOARD_GUARD=0` turns this pre-tap clearance off.

The same clearance runs before an iOS Tap whose first touch a scroll view would take.
React Native's `ScrollView` uses a touch only to close an open keyboard when its
`keyboardShouldPersistTaps` is absent, `false` or `never`, and the control inside it gets
nothing. QaReN reads that setting from React, closes the keyboard and then presses once; it
never sends a second press. This covers a control with a JavaScript press handler. A text
field, a key of the keyboard and a control whose scroll view keeps taps (`handled` or
`always`) are pressed with the keyboard open, as before. When the settled capture shows the
keyboard hidden, the step's line in `report.md` and the live progress line say
`the first touch would only have closed the keyboard, so QaReN closed it first`, the
ledger row carries `firstTouchTaken`, and the receipt's `ledger.first_touch_taken` lists
each such passing line. A person has to tap twice there. The note also appears on a row
choice cleared by the rule above when a scroll view would take its first touch.

Neither rule closes the keyboard when QaReN's reading before the Tap recognizes a system
prompt in front of the app.

A line that taps a control in such a scroll view only to close the keyboard now fails,
because the keyboard is already closed and the press changes nothing. The failure says to
delete the line, or to replace it with a Tap on plain text in the same scroll view, such as a
heading, when the next step needs the keyboard closed: that Tap still closes the keyboard and
passes.

When QaReN cannot read the setting, it sends nothing extra. That is so for an
`--installed-app` run, an incomplete React read, a gesture-handler control and a control
without a press handler of its own. A different React Native version whose scroll view does
not pass its touch responder to its native view reads as keeping taps. QaReN has checked
the rule against React Native 0.85.3.

When the row-choice clearance did not run or did not hold, keyboard closure and an unchanged
capture cannot prove the target did not mutate, even when a peer in the same scroll
container reports selection. QaReN preserves `PRESS_NOT_REGISTERED` without a second tap
when the target's selection cannot be verified.

Its ordered
recovery ladder skips held press as unsafe and app/Metro/runner restart, device
restart, native rebuild, and cleanup/fresh prepare as unable to verify the
selection contract. If a capture fault follows a proven send on the refused
plan line, QaReN keeps the press evidence but offers no recovery ladder. Both
`next_action` and `failure.next_action` say to review the evidence without
repeating the action, address any owed cleanup and stop if the effect is unclear.
Without that send evidence, a capture fault makes the later recovery options
available, restricted to owned resources and explicit approval for state loss,
with `reprepare_after_capture_recovery` as the next action. The walker has exited,
so no receipt offers another read within that walk's observation window.
No recovery action runs automatically. Deadline or cancellation returns
`rerun_when_ready`. If teardown retains resources, follow the receipt’s cleanup
instructions. For a sent line with a lost read, review the evidence first.
`qaren cleanup <run> --json` releases owned resources without performing the
ladder's cleanup-and-fresh-prepare rung.
Controls outside this heuristic keep the existing press contract;
unselected controls outside it remain a verification gap.

Outside that candidate, an unproven press passes when the screen changes. On iOS the
keyboard closing is no such change where a scroll view takes the first touch: if nothing
else changed, the Tap fails with `press-retry-keyboard-closed` after the observation
window, without another press. This happens when the clearance above is off or the keyboard
did not close. If something else changed too, or QaReN cannot tell what takes the first touch
and only the keyboard closed, the Tap passes with `UNVERIFIED_PRESS`. An app's own bar
docked on the keyboard leaves with it and is no other change. The screen
comparison includes each control's selected state (the iOS selected trait or Android
accessibility selection), so a selected state appearing or disappearing proves a press,
except in the two `UNVERIFIED_PRESS` cases above. With an unchanged comparison, a successful tap on a control that was already selected
and is still selected under the same element reference afterwards passes with
the evidence `already selected, no change`; the tap is still sent, and a refused or errored
tap gets no such pass.
When that comparison is unchanged and the runner explicitly reports the press
unproven, QaReN can also verify a stable visible change within the tapped
control's bounds, even when it exposes no accessibility state.

Pixel comparison requires one uniquely identified, hittable target outside alerts
and without a covered centre, with the app in front and a known frame. Scale is
either reported by the screen capture or derived from the screenshot and the
single native application root's dimensions in points; a derived scale must
agree on both axes. Before comparing pixels, QaReN re-finds the same target in
the post-tap tree and requires its frame and scale to match the original baseline.
One screenshot immediately before the first dispatch adds about 200 ms per
eligible press. Ordinary retries retain that baseline. The screenshot
follows the read that found the target. After it QaReN reads the tree once,
requires the target at the same frame and scale, and sends the press on that
read. When that read shows the target moved, no press is sent on it. On Android
this can trigger [Play Protect recovery](#android-play-protect-recovery).
When the read shows private content that withholds screenshots, the baseline
is discarded.
Either way the screenshot was already taken. Only an otherwise
unproven press with an unchanged screen comparison that has not passed as already
selected takes two after-shots, 200 ms apart. After both shots, QaReN reads the
tree again and re-finds the target;
a missing or ineligible target, or any change to its scale, x, y, width or height,
withholds pixel proof, including a delayed reflow after the post-tap tree capture.
On an Android display with a density other than 1, the crops do not show the target yet:
its frame is already in pixels and is multiplied by the density again, so they are cut
from another part of the screen, or not at all. The comparison is meant to leave out the
area of an Android text cursor or selection handle, which can leave whatever the Tap did,
but that area is misplaced in the same way, so a handle that leaves can still count as a
pixel change there.
The two control crops must agree and differ sufficiently from the
original baseline; an unchanged selected chip or an unstable animation supplies
no pixel proof. The [pixel comparator](../qaren-core/src/qa/tap-pixels.ts) owns
the thresholds and supported PNG formats, and the
[press regression tests](../qaren-core/test/unit/qa/option-redraw-press.test.ts)
cover the pixel-proof and withholding boundaries.

Comparison screenshots obey the [selected media policy](#video-publication).
Metadata-only capture or active screenshot withholding prevents them. They use
temporary files under the run directory that are removed after reading, and are
not retained with ledger screenshots. Missing, failed or unsupported captures,
ineligible targets and insufficient pixel change provide no proof; the Tap then
follows the bounded observation window under
[occluded taps and focus](#occluded-taps-and-focus). A press without pixel proof that leaves a
control not reported selected unchanged still fails, naming whether the target
was reported selected before and after.

On iOS, a Fill whose first attempt typed nothing because its bound input was lost
fails at once with `TARGET_MOVED_BEFORE_DISPATCH` and is not sent again: not on a
retry, not through a scroll, occlusion clearance or keyboard fallback, and not after
interruption recovery. Lost means the runner refused the field as moved, or
refused the bound field at its input edge with nothing typed because no single
input matched its descriptor any more (`NO_TEXT_INPUT_TARGET`, `KEYBOARD_TARGET_STALE`,
`STALE_REF`), or, before anything was sent, the bind snapshot no longer held the
input the step bound (by name, or an unnamed input whose complete placeholder
pairing no longer matched), or the bound input could not be rebound in the current
snapshot. A no-mutation Fill result that carries the moved code is refused the
same way even when its class is missing. A focus, text synthesis, alert or
timeout refusal, a failed bind snapshot, an incomplete or unreadable placeholder
pairing, a non-input element or a test ID mismatch is not a lost binding and keeps
its own handling. This covers a field a keyboard-aware scroll view moves while the
keyboard opens or focus changes. The failure keeps the runner's value-free geometry
or refusal code, says nothing was typed with the keyboard state QaReN observed
(`keyboard shown` or `keyboard hidden`), takes no screenshot, and its next step
suggests letting the form settle, for example with a Wait step for the field, before
the Fill. A concealing screen withholds the target's identity. A Fill that may have
typed is never sent again either; it fails as before.
A Tap refused that way is not sent again; it enters the bounded observation
window under [occluded taps and focus](#occluded-taps-and-focus).
When the runner instead refuses a sent Tap, or an Android type, because its
retained target is gone or stale (`NO_TEXT_INPUT_TARGET`, `KEYBOARD_TARGET_STALE`,
or an Android `exact-target-*` reason) and attests mutation `none`, the step
fails as `TARGET_MOVED_BEFORE_DISPATCH` without retry or fallback; an iOS Fill
refused that way fails the same way, as above. Apart from the
[quoted iOS Tap keyboard-refusal handoff](#occluded-taps-and-focus), any other
refusal after a send stays `ACTION_OUTCOME_UNCERTAIN`. Outside an iOS Fill, the
failure says which check stopped the action: `moved`, `missing` (not found as the
only match), `covered`, `front blocked` (another window was in front or over the
touched area),
`not hittable`, or `unproven` when the check itself could not be completed.
Resolution, frame comparison and hit testing share one 300 ms deadline, or one
second for a strict Tap, which is refused when its check gives no answer, and for
a target in the front one of [identical stacked alerts](#app-owned-native-alerts-on-ios),
where a Tap whose button is not found again is refused too.
Missing retained identity, a generation mismatch, zero or ambiguous live
matches, and failed or over-budget checks otherwise leave the check unavailable and
permit ordinary dispatch as before; the [strict overlay path](#covered-target-recovery)
instead requires a proven live hit. Such an ordinary tap's reply names why the
check was unavailable (`expired`, `no-identity`, `absent`, `ambiguous`,
`exception`, `deadline` or `read-failed`), and its ledger row counts it in
`inconclusivePresses`; an authorised tap whose outcome stayed unknown is counted in
`pressOutcomeUnknown` (see [presses sent after an inconclusive live check](#press-guard-evidence)). Stable taps check `XCUIElement.isHittable`; ordinary exact
fills use the frame guard without an extra hittability read, then keep the
existing focus-point check when a focus tap is needed. An input's hit test
applies only when the focus point lies inside its frame; a wrapper-centre focus
point outside it leaves that check unavailable. An ordinary negative check refuses with
`FOCUS_TARGET_OCCLUDED` and mutation `none`. Core requires
`HIT_TESTED_DISPATCH_V1`, `TARGET_FRAME_GUARD_V1`, `SNAPSHOT_FIDELITY_V1`
(toolbars named `Toolbar`, nested same-origin containers kept apart),
`OPEN_ALERTS_V1` (each full reading counts the app's open alerts and action sheets,
also those it does not list) and `UNNAMED_ALERTS_V1` (an ordinary reading lists an
open alert or action sheet also when it has no title, label or identifier); a
missing capability takes the runner rebuild path.

The Android runner's `DISPATCH_OCCLUSION_GUARD_V1` is narrower than the iOS
accessibility hit test. Before an exact tap, or the focus tap of an exact fill,
it refuses `FOCUS_TARGET_OCCLUDED` with mutation `none` when an enabled
clickable node of the target's window is drawn above the target at the point,
or when a window above the target's window covers the point: the input method,
a system window, another package's window, or an app window such as an RN
`Modal`. An unresolvable draw order refuses `exact-target-unresolved`; a
disabled, invisible or moved target stays `exact-target-not-hittable`. A
target with neither resource id nor content description keeps the coordinate tap.
Core requires the capability; an older runner takes the rebuild path.

Accessibility alone misses two covers in the target's own window: a sheet whose
body is a plain view, which Android does not call clickable, and a sheet over a
raised control, because Android reports draw order sorted by elevation while
React Native paints siblings in child order. So when those checks find nothing,
the runner compares a screenshot, kept in memory, with the accessibility tree and
[refuses the same way](../qaren-android-runner/app/src/main/java/dev/lykhoyda/qaren/androidrunner/PaintedCover.kt)
when a view holds the whole target, none of the target's text or drawn icons
shows, and other text of that window does.
In the same way, a clickable node that draw order puts above the target, but the
screenshot proves hidden, does not stop the Tap, so a sheet's own button over a
tab bar still works. When draw order puts the view that hides that node above the
target too, the Tap is refused and names that view. Letting such a Tap through, or
refusing from the screenshot, needs a second read 0.5 seconds later that agrees,
so a fade or a screen change does not decide it. No picture is stored or
sent. One is taken only when a view holds the whole target, or a clickable node
that draw order puts above it, and that control has text or a drawn icon.

It cannot decide, and the Tap goes on, when the target has no text or drawn icon,
when a cover lets it show through or puts its own letters or image over all of
that text, when the target is only partly on screen, when the cover is hidden from
accessibility, or in a window that blocks screenshots.

<a id="android-covers-without-a-screenshot"></a>

Once a run [withholds screenshots](#why-were-my-screenshots-withheld), a check that
continues a private one included, the runner takes no such picture, not even in
memory. Some covers then go unnoticed: a Tap or Fill may land on a control that a
sheet hides, and the step may pass. In an
[installed release build](#test-an-installed-release-build), one screen with a text
field that shows any text, even only its hint, is enough to start the withholding,
which lasts until the run ends, so a run that types nothing can miss a cover too.
Under strict rules an Android Fill makes the run withhold screenshots before its
text goes out, so that Fill can miss a cover too. The accessibility checks above
still run, and without a picture they refuse a sheet's own button over a raised
control such as a tab bar. In such a plan, close the sheet before the next Tap. The
same holds for [a view over a list](#views-over-an-android-list), which Scroll until,
a quoted Wait and a quoted check can then miss.

The core marks each Tap and Fill that may take the picture with `coverScreenshot`,
and the runner takes none without that mark. Core requires
`COVER_SCREENSHOT_OPT_IN_V1`; an older runner takes the rebuild path.

An iOS coordinate tap whose point lies inside an open app alert is anchored on
the frame-verified live target, or on the alert itself, so XCTest does not treat
that alert as an interruption. With an app alert open, a tap outside every alert
refuses with `APP_ALERT_INTERRUPTION` and mutation `none`. The runner's
interruption monitor claims target-app alerts without touching them, so XCTest's
default handler never presses an alert button; another gesture blocked that way
returns the same code. A blocked single-gesture command reports mutation `none`;
a multi-gesture command reports mutation `possible` because earlier gestures
may already have run. Take a fresh snapshot of the alert and explicitly tap
the intended button.

<a id="ios-late-prompt"></a>

A system prompt can also open on an iOS simulator after QaReN's last read and just
before a touch. The runner then presses none of its buttons and sends no further
gesture of that command. It replies `SYSTEM_ALERT_INTERRUPTION`, with mutation
`none` only when every gesture the command started was withheld. After `none`,
[step recovery](#step-recovery) declines the prompt and the step runs again, at most
twice in one step and only for different prompts. After `possible`, nothing is
repeated. A prompt that shows no button QaReN can press within two seconds, such as
one another process draws, refuses the run with `SYSTEM_ALERT_UNREADABLE`. To grant
the permission instead, write `Allow the permission prompt` directly after the step
that makes the app ask. When the prompt interrupts a later step, only a dialog line
right after that step keeps the prompt open, and the interrupted step still fails;
`Tap "Allow"` as the next line does not keep it. Recovery knows English decline
labels only, so a prompt in another language stays unanswered and the step fails with
`DIALOG_BUTTON_NOT_FOUND`. A `Double tap` interrupted between its taps refuses with
`DOUBLE_TAP_UNCONFIRMED`; it, `Sign` and `Draw on` end the step without a repeat. A prompt that opens in the instant between
XCTest's own check and the touch can still receive that touch.

Any button of an app alert or action sheet closes it, so its closure alone
never proves which button ran. An unproven press on a button inside an app
alert or action sheet passes with reason `UNVERIFIED_PRESS` when none of the
native labels, identifiers and values behind it left or changed, or none were
captured while the alert was open. Rows of the alerts, the keyboard, the app
root, windows and the containers holding an alert or the keyboard are left out
of both captures, as are Android's own text cursor and selection handles, and
content that only appears, such as the keyboard and its suggestion rows
returning to a focused field, never counts; React-only elements are not
compared. An iOS Tap sent with the keyboard open passes with the same reason when a
scroll view [may have taken its touch](#occluded-taps-and-focus) to close the keyboard.
The receipt's `ledger.unverified_presses` lists each such
passing press with its line and reason, and is omitted when empty. The row's
`unverifiedPress` flag preserves this status even when privacy redacts the
reason. A later plan check still decides whether the intended screen followed.

A plain `Scroll down` or `Scroll up` is a gesture, not an assertion. It passes
when a cleanly dispatched scroll changes the app screen, including descendant
frame movement too small to change the screen signature. With complete native
geometry, it chooses the largest scroll-container band clear of front overlays
and the keyboard; `scrollBand` records the choice. The gesture preserves its
viewport travel distance, clamped to fit inside the selected band. A container
marked hidden although its centre lies inside its visible clip is never chosen.
An overlay whose React host, matched by its own testID, has `pointerEvents`
`none` or `box-none` (or sits under a `none` host) is not a cover; the drag
passes through it. A `box-none` host's own children are still judged as covers
in their own right. When no positive band remains, or the selected band cannot
host a drag, and the clip centre is covered, QaReN takes one platform-presence
capture to match the cover to its React host. The empty `Toolbar` that iOS 27.2 lists
over each whole page of a native stack is no such cover: when nothing else that QaReN
counts as a cover lies over the list it would drag, the drag goes out without that
capture. The view must have the native type and the testID `Toolbar`, contain the area
to drag and hold nothing over it, and React must have answered in full without a view of
that testID; an installed release build has no React to ask. Any other touchable view over
the list, also a small button, still brings the capture; plain text does not. A touchable
view that iOS lists before the list brings it too, where it may stand in a window over the
app's. A cover proven to take touches
refuses before dispatch with `SCROLL_CONTAINER_UNREACHABLE`, cause
`scroll_container_unreachable`, and `scrollBand.status: "unreachable"`,
suggesting a scroll-until target or removing the step. A cover that stays
unproven, including when that capture is incomplete, never refuses on that
cover's account: the drag uses the container's clip with proven touch-taking
covers excluded, and the result decides the step. Without a complete presence
capture QaReN reads the screen once more and scrolls on that read, with no
further presence capture for that attempt. In an iOS development build, a cover
that this read leaves unproven sends QaReN to React's layout, a separate read of
up to one second. The layout proves that a cover takes touches when one captured
element and one React host alone carry its testID, both have the same frame, and
neither the host nor a `none` parent lets touches through. A layout that fails or
comes too late proves nothing, and the drag goes out.
On iOS, QaReN refuses only for a layer that iOS lists after the list. iOS lists
the views in one parent by their top edge and, at the same top edge, by their
left edge. To know which result to expect, compare the layer with the view beside
it, in the same parent, that is the list or holds it:

- The layer starts above that view, for example because it also covers a header
  over the list, or level with it but further left, such as a full-width layer
  over a list with side margins. QaReN does not refuse, not even when the layer
  has a testID. It drags once, and when the layer takes the touch, the step
  passes with the warning described below.
- The layer starts lower than that view or has exactly its frame. QaReN refuses
  before the drag when the layer has a testID, covers the middle of the list and
  is proven to take touches. Otherwise it drags once, as above.

A capture refused as
`NATIVE_SNAPSHOT_INCOMPLETE` leaves the later screenshots and the video
[withheld](#why-were-my-screenshots-withheld). A complete presence capture
replaces the pre-scroll observation and recalculates the band, even if a cover
stays unproven. A system dialog in the read the drag would use blocks dispatch.
A side rail that leaves the centre clear still permits a drag.
Incomplete native captures, a missing application/window frame, no captured
container, or an empty container frame keep the viewport gesture with
`scrollBand.status: "no-geometry"`; a band too small for the handler's actual
rounded drag does the same with `"too-small"`.
On Android, if that selection would drag a container whose own accessibility
report says it cannot scroll, QaReN repeats the selection without such
containers. It uses the new selection only when it finds a list to drag or
refuses because that list is covered. This avoids dragging a navigation
library's full-screen wrapper on native-header screens. Existing refusals and
viewport fallbacks stay unchanged, as do iOS and captures without the report.
A list with scrolling disabled also reports that it cannot scroll; when
excluding it finds no replacement list or covered-list refusal, the original
selection remains. Scroll-until and container clipping rules are unchanged.
After the selection, an [app's own alert on Android](#app-owned-native-alerts-on-android)
can still stop the step before its drag.
For descendant-motion evidence on a selected list that does not report itself
unable to scroll, a same-frame container that reports it cannot scroll is
ignored rather than making the list's movement ambiguous.
On iOS, a drag can change the screen while every view inside the list stays
exactly where it was, for example when a see-through view over the list takes the
touch. The step then passes with reason `SCROLL_LIST_DID_NOT_MOVE` and
`scrollDetail: {"status":"list_did_not_move","attempts":1}`, or `2` when an
earlier drag changed nothing. QaReN sends no further drag. The step is unproven in
the same way as one that changed nothing on screen, described below, but its line
reads `unproven: warning: the screen changed but nothing inside the scroll view
moved` and the receipt lists it in `ledger.list_did_not_move_scrolls`. This does not depend
on QaReN finding a cover, so a list already at its end also passes with the
warning when something else on the screen changes. On iOS, when an app draws its
own panel with a list over another list that is still there, QaReN can judge the
list behind, and the step passes with the warning although the front list moved.
That is a known limit: such a Scroll counts as unproven although it worked.
The step never fails or is refused for it. It passes without the mark when
a view inside the list appeared, went away or moved, when one without a testID
changed its label, when nothing inside the list has a testID or label, when a
screen reading was incomplete or gave QaReN no single list to drag, and on
Android. The label that iOS gives the view around the list's whole content, that
of the first row, does not count. A step carries one scroll note at most:
`list_did_not_move` wins as soon as one drag changed the screen, and the notes
below apply only when neither drag did.
When the first scroll leaves the screen unchanged, QaReN scrolls once more under the same operation
id; if both scrolls dispatched cleanly with complete native app captures
before and after each attempt and neither changed the screen,
the step passes with reason `SCROLL_NO_VISIBLE_CHANGE` and the row field
`scrollDetail: {"status":"no_visible_change","attempts":2}`, and no recovery tap
runs. The step's effect stays unproven, so the run is a qualified pass: progress,
the report, the pull request comment and `qaren watch` mark the line `?` instead of `✓`
with `unproven: no visible change after two scrolls`, and the verdict reads
`PASS · 1 unproven Scroll step`. Later steps still run, the exit code stays 0 and the
block is saved as usual, so a script that reads only the exit code accepts the run. The
marked line names its owner: `plan line N`, `support line N` for a login plan, or
`operation ID · line N` when the run did not record it. If both attempts instead prove unchanged descendant frames with content
extending beyond the container in the scroll direction, the row carries
`scrollDetail.status: "no_visible_change_content_remains"`; live progress and
the report warn that nothing moved although content extends beyond the scroll
view. This is geometric evidence, not proof of remaining scroll range, so the
step still passes. Missing or ambiguous geometry keeps the ordinary note.
An unchanged scroll with incomplete captures or only one attempt
(including after recovery) still fails without `scrollDetail`.
A no-op result does not prove the content ended: QaReN has no end-of-list detector.
The receipt's `ledger.no_visible_change_scrolls` lists those lines, once per step, and is
omitted when empty. In `ledger.json` and the receipt, a `QAREN_INPUT_*` value that spells
one of these fixed words or field names does not mask them; the same value in a reason or
any other text is still masked, and tokens are masked everywhere. When React coverage is
lost and does not come back, the run is still refused with exit code 4 and no such
qualifier. A runner's own success proof never stands in for a
changed or still capture. A scroll that errored or did not execute never passes
on a changed capture; one whose effect is uncertain fails at once, and one
that brings another front, such as a system dialog, fails without a retry.
These failures carry `failure.cause` `scroll_dispatch_failed` or
`scroll_context_changed`. A refused scroll that changed nothing keeps the
ordinary recovery, such as hiding a dev menu, before that failure. To require
content, write `Scroll down until "<text>"`: it still fails when the target
never appears, with cause `scroll_target_absent`. These causes are diagnostic
metadata and preserve existing guidance and repeat behavior.

<a id="described-scroll-targets"></a>
A target without quotes, such as `Scroll down until the end of the form`, is a
description that Jev judges. The step passes when Jev answers that the target is
visible, and scrolls on when Jev answers that it is not and QaReN could judge every part
of that screen. On iOS and Android it can also stay undecided:

- Jev answers that the target is not visible, but QaReN could not judge every part of the
  screen, so the target may be there.
- The description asks for a heading or title, and QaReN finds no matching text that it
  can prove to be one. When the screen has no proven heading at all, Jev is not asked.
- There is no clear answer, neither yes nor no.

QaReN then looks once more, at most once per step. If the new look does not settle it,
the step stops without another drag and fails (exit 1) with `VISIBILITY_UNSURE`. The
failure says which of the three happened but not which part could not be judged, because
that part can be private. Its next action names the way round: put the target's testID
or exact text in quotes, as in `Scroll down until "Save"`. A quoted target needs no Jev
answer, and the step scrolls on, for up to six drags, until the target is in view. Quotes
prove that the text shows, not that it is a heading.

To reach content in a list that scrolls sideways, such as a row of chips or a
carousel, write `Scroll right until "<target>"` or `Swipe left until "<target>"`.
`Scroll` names the side the content comes from, as `Scroll down` does; `Swipe`
names the finger's direction, so `Swipe left` is the same step as `Scroll right`
and `Swipe right` the same as `Scroll left`. A sideways step needs its until
target: a bare `Scroll right` or `Swipe left` is refused when the plan is read.
QaReN drags only the list that holds the target: the nearest scroll container
whose own content runs past its left or right edge and not past its top or
bottom, or on Android a `HorizontalScrollView` or `ViewPager`. While the target
is not in the native tree, it drags the only such list on screen; an ID known
only to React has no position and names no list. An [app's own alert on Android](#app-owned-native-alerts-on-android)
stops that drag unless the list lies in the alert and can scroll. Each drag runs along
the widest part of that list's visible area that is large enough to take a drag
and clear of front overlays, lists nested inside it that scroll sideways, the
keyboard, and 24 points from each side edge of the screen, so it does not start
the system Back gesture or move the page behind the list. On iOS, an empty view that holds the whole list,
such as a screen container the capture lists beside the list rather than around
it, is not a front overlay once a live hit read finds an element of the list
touchable, and a placed target such a view seems to cover passes when its own
live hit read finds it touchable. When the target is in the native tree but outside the
list's visible part, the drag is sized to bring its centre to the list's middle.
A target with one exact match passes only once its centre lies inside the
visible part of the list the step drags, so a following `Tap "<target>"` acts
on a current observation; one already in view outside every sideways list passes
without a drag, but one that appears there after a drag does not. A target with no exact match, such as a phrase the model
resolves, or a label with several matches in that list, passes once the
visibility check finds it in view, unless its exact matches lie in another list
or in more than one. After six drags the step fails (exit 1) with a reason that
starts `TARGET_NOT_FOUND:`, cause `scroll_target_absent`, and says on how many
drags the list's own content moved, or that the list did not move. It fails the
same way, after the drags already sent, when no sideways list is on screen, when
the target could be in more than one, when the target is in the native tree but
in no sideways list, when a later capture finds it in a different list, or when
the list is covered or too narrow for a drag. On iOS, a step with a quoted target
ends another way when a cover [hides every list](#scroll-until-under-a-cover).
On Android the native capture
holds only what is on screen, so an off-screen target is not in the native tree,
even when React knows its ID: with two or more sideways lists on screen the step
cannot tell which one to drag and fails before any drag. A screen with one sideways list works on both platforms, and
iOS also reaches an off-screen target in any of several lists. A saved block
stores the step as `scrollUntilVisible` with direction `LEFT` or `RIGHT`, the
side the content comes from.

While it serves commands, the iOS runner contains XCTest UI automation issues,
such as a read of an element that vanished, instead of letting XCTest end its
test, and logs only the issue type. A tap, press, drag, swipe or typing gesture
that raises one fails with `GESTURE_ISSUE_RAISED` and mutation `possible`, and a
system-alert button tap fails `SYSTEM_ALERT_TAP_FAILED` the same way, so neither
is reported as performed. Issues raised by reads before or after the gesture,
such as the readback of a code field that vanished after its fill, do not
change the result.

<a id="uncertain-outcome-reasons"></a>
When a step ends `ACTION_OUTCOME_UNCERTAIN`, including in nested login replays
and interruption dismissals, the core sets the existing `failure.subreason` to
one of the fixed reasons below.

| `subreason` | When | Explanation |
| --- | --- | --- |
| `keyboard-visible` | the iOS runner refused a tap because of the keyboard | The device runner refused the tap because of the on-screen keyboard |
| `alert-blocked` | the iOS runner refused a drag with `APP_ALERT_INTERRUPTION` and mutation `none` | An app alert was open over the gesture point and the device runner did not perform the drag |
| `dispatch-unconfirmed` | any other send whose outcome was not confirmed: a runner timeout or transport error or an unconfirmed drag or alert tap | QaReN could not confirm the outcome of the action |
| `context-unverified` | the dispatch context could no longer be validated after the action was authorized | QaReN could no longer validate the dispatch context after the action was authorized |
| `app-process-changed` | only Android Hide: a timely check after a possible send confirmed a different app process or its absence | Hide the keyboard may have acted, and the original app process changed or stopped |
| `deadline-expired` | the action's deadline passed after it was authorized | The time allowed for the action ran out after it was authorized |
| `scroll-unverified` | a scroll towards the target was not confirmed and the capture after it was unusable | A scroll towards the target was not confirmed and the capture after it could not be used |
| `press-retry-screen-changed` | the surface changed without forward proof | The screen changed without proving the planned transition |
| `press-retry-target-changed` | the original target changed without forward proof | The original target changed without proving the planned transition |
| `press-retry-no-effect` | the window ended with admitted stillness evidence | No effect was observed within the window |
| `press-retry-keyboard-closed` | iOS only: nothing but the keyboard changed, and a scroll view takes the first touch at the control | Only the keyboard closed, because the scroll view around the control takes the first touch while it is open |
| `press-retry-evidence-unavailable` | the window ended without enough usable evidence | The observation window did not provide enough evidence |
| `unknown` | no classified reason; any other value is recorded as `unknown` | QaReN recorded no classified reason for the uncertain outcome |

The first refusal of an action decides the reason; a cancellation keeps
`RUN_CANCELLED`. On Android, `alert-blocked` does not occur, and
`keyboard-visible` occurs only for [Hide the keyboard](#hide-the-keyboard-on-android).
For that step the failure also carries `step_cause: keyboard_hide`. A Tap before
which QaReN closed the keyboard itself carries `step_cause: keyboard_closed_first`
when it ends uncertain. When the Tap is a step of the saved login block that
[recovery](#step-recovery) replayed, the cause is `saved_login`, or
`saved_login_keyboard_closed_first` when QaReN closed the keyboard before it.
Only `keyboard_hide` selects the `app-process-changed`
explanation above. The three shared reasons `keyboard-visible`,
`deadline-expired` and `context-unverified` use Hide-specific
explanations: “Hide the keyboard may have acted, and the keyboard was still
shown afterwards”, “Hide the keyboard may have acted, and the time allowed ran
out before the keyboard was proven hidden” and “Hide the keyboard may have
acted, and QaReN could no longer prove the same app in front afterwards”.
No input value, screen label or app text reaches the word, its
explanation or a diagnostic that carries the reason; existing fields such as
`failure.screen` keep their own masking rules. When the final receipt's failure is this `PLAN_STEP_FAILED`, it keeps that
`subreason`, and its two next-action values (`failure.next_action` and the
top-level `next_action`, always equal) and its `recovery` (`failure.recovery`
and the top-level `recovery`, always equal) are written last, from the run's
final state. Both next actions start with the explanation and `; ` (subject to
[input value masking](#input-value-masking), like any receipt text) and go on
in complete sentences. In two cases a fixed plan edit stands in front of the
review. When QaReN closed the keyboard before the Tap, it is to delete the line
if it only closes the keyboard, or to replace it with a Tap on plain text in the
same scroll view when the next step needs the keyboard closed. With
`press-retry-keyboard-closed`, it is to add such a Tap before the failed line: a
scroll view took the touch of its Tap, or of a decline QaReN tapped for it, to
close the keyboard.
For a Tap of the saved login block the edit starts with
`in the saved login block:`. Nothing in them comes from the app or
the plan: a ledger `suggestion` stays in `failure.suggestion` and is not repeated in them
(`report.md` still shows it as a suggested plan edit).

| Final state | After the explanation | `recovery` |
| --- | --- | --- |
| Runner recovery that selects no rung (retain and report) | leave the process, device and lease untouched, and report the recorded runner cleanup reason to the run or device owner | `ios_runner_cleanup` with its reason, no rung selected, nothing destroyed, no OK needed |
| Runner recovery that selects a rung | review any available evidence without repeating the action, starting with this run's report; for a held run, the resources it recorded for inspection and `qaren status <run-id>`; then the selected step, which is the cleanup sentence with the rung's own precondition (a storage failure first checks that the run's record storage is writable and runs the cleanup once; a cleanup retry first waits until the recorded driver exits and runs it once; a simulator shutdown first requests shutdown of only this run's simulator, with the user's OK), and the stop sentence | `ios_runner_cleanup` with its reason, rung and action; that rung's instruction is the selected step itself, and its flags count ending the hold or a simulator shutdown (destroys state, needs the user's OK) and removing the PR worktree or a pending simulator stop (destroys state) |
| Held | the review; the resources this run recorded for inspection and `qaren status <run-id>` for their current status; the cleanup sentence, which asks for the user's OK to end the hold; the stop sentence | uncertain, cleanup owed |
| Not held, cleanup owed (an unclean leg, or a build lock whose release failed) | the review, the cleanup sentence, the stop sentence | uncertain, cleanup owed |
| Not held, teardown clean, no cleanup owed | the review and the stop sentence | uncertain, nothing owed |

The cleanup sentence runs `qaren cleanup <run-id> --json` after the review
(for a held run, only with the user's OK to end the hold and the inspection it
keeps open; for a runner simulator shutdown, only with the user's OK to shut
down the lent simulator), says that it attempts to release this run's recorded resources,
names only the consequential effects this run recorded (ending the hold,
releasing a build lock teardown did not release, removing the run's PR worktree
with any files in it, shutting the simulator down and removing its log store as
`--shutdown-device-on-exit` asked) and points to the cleanup receipt for the
result. The stop sentence says: if you cannot establish whether the action took
effect, leave the outcome unresolved and stop. A runner recovery's rungs other
than the selected one say only that they are not selected. An uncertain
`recovery` has `reason: action_outcome_uncertain`, `action: check_action_effect`
(the review), `next_rung: null`, `automatic`, `destroys_state` and
`requires_user_ok` false, and five rungs that are not applicable: rung 1 says a
new `qaren check` or `qaren pr` starts the plan from its first step and can
repeat an action that already took effect. When cleanup is owed,
`own_cleanup_required` is true and `own_run_id` names the run; that obligation
is separate from the ladder's cleanup-and-fresh-prepare rung. A runner recovery
always has `own_cleanup_required` true; `own_run_id` names the run when a rung
is selected, and is absent under retain and report, where the run's resources
wait for their owner. `check --installed-app` adds no sentence to these
failures. Such a failure is not matched as a repeat. `run.json` keeps the
walk's failure as recorded before these final rules: the explanation followed
by the usual re-run advice, or by the ledger suggestion when there is one; no
recovery; and (since this change) no `--installed-app` sentence. `ledger.json`
carries the word when the CLI persists the core's step-failure ledger.

Limits: a CLI-owned failure that supersedes the walk failure, a cancellation
that arrives late, and a ledger the CLI writes itself (as for a cancellation
while it waits for the core to exit) carry neither the word nor the
explanation. The console line prints `failure: <detail> — next: <next action>`, so the
explanation follows `— next:` there. Stored words follow [input value masking](#input-value-masking) like
any other receipt text. The guarantee covers what QaReN's own core writes.
An unchanged screen and a covered target keep their own failures and get none
of these reasons. Retries, captures, `failure.seen`, the trace and `report.md`
do not change.

<a id="back-left-app"></a>
On Android, a planned `Go back` that ends `ACTION_OUTCOME_UNCERTAIN` with
`context-unverified` (for example, the app's window was no longer in front
when QaReN read the screen after the Back) is judged from one read of what is
in front: the device's focused window (the live focus line of
`dumpsys window displays`, or of `dumpsys window windows` before Android 10, which
the Play Protect guard reads too); when that window belongs to another package,
the device's home activity (the package manager's answer for the HOME intent, read
at most once per run); and, only when that home activity is in front, whether
the app's process is still running. With the home activity in front and the
app's process running, the outcome is known: the step is a plain
`PLAN_STEP_FAILED` with `subreason` `back-left-app`, its `failure.seen` starts
"Back left the app: its window was no longer in front afterwards; front:
launcher (<home package>)" (the receipt detail is `line <n>: ` followed by it),
and its next action is "Back on this screen closes the app. Close it with its
own control in the plan, or fix the app's Back handling."
When the app's process is gone, the walk fails `APP_PROCESS_CHANGED` instead (see
[process check](#android-process-check)).
This is the app's Back handling, for example a main activity that moves its
task to the background on Back; a plan step after it cannot run. Such a failure
is matched as a repeat like other step failures. Any other window in front
keeps the uncertain step above and adds `; front: system-dialog` (Android's own
windows, the permission controllers, the Play Protect prompt),
`; front: other-app` or `; front: launcher` to `failure.seen` and the detail;
the launcher's package is printed only when the device's resolved home
activity is in front, and no other package, window title or text is read into
the receipt or `core.log`. When the home activity cannot be resolved (no
default home, or the read fails), only a system dialog is still named; another
app and the launcher cannot be told apart and add nothing. A launcher whose
HOME entry is an activity alias can resolve to the alias while the focused
window names the real class; the step then stays uncertain with
`; front: launcher` and no package, and is not named `back-left-app`. With the
app's own window in front, or when the focused window cannot be read or has no
component, the step is exactly as before; Android's own "isn't responding" dialog
has no component and is still [named](#android-not-responding). QaReN sends no second Back and does
not reopen the app inside the step; the next run launches the app as usual.
iOS has no system Back and is unchanged.

<a id="android-failure-front"></a>
When a warm lane's first screen or an Android step stops because its screen
could not be read or its dispatch was interrupted, QaReN reads the device's
focused window once more (the same focus line, within one second and the
remaining step and walk budgets, never a screen hierarchy) and can name a
foreign window in the receipt. The app's opening reads it too, with
[more time and more tries](#android-opening-wait). When no input can have reached the
app, the run refuses `DEVICE_UNAVAILABLE` (exit 4) with `subreason`
`system-dialog`, `not-responding-dialog`, `other-app`, `launcher` or
`play-protect-prompt`, a detail such as `ANDROID_WALK_OTHER_APP_IN_FRONT: front: other-app`, and a next action
to clear that window and run again. For a Play Protect dialog the detail reads
`front: system-dialog (com.android.vending); reason: play-protect-prompt`. If
the step may have run, its uncertain failure, subreason and advice to review
the available evidence without repeating the action stay in force, with
`; front: …` added to `failure.seen` and the detail. No other package, window
title or text is printed. The app's own window, an unreadable focus or a read
that runs out of time adds nothing. A drawing that already sent a stroke and a
selection press that was sent keep their own refusal and name no window. QaReN
withholds the failed step's still when the read shows a foreign window.

<a id="android-opening-wait"></a>
An app can need longer than the runner's own 10 seconds to come to the front on a
slow or just started Android device. While the runner cannot read the app that the
check has just opened, QaReN looks at the focused window and decides. Each question it
asks the device for this may take up to 5 seconds:

| In front | What QaReN does |
| --- | --- |
| A system dialog, the Play Protect prompt or another app | Stops at once and names it as above |
| The launcher, with the app's process running | Brings the app to the front again |
| The launcher, with the app's process gone | Stops at once with `launcher` |
| The app itself, or a window it cannot tell | Waits a second and reads again; the app is not started again |

This also holds when the app is too busy to answer and one read ends after 35 seconds
without a result, as long as QaReN's runner itself still answers. If the attach budget
runs out during that first read, the check ends with `CORE_REFUSED` instead and names no
window: `CDP_NOT_CONNECTED` with `observed open` for a development build, or
`INSTALLED_APP_OPEN_TIMEOUT` for an installed app. QaReN does not cut the read short,
because a slow app may still answer.

The tries end 60 seconds after the first one, and never later than 15 seconds before
the attach budget (`deadlines.attach_seconds`) runs out, so that the cause is still
named and the runner stopped in time. A check with less time left than that after its
first try makes no second one. If the launcher is still in front at the end, the
refusal is `launcher`, and its detail adds whether the app is running and how long QaReN
waited. Otherwise the run refuses `DEVICE_UNAVAILABLE` with `subreason: app-not-ready`
and `ANDROID_APP_NOT_READY` in the detail. Each decision is one `open-wait` line in
`core.log`; a run with a SECRET [runtime input](#runtime-inputs) withholds these lines
with the rest of that log. If QaReN's own runner stops answering during the wait, the check ends with
`RN_ANDROID_RUNNER_DOWN` instead. If QaReN cannot tell the window when the tries end, or
less than 10 seconds of the attach budget are left to look at it, it stops its runner and
looks once more, for up to a second. When that look names no window either, the detail says
`ANDROID_APP_NOT_READY` with `front: unknown`.
A check that continues on an app kept open by an earlier one reads it once and never
starts it. A check in a [mock scenario](#launch-in-a-named-mock-scenario) waits in the
same way but only reads: it never brings the app to the front, because a second start
would open the app without its scenario.

<a id="android-not-responding"></a>
Android's own "isn't responding" dialog stays above the app until someone
answers it, so the app cannot come to the front. After a missed touch it can
also close by itself once the stuck process answers again: Android 16 does that,
Android 11 leaves it up. QaReN recognizes the dialog by the window title that
Android sets in code, which is the same in every device language, and never
presses its buttons. The refusal is
`ANDROID_WALK_NOT_RESPONDING_IN_FRONT` with
`front: system-dialog; reason: not-responding; process: …`, where the last word
is `app-under-test`, `system-ui` or `other`; the process name is not printed.
For the app under test, press Close app and run again. For System UI or another
app, press Wait, check that the dialog stays closed, then run again; Close app
would end that process. An emulator that is short of processor time can show
several of these dialogs, one behind the other, most often while it starts.
Without an emulator window,
`adb -s <serial> shell input keyevent KEYCODE_DPAD_DOWN KEYCODE_DPAD_DOWN KEYCODE_ENTER`
presses Wait in a dialog that offers Close app and Wait, and
`adb -s <serial> shell dumpsys window displays | grep mCurrentFocus` shows what is
in front afterwards (`dumpsys window windows` before Android 10). A plain
`dumpsys window` can first print the focus that Android saved when an earlier
dialog of this kind came up.

<a id="android-play-protect-recovery"></a>
On Android the runner checks, just before each tap, Back, key or gesture it
sends for a check, that the app's window has focus on the main display and that
no window of another or unknown owner covers the touch; the ordinary keyboard
is allowed, and an action on the app's own input node needs only that node's
window to be the app's. A guarded pinch uses the app's root on the main display
and checks the area its pointers can reach within the gesture margins. A missing
app root stops the pinch before any touch. The window check and input are separate,
so focus can still change between them. When the guard stops a step before it sends
anything and a fresh focus read shows the app in front again, QaReN reads the screen
and restarts the step once.

A check's Back also needs WindowManager's current focus to name the app. The
runner reads the live focus section of `dumpsys window` within 2 seconds, after any
idle wait and the accessibility read. A foreign, unknown or disagreeing owner stops
the Back with nothing sent, under the same restart. The key follows the second read
with no further wait, so a focus change after it can still take the key. Before
sending, the client refuses `QA_BACK_UNSCOPED` for a check's Back without the bound
app or this guard, and `RUNNER_COMMANDS_STALE` when the active runner lacks
`QA_BACK_GUARD_V1`. `core.log` records each guarded Back as one value-free line:
`qaren-core: android-back-guard v=1 scoped=true sampledAtMs=<n>
accessibility=<app|foreign|unknown> windowManager=<app|foreign|unknown> key=<n|none>`.
If a Back sent or may have sent its key and the screen did not change, QaReN does
not send it again. It passes only when two fresh reads show the next step's quoted
target newly present. Otherwise it ends `ACTION_OUTCOME_UNCERTAIN`, and the
[Back-left-app diagnosis](#back-left-app) still applies. Only a Back proven to have
sent nothing is sent once more.

When Google Play Protect's optional prompt to send an app for a security check
(the Play Store's `PlayProtectDialogsActivity` with one "Don't send" control
and a separate send control) covers a running walk, QaReN by default answers it
"Don't send" once through its runner's own accessibility action, never a
coordinate, then reads the focused window again. A step that had sent nothing
is read and sent once more; a step that may have been sent is never sent again
and passes only when two fresh reads show the next step's quoted target newly
present (a Tap or Back) or the original write reads back exactly (a Fill);
otherwise it keeps its first uncertainty. The runner-install guard, app opening
and walk share an allowance of four prompt windows per device per run. Each
window gets at most one decline press, and each step recovers at most once. A
foreign window again afterwards ends with the refusal above. The same single decline runs
during the app's opening, before its launch: when the app is in front again the
launch is skipped, and when the device's exact home activity is in front QaReN
launches the app once; anything else refuses with nothing launched. Scan requests, blocked installs,
harmful-app warnings, verification and settings screens are never touched.

To handle these prompts yourself, set this in `.qaren/config.yaml`:

```yaml
android:
  playProtectAutoDecline: false
```

Omit `playProtectAutoDecline` or set it to `true` to keep automatic handling.
`null` and other non-boolean values refuse as `SCENARIO_INVALID`. With `false`,
QaReN leaves the prompt untouched. A prompt in front at opening or before a step
can send input produces a refusal; when a step might already have sent input,
QaReN keeps `ACTION_OUTCOME_UNCERTAIN` and does not replay the step.

Android `check` and `pr` put `play_protect` in `run.json` and the JSON receipt;
`qaren status` shows the saved value. The field includes whether a prompt was
seen, counts for observations, presses and confirmed declines, and an outcome
for each recorded window (up to eight) in `install`, `open` or `mid_walk`.
It distinguishes `none`, `declined`, `cleared` without a press,
`left_to_operator`, and `unresolved`. A stop before Core reports `not_reached`
once the config is valid. An interrupted or missing Core result without
accounting reports `unresolved` with `core_interrupted` or `core_result_missing`,
respectively. The field contains no prompt text, screenshots, package IDs or
input values, so it remains available on secret-input runs. `qaren check`
also prints a short `play protect:` summary on stderr, for example
`play protect: 1 shown, 1 declined (install: 1 declined)`.

If the pixel baseline detects a moved Tap target before dispatch, QaReN reads
the focused window and uses this recovery only for the optional prompt. Once
the app returns, a step that sent nothing resolves the Tap again and takes a
fresh baseline if eligible. If earlier input may have reached the app, the next
step's target cannot prove this unsent Tap passed. If the focus read cannot
identify the prompt, or the pre-send check finds movement again after recovery,
the original `TARGET_MOVED_BEFORE_DISPATCH` applies. A target move reported by
the Tap dispatch itself follows the [bounded observation path](#occluded-taps-and-focus).

When QaReN cannot decline, the refusal's detail adds a fixed reason, for example
`; hold: not-closed`: `runner-stale` (the device's runner predates this check;
the next action is to update QaReN so the device gets its matching runner),
`unproven`, `moved`, `not-closed`, `press-refused`, `repeated`,
`budget-exhausted` or `app-not-restored`. `core.log` records value-free lines
such as `play-protect-recovery scope=item line=3 cut=restartable result=restored
proof=none`; no prompt text, window token or typed value leaves the device. A
recovered pass keeps the run's normal screenshot and video policy.

<a id="covered-target-recovery"></a>

Before dispatch, the walker also treats a press or fill target, including a
keyboard-fallback wrapper before its tap, whose centre lies outside its trusted
clipping viewport or under an observed keyboard
(unless the keyboard is proven hidden) as covered. A docked full-width keyboard
covers down to the screen bottom, below the frame XCUI reports: on an iPhone its
row with the globe and the microphone is drawn there. Inside that viewport and above
the keyboard top, a centre past an edge of the visible clip band described below
is covered too: a field whose centre sits under a sticky footer or header inside
its list is cleared with one scroll, the same as under the keyboard. Keyboard-owned targets use
the existing explicit tap path and remain subject to trusted clipping and native
identity guards. An explicit key press performs its normal action, not guaranteed
keyboard dismissal; QA must freshly prove the keyboard hidden and the intended
screen preserved before treating the press as clearance.

For an iOS Tap with the keyboard guard enabled, a target inside its trusted clip
whose centre lies in the 48 pt margin above a visibly open keyboard uses keyboard
clearance instead of scrolling when that margin still sets the band's bottom
edge and no cover is named. An overlay cutting only the band's top edge does
not disable this path; an overlay setting its bottom edge does. QaReN first
attempts one bounded native-presence recapture to check for a cover, then
rechecks eligibility on fresh evidence;
unavailable presence alone does not prevent this clearance. After an incomplete one the
Tap can still pass, but later [screenshots and the video are
withheld](#why-were-my-screenshots-withheld). The clearance uses the existing
per-item keyboard-dismissal allowance, waits for the same target to settle and
rebinds it before resuming the Tap. Blurring the field can trigger app validation
or navigation before the press. The keyboard must be proven hidden after a
successful dismissal; otherwise the step fails naming the keyboard, without a
scroll or press. An already-spent allowance also refuses without another dismissal.

For a resolved iOS Tap whose centre remains under the visible keyboard
after its one clearance scroll, or a clearance drag proven not dispatched,
QaReN uses the same allowance to dismiss the keyboard and settle and rebind the
target before resuming the Tap. A target without a recognised scroll area still
gets the one scroll first. If scrolling lifts the target clear, the keyboard
stays up and the Tap proceeds normally. If dismissal cannot prove the keyboard
hidden, the step fails naming the keyboard. This under-keyboard path does not
check overlays before clearance; covers are checked after the keyboard hides.
Rebinding after the scroll or refused drag follows the
[post-scroll rebind rule](#occluded-taps-and-focus): a label-only target that
cannot rebind refuses without keyboard clearance. The margin path, which does
not scroll, supports label-only targets.

Once either clearance starts, scroll recovery is forbidden for the rest of the
step, including across recovery retries: a target that moves out of reach
refuses instead. A named cover also refuses; an overlay inferred only from
capture order uses the existing press that the runner must prove hittable.
These clearance paths prepare the target for its Tap. A Tap whose effect is
unproven enters the bounded read-only window described above. The keyboard
guard continues to apply to the iOS paths described here. The
[keyboard-margin regressions](../qaren-core/test/unit/qa/keyboard-margin-clearance.test.ts)
cover these boundaries.

<a id="ios-docked-bar-tap"></a>

An iOS Tap on a button of an app's own bar docked on the open keyboard, React Native's
`InputAccessoryView`, takes neither path, because the bar leaves with the keyboard. Most of
such a bar stands in the 48 pt margin, which only keeps a finger off the keyboard's edge.
When the middle of the button lies on the bar, QaReN closes and scrolls nothing and presses
the button with the keyboard open, even when part of the button reaches the keys. The iOS runner
must first prove the button hittable; when it cannot, the step fails, says so and leaves the
keyboard open. In a development build, a
[raised view](#ios-raised-covers) of the bar over the middle of the button also ends the step,
and the failure names it if iOS lists it. When anything else is in front of the app, such as
Expo's floating button, the step fails, names it and sends nothing: QaReN could not tell what
the press did.
QaReN knows the bar by the view iOS docks it in. When the ordinary reading does not list that
view, QaReN takes the one native-presence recapture first. A bar that shows one small button is
not taken for Expo's floating button, because the view iOS docks its keyboard on stands in the
same window.
A button whose middle stands above the margin, as on a tall bar, is pressed like any other
button. **Known limits:**

- QaReN still closes the keyboard first, and the bar with it, for a button in a row of the bar
  that scrolls: when the row matches the row-choice heuristic, or when its scroll view would take
  the first touch. The Tap then fails.
- On a bar built natively, and in a release build, React reports no view of the bar. Only the
  runner's hit check then tells whether something covers the button, and iOS calls a button
  hittable while any part of it shows.
- A Double tap on a button in the margin still closes the keyboard first, or scrolls the page behind
  the bar, and fails. Its first touch could take the bar away, and the second would then land on that
  page.
- QaReN compares no pictures of a button in the margin. A press whose only effect is a color
  change, such as a Bold button without a selected state, fails with an uncertain outcome.

The [docked-bar Tap regressions](../qaren-core/test/unit/qa/docked-bar-tap.test.ts) use recorded
screens of an iPhone 17 and an iPhone SE.

Other covered content uses one directional scroll toward the centre
of the target's visible clip band: its trusted clipping viewport cut off 48 pt
above the top of an observed keyboard unless the keyboard is proven hidden, and between
sticky overlays. A touchable, non-text element at least half the clip's width,
outside the target's own scroll content and listed after it in the capture, that
crosses into the band, starts more than 0.01 pt below the band's top, and reaches
within 0.01 pt of the band's bottom ends the band at its top (a sticky footer);
one that starts within 0.01 pt of (or above) the band's top and ends inside the
band more than 0.01 pt above its bottom starts the band below it (a sticky
header). Content listed before
the list, such as a screen's rows under a sheet, never counts; for a target in no
list, nothing listed before its window counts, such as the app screen behind a modal. A target at
or below that band's centre scrolls down; one above it scrolls up. Sticky overlays
can narrow the band even without a keyboard or when the clip is entirely above it.

<a id="ios-raised-covers"></a>

The iOS runner calls a target hittable while any part of it shows, but its tap lands on
the middle. In a development build, when the screen has a view raised with a `zIndex`,
QaReN therefore reads React's layout just before it sends a Tap, or the tap a Fill makes on
its field (about a tenth of a second). A view over the middle takes the tap when a `zIndex`
of its own, or of a plain view that holds it, [draws it over the
target](#react-native-drawing-order), its `pointerEvents` take touches, no parent cuts it
off there and iOS lists it. QaReN then sends nothing and goes on as after the runner's own
`FOCUS_TARGET_OCCLUDED`: one scroll where the rules below allow it, or a refusal that names
the cover. A field reached through the button around it gets no scroll. A covered field that
holds the text already passes under the [already-set rules](#fill-ladder), because it needs no
tap. One that only has the focus is refused, because the runner taps it before it clears and
types.

To replace a field's text, the iOS runner taps the field itself three times, which selects the
line, and then deletes with keys. It does not tap the field's right end, so a button drawn there,
such as a clear or show-password button, is not pressed. Where the live hit read does not call the
field hittable, only the keys are sent. **Known limits:** iOS calls the field hittable while any
part of it shows, so a view or keyboard that comes over the field's middle with the focus and
leaves a part of the field free gets the three taps. In a field with several lines, old text below
the line in its middle can remain. The read-back then does not match. The
[Fill ladder](#fill-ladder) can set the exact text through the field's change handler; without
that, the step fails and says that old text can remain.

An empty field can still get its text when a wide bar with a testID covers its middle and leaves
a strip of it free, at least 4 points high. The tap then goes to the middle of that strip, once
the live hit read calls the field hittable and React's layout shows no view over that point,
raised or not. One kind of view is not counted there: a view with the same frame as one that
holds the field, unless it is an image or a blur, or a `zIndex` raises it and iOS lists it. The
runner is not asked to clear the field, so it sends no second tap. No such tap goes to a field
that reads as holding text, that has moved away from under the point, or that is reached through
the button around it. None is sent for a Tap, and none where the layout cannot answer for the
strip. A field whose text equals its own placeholder reads as empty, so the new text is added to
it and the read-back does not match. The [Fill ladder](#fill-ladder) can then set the exact text
through the field's change handler; without that, the step fails.

An ordinary reading leaves out a view that has neither a testID nor words, so for one
of those QaReN reads every view (about half a second): once before each tap, once more after
a scroll, and once more before it refuses without a scroll. A target that moves by itself
gets no further reading. A view that only repeats the target's own press, such as a label
floating inside a field's button, is no cover.

iOS can leave out a raised button that takes touches, for example one drawn outside a view
with no width or height. If React places a different press action over the middle, QaReN
withholds the tap even when iOS lists no such view. This includes a button hidden from
accessibility. The failure says what React found, but names no native cover. QaReN does not
scroll or try another point for that button. A field that already holds the text can still pass.
This check applies to Tap on a bar docked on the keyboard, but not Fill on that bar.

An unlisted button does not block the tap if React reports opacity below 0.01 on it or a
view that holds it. The same applies when opacity is unknown, as with Reanimated. A visible
button can then take the tap.
A button on another mounted tab, or one whose testID iOS lists elsewhere, does not hold the
tap. During a running or looping native animation, React can still place an anonymous button
at its old position or miss a fade by React Native's `Animated` with the native driver.
QaReN can then refuse a tap that would have reached the target.

One iOS reading lists at most 600 views. On a page with more, the reading of every view is cut
short and cannot show a raised view that has neither a testID nor words. React's layout alone
then decides: where it places such a view over the middle, QaReN withholds the tap, also when
React knows no press action for the view. The failure says where the view lies and that it
could not be checked, and QaReN does not scroll. Give the view a testID, or run the step with
fewer views on the page. The exceptions above for a faded view and for another mounted tab
apply, and so does the limit of a native animation. A field that already holds the text can
still pass.

Apart from that, these can still get the tap: an unlisted view without a known press action, a
cover that no `zIndex` raises, one that reaches the point only by its `hitSlop`, an SVG or a
navigator's own view that is itself the raised one, and every cover in an installed release
build, where React reports nothing. With no cover already found, a tap goes out as before when
the layout cannot be read within a second, or when the reading of every view fails for another
reason than the number of views, such as its time. After an incomplete reading, later
[screenshots and the video are withheld](#why-were-my-screenshots-withheld).

React's reading has limits too: on a screen with 1,000 React views or more, or with more than
5,000 React components, QaReN gets nothing from React. It then looks for no raised view, so a
Tap or the tap of a Fill can pass although a raised view took the touch, also one with a
testID. QaReN does not withhold these taps: it cannot tell such a screen from one without a
cover, and would refuse every Tap and Fill there. The receipt names the step in
`react_coverage_gaps`. Test such a screen with fewer views or components on it.

The layout can also come back in time but incomplete. Then QaReN checks no Tap or Fill on that
screen, covered or not, and the run does not say so. One text that has no size is enough, and
so is a second React root. A cover on a sheet also takes the tap when
the sheet is at half height, or holds no testID that iOS and React both list once. The [limits
of a passed Wait's check](#ios-wait-cover-check) say where such views were seen.

When a check fails or is incomplete after the step has already found a cover over its target,
that cover still holds the tap until a complete check shows it gone or a scroll moves the
target.

The [raised-view regressions](../qaren-core/test/unit/qa/raised-cover-walker.test.ts) pin the
cases above but not every limit.

After an iOS Tap or Fill returns `FOCUS_TARGET_OCCLUDED` with mutation `none`
and the keyboard is proven hidden, the walker checks the cover before sending
that recovery drag. If native presence is missing, it takes one bounded presence
recapture within the remaining step deadline. It rebinds the target on that
observation and uses its list geometry, band and direction for the drag. When
the cover check proves no view takes the touch (`none`) or the touch reaches
the target's own lineage (`reaches-target`), the existing clearance band remains
eligible, including the window band for a target without a list.
Otherwise, the target must belong to the selected scroll container, and the
drag band must avoid both the named cover and every captured hittable non-text
view outside that container's ancestry and content, regardless of capture order.
Even a background view overlapping the band withholds the drag. Direction moves
the target toward the admitted band's centre.

After an Android Tap returns `FOCUS_TARGET_OCCLUDED` with mutation `none`, the
walker reads the screen again before it does anything else. The cover is the
view the runner found over the target; the runner sends its frame and testID
with the refusal, because a screen read carries neither draw order nor pixels. A
target that is gone from the fresh read, or that still has its cover over it and
no scroll area of its own, ends the step with nothing scrolled. Otherwise the
target gets the one clearance scroll, placed on the fresh read, and a second Tap.
The failure reports the occlusion with the cover's kind, frame and testID or
label. When the runner names no control, the failure says so and that another
window may have covered the point. A scroll or Tap stopped before it
was sent, or a step that runs out of time, keeps that refusal instead of `TARGET_MOVED_BEFORE_DISPATCH`.

<a id="free-ground-proof"></a>

A real screen holds empty full-screen views outside the list (screens lower in
the stack, navigation containers, a second window, the empty `Toolbar` that iOS
27.2 lists over each screen of a native stack), and these alone can leave no
free band. On a presence read with the keyboard proven hidden, the walker then
sets aside *plain layers*: views of native type `Other` or `Toolbar`, not windows,
outside the list's ancestry and content, whose frame holds the whole starting band
and under which every view is again such a view. Anything else stays solid and keeps
today's band and refusal with no further read. Without the plain layers, the
remaining band must host a drag and overlap neither the named cover nor any
other view outside the list. Then up to four named elements of the list lying
wholly inside that band (identifiable by the runner, not of kind `other`, rows
of this list rather than a nested one, apart from the target's lineage),
nearest its centre first, each get one read-only `hitProbe`, started only with
at least 300 ms of the observation left. The first `hittable` answer sends the
drag on that band; `not-hittable`, `moved` or `unavailable` proves nothing. The
same proof applies when a Tap or Fill target known only to React finds its
list's band taken. The step row's `groundProof` records `not-needed`, `proven`
(witness ref and kind), `solid-view` (ref, kind and frame), `band-too-small`,
`no-witness`, `witness-not-hittable` (count) or `witness-unavailable`. A list
with no named element in the band keeps the refusal. The
[free-ground regressions](../qaren-core/test/unit/qa/free-ground-walker.test.ts)
pin these cases.

No own list, no free band, or a late or incomplete proof read withholds the drag.
A proof read whose native part is incomplete also
[withholds the failure picture, later screenshots and the video](#why-were-my-screenshots-withheld).
The walker takes a settled capture and keeps the one retry, with no subsequent
scroll of any origin for that attempt. If it still refuses before a successful
fallback tap, the reason explains why nothing was scrolled and includes the
[cover diagnostic](#clearance-diagnostics), including on terminal Fill fallback
refusals. A successful retry needs no drag. The
[cover-before-drag regressions](../qaren-core/test/unit/qa/cover-before-drag.test.ts)
pin these cases. Visible or unknown keyboards, the initial keyboard-fallback
wrapper tap path, pre-dispatch clearance, plain Scroll, Scroll until and Android
retain their existing admission rules; this check adds no wait for a cover to pass.

On iOS, capture order is not paint order. When a press target still resolves
after keyboard clearance, after that one scroll, after a withheld drag, or after
the scroll was refused with nothing moved (for example `SCROLL_BAND_TOO_SMALL`
on a band only a few points tall), and its centre
is still past the inferred band but inside its clip with the keyboard proven
hidden, the walker sends the
tap with `requireLiveHit`: only when its fresh, bounded `isHittable` read of the
resolved target returns true does the runner activate that live element with
XCTest's element tap, letting XCTest choose a hittable point instead of tapping
the captured centre. If native element activation is unavailable, it refuses
`LIVE_HIT_UNPROVEN` with no tap and never falls back to coordinates.
A false read, a moved target, or an unavailable read (expired snapshot, no identity, absent or ambiguous match, a
read that threw or ran out of time) refuses `LIVE_HIT_UNPROVEN` with no tap, and the step fails
with “stayed covered after keyboard clearance”, “stayed off screen after one
scroll” or the withheld-drag reason, and the inferred band cutter described
under [clearance diagnostics](#clearance-diagnostics). Any scroll
that ran before the refusal remains a performed action. Press behavior is unchanged.

On iOS, quoted waits and scroll-until completion can override that inferred cover
with a read-only `hitProbe`. It runs only for a unique captured native carrier,
inside its clip, with the keyboard proven hidden and the app in front. A fresh
positive platform hit read proves that a hit point exists for that carrier; it
does not prove its centre or full frame is exposed. Replay uniqueness and literal
text evidence remain required. A negative read retains the inferred refusal and
adds “the live hit read found no hit point”; an unavailable, moved or late read,
an anonymous or ambiguous identity, or an older runner retains the refusal with
“no live hit read was available”. Each poll probes a carrier at most once and
reuses the result only within that observation and native snapshot generation.
The row's `overlayChecks` records `liveHit` and the value-free cutter facts.
When the production iOS overlay probe gives no answer (`liveHit: unavailable`),
QaReN records a fixed `liveCheckReason`: one word from QaReN (`not-identifiable`,
`no-reader`, `no-generation`, `no-frame`), its iOS client (`stale-ref`,
`identity-changed`, `generation-changed`, `runner-refused`, `late`, `threw`), or
the runner (`expired`, `no-identity`, `absent`, `ambiguous`, `exception`,
`deadline`, `read-failed`). `unreported` means that no runner reason was
accepted: QaReN accepts one only on a reply that is exactly `unavailable` at the
requested snapshot generation. The same entries appear for an inferred-overlay
Fill. An older adapter that returns only the bare result can omit the field.

An iOS Fill under the same inferred cover also requires a positive read-only
probe to skip inferred-overlay clearance. A negative or unavailable probe ends
the Fill without a clearance scroll, focus or typing; this read-only refusal
also applies to older runners. Its native focus then independently
requires a fresh positive live hit read and activates the bound input itself,
with no coordinate fallback. A wrapper fallback taps through the strict press
path before keyboard typing. A missing or negative strict focus read refuses
`LIVE_HIT_UNPROVEN` before focus or typing; it cannot enter a less strict Fill
rung. Ordinary keyboard and viewport clearance, front surfaces, and Android
keep their existing rules.

| Optional iOS capability | Required for |
| --- | --- |
| `STRICT_LIVE_HIT_V1` | Strict overlay presses and Fill focus |
| `LIVE_HIT_PROBE_V1` | Read-only overlay probes and the runner generation supporting strict Fill focus |

A missing required capability refuses before dispatch; re-run, and if it repeats,
update or reinstall the plugin. A target hit point never authorizes a drag corridor:
scroll-until drags retain the static cuts required by the
[scroll-until overlay policy](#scroll-until-overlay-policy). A zero or undersized band still refuses
`SCROLL_BAND_TOO_SMALL`. For scroll-until, the row's `scrollBand.status`
distinguishes `no-geometry`, `overlay-cut` and `clear`. For plain-scroll band
selection and refusals, see [the plain-scroll contract](#occluded-taps-and-focus).
The walker passes that band to the shared scroll handler so the drag starts
inside it, narrowing the existing keyboard-safe band. A caller band is also kept
clear of the system gesture edges: 48 dp from the top and bottom window edges on
Android, using the snapshot's display density, and 20 pt from the top and 34 pt
from the bottom on iOS. On Android, when the status bar in front of the app is
taller than 48 dp, as with some camera cutouts, the band starts below the bar
instead, because the runner refuses a drag that crosses another program's window.
A runner that does not report the bar keeps the 48 dp. Callers passing no band
use the existing keyboard-safe band. When keyboard or overlay clearance requires
a scroll, it is sized to move the target's centre toward the middle of that band.
On iOS, when that vertical drag covers the whole distance, it ends at rest: the
finger moves at 100 pt/s (faster only to finish the move within 4 s), then rests
250 ms before lifting. The list keeps the speed the finger had while it moved, so the
slow move is what makes it stop near where the drag ends. A drag the band cuts short,
even by a rounded point, lifts as before. A runner without `DRAG_END_HOLD_V1` also
drags as before, and the run log's `scroll drag` line ends `endHold=unsupported`
(otherwise `endHold=250ms` or `endHold=none`).
Precise vertical drags normally keep a 10% dead zone at
touch-down and stop at least one pixel inside the far band edge; short bands shrink the
start inset to allow at least 48 px of travel. A clearance scroll without
a band keeps the cap of 60% of the screen area above the keyboard, without a
minimum-distance clamp.
Scrolls without a clearance distance keep the fixed amount of `0.6` on the window
band; inside a caller band they span its clear interior, except
a keyboard-bound edge, which the band clears by 48 pt so the drag never starts on
the keyboard. A scroll-until drag of that full length glides on after the finger
lifts, so a list shorter than the whole travel can pass over its target. On iOS,
while the capture gives the target's position and its centre is outside the band,
off screen or covered, a vertical scroll-until drag goes toward the band, is sized to
bring that centre to its middle and ends at rest when it covers that distance. Once a
scroll-until step's drag has had to turn back, its later sized drags end at rest even
when the band cuts them short. An explicit band shorter than 50 px or narrower
than 2 px refuses `SCROLL_BAND_TOO_SMALL` before anything is sent. A vertical drag
inside an explicit band also refuses if its rounded endpoints leave less than
48 px of travel, including when fractional band coordinates pass the size check,
because a drag under the touch slop would land as a tap.
For scroll-until capture, overlay clearance and navigation safeguards, see
[Plan checks and screen evidence](#plan-checks-and-screen-evidence).
Successful iOS fast-runner scrolls now run the same bounded settle wait as taps
before returning, using snapshot equality. Results
include `meta.settle` and `meta.timings_ms.settle`; a timeout reports unsettled
rather than proving the target safe. On iOS, an advisory settle snapshot timeout
leaves the screen reader running without changing the dispatch result or settle
budget. If the next ordinary command also times out, its own timeout path still
contains and relaunches the reader. `RN_SETTLE=0` or `false` skips this wait,
its probes and metadata, but does not disable the walker's frame guard below.
It then requires a unique rebind to the refused target's testID and kind before
retrying, including keyboard-fallback wrapper
taps. A target without a testID cannot rebind after scrolling, except for an
ordinary quoted Tap on a button. That Tap rebinds when exactly one button on the
whole new read, off screen included and alerts excluded, matches the plan's quote
with the original kind and label, no testID, and width and height each within
1 pt of the original frame. Position may differ, so a sole same-size replacement
button receives the press. Two or more such buttons refuse `TARGET_AMBIGUOUS`
with their count and nothing tapped. Android identifies a control that has no
testID by its spoken label, so that Tap rebinds by the identifier; when two or
more controls share the label as their identifier, it refuses the same way. Fill,
hidden-text presses and stored-selector replays keep the strict rule. After an
executed quote-bound press, a further attempt resolves the plan line afresh.
Otherwise a missing or nonunique identity refuses `TARGET_NOT_FOUND` with
“stayed off screen after one scroll”. The
[quoted-tap rebind regressions](../qaren-core/test/unit/qa/quoted-tap-rebind.test.ts)
pin these cases.
Phrase press/fill steps may scroll toward a uniquely name-matched off-screen target
up to six times, with a settled re-read and fresh resolution after each scroll;
an unchanged screen stops the search with “stayed off screen after N scrolls”.
After scrolling to resolve or uncover a press or fill target, or after a scroll
step whose momentum may still move it (across blocks too), capture requires
agreeing consecutive frame readbacks within the existing bounded readback
budget; otherwise `SCROLL_UNSETTLED`
refuses without another dispatch or recovery. Keyboard-fallback focus readbacks
use the same settlement check. When the settled capture after a resolution scroll
leaves the target's visibility unknown, has more unresolved React identities, or
has more unassociated press-capable (or fill-capable) hosts for the step's kind
than the capture that decided the scroll, the action spends its one existing
expiry refresh on a fresh capture; no new budget or refusal code applies.
When timing observation is enabled, `settle-readback` metrics report `moved` as
the symmetric difference between frame sets and `maxDelta` as the largest
vertical change among identities unique in both captures. The
[readback implementation](../qaren-core/src/qa/walker.ts) owns these diagnostics.
A second occlusion fails with that same off-screen explanation; wrapper fallback
reports that nothing was typed. This refusal does not become
`ACTION_OUTCOME_UNCERTAIN`. For check and wait visibility rules, see the
[screen evidence contract](#plan-checks-and-screen-evidence).
See the [occlusion regressions](../qaren-core/test/unit/qa/occlusion-walker.test.ts).

### Fill verification and keyboard fallback

Fills use strict native value verification first. An eligible iOS field can skip
typing under the [already-set rules](#fill-ladder). Otherwise a strict fill replaces
the field's content: the bound input is cleared before typing, and verification
expects exactly the plan text. Only a field that reads as empty and is tapped at
[the strip a bar leaves free](#ios-raised-covers) is not cleared first. For keyboard
fallback's replacement request and read-back policy, see below.
Rebinding an input without a testID requires its original label and native type,
except for the guarded [unnamed placeholder pairing](#check-a-plan).
The same frame alone cannot substitute a different input.
For strict fills, only a stable exact read-back
verifies a fill. A masked secure read-back or an unreadable one records a
passing row with reason `UNVERIFIED_FILL`, never a verified pass; an empty or
placeholder read-back of a non-empty fill on any field, a secure mask whose
length matches neither the character nor the UTF-16 count, or any other
mismatch fails without retry. A read-back that differs from the typed text only
by letter case (same length, equal ignoring case) means the app re-cased the
value: it records a passing `UNVERIFIED_FILL` row, never a verified fill and never
a refusal, with `caseNormalized: { chars }` beside the reason and a receipt and
report detail such as `field case-normalized 12 chars`. The iOS runner makes that
comparison itself (verdict `case-normalized`), so the value never leaves it. A different
letter is still a mismatch. A screen change alone never verifies a fill. A quoted
iOS fill can use keyboard fallback when no observable native input resolves, or
strict binding refuses `NO_TEXT_INPUT_TARGET` before any text mutation for a
non-native-input target. Phrase fills and stored text selectors do not use
this fallback; a stored testID replays through it exactly as the walk did.
Ambiguous targets and potentially mutated fills still fail.

On iOS, if the bound field disappears after typing (for example, an auto-submitting
code field), the runner skips its post-type attribute read and stops verification
at the existence check instead of retrying value reads. Verification returns
`unreadable` with `verifyStable: false`, preserving the `UNVERIFIED_FILL`
classification above; disappearance does not prove the entered value or the
submission outcome.

On Android API 26 and later, a fresh read of the bound input with null text
and no hint showing counts as empty, so clearing a plain field verifies as
`exact`. A clear that reads back the placeholder remains `ambiguous`. Stale
reads, and null text with unknown hint state, remain `unreadable`.

On Android, an app can refuse a text and put its own back. When the last reads
agree on another text than the typed one, and the field showed that same text
before the Fill, the step fails with "The app did not keep the typed text: the
field shows what it showed before". QaReN does not set the text again. A plain
field that already held the typed text still verifies as `exact`.

Such an app puts its text back from its JavaScript, which can be slower than the
read. With a connection to the app, QaReN therefore asks it one empty question
before that read and waits up to 10 seconds for an answer. If the connection
breaks, QaReN waits for it within the same 10 seconds and asks once more. When no
answer comes and the field still reads as the typed text, the step fails and says
that the app did not answer, or that the connection to it was lost. A masked or
unreadable field keeps its `UNVERIFIED_FILL` row.

An Android password field shows one dot for each character. A new password with
as many dots as the old one therefore looks the same whether the app kept it or
not. The step then fails after one attempt with "The password field shows the
same dots as before, so QaReN cannot tell whether the app kept the new password",
also when the app did keep it. Use a password of another length, or fill the
field with a text of another length in a step before.

These sentences hold no typed text, so a run with secret inputs shows them too.
A refusal can still go unseen: one that comes after a timer or a server's answer,
one in a field that is replaced or cannot be read, and a password of another
length in an app that gives no answer. Without a connection to the app, for
example in an installed release build, QaReN reads the field at once and does not
wait. Check the field's effect in a later step when that matters. This requires
runner capability `FILL_CAUSE_V1`; an older runner is stale.

On Android, a quoted Fill can target a native input that is hidden in place
(for example, a transparent one-time-code input) when its nonempty frame is
inside the viewport, clear of the keyboard, and it already holds input focus.
It does not scroll or tap to focus that input. Without focus, the Fill refuses
`TARGET_NOT_FOUND` immediately: tap the visible control that focuses the input
before filling it, or fill a visible field instead. At dispatch, the runner
requires one exact identifier match in a complete accessibility traversal and
rechecks the input's class, frame, app package, enabled/editable state and focus.
It replaces text with `ACTION_SET_TEXT`; rejection refuses without a keyevent
fallback. The ordinary read-back verification rules above still apply. This
requires runner capability `FOCUSED_HIDDEN_INPUT_V1`; an older runner is stale.
The exception does not make the input visible evidence for Tap or checks, and
does not apply to phrase Fill targets or genuinely off-screen inputs; an
explicit Wait can count such an input present, as
[screen evidence](#plan-checks-and-screen-evidence) describes.

For quoted strict fills, React-only identity merging and duplicate counting follow
the [targeting rules](#check-a-plan). A strict fill never acts on a React-only
input: when one is the only match, an accessibility-hidden input represented
only in React evidence returns `TARGET_NOT_FOUND`, allowing the guarded
native-wrapper fallback without scrolling. A genuine offscreen native input still requests scrolling; an onscreen
native input resolves strictly.

Tap-based fallback requires one onscreen, enabled, nonsecure native element
carrying a unique testID, with no matching observable native input or secure node.
A quoted base testID reaches its `-pressable` wrapper only while an element or
React host carrying the base testID is also observed, or, with no React host
evidence and incomplete React coverage, while exactly one native element carries
that exact wrapper testID and encloses no other text entry; no other suffix is
assumed. Strict fills never use this mapping.
An identified native wrapper with another testID can also stand for the input
when complete React host and ancestry evidence proves it encloses exactly one
input host and its merged label equals that input's testID, text, label or
placeholder. A separate same-label element does not establish forwarding.
A wrapper echoing its hidden React input's identity counts as that one input
for fallback, unless complete React ancestry places the input outside the wrapper.
This does not collapse candidates for strict fills.
The [already-set rules](#fill-ladder) can avoid the fallback focus tap. Otherwise,
the keyboard-down path requires proof that the keyboard is hidden before the
tap (with the [one-scroll occlusion recovery](#occluded-taps-and-focus)). Every
binding after the tap, including refreshed strict bindings,
must uniquely resolve the original testID or its proven wrapper-to-input
identity; a matching label cannot
substitute for that identity. If the same input becomes natively observable,
strict verification resumes. Otherwise the keyboard must become visible and
the target must remain eligible. React evidence that the intended input is
unfocused vetoes typing.
If React reports the field focused after the tap but no keyboard is observed,
iOS fallback blurs it through JavaScript, re-finds the same identity on a fresh
settled capture, and taps once more with a bounded keyboard wait.
`RN_KEYBOARD_GUARD=0` disables this recovery. A failed blur, missing identity,
or refused tap refuses without typing. After the second tap, the same input
becoming natively observable resumes strict verification; otherwise a
still-hidden keyboard refuses without typing.

When the keyboard is already up, iOS fallback types only with positive React
proof that the intended input is focused. With an eligible target that does not
skip, QaReN taps it, recaptures with the [settlement check](#occluded-taps-and-focus), rebinds the
same identity and then requires that proof. Without a target, it requires that
no secure or disabled element carries the quoted
testID and React reports that exact input focused. The guard and proof use the
quoted ID unchanged, including a literal `-pressable` suffix. Only an
observed wrapper in the tap path establishes a wrapper-to-base identity mapping.
Focus is checked before clearing and, after runner readiness and health checks,
again before inserting text. Every fallback path, including a keyboard-down
transition, requires positive proof that the intended input is focused before
either mutation. A false, unbound, unreadable or failed read before clearing returns
`NO_TEXT_INPUT_TARGET` with no mutation. An unknown keyboard state still refuses.
Each walker focus decision logs one value-free `fallback-focus` line.

For non-secure focused fields, QaReN checks the current content before typing.
The [already-set rules](#fill-ladder) apply before replacement. When typing is
needed, an empty field receives text directly. A nonempty controlled field (at most 256
characters), including a private runtime input, is cleared through the input's own
change handler inside the app. The clear checks that the input is still focused
and controlled and returns no value. The host requires two consecutive empty
observations before sending the first character, and re-proves focus before both
clearing and insertion. A prefill
exceeding the bound, an unavailable initial content state, or a field the clear
refuses to reach (unfocused or uncontrolled) refuses with `TEXT_ENTRY_UNVERIFIED`
and no mutation; a clear with any other outcome reports a possible mutation. If the cleared
field is not proven empty, focus moves, or the step budget expires, no replacement
text is sent and the refusal reports a possible mutation.

A non-secure replacement containing more than one grapheme is typed in two bursts,
including when the field starts empty. As with element typing, QaReN types the
first grapheme alone to avoid keys being dropped while the app renders its first
change, waits 500 ms and requires two consecutive observations of the same nonempty
content length with focus kept, then types the rest. If the first burst never
settles, the remaining text is not sent and the refusal reports a possible mutation.

After typing, an exact controlled non-secure value verifies the fill. Readable
mismatches, including dropped characters and app formatting such as `123456`
becoming `123 456`, remain honestly unverified. Only a proven retained prefix from
the prior value followed by the requested text permits one bounded clear-and-retype,
with the same focus and empty-state proofs. A retained prefix after that recovery
fails with `TEXT_ENTRY_UNVERIFIED`; other mismatches remain unverified. Unreadable
final values also remain unverified. SECRET non-secure runtime inputs instead
require an exact length/content match; a confirmed mismatch is never retyped, and it
fails the step unless the one [Fill ladder](#fill-ladder) step to the change handler then
verifies exactly. These comparisons run inside the app; only state and comparison metadata
leave the process, never the value. For runtime-input tier selection, readback protection,
value-free SECRET mismatch facts and TEST-PII output redaction, see [Runtime inputs](#runtime-inputs).

Secure fields retain direct typing: they are never cleared, their
values are never read, and the result stays unverified. **Known limit:** a prefilled
secure field is not replaced. Use the app's own reset or recovery path to reach an
empty secure field before filling it; automatic secure clearing needs a future
value-free content-state source. A prefilled secure field also
[withholds every later screen of the run](#secure-values-the-run-did-not-type). A runner
must advertise `FILL_EVIDENCE_V1` on both iOS and Android, and `FOCUSED_REPLACE_V2`
on iOS. Session startup routes a missing capability through the bounded
source-rebuild path instead of
accepting the released artifact; see [prebuilt runner selection](../../README.md#prebuilt-runners)
for persistent rejection of stale iOS prebuilts. A refused insertion on an empty
field keeps the runner's mutation disposition. The [focused replacement tests](../qaren-core/test/unit/device-fill-focused-replace.test.ts)
cover these guards and mutation reporting.
An unverified keyboard step records a passing row with reason `UNVERIFIED_FILL`,
allowing later plan steps to continue; it does not establish the field's final
value. Apart from that one replacement recovery and the ladder step below, failed
keyboard typing is not retried. Before the pre-focus comparison, fallback tap or
no-target typing dispatch, the value is protected under the
[shared masking rules](#input-value-masking), and screenshots follow the
[effective media policy](#video-publication). For block persistence after fallback, see [Saved blocks](#saved-blocks).
Eligibility is owned
by the [resolver](../qaren-core/src/qa/resolve.ts), exact identity counting by
the [shared identity model](../qaren-core/src/qa/identity.ts), and both are
covered by the [fallback tests](../qaren-core/test/unit/qa/keyboard-fallback.test.ts).

#### Fill ladder

Every Fill records the rung it used as `method` on its ledger row, including
streamed rows, interrupted-run reconstruction and capture-failure rows. The report
shows it as `via <method>`:

0. `already-set`: on iOS the field already held the exact value on a fresh, stable read, so nothing
   was cleared or typed. This is value evidence, not typing proof; the passing row records no value.
1. `keyboard`: typed through the keyboard (native element typing, or focused typing into an
   empty field).
2. `clear-type`: the field held text, so it was cleared through the input's own change
   handler and then typed through the keyboard.
3. `set-handler`: entry through the input's change handler was attempted, followed by exact verification if set.

A secure field is never pre-read for skipping. Private values are compared inside the app;
only comparison metadata leaves it. Unreadable, placeholder, formatted, case-only and unstable
matches keep the existing typing path. Android keeps typing. A controlled iOS input
reached through fallback can skip after two exact comparisons that also prove focus.

Before a fallback focus tap, iOS can also skip when the plan names the input by its
own testID. Complete React host evidence in the ordinary capture must prove there is
exactly one fillable host carrying that ID as its testID or nativeID, neither hidden,
disabled nor read-only. Exactly one other host must carry the observed tap target's
testID, which differs from the input's. The target's own React entry must name that
host as its own and list exactly that one input host beneath it; an input rendered
through a portal does not count.
The overlay probe and centre coverage checks still
run first, including after a clearance scroll. Two exact in-app reads, 150 ms apart,
must both report a controlled, non-secure, enabled input. Success records
`already-set` without a tap, keyboard wait or further capture; the field keeps its
focus state and no focus handler runs. A missing proof, failed comparison or
non-abort read error keeps the tap-and-type path. See the
[pre-focus regressions](../qaren-core/test/unit/qa/keyboard-fallback.test.ts).

To require a change event even when the value already matches, add a trailing `(always retype)`,
for example `Fill "name" with input NAME (secret) (always retype)`. It combines with
`(any method)` in either order, case-insensitively. Behaviour labels must trail the line;
a label written within the target stays part of that target under the existing grammar.
Saved blocks retain `(always retype)`, including login replay.

When rung 1 or 2 refuses with `TEXT_ENTRY_UNVERIFIED` and a mutation of `none` or
`observed` (never `possible`), iOS steps once to rung 3 inside a 2-minute budget from the
step's start. The step needs the input's testID, a fresh capture that has not lost the
target (a natively visible target must still be on screen; a hidden input must still
resolve by its testID in the app, or the step sets nothing), and a controlled non-secure
editable input; secure and disabled fields never reach it. Rung 3 uses the
same exact verification: a private or readable mismatch after it fails the step without a
further handler attempt. A rung 3 refused without mutation leaves the original typing
result and method standing, with the value-free `FILL_HANDLER_REFUSED` qualifier.
That handler attempt is not repeated by an ordinary step retry; the allowance resets
only for a new Fill item. A value-free `fill-ladder` line in the run log records each
handler result.

Verified rungs 1 and 2 count as proof that the value was typed as a user would. A verified rung-3 pass counts
only when the plan labels the step `(any method)`, for example
`Fill "email" with input EMAIL (any method)`; otherwise the row passes with reason
`FILL_SET_BY_HANDLER`. The label is read from the plan line and is not stored in saved
blocks. An unreadable handler result never establishes the final value: focused-input
fallback rows describe it as set through the change handler with `UNVERIFIED_FILL`,
retaining `FILL_SET_BY_HANDLER` unless labelled `(any method)`. The label does not make
an unverified result proof. Android has no rung 3 yet.

### Plan checks and screen evidence

When a step fails on its own target (`TARGET_NOT_FOUND`,
`TARGET_NOT_FOUND_AFTER_LAUNCH`, `REPLAY_SELECTOR`,
`TARGET_AMBIGUOUS`, an unmet quoted wait including `TARGET_REACT_ONLY`, or a
scroll that stayed off screen),
the receipt's `failure` carries `screen`, `suggestion` and `subreason`.
These diagnostics also survive when a walk explicitly refuses an authored line,
including `BLOCK_START_MISSING` for an absent saved-block start marker. A run-level
refusal preserves its own code and exit code without attributing an earlier row's
line, send, or screenshot to the refusal.
`screen`, the last-observed text in the ledger's `failure.seen`, and the suggestion use the
newest admitted observation, including captures taken during step recovery;
the failed judgment's reason retains its original screen evidence.
A refused walk that passed a step, or whose refused line had already sent its
own action to the app (the ledger's `refusedLineSent`; an action the runner
attests it blocked before any input reached the app does not count, nor does
one a recovery such as a login replay sent for that line), says how
far it got: the receipt's `failure.progress` carries `steps_passed` (distinct passed lines of the
plan's own blocks; a login block's or an interruption dismissal's rows do not
count), `last_passed_line`, `refused_line` (present only for an explicitly refused
authored line), and `refused_line_sent`. The final failure in `run.json` retains
the same progress, and one matching sentence appears in `failure.detail` and
`report.md`, even for a refusal with no failing step. Older ledgers without
complete row provenance do not yield an exact count. A refusal with no proven
pass or own send carries no progress. After successful teardown, `qaren status`
reports `cleaned` with no failure; read the check receipt or `run.json` for the
check's outcome.
An original `TARGET_AMBIGUOUS` code is preserved, but the displayed subreason
and suggestion describe ambiguity only when the newest observation still has
multiple on-screen native matches for that target.

A quoted Wait that fails on a stable duplicate testID reports `duplicate-id`
when the newest admitted observation still shows multiple matches and the
visibility evidence still supports the miss. The suggestion gives up to three
locations by view kind and frame and notes any additional matches. Give the
intended view a unique testID and quote it in the Wait, or quote exact visible
text that identifies it. The `duplicate_wait_target` recovery directs you to
inspect the last observed screen and marks restart, rebuild and cleanup
inapplicable to this diagnosis. If the newest observation supplies passing,
ambiguous or uncertain evidence, the failed Wait keeps its usual last-screen
diagnostics. `check` reports `FAIL` with `PLAN_STEP_FAILED` and exit code 1.

`screen` lists up to 20 controls from that observation, the target's
own matches first, with role, testID, label, enabled, hittable, off-screen
state and a primary mark for the first enabled, hittable, on-screen button in
screen order whose masked label, trimmed and case-insensitive, is Continue,
Next, Done, Submit, Confirm, OK or Save. If that primary falls beyond the cap,
it takes the final slot. Disabled controls remain listed; `enabled` follows
semantic disabled state, including React disabled or read-only evidence, as do
the enabled count and disabled-target advice. The screen includes the capture's
age (`ageMs`) and whether a device action ran after it (`afterDispatch`);
`counts` covers all controls in the first 2,000 captured elements, before the
20-control cap. Failed checks after interruption recovery was considered also
carry `failure.screen` from the newest admitted observation, without target-miss
`subreason` or `suggestion` other than the `keyboard-covered` diagnosis below and
the iOS [`text-cut`](#drawn-text-on-ios) one; a previous-planned-press veto may supply the
[recovery suggestion](#step-recovery). Other non-target causes, including render
errors and scroll dispatches that returned a failed result, carry none of these three
failure fields, except an Android [Back that left the app](#back-left-app), which
sets `subreason` and `suggestion`. A step that ended `ACTION_OUTCOME_UNCERTAIN`, a scroll included, adds
only `subreason`, one of the [uncertain-outcome reasons](#uncertain-outcome-reasons);
its `screen` and `suggestion` keep their existing sources (a rejected check's screen
and the interruption-ownership suggestion). The exception is
`check --installed-app`: there every `PLAN_STEP_FAILED` other than a
previous-planned-press veto or an [uncertain outcome](#uncertain-outcome-reasons)
sets `suggestion` and `next_action` to its usual next
action followed by a fixed sentence naming the mode's native-screen-only limits;
a repeat notice below wraps that `next_action` rather than replacing it. Labels follow the
[input value masking contract](#input-value-masking), including its fixed-control-word
exception when screen text is withheld; testIDs remain unless they hold a
protected value, in which case they are masked whole. An installed-app run masks
every testID unless its config says `show`; see
[Screen text of an installed app](#screen-text-of-an-installed-app). `suggestion` is one plan edit
for the miss reason; target-miss suggestions carry no app text and point to
`failure.screen`. A start that a [system dialog covers](#saved-blocks) needs an answer to that dialog
instead, so there `report.md` heads the advice "Suggested next step". The suggestion supplies
the walk's `next_action`, subject to the [cleanup precedence](#ios-admission-and-cleanup).
It describes what was observed and never
proposes a Wait for an enabled state, because a quoted Wait passes on a disabled control.
Repeat matching applies only to target-class failures and
[`back-left-app`](#back-left-app) failures carrying a `subreason`; a
failure with one of the uncertain-outcome reasons is not target-class and is
not matched as a repeat.
When one of the last 20 `check` runs failed the same plan line with the same code and
subreason on the same platform, app, recorded Git revision, worktree fingerprint
and plan hash, `failure.repeat` names it and the walk's guidance leads with
"same failure, plan unchanged". When one of those runs of the same plan on the same subject
passed after the oldest such failure, `failure.repeat.passed_since` names the newest such pass and the
guidance says the app can show the step a different screen on a re-run, such as
a prompt it shows only once, instead of saying a re-run is unlikely to differ.
For `evidence-incomplete`, the notice instead
follows the existing re-run advice; for `system-dialog-in-front`, whose cure is on the device,
only the earlier run is named after the advice; `previous-plan-press` keeps its
`inspect_last_observed_screen` next action and records only `failure.repeat`
([step recovery](#step-recovery)). Plan identity and step-line comparison ignore
QaReN's prepended broken-plan marker lines, so automatically flagging a saved
plan does not prevent repeat matching. Receipt step numbers remain physical
plan lines. A superseding CLI failure, such as cancellation, a deadline or
candidate drift, keeps its own guidance instead of the walk's target diagnostics.
The scan is informational and reads the run
records only. `report.md` shows the same
screen as a table under the failed step.

For phrase actions, the selected control's observed name must contain the words of the phrase that name it; otherwise the step refuses `TARGET_NOT_FOUND`.
The 30-candidate bound counts the controls on screen; scrolled-out controls are reached by scrolling toward the one the phrase names, and two or more scrolled-out name matches refuse `TARGET_AMBIGUOUS`.

A check is literal only when its entire payload is one quoted string:
`✓ "Welcome"`. Text outside the quotes, as in
`✓ The heading shows "Welcome" and no error is visible`, makes the whole
expectation a phrase check. Phrase press, fill and wait targets, phrase
scroll-until targets, phrase checks and unrecognised verbs require
`TYPESAFE_API_KEY`. They run the fixed Jev readiness probe even when another
line is unparseable; a missing or rejected key refuses `JEV_UNREACHABLE` before
device selection or leasing. Plans with only quoted targets and literal checks
need no key; recognised back, dialog and fixed-scroll steps also stay model-free.
When a key is available, [app-interruption recovery](#step-recovery) may ask Jev
for a safety veto even in a plan with only quoted targets.

#### One quoted target per line

A Tap, Double tap, Wait, Scroll, Fill or `starts on:` line acts on its quoted text or
testID alone. When the line also says something that lookup would drop, the plan refuses
`PLAN_UNPARSEABLE` before device access and names the edit:

| Line | Write instead |
|---|---|
| `Wait for "Loading" to disappear`, `Wait until "Loading" is gone` | `✓ "Loading" is not on screen`, after a line that names the screen ([absence checks](#absence-checks)) |
| `Wait for the "Upload" to finish`, `Wait until the "Intro" animation ends` | `Wait for "Done"`, a text that shows once it has finished, or the absence check when the text leaves the screen then |
| `Tap "Settings" then "Profile"`, `Tap "Next" 3 times` | one numbered line for each action |
| `Press and hold "Row"`, `Tap anything except "Delete"`, `Toggle "Dark mode" off` | a line that quotes only the one control to tap; QaReN has no step for the rest |
| `Tap the second "Save"`, `Tap "Save" at the bottom` | `Tap "save-footer"`, the testID of the control meant, since the text alone matches several |
| `Wait for "A" or "B"` | a Wait for one of them |
| `Wait until "Submit" is enabled`, `Wait for the selected tab "Orders"` | `Wait for "Submit"`, `Wait for "Orders"`; a Wait does not check a state |
| `Fill "Email" with "me@example.com".` or `… and submit`, `Fill "Email" with the text "me@example.com"` | `Fill "Email" with "me@example.com"`, with nothing after the last quote |

Words that only say what the target is or that it appears stay allowed, such as
`Tap the "Save" button`, `Tap the "Buy milk" task`, `Tap the button labeled "Save"`, `Wait until "Welcome" is shown on screen`, `Wait for the app to show "Welcome"`
and a final full stop on any line except `Fill … with "…"`. A describing word QaReN does not know
goes after the quote, or before a kind such as button or field, as in
`Tap the "Monthly" subscription` or `Tap the login button "login-btn"`; directly before the
quote, as in `Tap the subscription "Monthly"`, it refuses. A line whose target is not in
quotes goes to Jev with all its words.

#### Absence checks

`✓ "Promo card" is not on screen` (or `… is not visible`) passes only when the
app proves the quoted text or testID is gone. Text is matched as a case-sensitive
substring, so quote it exactly as the app shows it: a misspelled target is
always absent. It needs no key and never asks Jev.
Characters nobody sees do not count, in the plan or in the app: direction marks,
zero-width spaces and joiners, soft hyphens, and the selectors that choose the
style of an emoji or a letter. Apps put them around names, prices and numbers in
translated texts. A no-break space still differs from a space, and a quoted
check that expects text, a `Wait` and a `Tap` compare every character.
Before this form existed the same line was a phrase check judged by Jev.

The intended screen must be named earlier in the same block. QaReN takes the
nearest quoted `Wait for` or `starts on:` line, even when a `✓` line is closer,
and the nearest literal `✓` line only when there is no such line. It passes over
a line whose text overlaps the absent target. A block without a usable line
refuses `PLAN_UNPARSEABLE` with "an absence
check needs the intended screen named before it in its block". That screen stays
mounted in the native tree on every passing read; a scrolled-out anchor counts.
A [saved block](#saved-blocks), a saved login block included, picks the same line
from the plan's own words and checks the screen by them, or by the stored
identity when [the replayed line looks for that](#saved-blocks).

The check reads the screen for up to 15 s, sending nothing and running no
[step recovery](#step-recovery), so no dismissal can close the very card it
checks. It passes when consecutive complete reads, from the start of the first
to the end of the last at least 1 s apart, show the target absent with an
unchanged screen. The target is present when its text is visible, a visible
element's accessibility label contains it, or a visible element's testID equals
it. An element taller or wider than its visible area counts as visible once it
fills at least half of that area, the rule a `Wait` uses. When the target is
present on the last read that finishes within the allowance, the check fails
with
`"<text>" is still on screen <how it was found> after the check's 15 s allowance`.
That failure is definite and, like a failed literal check, can mark a saved
plan broken. A read the allowance cuts short does not count: when at least
1.5 s of the allowance remained after that sighting, time enough for a pass,
the check ends unsure instead.

The next action of a check that ends `CHECK_UNSURE` names the step to take, in
fixed words. It offers another text only when that text proves the same thing
and is not private, and otherwise says to keep the line, find in the report what
kept it unsure and re-run. For an absence check, that text is one that shows
only when the checked text is gone; for a quoted check, one that proves the
same; for a phrase check, the exact text in quotes. An absence check says
instead to add a Wait for the anchor screen when that was not on the last read,
to clear what was in front of the app, or to re-run once when a read did not
finish. A quoted check also says to re-run once when the read after recovery did
not finish. When the check is a step of the saved login block that
[recovery](#step-recovery) replayed, the next action starts with
`in the saved login block:`.

How to clear it depends on what was in front. A dialog or the development menu
needs a step that answers or closes it, such as a Tap on the menu's own close
button. A Wait does not clear the menu when its target can be read behind it.
The development launcher or its tutorial needs a return to the app and then a
Wait. No one step takes the development menu's floating button away, and a
read-only or navigation-only plan answers nothing, so there the next action is
to close it before the next run.

Missing evidence never proves absence. The check ends `CHECK_UNSURE` with
"the absence of "<text>" was not proven" and a cause when no read finished,
the screen kept changing, a system dialog or the development menu stayed in
front, a read did not finish after the target was last seen with at least 1.5 s
of the allowance left, the last read was incomplete, a node carrying the target
is still mounted and not proven gone (off screen, hidden, under the keyboard, or
known only to React, such as text behind a modal, drawn under another
accessibility label, or an Android list row scrolled out of view), React's
per-host text was not read completely, a view hidden from accessibility or
without a width or height has text or a label QaReN cannot read, beside such a
view a shown view that the phone may leave out holds words QaReN cannot read, on
iOS a text field inside an accessible view is not shown to lack the words, or
the anchor screen was not on the last read. A last read refused as an
incomplete snapshot refuses `NATIVE_SNAPSHOT_INCOMPLETE`, as a literal check
does. In installed-app mode, without React evidence, hidden React hosts cannot
be read and are not checked. A screen that changes continuously, such as an
animation or a countdown, never settles and stays unsure; a card a late network
response adds after the check passed is outside what one check can prove.

On Android, a native toast (`Toast` / `ToastAndroid`, unlike a banner or snackbar
drawn inside the app's own window) uses a non-touchable window that Android omits
from the accessibility window list, so a literal `✓ "…"` check and a `Wait for "…"`
do not see it. Only an absence check, `✓ "…" is not on screen`, judges a toast: for it
the Android runner (`ANDROID_TOAST_V1`; an older runner takes the rebuild path) also
reads Android's notification toast queue for the app under test. The verdict of a tap,
a wait, a scroll or any other step never depends on a toast. With a
[private list](#private-texts-on-screen) set, QaReN reads that queue on every step, and
what it finds there decides only what is published. On Android 11 and newer, when the
app targets Android 11 (API 30) or higher and its front text toast carries the
quoted words in its first two lines (with unseen characters dropped as above), the
target counts as present (`in a toast`): the check never passes while that toast
remains active, and fails with
`"<text>" is still on screen in a toast after the check's 15 s allowance` when the
app keeps it up across the allowance (or queues it without drawing it before the
allowance ends). On a long single-line toast that wraps past two lines without a
line break, Android's queue still holds the whole text, so words cut off at the end
of the toast still count as present. When the words appear only after the second
line break of a text toast (where Android can cut a toast to two lines), when the
app has queued a toast carrying the words behind another toast, when the app shows
a toast with a custom view, targets API 29 or lower, or runs on Android 10 or older
(where Android's queue does not expose the toast's words), or when Android's toast
queue could not be read, the read stays `CHECK_UNSURE`. Because `✓ "…" is not on
screen` waits up to 15 s for the words to leave and settles across 1 s after they
leave (longer than a text toast's 250 ms exit animation), and a single Android
toast (`SHORT` about 2 s, `LONG` about 3.5 s) leaves well within that allowance, a
passing check proves that no toast of the app still shows the words when the check
finishes — not that a single toast never appeared before fading.

A screen pushed over another one usually leaves the lower screen mounted and
hidden. QaReN compares the quoted words with the text and labels of those
hidden views inside the app and gets one answer per view: it carries them, it
does not, or it cannot be read. A text laid out with no width or no height is
compared the same way, and so is, on iOS, a view with a testID and no width or
height, such as a pull-to-refresh control at rest. The phone can leave a view that is
drawn out of its list, so beside a view with a testID and no size the check has one more
rule on iOS. Here an element is a control, another accessible view, or a view with a
label or a spoken value. The views of a native sheet from `@lodev09/react-native-true-sheet`
and the scroll wrapper of `react-native-keyboard-controller` are kinds QaReN knows beside such a
view. The app also answers for every other view in sight, except a nested text and a text QaReN
cannot read as plain: it compares that view's text, label, title, placeholder or spoken value
with the quoted words. A view it says does not hold them settles, also inside another element,
and behind an open sheet or `Modal`. The app also retries a text inside an animated view, such as
an animated scroll view, that only that view, alone or with a static transform of the text's own,
keeps from being plain. The transform may be the one that centres a field's label. Neither the
animation of the view nor that transform changes the words. The retry runs on a page hidden from
accessibility too, such as one under a form sheet. QaReN gets no content of a retried text, so the
app joins these texts with the plain ones, and when they can show the words together it does not
tell QaReN of any of these texts that it lacks the words. So the check can pass while a part-height
native sheet is open and the words are nowhere.
The check stays unsure, even when the words are nowhere, while the screen shows:

- a view of a kind QaReN does not know, such as SVG text, or a web page: the phone does not
  list words that a page draws on a canvas or marks `aria-hidden`;
- a text field, a native header, a native tab, a pull-to-refresh control or a switch whose own
  words, such as a placeholder, a title or a spoken value, hold the quoted ones or cannot be
  read. A field counts as read only when React holds it as empty: the app never compares
  typed text;
- an element without a size that holds a view with one and does not clip it, such as a
  button around an icon with an absolute position, also when the icon is hidden from
  accessibility, when the app cannot answer for that element;
- a text with a size inside a view without one, unless that view clips it;
- an element, or a view QaReN cannot read, inside any view without a size, also one that
  clips what it holds;
- an element inside another element or behind an open `Modal`, when the app cannot answer for
  it, or any other view behind an open `Modal` or native sheet that the app cannot answer for;
- a view marked as modal (`accessibilityViewIsModal` or `aria-modal`), or a modal screen or
  sheet of `react-native-screens`, while an element or a view QaReN cannot read, such as a
  text or a native header, is shown outside it. When the whole screen behind it is hidden
  from accessibility, the check can pass;
- a text on a control, such as a `TouchableOpacity`, that QaReN cannot read as plain, when the text
  of that control holds the words in other letter case, accents or spaces, such as `Saved` in
  "Unsaved changes", or is more than QaReN reads, such as a whole page in one control;
- texts that together can show the words, such as `Copper` and `total` for "Copper total", in
  any order and wherever they stand on the screen;
- an alert or action sheet of the app, whatever stands behind it.

It also stays unsure while the phone lists no view of the page, neither by its testID nor by its
whole text, at the size React gives. That is so while a share sheet or another screen that native
code opened is in front, and on a page without a testID or plain text that the phone lists. iOS
draws a part-height sheet smaller than React lays it out, so a view inside an open native sheet,
or a form sheet of `react-native-screens`, also counts down to 0.9 of that size, by one factor
for width and height.

The check also stays unsure when the phone lists a view whose spoken value holds the words, such
as a progress bar or a switch that the app draws itself. The phone lists a native switch with the
value `1` or `0`, so a check that `1` or `0` is not on screen stays unsure beside it.

The phone lists an open `Modal` on its own, so for what it holds, the views around it do not
count.

On a page where every view with a testID has a size, the check can still pass while a share sheet
is open, also for words that a person can still see above it: animated text and the label of an
icon.

On iOS a text field inside an accessible view, such as a `Pressable`, is left out of the phone's
list. The app answers for such a field on any screen, so the check passes when the words are
nowhere and React holds the field as empty. A label of the `Pressable` around the field does not
count against it, unless a `Modal`, a sheet, an alert or a view marked as modal may cover the
`Pressable`, or the `Pressable` has no size. The check stays unsure when the field holds any text
(typed text is never compared), is not controlled by the app, holds nested text, or when its
placeholder, label or spoken value holds the words. In these cases it can still pass for words
that are there:

- words that native code draws in the field while React holds it as empty;
- a placeholder or label with a decomposed accent or a no-break space, and words split over a text
  and the field's placeholder;
- words still in sight above a part-height sheet or a share sheet, on a page where every view with
  a testID has a size: button text, a native header, styled or animated text, a second field's
  text or placeholder, SVG text and web page words;
- styled text inside an animated `Pressable` that gets its label from an animation, also with no
  sheet open.

Beside a view without a size, the check can still pass for words that are there, also behind an
open native sheet:

- a word iOS draws itself, such as "Back" of a native header or "More" of a sixth tab;
- a word inside a picture;
- words split over two views, when one holds its part in a placeholder of a field, a title of a
  native header, tab or pull-to-refresh control, a label of an element or a spoken value, such as
  a text and the label of a button, the labels of two buttons or two tabs; and words split over
  two texts when QaReN cannot read one of them as plain and the phone does not list it by its own
  words, such as, beside a plain text, a text that animates itself and is hidden from
  accessibility;
- words the app stores with a decomposed accent, as on every screen;
- words with a no-break space, in a label, a placeholder, a title or a spoken value, where the
  plan has a plain one;
- a spoken number, or another spoken value that is not text, on a view that is not marked
  accessible, when the page behind an open form sheet of `react-native-screens` is hidden from
  accessibility and no other view is shown outside the sheet;
- words behind a screen that native code opened, when the phone still lists a view of the page;
- the label of an element, such as a button, in a view without a height, when no view without
  a size on the screen has a testID: the rule above does not look at such a screen.

Behind a `Modal` the check was already open to many of these. These used to be unsure there and
now pass wrongly: words split over a text and a placeholder, over a text and the label of an
element or a spoken value, or over two labels, and a no-break space in a label or a spoken value.

The sheet rules have these other limits:

- A share sheet's row that repeats a text of the open sheet, up to 10 percent smaller, still
  counts as that text, as a row of exactly the size of a text of the page does.
- With the words nowhere, the check stays unsure when a text behind the sheet animates itself or
  has a style QaReN cannot read (a static transform on a text in an animated view is not one), when the texts around
  it can show the words together (such as the names of two tabs, one after the other), and over a
  form sheet whose page no navigator hides from accessibility.
- Beside a view without a size on iOS, the app no longer vouches for a text on a control that
  animates itself or has a style QaReN cannot read, such as a tab's name in capitals, while a sheet,
  `Modal` or full-window overlay is open, so the check stays unsure there with the words nowhere.
- Behind a `Modal` or an empty full-window overlay with no other control on the page, the check
  no longer passes beside a pressable link in capitals, a
  gesture button with animated text, or digits next to a progress bar.

On Android a view with a testID and no size leaves React's text not read
completely.
The comparison sends no words of a view, and the message gives only how many views
could not be read and their native types, with `alert` for an open alert, `page` for a page
of which the phone lists no view and `split` for texts that QaReN read and that can show the
words only together. On iOS the message also names the testID of a view without a size, or
says how many there are and names the first; a private testID prints masked. An answer is one of
two codes, holds the words or does not, or none when the app cannot read the view. The answer for
a text field can tell QaReN that the field is not empty. For a view in plain sight the app gives
one only on iOS, in a run that reads React, which needs a development build: beside a view with a
testID and no size, or for a text field inside an accessible view. The answer for such a field is
one of three codes and never its words. One rule holds for every such view,
whatever else is on the screen. The check stays
unsure when a hidden text has another view inside it, or differs from the
quoted words only in letter case, accents or spaces and its style is unknown;
when a label points at another view or an animation can change it; when React
holds text for a hidden field, or cannot say that it is empty (typed text is
never compared); when the quoted words have no letter and a hidden view speaks a
number; when a tab shows a word iOS chooses; and when a hidden native view, such
as a web view, a map or a kind QaReN does not know, may draw words of its own.

Beside such a view the check also stays unsure when a shown view that the phone
may leave out holds words QaReN cannot read, such as animated text under an
accessibility label. On iOS the app answers for such a text when it is on a
control: it compares the quoted words with all text of that control. Without a
control it answers only for a text it can retry, as described above. The check therefore passes above a bottom tab bar when no tab holds the words. It stays
unsure when the texts of one tab hold them, also together, such as a badge number
and the name after it, or when a view around the control has a label of its own.
Native tab titles are never put together, nor are tab names drawn in a style QaReN cannot read.
Tab names that the app can retry are read like other retried texts, so words that two of them can show together keep the check unsure.

The check can still pass in these cases. Text behind a modal or an alert, or
under another accessibility label, is missed when it is inside an animated view
(a `TouchableOpacity` and a JavaScript stack screen are animated views), has a
`textTransform`, `transform` or shrink-to-fit style, has a view or icon inside
it, is longer than 4,096 characters, is split over two texts, is the
placeholder or typed value of a field (on iOS, of one that is not inside an
accessible view), is a native header or tab title, or is drawn by a
native view such as a web view, a map or SVG text. With nothing hidden on the
screen, QaReN compares such text only inside a control, such as a labelled
`TouchableOpacity`, and on iOS also a field inside an accessible view. The check then stays unsure when the first 120 characters of
the control's text hold the words, on iOS also split over its texts, or hold them
as whole words that differ only in letter case, accents or spaces. Text nested
deep in a control, text in a control inside it, and text in a
`react-native-gesture-handler` button without a button role can still be missed.
Beside a view hidden from accessibility or without a size, the check stays
unsure in most of these cases. On Android that includes text behind
another window of the app, such as an alert, a date picker, a popup menu or a
native sheet: the phone then lists only that window, and QaReN trusts the list
only when it shows, at the same size, a testID or a whole text of the screen the
words would be on. A screen with neither stays unsure too. The check can still pass for words split over two
controls or over a control and a plain text, for words split over two plain texts unless it is an iOS screen with
a view that has a testID and no size, for words an animation sets natively, on iOS behind a view marked as modal
or a native sheet while every view with a testID has a size, and on Android behind a window that repeats a testID or text of the screen
beneath at the same size, behind a native sheet whose window has the sheet's own
testID and size, and behind a dialog of the app's native code that holds a second
React root. In installed-app mode it is always missed. Text in a `display: none`
view, and text that native code put into a hidden field React holds empty, are
not read; neither is visible.

Child environments remove names case-insensitively when they end in `TOKEN`,
`_API_KEY`, `APIKEY` or `:_AUTH`, contain `SECRET`, `PASSWORD`, `PASSWD`, `_CREDENTIALS` or
`_PRIVATE_KEY`, or start with `QAREN_INPUT_`. `SSH_AUTH_SOCK`, `ADB_VENDOR_KEYS` and
ordinary toolchain variables remain available. Only core walk and plan-preflight
receive `TYPESAFE_API_KEY`; core captures it and clears secret-named variables before
spawning tools, preserving Jev authentication and the interruption safety veto.
The log redactor receives its key over a private control socket; log and wire
redaction mask literal and JSON-encoded keys. QaReN's `gh-pr-view`, `gh-pr-comment`,
`gh-pr-edit`, `gh-auth-status`, `gh-user` and `gh-pr-comments` children retain
`GH_TOKEN` and `GITHUB_TOKEN`; unrelated GitHub commands, app launch, Metro,
native builds and the walker do not. GitHub token values are masked in durable
text and JSON, including errors and publication comments. Log helpers receive
redaction values over the private control socket rather than their environment;
a token containing a carriage return or newline withholds subprocess logs.
The `pnpm-install`, `expo-prebuild`, `deps-cache-pnpm` and `deps-cache-config` exceptions retain
`NPM_TOKEN`, `NODE_AUTH_TOKEN`, `YARN_NPM_AUTH_TOKEN`, `COREPACK_NPM_TOKEN`,
`GITHUB_TOKEN` and `GH_TOKEN` for dependency preparation in a pnpm app, except for a pull
request from outside the repository. The optional
[`registryAuthEnv`](#check-a-plan) list adds exact-name exemptions only for those
four labels. The cache probes capture output privately in memory without logging
it. For install and prebuild, a nonempty list withholds both streams before
returning captured output or persisting command logs, even when the listed
variables are absent or already conventionally allowed; exit status and
deadlines remain unchanged.
Without a list, or with `[]`, output is withheld only for a `pnpm install` or `pnpm fetch`
that receives a login or a client's key from one of pnpm's own setting variables.
An app's other children receive no listed variable, except the `pnpm-fetch` of
`qaren prewarm`, which receives one whose name is not removed by the rule above; the few
exceptions for an npm app, and the login settings that are never inherited, are in
[Package managers](#package-managers). The list itself goes to prewarm's install step only,
so a fetch that needs a removed name such as `NPM_TOKEN` may fail first on a fresh private
package.
Other children, including implicit installs under `expo-run-ios`, receive no new
exemption.

Dialog steps require one unconditional accept or dismiss action, such as
`Accept the permission dialog` or `Dismiss the alert`. Conditions, negation and
multiple actions, such as `Accept the dialog if it appears` or
`Do not dismiss the alert`, refuse before allocation; Jev cannot override this restriction.
There are no optional steps: a numbered step with a condition outside quotes, such as
`Tap "Not now" if it appears` or `if visible`, or with `(optional)` beside a quoted
target, refuses the same way. The same words inside a quoted label are part of the label.
On Android, a dialog step or dialog recovery has the runner tap exactly one
enabled button whose text equals the chosen label (recovery always chooses a dismiss
label), in the front window above the
app, or the window standing in for the app's window, when the permission
controller or `android` owns it; another app's window never matches. The step passes only when the runner reports that label tapped,
that window gone and the app in front again. No such dialog, or no enabled text match in the runner, refuses
`NO_SYSTEM_DIALOG`; two or more matching buttons refuse `TARGET_AMBIGUOUS`,
all before tapping. A button that is not exposed to accessibility is never
tapped by coordinates. Dismiss steps recognize both `Don't allow` and
`Don’t allow`. The Android `systemAlertTap` command requires
`SYSTEM_ALERT_TAP_V1`; the client refuses `RUNNER_COMMANDS_STALE` before
dispatch if the active runner lacks it. Re-run, and if it repeats, update or
reinstall the plugin.

Android QA reads take one live traversal of the accessibility windows instead
of the window dump that device tools keep: an `Application` root with the
display bounds, one `Window` per app application window from bottom to top,
each with its tree in pre-order and its ancestry, and a `Keyboard` node with
the input method's bounds. Each read carries a runner-minted snapshot
generation and the keyboard state. An exact tap on an editable field returns
once the keyboard it opens is listed, so the read after the tap sees that
keyboard as the tap's effect. The wait is bounded by the tap's post-act settle
budget and does not happen when settle is off. A field that opens no keyboard,
such as with a hardware keyboard, spends that budget, and if the screen then
did not change, the step's failure says the keyboard did not open. The runner's
report never decides a step on its own; the screen comparison does. A window of
another package above the app that intersects it, such as a permission dialog
or another app, becomes the snapshot under an `Alert` root, so literal steps
see a front dialog; the status and navigation bars do not count. That includes
the navigation bar a device's launcher draws, as on tablets and on some phones,
but not the app list or a menu the launcher opens from that bar: while one of
them covers the app, Android lists no app window, so there is no read. When no
app window is listed and the topmost application window belongs to the permission
controller or `android`, as with the notification permission prompt on Android
13 and later, that window stands in for the app's and becomes the `Alert`
snapshot; any other topmost window leaves no read. A node not
visible to the user counts as off screen, with the focused-input exception
described under [Fill verification](#fill-verification-and-keyboard-fallback).
A node the traversal cannot read is counted as dropped,
and more than 600 nodes truncate the read; either leaves the capture
incomplete. Literal steps can read an RN `Modal`'s content; its effect on React
host association is described below.

Every Android snapshot node carries `scrollable`, the platform's own
`AccessibilityNodeInfo.isScrollable` report. The required `SCROLLABLE_FACT_V1`
capability makes an older runner stale and triggers the existing automatic
rebuild path without changing the protocol version. The report is independent
of presence evidence and does not affect screen-change or snapshot-stability
comparisons. Its plain-scroll use is defined in the
[plain-scroll contract](#occluded-taps-and-focus).

On Android 7 and later, every view in a QA snapshot also carries `drawingOrder`, the
platform's own `AccessibilityNodeInfo.getDrawingOrder`: a number that places the view
among the children of one parent, with no screen text. The application, window and
keyboard nodes that the runner adds carry none. The required `DRAWING_ORDER_V1`
capability makes an older runner stale in the same way. Like `scrollable`, the number
stays out of presence evidence, screen comparisons, run evidence and receipts.
Scroll-until and the rule for [views over an Android list](#views-over-an-android-list)
use it, as the [clearance contract](#occluded-taps-and-focus) describes, and
[literal evidence](#plan-checks-and-screen-evidence) uses it to leave out the spoken names
of web page parts.

A QA snapshot that asks for `textPaint` also carries `textPainted` on the app's text
nodes: whether the screen shows the node's own text, judged from one picture that never
leaves the runner's memory. A text without a clear answer carries nothing, and
`paintMissed` names why another read may do better. Only the rule for
[views over an Android list](#views-over-an-android-list) asks for it. The required
`QA_TEXT_PAINT_V1` capability makes an older runner stale in the same way.

An Android QA snapshot node carries `textHandle` only when its full resource id
is `android:id/insertion_handle`, `android:id/selection_start_handle` or
`android:id/selection_end_handle`, the platform's own text cursor and selection
handles. Its uses are defined under [occluded taps and focus](#occluded-taps-and-focus).

An Android QA snapshot node carries `identifierIsLabel` only when its view has no resource
id and its `identifier` is therefore the `accessibilityLabel`, which several views may
share. A step still finds the view by it. The required `IDENTIFIER_IS_LABEL_V1`
capability makes an older runner stale in the same way, because the rule for
[secure values the run did not type](#secure-values-the-run-did-not-type) depends on it.

An Android QA snapshot node carries `ownText` only when its label is the view's own text:
not an `accessibilityLabel`, not a password, and not the value or placeholder of a text
field. A view that shows other text which Android does not report as editable, such as a
masked text or the value or placeholder of a read-only text field, carries `frameOnlyText`
instead. Android still reports a React Native `TextInput` with `editable={false}` as
editable, so it carries neither. The required `OWN_TEXT_V1` capability makes an older runner stale
in the same way. [Literal evidence](#plan-checks-and-screen-evidence) uses `ownText` alone
to read the words of a link. The rule for
[views over an Android list](#views-over-an-android-list) counts the places of both and
never uses the text of the second. Neither fact decides how a view that Android reports as a
`TextView` or an `EditText` is read: a step reads its text, also when that is the value or
placeholder of a read-only field. A report lists such a `TextView` as ordinary text.

Android QA snapshots can also request native presence through the runner's
`A11Y_PRESENCE_V2` capability; the core treats a runner without it, including
one that advertises only the earlier `A11Y_PRESENCE_V1` rule, as stale. The runner
no longer advertises V1, so an earlier core requiring V1 also refuses it. After
enumeration, the runner checks eligibility, observes nodes, checks final
eligibility and revalidates the enumeration within
the requested capture budget. The version-2 capture uses `android-a11y-live`,
`app-windows` and the display density as `pointScale`. The
[presence validator](../qaren-core/src/qa/native-presence.ts) requires matching
app, capture and generation identities, the requested budget and complete,
in-budget evidence. An incomplete capture resets every node to `unknown`.

An Android QA read starts by dropping the screen copy that Android keeps for
the runner. Android updates that copy only when the app sends an accessibility
event, and React Native sends none when a testID changes, so a kept copy could
still report the old testID, or report it on a control that no longer has it.
The read then refreshes each visible, app-owned, resource-identified TextView
leaf that is neither editable nor a password field once before copying
its text, and keeps it only while it is still under the same parent. One request
shares 1 s of this sampling across its windows and reads; a leaf whose refresh
fails or runs past that allowance leaves the read incomplete. The presence pass
pairs these sampled leaves with later reads by platform source, never by position.
When it cannot certify one, for example because a refresh or parent read returns
nothing, the reply sets `requiresFreshGeneration` and omits keyboard state. When a
later read contradicts one (another parent, a changed projection, a lost sampled
window, or its absence from a complete second enumeration), the reply also
withholds its nodes. Neither reply binds refs; the core reads again under the
[capture retry conditions](#why-were-my-screenshots-withheld). A QA read reply that
arrives after its runner was replaced, or that carries an older snapshot generation
than one already received from that runner, refuses `ACTION_CONTEXT_CHANGED`
without rebinding refs. The
[QA hierarchy](../qaren-android-runner/app/src/main/java/dev/lykhoyda/qaren/androidrunner/QaHierarchy.kt)
owns leaf eligibility and the sampling allowance.

The [Android cover rule](../qaren-android-runner/app/src/main/java/dev/lykhoyda/qaren/androidrunner/PresenceRules.kt)
requires the node's visible centre to be clear of higher windows and of unrelated
enabled, visible, clickable nodes of its window drawn above it; its own ancestors
and descendants do not count as native covers. Transparent chrome that
takes no touch, such as the dev client's overlay, React Native's debugging overlay
or a parked bottom-sheet container, is not a cover. Uncertain evidence, such as a
clickable node without a draw order, stays unknown.

On Android, `observed` proves that the native rule above passes at the node's
centre and that the core's React Native
[hit test](../qaren-core/src/qa/react-hit-test.ts) reaches the node's associated
React host, one of its descendants or an ancestor. The hit test orders views as
[React Native draws them](#react-native-drawing-order). It skips accessibility-hidden and
`pointerEvents="none"` subtrees, passes touches through `box-none` views to
their children, and keeps a `box-only` view's children out. The React capture
supplies each host's `pointerEvents`, `zIndex`, layer facts and fiber-order rank, reading a
development build's frozen props as it reads other display facts. An unreadable
`pointerEvents` counts as `auto`, a cover; an unreadable `zIndex` or layer fact leaves that
host without a rank. A sibling without a unique rank leaves the hit unresolved
only when its subtree holds a frame over the point, and more than one React root
always does. A node
whose React hit test reaches an unrelated host or no host, or stays unresolved,
reads `unknown` with reason `react-covered`. It keeps its association, so it is
not a screen-wide gap, but it offers no press or
fill in that capture. A phrase step naming it refuses, and other targets stay
usable. Native nodes without a React host rely on the native rule alone. Neither
rule sees a native touch listener on a non-clickable view or a cover hidden from
accessibility; assert a tap's expected result with the plan's next step.

<a id="react-native-drawing-order"></a>
The React hit test serves an Android observation, the iOS cover lookup and the iOS
press of an unnamed button. It follows the drawing order of React Native 0.85. A view
with a `zIndex` is drawn among everything in the nearest layer around it, so it can
cover a view outside the plain views that hold it. Only the whole number counts, so 1.2
and 1.9 are both 1 and -1.9 is -1. Equal places keep fiber order. A
view with `position: 'static'` is drawn under its siblings, and its `zIndex` is
ignored. A `Modal` lies over every other view. A `View` has a layer of its own when,
for example, it has a `zIndex`, a `nativeID` or a touch, press or pointer handler, is
`accessible`, sets `collapsable={false}`, clips, fades or transforms what it holds, or
casts a shadow; [draw-facts.ts](../qaren-core/src/runtime/fiber-access/draw-facts.ts)
owns the list. So has every native view that is not a `View`. A prop the platform's
renderer does not list, such as `elevation` on iOS, gives no layer. Before React
Native's current renderer, a `zIndex` sorts only siblings, and QaReN keeps its fraction
there. Five limits remain. A clear
`View` that React Native never draws still counts as one that takes touches. A
target that a negative `zIndex` draws below a painted plain view around it still
counts as reached, because a touch on a view around the target does. A cover is looked for
in its frame only, so a step can press a target whose touch goes to the `hitSlop` of a view
beside it. A view cut away by its parent's `overflow: 'hidden'` can still count as a cover,
so QaReN may refuse a press that a finger could make. And a `zIndex` that an animation
library changes without a React render is read at its old value until React has the new
one, normally one to two seconds after the animation ends. Until then a step can refuse an
open target, or miss a cover raised that way.

Android phrase steps resolve against these observations. A valid capture whose
interactive React hosts cannot all be associated (inputs the keyboard covers, or
several mounted `Modal`s) keeps the `SCREEN_EVIDENCE_INCOMPLETE` presence gap, as on
iOS; stale or incomplete captures refuse with `NATIVE_PRESENCE_UNUSABLE`. Quoted
targets and literal checks remain usable without requesting presence.

Context-bound iOS QA reads require the unchanged target app already in the
foreground. They never activate or relaunch it, or retry a failed read through
recovery. A missing, backgrounded or changed target refuses
`ACTION_CONTEXT_CHANGED`; an observed `app-not-running` result follows the
[process-change rule](#saved-blocks).

An iOS accept or dismiss step against a system (SpringBoard) alert picks one
button by exact label, so `Allow` never matches `Allow Once`, and the runner
taps that button element itself. It never taps a coordinate through the app or
activates the app first. The step passes only when the runner reports that exact
label tapped and the alert absent from a successful read of every system alert
and sheet. A runner refusal before tapping
(`SYSTEM_ALERT_BUTTON_NOT_FOUND`, `SYSTEM_ALERT_BUTTON_AMBIGUOUS`,
`SYSTEM_ALERT_CHANGED`) keeps its code. A runner without `SYSTEM_ALERT_TAP_V1`
refuses `RN_FAST_RUNNER_STALE` without tapping. An [`Open link`](#open-an-app-link) line also
sends the title of the one alert it answers: the runner refuses `SYSTEM_ALERT_TITLE_MISMATCH`
when the front alert has another title, and that needs `SYSTEM_ALERT_TITLE_V1`.
In-app alerts that are not SpringBoard-owned still use a text tap and need a
screen change to pass.

<a id="ios-prompt-tap"></a>
On iOS, `Tap "<button>"` on a system prompt takes the same route and needs the same
proof, so it works with any button the prompt shows, such as `Tap "Allow Once"`, and
in any language. Quote the button exactly as the prompt shows it; only the
apostrophe may differ, so `Tap "Don't Allow"` taps the button iOS writes as
`Don’t Allow`. The label is compared whole: `Tap "Allow"` never taps
`Allow Once`. A target written without quotes, such as `Tap the decline button`,
does not reach a prompt; the [step recovery](#step-recovery) declines the prompt
as for any other app step.

- If the runner tapped nothing because the prompt had changed, QaReN reads the
  screen once more. It sends the tap again only when the same prompt still shows
  the same button; otherwise the step fails with the runner's first code.
- Once a Tap has chosen a button on a prompt, recovery does not decline that
  prompt, and the step never taps anything in the app instead.
- A control that does not answer the prompt, such as the precise-location switch,
  is tapped, and then the step fails because the prompt stayed open.
- The prompt's title and a control without a label fail the step before any tap.
  `Double tap` on a prompt's button refuses with `DOUBLE_TAP_UNSUPPORTED`.

Earlier versions could answer the prompt with another button than the one the
Tap named and still pass the step. A block saved from such a run now presses the
button it names, so its later steps may fail where they relied on the wrong
answer. To record it again, delete its `.qaren/actions/<slug>.yaml` file and
rerun the plan.

On both platforms, a completed system-dialog tap without a matching
`tappedLabel`, a valid `tappedRect` and `alertClosed: true` fails with
`DIALOG_TAP_UNPROVEN`; an uncertain dispatch fails `ACTION_OUTCOME_UNCERTAIN`.
Neither is retried, even if the screen changed. A system-dialog step passes
only on the runner's proof of the tap and of the alert closing. The proven label and frame land
on the ledger row as `dialog`, in the receipt's `ledger.dialogs`, and in a
value-free `dialog-tap` run-log line. The button lists are English; a snapshot
with no recognized label fails `DIALOG_BUTTON_NOT_FOUND` rather than guessing,
including localized labels. The permission outcome itself is the app's to show:
assert it with the plan's next step.

Unparseable lines refuse before allocation; unresolved screen targets refuse during the walk.
Native platform presence establishes observed presence, not complete visual exposure
or an accessibility heading role. Heading predicates require qualified evidence:
an associated declared heading role, a platform-observed typographic title larger
than and above its body siblings, or an observed iOS navigation bar title. The
navigation bar itself remains a plain container. Requests for an accessibility
or declared heading require the declared role; typography and navigation titles
cannot satisfy that requirement. Qualification is owned by
[React heading association](../qaren-core/src/qa/host-typography.ts) and
[native navigation titles](../qaren-core/src/qa/native-presence.ts), with predicate
eligibility in the [resolver](../qaren-core/src/qa/resolve.ts).
Unsupported visual or layout claims remain uncertain.
A phrase check judges at most 30 contributions. A plain native container with no
label, value or placeholder of its own and no press or fill evidence of its own is
not a contribution, even when unassociated React hosts leave press or fill unknown
screen-wide; that screen-wide gap still keeps a rejected claim uncertain.
React host association uses the candidate's uniquely established native Window
ancestry and that window's origin, including captures with other app or keyboard
windows. Unique identity, type, frame, presence and ancestor proofs still apply;
missing or ambiguous window membership refuses association. Typography compares
title and body evidence only within the same window. The ancestor proof stops at a
mounted `Modal` host: a presented modal is its own native surface, so identified
React ancestors above it are not required to appear natively.

`react-native-safe-area-context` roots (`RNCSafeAreaView` and
`RNCSafeAreaProvider`) support association on Android as well as iOS, allowing
controls beneath them to associate when the same proofs hold. Ambiguous or
incompatible identified roots still block association for their descendants.

Android [React host association](../qaren-core/src/qa/host-association.ts) scales
React points by the display density and calibrates the origin per capture from
at least two uniquely identified, unclipped anchors that agree within two pixels.
It accepts frames shortened or emptied by a vertical scroll clip. Missing or
disagreeing anchors leave association unavailable. Android lists only a presented
React Native `Modal`'s own window, so with exactly one mounted `Modal` association and
the origin anchors come from that modal's subtree, and the hosts behind it count as
covered rather than as gaps; several mounted `Modal`s leave association unavailable. Android layout, scroll and
drawing classes, including parked sliders, supply no native press or fill
capability of their own; the [screen projection](../qaren-core/src/qa/screen.ts)
owns their classification.

Phrase waits capture fresh screen and presence evidence on every poll, even when the
screen appears unchanged; prior observations do not establish current presence.

Literal checks, quoted text waits, quoted scroll-until-text and replay text waits
share [`literalEvidence`](../qaren-core/src/qa/evidence.ts): a trusted visible
occurrence passes; otherwise matching unresolved text is unsure; otherwise
complete native coverage proves failure. The text compared is the accessibility
text the app exposes (labels, input field values and merged labels). On iOS, a
literal check that passes this way also reads the drawn letters and fails when they
end in an ellipsis; see [Drawn text on iOS](#drawn-text-on-ios). Everywhere else,
truncated ("Nummer ei…") text still passes, and clipped ("Num") text passes on both
platforms, so check those in the step screenshot. Literal checks match substrings;
text targets match the whole contribution, with an additional
[aggregate visibility fallback](#check-a-plan) for quoted waits and scroll-until.
React-only text, structural and
container echoes, non-content wrappers, images and system scroll-bar labels
contribute no literal evidence. A supplied frame must have positive width and
height to contribute literal evidence; a missing frame alone does not exclude
otherwise eligible text. This rule does not change action eligibility.

On Android API 28 and later, the runner exports `heading: true` when
`AccessibilityNodeInfo.isHeading()` is true. The screen join treats an otherwise
`other` node with that fact as `text`, so visible React Native
`<Text accessibilityRole="header">` content can satisfy a literal check even
when its native class is `android.view.View`. Already typed controls keep their
kind. For presses by a repeated heading label, see the
[target-resolution rules](#check-a-plan). Earlier Android APIs omit the heading
fact. This fact does not populate the heading evidence used by phrase checks.

React Native also reports a `<Text>` with the role `link`, `tab`, `alert`, `summary`,
`timer` or another role without an Android widget of its own as `android.view.View`. When
the runner marks such a node's label as `ownText`, its words count as literal text, so a
quoted check, Wait or scroll-until reads a list of links as it reads plain text, also in a
release build, where no React role says what the view is. Without that role the node keeps
its kind `other`: presses, cover checks and identities treat it as before. An
`accessibilityLabel` alone on such a view is not text a person reads and still does not
count. Neither does the text of a plain view without a `drawingOrder`, such as a section of
a web page in the app: Android reports the name a screen reader says as its text. Stored
text selectors count the words of a link too, as they already do in a development build, so
one that matches the same words once as plain text and once as a link refuses
`TARGET_AMBIGUOUS`.

A failed check therefore lists the words of such links among its last observed text, also
in a release build: a name or an address written in a link is shown there as it would be in
plain text. The [privacy rules for ordinary text](#input-value-masking) hide them.

A visible, hittable native `Other` element with
a label and no accessibility text descendant contributes its merged label;
this also admits an icon-only control's explicit label. A literal check passing
through that contribution records `matched an accessibility label` in the ledger,
unless the iOS [drawn-text read](#drawn-text-on-ios) then finds it cut off.
Quoted waits and scroll-until targets also accept a unique visible testID as
identity evidence, independently of literal text; a React-only twin of a native
element carrying that testID does not break its uniqueness.
A native element taller or wider than its visible clip, such as a card at the
largest text size, can never fit that clip. A quoted Wait, a block's starts on:
line, a saved block's replay and an iOS `Expect field` line that counts a field
through its native wrapper count it visible when
the part of it in view fills at least half the clip along that longer side, its
centre still inside the clip along any side it fits, and the centre of that shown
part passes the same keyboard, overlay and app-alert clearance check. When less of
it shows to a Wait,
the failure reads `is taller than its visible area (<frame> pt against <clip> pt)
and only <shown> pt of it is in view` (or `wider`), and its advice is to scroll it
further into view or wait for the testID of a part that fits, such as its title.
A quoted scroll-until target still scrolls until its whole frame's centre passes
that check. An element that fits its clip keeps the centre rule.

On Android, an element can be on screen but hidden in place: Android reports it
as not visible to the user although its frame overlaps the visible area with its
centre inside, such as a code field's transparent input behind its digit boxes.
A Wait written `Wait for "<testID>"`, `Wait for "<testID>" to appear` or
`Wait until "<testID>" appears`, each optionally ending with a `within` time limit,
counts such an element present when the testID
and literal-text evidence above do not pass, before the check for a testID
inside a longer container label. On one capture, it must be the only element
carrying that testID, as for a visible testID. Its frame must have a positive
size, meet the same visibility rules for windows, scroll containers and
ancestors outside the screen, and be clear of the keyboard. It must be an
enabled native text input, and native coverage must be complete with the app
in front. Its centre must pass the keyboard and overlay clearance check for a
visible testID, which also places the centre inside its known viewport. As for a visible testID, the
element is the one Android reports with that testID (the part of its resource
name after `:id/` and after its last `/`, or its content description when it has
no resource name, with surrounding spaces trimmed as QaReN reads every
identifier); QaReN does not check which React input it belongs to. The ledger
row's reason, before privacy masking, reads
`present: Android reports a native text input carrying this id, not visible to the user (hidden in place)`,
and its stored selector is the testID, so a saved block replays under the same
rule; when privacy treats the testID as a protected value, the selector is
withheld and the block cannot be saved, as for any row. `is visible`,
`shows up`, a qualifier before the quote, `starts on:` and scroll-until keep
visible evidence, and Fill keeps the
[hidden-input Fill rule](#fill-verification-and-keyboard-fallback). When a Wait
on such a testID ends in a definite stable absence, the failure's last observed
screen shows that element hidden in place, and that screen's own diagnosis is
that the target is absent, the failure says so and the suggestion names what
that screen lacks, with a next step; when that screen shows no condition the
suggestion can name, it says only that the Wait did not establish the input's
presence and points to a visible part of the field. In a saved login block replay, a
`starts on:` line on such an element is told to use a visible control of that
screen. When recovery has a plan edit for an interruption, the failure keeps
that edit. When a saved login block replayed by [recovery](#step-recovery) fails
that way, the failure of the step it interrupted carries the same suggestion,
prefixed `in the saved login block:`. iOS reports no visible-to-user fact, so
none of this applies there.

On iOS, an accessible pressable around a text input, such as a form library's
controlled field inside `<testID>-pressable`, hides the input from the native
capture, so the input's own testID is seen only in React. The same three
presence forms count that input present through its wrapper when the testID
and literal-text evidence above do not pass: the quoted testID must name one
React-only identity and no native element, the wrapper must be the one
[the fill fallback](#fill-verification-and-keyboard-fallback) maps that testID
to, complete React host evidence must show that the wrapper's own React view
holds exactly that one input and no other, and the wrapper must pass the visible
testID rules above (one element carrying its testID, onscreen or shown over at
least half its clip when larger than it, and that centre not covered). The ledger row's reason reads
`present: iOS exposes this field only through its one native wrapper, whose React view holds no other input`,
and its stored selector is the wrapper's testID, so a saved block replays
against what the native capture shows. A wrapper whose testID is not the field's
plus `-pressable` replays by the field's testID, which needs that React evidence again:
in an installed app the line then fails. A wrapper holding a second input, a
second element carrying the wrapper's testID or incomplete React evidence
leaves the Wait on the rules above, which can end in `TARGET_REACT_ONLY`.

When a literal check fails and a node's label contains the plan's literal, the
failure can explain why that node did not count: `not-visible` means it was
reported not visible to the user or was outside the viewport;
`not-literal-kind` means its kind was `other` and its label was not the
[own text of a plain Android view](#plan-checks-and-screen-evidence). If several
nodes match, the explanation prefers hidden literal text, then a visible node of that
other kind, then a hidden one. The explanation repeats only the plan's literal, never
the rest of the node's label. An absent match or uncertain literal evidence
adds no node-label near-miss explanation. For iOS text omitted from accessibility,
see [hidden-text diagnostics](#text-hidden-from-accessibility-on-ios).

A failed quoted Wait or literal check reports `keyboard-covered` when its last
admitted observation shows the target in one place and the on-screen keyboard is
the sole reason it did not count, on Android and iOS. The target is the quoted
text or, for a Wait, the quoted testID. A
control and the one text it shows count as one place, as do the bare views iOS
gives the same label. The keyboard includes the strip iOS draws above
the frame XCUI reports. The failure adds “the on-screen keyboard covers this
text”, or “this element” when only a testID names the target. It does so also
when screen text is withheld, when a later line's target is on the same screen,
and when the configured login block could not be loaded. A control on the screen
that would dismiss an interruption and that a later line taps keeps its own
advice instead. The next action is “The keyboard covers this text. Wait on the
field or on text above the keyboard, or dismiss the keyboard with an in-app
control first.” When the covered target is itself a field, it does not advise
waiting on the field: “The keyboard covers this element. Dismiss the keyboard
with an in-app control first, or wait on text above the keyboard.” When a saved
login block replayed by [recovery](#step-recovery) fails that way, the failure of
the step it interrupted carries the same next action, prefixed
`in the saved login block:`, without the `keyboard-covered` subreason. The verdict
stays a failure, and the read follows its existing timing, recovery and replay.
A failure that names the keyboard leaves out the near-miss explanation above.
When privacy masks the labels an Android literal check could have matched, the
receipt names that rule separately from the visibility reason.

The [native geometry model](../qaren-core/src/qa/native-presence.ts) clips nodes
on both axes against the Application screen and trusted Window, ScrollView,
Table and CollectionView ancestors. On Android, scroll containers are recognised
by class-name suffix, for example ScrollView, ListView or RecyclerView;
`isScrollContainerType` in that model owns the complete matching rules.
Their rectangles contribute to the effective clipping viewport, so a row scrolled
out of its list is offscreen as on iOS. Validated Android presence also treats
`clipped` nodes as offscreen when accessibility collapses their frames to empty
rectangles. A node hidden under the keyboard is `keyboard-covered`, preserving
covered-target recovery instead of classifying it as scrolled out. Missing or invalid
rectangles skip only that clip; Application and Window rectangles must have
positive size.
Missing Window ancestry does not create uncertainty when the Application clip
is valid, including with the keyboard up. A partly overlapping node remains
eligible only while its centre lies inside the clip; a centre on the top or left
edge counts as inside, one on the bottom or right edge as outside. A node whose
centre lies outside is offscreen, a scroll hint rather than a tap target.
A wholly offscreen ancestor with an independently on-screen descendant has
contradicted geometry: it stops supplying its own clip, while other trusted
ancestors still clip. Ordinary on-screen text rows beneath it remain visible;
a text input (`TextView`, `TextField`, `SecureTextField` or `SearchField`) with
such conflicting frames is unresolved. An independent trusted clip proving
the descendant offscreen wins over that contradiction. Ordinary below-the-fold
rows and later pager pages remain offscreen, not unresolved. iOS snapshots retain
content-less Window nodes for this geometry; offscreen inputs remain in the
privacy inventory. Geometry does not prove complete exposure or occlusion.

Literal checks, quoted waits and scroll-until text do not count text or merged
labels whose centre lies under a captured keyboard unless the keyboard is
proven hidden. A docked full-width keyboard covers from its frame's top to the
screen bottom, because its chrome paints below the frame XCUI reports. A Wait by
testID and an `Expect field` line count an element centred there as covered too.
On an iPhone the keyboard is also drawn over a strip above that frame, about 17 pt
high, and text centred in it does not count either. That strip starts at the
layer iOS names `inputView`. It takes in the Passwords bar when iOS shows one
above the keys; a literal check still passes on the words of that bar. An app's
own bar docked on the keyboard lies above the strip and hides no text from a
literal check. The keyboard's own keys and the chrome in its window stay visible.

QaReN finds no strip in a capture without that layer. It also finds none over a
keyboard narrower than the app when the views around that keyboard start no
higher than the reported frame. Then only the reported frame hides text, and a
literal check can still pass on words the keyboard hides just above it. A
floating or split keyboard hides only text within its own frame, and in the strip
above it when QaReN finds one.

On an iPad (A16, iPadOS 27.2) with an app made for iPhone only, QaReN finds no
strip: iOS lists `inputView` only as wide as the app's window, and the keyboard is
wider. A literal check can then pass on words hidden in the 55 pt above the
reported frame. An app made for iPad has not been tried, and neither has a
floating or split keyboard.

This centre rule also covers a row that iOS reads as one text, such as a tall
pressable row with a title and a detail line. When the middle of the row is
behind the keyboard or the strip, the whole row counts as hidden. A check for its
title then fails, even if the title still shows above the keyboard. Check the
title before the step that opens the keyboard, or close the keyboard first with a
control in the app.

On iOS, a check can pass for words hidden behind the status bar clock.
Literal checks do not treat other overlays as occlusion evidence, except
[a view that a picture shows to hide the text](#views-over-an-android-list) of an
Android list. Quoted waits additionally
reject text when every matching literal contributor has its centre covered by
the detected overlay clearance band, unless the scoped iOS live probe above
proves that carrier has a hit point; matching unresolved text keeps the verdict
unsure. The 48 pt margin above an iOS keyboard keeps a finger off its edge and
covers nothing. So a Wait counts a testID or text centred there as visible, and
an `Expect field` line a field, when a list of every view shows the keyboard
drawn below that centre and no other view over it, and React reports no view
that takes touches and may lie over the element's own view. The line takes that
extra reading itself, in about half a second: the ones it polls leave out a view
with no label, testID or value. When that reading is incomplete, the line goes on
without it, and [later screenshots and the video are withheld](#why-were-my-screenshots-withheld).
QaReN finds the element's own view by its
testID, or else by an equal frame. Where it finds none, or has no evidence from
React, as in a release build, the element stays covered; only inside an app's
alert, which React does not draw, does the list decide alone. React Native can
draw a view with a `zIndex` over everything around the plain views that hold it
([drawing order](#react-native-drawing-order)). So where such a view may lie over
the element, the element stays covered, even if the view lies under it. React Native
draws a view with `position: 'static'` under its siblings, so any of them that
takes touches there covers such an element. A view that takes touches there
covers the element even when it shows nothing: one that is clear, has opacity 0,
or lies in a view folded to no height. A listed view that takes touches and is
not over the element lies under it or is its own content, so it is no cover.
Neither are the shapes the element's own SVG icon draws, which iOS lists under the
icon in frames React does not report. So a view that only iOS lists and that has
exactly the frame of that icon is no cover either, nor is what it holds. An own
SVG icon that lets touches through still counts as a cover there. On a page sheet, a
navigator's or one of React Native's own `Modal`, a Wait can fail for an element in full
view, such as a button or one with its own SVG icon, when its middle is in the margin
above the drawn keyboard, a strip about 31 pt high; in one test the same button passed
14 pt higher. There, bring the element above the strip before the Wait with
`Scroll down until "…"` if it is in a list that scrolls, or close the keyboard first with
a control in the app. A view that lets
touches through, or a native one that React does not list, can hide the element and
the line still passes, when that view spans the app's whole area above the keyboard,
or when it holds the element whole and iOS lists it before the element. iOS lists the
see-through views React Native apps lay over every screen, and the card around
an element, the same way, and neither reading tells whether a view is opaque.
An app's own bar docked on the keyboard, React Native's `InputAccessoryView`,
stands in that margin too. A Wait for its text or for a testID on it, and an
`Expect field` line for its field, pass when the same extra reading shows the
middle of the element uncovered: no view of that bar that takes touches may lie
over it, and no view of a window above the bar. A window of the app over the bar
counts as such a view even when it is clear, and so does a panel the app has in
the keyboard's own window, where some libraries put what they draw over the
keys. Only iOS's own views there do not: the ones that hold the keyboard, and
one without a name in exactly the bar's frame. When iOS lists two such views
without a name, one of them can be the app's, so the bar stays covered. A bar's
words iOS lists and React does not, as on a bar built natively or in a release
build, stay covered. So does a testID on a bar that shows no text and no
accessibility label at all, because the readings a line polls do not list such a
bar. When an app has several bars with the same text or testID in the same place,
each of them has to show it uncovered, because React does not tell which one is
docked. A view of the bar that lets touches through can hide the element; the line
then passes, and a Wait gets [the note below](#ios-wait-cover-check), also under a
plain view as large as the bar. An element whose middle a view of the bar cuts off,
such as a row that scrolls or a box with `overflow: 'hidden'`, stays covered, and so
do the app's words behind the bar.
All of this holds only for an element centred in the margin. Above the margin a line
judges the bar like the rest of the screen. A Wait there passes for a word that another
view covers, at most with [the note below](#ios-wait-cover-check). It passes without a
note for a word behind the bar and for one that a box with `overflow: 'hidden'` cuts
off. Of a bar 44 pt high, the top 13 pt stand above the margin, and nearly the whole
bar does when iOS shows its Passwords bar under it.
On an iPhone, iOS draws the keyboard from about 17 pt above the frame XCUI
reports, or about 44 pt when it shows the Passwords bar; an element centred in
that strip stays covered, and so does every element in the margin when the
capture does not show the strip. Fill and scroll-until keep the whole margin, and so
does a Tap, except on [a bar docked on the keyboard](#ios-docked-bar-tap). An uncovered occurrence still satisfies the wait, and missing
geometry alone does not prove coverage. An eligible unmet wait can enter
[step recovery](#step-recovery) to dismiss an interruption. Scroll-until uses the
overlay clearance policy below.

<a id="ios-wait-cover-check"></a>

After a quoted Wait passes on iOS in a development build, QaReN reads React's
layout once (about a tenth of a second). When it shows a view over the middle of
the element, QaReN also reads every view (about half a second). If a view iOS lists
lies over the middle, or a picture or blur fills the window over it, the Wait still
passes and the run says so: the row carries `coverUnproven: suspect`, the line is
named at the top of `report.md`, and the receipt carries the hint
`COVER_NOT_PROVEN` and lists the line in `ledger.unproven_covers`, which is omitted
when empty. When the check itself could not run, the value is `unchecked`.
A covered Wait does not fail yet. The check looks just after the pass, so a view
that arrives in that moment is noted too; the step screenshot of a named line is
from the pass itself. When the reading of every view finds a secure field, an
element with a value, or a private value shown as text, the rules of
[video publication](#video-publication) apply to the video and later step screenshots
as after any other reading, and so does the rule for
[a secure value the run did not type](#secure-values-the-run-did-not-type), which withholds
every later screen. A value it finds in a field is masked from then on, as after any other
reading. The Wait still passes. When the reading fails, the video and later step
screenshots are withheld too, because a private input may have been on screen. The check
has these limits:

- A covered Wait passes. The note is the only signal.
- These covers get no note:
  - A view over the whole window, or with exactly the frame of a view around the element
    such as its card: a plain view, an SVG, a gradient, a web view or a video. Only an
    `RCTImageView`, a `ViewManagerAdapter_ExpoImage` and a
    `ViewManagerAdapter_ExpoBlur_ExpoBlurView` get one there.
  - A view with exactly the frame of a quoted text that has no testID.
  - A view hidden from accessibility, because iOS does not list it. One of those three
    types in one of those places still gets a note.
  - A raised button that iOS does not list, such as one drawn outside a view with no width
    and no height.
  - A view with exactly the frame of a view beneath it that iOS does not list, such as an
    empty view under the element, or an inner view that fills the element.
- React reports the whole frame of content that its parent cuts off. What a scroll view or
  a parent with `overflow: 'hidden'` cuts off is left out. A text in a panel folded to no
  height takes the check away, as told below.
- A described Wait (no quotes), a text no single element carries, a Wait answered by
  a system dialog and an installed app are not checked. Their rows carry no field.
- React also lays out pages iOS does not list, such as a pager's hidden page. Where
  one lies over the element, most Waits take the second reading and some get a wrong
  note. Where one lies under it, a real cover with the frame of a view on the hidden
  page gets none. The same goes for a cover on a page sheet with the frame of a view on
  the screen behind the sheet.
- A view moved by a native animation is judged at the frame iOS lists.
- Page sheets are checked too, a navigator's and those of React Native's own `Modal`.
  iOS shows one lower than React lays it out, and a page under its header bar lower by
  another measure. QaReN measures both from the bar and the views that carry a testID,
  and from the rows of the sheet and the page when it reads every view. Where a sheet, or
  the page under its bar, holds no testID that iOS and React both list once, every Wait
  takes the second reading. A view that a native animation moves can mislead the measure.
- iOS shows a sheet at half height smaller than React lays it out. Every Wait on one gives
  `unchecked`, usually without the second reading.
- One text that has no size takes the check away from the whole page: every Wait there
  gives `unchecked`, covered or not. Seen with:
  - a text without words in a centred box, such as an empty box of a one-time code field;
  - a text in a panel folded to no height;
  - a text in a part of the page React itself hides, such as an `Activity` in hidden mode.
- Nothing tells whether a view is see-through, so an element seen through one gets a note:
  an element under a layout view that iOS lists and that has no background, one under a
  view with `opacity: 0`, one beside the large title of a header bar, or a
  `react-native-paper` text field with a `label`, which the library draws in a clear layer
  over the whole field. On such a field the note is harmless.
- The check looks up to one second after the pass, and then for one reading of every
  view, which takes longer on a busy computer. A view that arrives in that time gives
  a note; an element that leaves gives `unchecked`.
- Each checked Wait delays the next step by about 0.1 s, or by about 0.6 s when every
  view is read. A later step can therefore miss a view that shows only briefly.

To see why a Wait came out `unchecked`, read its `metric` rows by `line`. The reading
of React's layout writes a `cover-layout` row (a Tap, a Fill, a plain Scroll and a
scroll-until can write one too) and the reading of every view a `cover-reading` row,
each with `outcome` `ok` or `failed` and its time in `ms`. A
`failed` row names the reading that failed. Rows that all say `ok` mean the readings
worked but could not place the element, as in the limits above; no row means the Wait's
own reading had already listed every view. An ordinary check writes them to
`logs/core.log`. A check that uses runtime inputs or runs in a
[named mock scenario](#launch-in-a-named-mock-scenario) writes them to
`logs/core-diagnostics.jsonl` instead. Two other kinds of check withhold the log and keep
the rows nowhere, so a missing row says nothing there: one with an
[`Answer` line](#answer-an-app-request-from-a-file) or continued from such a check, and one
with a `QAREN_INPUT_` variable set that it does not use.

Quoted and phrase target resolution scrolls up when the target's centre lies at
or above the top of its effective trusted clipping viewport, and down otherwise;
without a known clip, the boundary remains screen y=0. Quoted scroll-until targets use that
viewport when exactly one offscreen identity matches. A target wholly above
the viewport scrolls up; one wholly below scrolls down. When its frame overlaps
the viewport but it is reported not visible, as with an Android heading under
the status bar, scrolling uses the clearance direction described above, regardless
of the requested direction. With no single matching identity, an already visible
target or no known viewport, the requested direction is retained. On iOS, a covered
target whose centre is outside the drag band is an exception: the drag goes toward the
band, whatever direction was requested. The
scroll-until drag starts inside the list it is meant to move (the target's own
scroll container, or the frontmost one above the keyboard), not at the screen
centre. When that frontmost list's visible part, cut by the views in front of
it and the screen edges a drag keeps clear, cannot take a drag, as with a nested
row peeking out under a floating tab bar, the nearest list holding it that can
takes the drag; with none, the
frontmost list and its refusal stand. The band excludes padded hittable non-text elements drawn after that
list, outside its subtree, including controls in other windows. Its largest
remaining vertical span supplies the drag band; an exhausted span refuses
`SCROLL_BAND_TOO_SMALL`. Padding uses four points, scaled by the captured Android
display density when available. Without a scroll container, the centred window
drag is retained, except under [a cover on iOS](#scroll-until-under-a-cover)
and at an [app's own alert on Android](#app-owned-native-alerts-on-android).

<a id="scroll-until-overlay-policy"></a>

For scroll-until bands and target coverage on iOS, a later-drawn `Other` or
`Toolbar` is ignored when its frame contains the list's whole clip to within
0.01 pt on each edge, its React host is not proven touch-opaque, and React
supplies no press/fill hint or matched interactive entry. A handlerless entry
without a testID that supplies only a role on a label does not count as
interactive. Every captured descendant must have a frame wholly outside the
list's clip; touching an edge within 0.01 pt counts as outside,
and the offscreen flag alone is insufficient. A descendant wholly within the frame
of a touchable native `TabBar` in the same layer counts as outside too: iOS 27.2 wraps
the native tab bar in a full-screen view, and the bar cuts the band by its own frame.
Anything else of that layer over the list, such as a player docked above the bar, still
exhausts the band. A childless `Toolbar` also qualifies,
but a childless `Other` remains a potential dim layer. Controls, partial covers,
touch-opaque hosts, and containers with overlapping or frameless descendants
remain covers. This exception makes no live hit reads and does not change Android. A
plain Scroll ignores only the [empty `Toolbar` of iOS](#occluded-taps-and-focus).
Quoted targets use the ordinary capture and benefit from this rule on iOS 27.2.
Unquoted phrase targets retain their presence capture: a toolbar containing a
childless full-size `Other` can still exhaust the band because that child cannot
be distinguished structurally from a dim layer; support for that case is deferred.

<a id="scroll-until-under-a-cover"></a>

Under a dialog, a sheet, a dimmed background or another view that takes touches, iOS
27.2 usually leaves the list out of the tree that QaReN reads. When iOS lists no scroll
container, a quoted scroll-until therefore reads React's layout before each drag. If a
view takes the touches on the middle of the list, the step sends no drag. It looks again
every half second, for up to 15 s within the step's own time, because a loading or
closing view may leave by itself; then it drags the list as usual. A cover that comes
after a drag gets 15 s of its own if iOS listed no scroll container when that drag
went out, or if iOS still lists the list under that cover. A read that fails or leaves
something out, such as the frame of the list or of the cover, does not count as the cover
having left. A cover that stays fails the step with `SCROLL_CONTAINER_UNREACHABLE`, cause
`scroll_container_unreachable` and `scrollBand.status: "unreachable"`. The message
says what covers the list: a React Native `Modal`, a native sheet or a screen shown over
this one, each with the first testID inside it; or a view, by its testID or else by its
frame. Close the cover in an earlier step, for example with a Tap on its close control.
Whether the target is in the list is not known then, so the failure does not say that it
is missing. A saved step that does not find the stored testID it looks for waits those 15 s only
once. The [walk from the plan's words](#saved-blocks) that follows looks for them once and
sends no drag: it passes if they are on the screen, and otherwise the step fails as above.

iOS 27.2 keeps listing the list under some views that draw nothing, such as a full-screen
see-through `Pressable` without a testID. A quoted scroll-until in any direction therefore
reads React's layout before each drag on a list that iOS lists too, and asks which view
takes the touch at the point where that drag starts. A view over the list there stops the
step as above. A small see-through view elsewhere over the list does not.

In a pager, an up or down drag scrolls the list on the page, not the pager, so the step
asks about that list. This also holds while iOS lists only the pager, or does not
list the target yet. Where the views that iOS lists leave no room for a drag, the step
asks about the point where a drag on the whole list would start. It names a cover there
instead of refusing with `SCROLL_BAND_TOO_SMALL`.

iOS lists the text of a web page, but not the page as something that scrolls. A cover that
the step has named over a list that iOS lists can stay open behind such a page, or hold
it. From then on the step reads React's layout before each drag that only a web page can
take, and sends the drag only when React proves that it starts on one. A scroll down without
a keyboard starts about 62% of the way down the screen, and a scroll up starts higher.
Nothing is proven when the page begins below that point, lets touches through, or is inside
an accessible group or a view with `pointerEvents="box-only"`. The same holds when another
view may lie over the page there, or when the drag would miss a web page that another tab
keeps open. The step then waits up to 15 s and fails as above, naming the cover it last
named.

The step keeps the centred window drag, or its drag on the list that iOS lists, when no
layout read has named a cover:

- An [installed release build](#test-an-installed-release-build) has no React layout to
  read, and neither has a screen with 1,000 views or more or a read that takes over 1 s.
- An unquoted target.
- A target that iOS lists although it lists no scroll container, and a cover with a web
  view in it: a drag on the cover may bring the target. It can also land beside the web
  view, and close a background that closes on a press. This also ends the wait for a cover
  that the step named while iOS listed no scroll container.
- A view over a list inside an accessible group, which iOS never lists. A `Modal` or a
  sheet over such a list still counts.
- A native sheet of another library than `react-native-screens` or
  `@lodev09/react-native-true-sheet`, unless React lays it out over the list.
- A list that iOS lists, under a view that React does not prove to take the touch. This is
  any view that Reanimated styles, such as a dimmed background that it fades in, because
  React does not know its opacity on the phone. It is also a picture, a text, or a native
  view of another library, such as a blurred layer from `expo-blur` or the `Pressable` of
  `react-native-gesture-handler`. A drag can then still land on that view. It can close the
  view, and the step can then pass on the uncovered list; or the step fails and does not
  name the view. The step does name another view between it and the list that is sure to
  take the touch, but not under a web page.
- A target in a web page, before the step has named a cover. A scroll down without a
  keyboard starts about 62% of the way down the screen, so beside a web page that begins
  lower it can land on another view and close it. Once the step has named a cover over a
  list that iOS lists, it sends no drag beside such a page: it fails with
  `SCROLL_CONTAINER_UNREACHABLE` and names that cover, even if it has left.
- A list that iOS lists, inside a page that scrolls up and down and holds the cover too:
  an up or down drag scrolls that page, and that may bring the target.
- A list that iOS lists, while React has another list at the same place that nothing
  covers, such as the list of a tab that does not show. A testID of its own on the list,
  or on its pager, tells the two apart.

A cover's own list inside an accessible group is not scrolled either when the page behind
the cover has a list too. iOS lists neither of them, so the step names the cover and sends
no drag, although a person could scroll the list in it. A plain `Scroll down` step still
drags there. It aims near the middle of the screen without looking for a row, so it can
miss that list and land on a background that closes on a press. If nothing changes, it may
drag once more.

On a list that iOS lists, the band rules above apply first, and they know only the views
that iOS lists. The step does not look for a cover over a list that iOS leaves out while
iOS lists another scroll view beside it, such as a row of filter chips above the covered
list. It drags that scroll view as before. If iOS listed the list when a drag went out
and leaves it out after a cover came, the step ends at once with the refusal
`SCROLL_NAVIGATED`. It sends nothing more and does not name the cover, because the drag
itself may have opened it. When the page in front has no list but a page kept behind it
has one, a cover over both is named as covering that list.

On Android, scroll-until ignores one view: the full-screen layer that Expo's
dev menu keeps in a development build's window while it shows nothing. Android
lists that layer after the app as soon as the first row of a full-screen list
starts to leave through the top edge, so its place in the list does not say that
it covers anything. The layer counts as empty only when it sits in Expo's own
place, beside the React surface in the container that is the activity's content,
no second container like it is on the screen, and the layer holds one view of its
own size, with no text, no identifier and no click handler. In an app that wraps
Expo's container in one of its own, the layer can still cut the band. An
[installed release build](#test-an-installed-release-build) has no such layer, so
there QaReN ignores nothing. Plain Scroll is unchanged.

A view listed after the list still cuts the band. Where scroll-until ignores the
layer, so does a view listed before the list, because Android also lists a
full-screen view without children before a full-screen list that it covers. Such a
view is left out only when Android's `drawingOrder` says that it is drawn first,
like a screen's own background. QaReN compares the two views, or the views around
them, that share a parent. An unknown, missing, zero or equal number counts as a
cover, and so does every number of a read that is not complete. A disabled view, and
a text over the whole list, count there too. React Native's own debugging overlay is
left out by its place and shape: the only `ViewGroup` directly in the React surface
that holds one bare `View` and nothing else, both of the layer's size, with no text, no
identifier and no click handler. When a view that counts covers a nested list,
scroll-until does not drag the list around both instead.

Five limits remain there:

- A full-size background written before the list and raised with more `elevation` than
  the list counts as a cover, so scroll-until refuses although nothing covers the list.
- A see-through full-screen view drawn over the list that lets every touch through,
  such as an empty container for toasts, counts as a cover, because the snapshot does not
  say that touches pass. Scroll until refuses there.
- React Native's old renderer, which Expo SDK 54 can still use: a `zIndex` that
  reorders three or more siblings can make the number wrong, so a background can count as
  a cover. The new renderer reorders the views themselves, so its number is right.
- A view that Android reports as not visible, such as one at `opacity: 0`, never counts.
- On a screen without a React surface beside Expo's layer, such as in a debug build
  without its dev menu or on a native screen, an app's full-screen overlay of exactly
  the layer's shape, beside a frame in the container that is the activity's content,
  looks the same as the layer, and QaReN ignores it.

<a id="views-over-an-android-list"></a>

**Views over an Android list.** Neither a view's place in the snapshot nor `drawingOrder`
always tells whether the view lies over a list or under it. Android lists a full-screen
view without children before a full-screen list either way, and gives a list raised with
`elevation` a number after a cover that React Native paints over it. So Scroll until, a
quoted Wait and a quoted check let the list's own words decide. When a view outside the
list holds two or more of its words, the step's next read also takes one picture, which
stays in the runner's memory, and tells for each word whether the screen shows it. The
view covers the list when the picture shows none of the words it holds and at least two
are missing. Words that a smaller view hides, or a sticky header of the list itself, are
not charged to the page behind them. A picker's list counts whole when its rows hide
them. A word is text that an element of the list paints itself, also in a button or a
link. An accessibility label is not one, because no screen shows it. Here a masked text or a
read-only text field counts by its place alone: it helps to tell that a view may hide the
list. What a step or a report reads does not depend on this rule. QaReN takes no picture
while a password is on the screen. A text field that Android reports as editable does not
count here, and a React Native `TextInput` stays editable for Android when the app turns it
off. This works the same with and without Expo's layer, so also in an
[installed release build](#test-an-installed-release-build). A screen without such a view
costs no picture. Android can list a page background as a separate view beside the list.
When it spans two or more list words, QaReN may request a picture even without a cover.

- Scroll until starts no drag on such a cover or within 4 dp of it, apart from the
  exception below and the cover's own header named in the limits. Android gives a whole
  touch to the view under its first point, so a drag that starts beside the cover keeps
  its full length and may pass over the cover. Where a full drag would start on the
  cover, the drags stay short, in the free part of the list, and a far row can then be
  out of reach of the six drags.
- A row that comes to rest under the cover does not pass. The step drags on when short
  drags that way bring the row into the open. Otherwise it goes toward the larger free
  part of the list, which can mean turning back. All its later drags stay short. Turning
  back counts in the six drags. A sideways step does not turn back. At the very start or
  end of the list, a row under the cover can stay out of reach, because the list moves no
  further. After its six drags the step fails and names the cover.
- While the cover leaves no room for a drag, or no vertical drag can bring the named row
  out, such as from under a panel along one side that holds the row's whole text, the
  step reads again every 0.5 seconds, for up to 15 seconds in all, and goes on once the
  cover is gone. The list may sit in another place by then, for example under a header
  that loaded, as long as the step has sent no drag. After a drag, such a change can end
  the step with `SCROLL_NAVIGATED`, because the drag may have opened another page. If the
  cover stays, the step refuses with `SCROLL_BAND_TOO_SMALL`, or for a sideways step with
  `is covered`, and `a view over the list hides its words`. When the snapshot alone
  already shows that the cover leaves no room, Scroll until refuses at once, as before,
  without this wait and without naming the view.
- The exception is a cover with a vertical list of its own whose content reaches that
  list's lower edge, such as a picker or sheet with many options. Android can name the
  page's list last there. A drag on the page's list that starts on the cover's list then
  scrolls that one, which is the only way to an option that is not on the screen yet. So
  Scroll until keeps that drag, unless the page's list names the target and either shows
  it or still has room for a drag beside the cover. A short list stretched to fill its
  frame, for example with `flexGrow: 1`, gets the same treatment, because QaReN cannot
  tell it from a long one.
- An option still cannot be reached when the page shows the same text in view, or has it
  out of view while the cover's own header leaves a strip of the page's list free. Give
  the option a `testID` and name that in the plan.
- The exception has a price when the target is a row of the page that Android does not
  name yet, or one out of view while the cover leaves the page's list no room. The step
  then does not wait for the cover to leave. Up to six drags scroll the cover's list or
  land on the cover without moving anything, and the step fails without naming the cover.
  The exception holds when a drag up or a drag down would start on the cover's list. So a
  `Scroll up until` can also drag on the cover's own header, six times at most.
- A quoted Wait or check for a row under such a cover reads again until its own time is
  over, then fails with `is under a view that hides it`. A row whose own word shows is
  never hidden.
- The messages `a view over the list hides its words` and `is under a view that hides it`
  name the view by its testID or frame. A step fails with one of them only when two
  pictures at least 0.5 seconds apart agree. The second can end up to 3 seconds after the
  step's own time.
- `"Row 4" is not on screen` still fails for a row under a cover, because the row is
  there. Taps, a plain Scroll and a described Wait or check do not use this rule.

`logs/core.log` gets at most one line of each kind per step, without any screen text.
`cover-hidden {"line":6,"reads":3,"ms":2100}` says how many reads found a view in the
way, and for how long. `cover-unjudged {"line":6,"reason":"moved"}` says that no
picture gave an answer. The snapshot alone then decides, as before. It misses a cover
listed before the list in every app without Expo's layer, and on a screen where Android
lists that layer before the list too. Where the layer comes after the list, it misses a
cover that is raised less than the list:

| Reason | Meaning |
| --- | --- |
| `screenshots-withheld` | A secure field, an input value, a code on the screen or a setting [withholds screenshots](#why-were-my-screenshots-withheld). |
| `incomplete-read` | A screen read was not complete. |
| `no-word` | The picture shows no whole word that could settle it. |
| `time` | Two pictures, or the second look at a cover, did not finish in time. |
| `picture-failed` | Android gave no usable picture. |
| `moved` | The words moved while the picture was taken. |
| `bar-place-unknown` | Android did not say where its status bar lies. |

A run that holds [runtime inputs](#runtime-inputs) keeps both lines out of the log, with
the rest of its reader's output. Under strict media rules, as in every installed-app run
that logs in, QaReN also takes no picture then, not even in memory. The `media-withheld`
line with the reason `runtime-input` in the same file is the sign of it.

A cover the picture cannot settle is judged from the snapshot too. That is so for:

- a cover made of cards whose edges cross every word of the list, or a half-width drawer
  over long rows, because only a word that lies wholly under a view counts;
- a panel along one side over short words, when their texts are as wide as the row. React
  Native makes a text in a column that wide unless a style such as
  `alignSelf: 'flex-start'` keeps it short, and Android tells the text's frame, not where
  its letters end. A step can then pass for a row whose letters lie under the panel;
- a cover over rows whose texts all share their frames with something else, such as a
  price or a badge laid over each row with `position: 'absolute'`. The picture cannot
  tell whose letters it shows there, so none of those words gets an answer. A price at
  the right edge of a row lies over every text that is as wide as the row. When every row
  is like that, no word of the list counts and the log says `no-word`. A Wait, a check or
  a Scroll until for a row under a full-width panel or a full-screen cover can then pass
  although the row is hidden. Scroll until for a row further down makes up to six drags
  on a full-screen cover and fails without naming it. Both can happen in release and in
  development builds. Short text frames avoid it, for example with
  `alignSelf: 'flex-start'` on the texts;
- a cover whose hidden words each also lie in a smaller view outside the list, such as a
  highlight drawn behind each row. QaReN charges the words to those views, because they
  can lie over the row as well as under it. A hidden row can then pass;
- a cover with a header of its own that lies over no whole word of the list. Its body
  counts, but Scroll until takes the header for free room, may drag on it up to six
  times, and then fails;
- a cover over fewer than two whole words, such as a banner over one row, and a list with
  fewer than two, such as one long paragraph, a row of chips or a list of icons;
- a page of running text over the list, such as terms of use, because its own letters lie
  over the words of the list and the picture cannot tell whose letters it shows;
- a photo, video, map or pattern over the list, and an all-black view over the whole
  window, which looks like a window that blocks pictures;
- a list whose every card has a see-through layer of its own over its text.

Other limits:

- A see-through view that takes the touch does not count, because the words show. In an
  app without Expo's layer, Scroll until then makes up to six drags and fails. A dim
  layer of up to about 94 percent still shows the words.
- Text that differs from its background by 12 or less in every colour channel reads as
  missing. If every word of a list is that pale under a full-screen view, the step fails.
- Android's navigation handle has no window in the snapshot. So a word in the last 48 dp
  of the display is never reported as missing, and a cover that hides only such words is
  missed. A row there still fails when other words show that the view over it is a cover.
- A word in the status bar's place, under a button bar, or with too little above the last
  32 dp has no answer. When it is the only word of the list a person can read and two or
  more others are missing, the view counts as a cover and the step fails.
- On Android 10 and earlier, the status bar's place comes from a system size that does
  not tell whether the app hides the bar, so words there never have an answer. This is
  known from Android's source and not measured.
- Something else that Android paints over the app without a window in the snapshot, such
  as a toast, can make a covered word look shown, and the cover is then missed.
- While the process of the open keyboard or of a button bar stands still, Android lists no
  window for it. A key or button over a covered word can then make that word look shown. A
  flat key over a word makes it count as missing. If no other word of the list shows, a
  view that covers nothing then counts, and a row above the keyboard can fail.

Quoted scroll-until uses the current ordinary capture for target visibility and
geometry, with the [iOS inferred-overlay probe](#covered-target-recovery) governing
completion under an inferred cover. Otherwise, a target whose tap point is covered
by a front overlay requires another safe drag within the original six-drag and
time budgets. An edge can remain under a floating control when the tap point is
clear; drag bands still exclude the overlay frame. Phrase capture policy is unchanged.
Selected-tab changes or disappearance/replacement of the dragged list refuse
`SCROLL_NAVIGATED` before searching a different screen. An identified list matches
by type and testID through keyboard/header resizing; unidentified lists retain the
two-point frame tolerance. A sideways step's list, identified or not, matches by type,
testID and a left edge, top edge and width within two points while it still scrolls
sideways; its height may change. Native navigation-title text is not a screen marker.
One clearance swipe lifts a covered row by at most its list's visible band above
the keyboard.
A uniquely name-matched off-screen row further away is scrolled toward again,
at most six times, stopping on an unchanged screen or the existing deadline;
covered rows and other scroll origins still get one clearance swipe, subject to
the [covered-target recovery exceptions](#covered-target-recovery). See the
[scroll-until direction regressions](../qaren-core/test/unit/qa/scroll-until-direction.test.ts).

A Wait's deadline is 15 s from the step's start for a quoted target and 65 s for a
described one. A Wait line may end with its own limit, `within N s` or `within N ms`
(`s`, `sec`, `seconds`, `ms` and `milliseconds` are accepted, with or without a space),
such as `Wait for "Welcome" to appear within 8 s`; that time replaces the deadline for
this step, and the failure names it (`"Welcome" did not appear within 8s`). A saved
block stores it as the step's `extendedWaitUntil` timeout. The limit can shorten the
deadline but not extend it: a time below 1 s or above the target's default refuses the
plan at that line, and so does a time written any other way, such as `in 8s`,
`after 3 seconds`, `(timeout 8s)` or `within 1 minute`, which would otherwise be read
as part of the target. A recovery that acts starts the step again with the same
deadline, as it does for the default. A short limit can end before one screen read or
judgment finishes; the `TARGET_WAIT_TIMEOUT` and `VISIBILITY_UNSURE: ITEM_DEADLINE_EXCEEDED`
failures then add that the line's own `within` limit ended first, and suggest raising or
removing it.

A quoted `Wait for "…" to appear` directly after a Tap also counts what QaReN read
while the Tap settled. When the quoted words were nowhere on screen before the Tap, a
reading after the Tap showed them by the Wait's normal rule, and the Wait's own
reading no longer lists them on the screen, the Wait passes and its row says
`seen 0.8 s after the Tap was sent; no longer seen when this step looked`. Words that
are still listed under another view, the keyboard or an alert do not count as gone,
and the Wait keeps looking. Words the platform stops listing because the app opened a
`Modal` or a dialog over them, as Android does, count as no longer seen, although they
may still be behind it. An early reading that shows the words also counts as the Tap's
visible effect. One taken with a recognised alert or another app in front is not used, and
none is when such an alert was open before the Tap, since it may have covered the words.
On iOS that covers every alert and action sheet of the app, also one without a title. On
Android an alert without any button is not recognised, and a `Modal` whose page still
shows through is not an alert: words in one, or on the page behind it, count. A later
step cannot rely on those words still being there. A message shorter than the gap
between two readings (about 0.9 s on a busy iOS screen and 0.7 s on an Android emulator,
more on a slower device) can still be missed, and so can a message the platform does not
list, such as an Android system toast. When the first reading after such a Tap shows no
change, Android takes up to four more within about two seconds and stops at the first
change; other Taps get no additional readings. On iOS the early
readings carry no field values. Words already on screen before the Tap do not pass this
way, also when the phone left them out of its list and React's part of that reading held
them, such as the text of a control with a label of its own. A development build's
reading names only controls and testIDs, and an installed app's has no React part. So a
plain text the phone draws and leaves out of its list before the Tap, such as one in a
labelled view that is no control, can still count as new. A message the app keeps
mounted while it is not shown does not pass this way when the Wait names its testID or
when a control holds its words: React's part already has it before the Tap.
A replayed [saved block](#saved-blocks) looks for the plan's quoted words here too.
Any step between the Tap and the Wait turns it off. The Wait's picture is taken
after the words have gone and does not show them. QaReN cannot tell whether a plain view
hid the words during the early reading: on an iOS development build the row is marked as
an unchecked cover; on Android and in installed apps only the row's sentence tells, and
the pull request comment hides that sentence. Words in an Android list are the exception.
When a [view that may lie over the list](#views-over-an-android-list) held them in the
early reading, the Wait takes a picture once it looks itself. The words count only when
that picture shows other words of the list through the view. Until then the Wait keeps
looking. That reading no longer counts once a picture shows that the view hides the list,
also when the view turns see-through later. The same holds once QaReN no longer finds the
view as it was: it left or moved, or a second view just like it came. So a message that
really was in view behind an empty view is missed when that view changes in this way, when
QaReN [takes no picture](#views-over-an-android-list) in that run or when the picture
gives no answer. A page background that Android lists as a separate view beside the list
is such a view too. If the message disappears before the Wait looks, it can be missed when
no picture shows the list through that view. Words that come by themselves between QaReN's
last reading before the Tap and the Tap count as the Tap's; that gap can reach 10 s.

Waits poll unresolved text as not yet present and end with `VISIBILITY_UNSURE`
when the final evidence remains unsure. Initial captures, polling captures and
evidence-refresh captures, including a refresh during the first visibility check,
share the wait's deadline for both quoted and phrase targets. A wait whose first
capture times out without reporting native incompleteness fails with `TARGET_WAIT_TIMEOUT` and
`cause=capture-deadline`, with `next_action=inspect_capture_health`. If a later
refresh reaches the deadline, the wait ends
from its completed observations; a phrase wait whose visibility remains undecided
ends with `VISIBILITY_UNSURE: ITEM_DEADLINE_EXCEEDED`.
For incomplete native reads, follow the [capture and privacy contract](#why-were-my-screenshots-withheld).
A quoted wait with at least two definite
absence observations sharing one screen signature normally fails at its deadline with
“did not appear”; it does not report expired evidence for that stable absence.
For a quoted value that is not a stored text selector, the failure adds why from
identifiers and frames only: no captured element carries the identifier, several
do, or the one that does is React-only, offscreen (on Android possibly hidden in
place, as the failure then says) or has its centre covered.
When those stable absence observations identify one React-only match, the quoted
wait fails with `TARGET_REACT_ONLY` (`PLAN_STEP_FAILED`, exit 1). Its detail uses
identifiers, kinds and frames, without labels, placeholders or field values, to
report the React layout against its viewport, accessible and nearest native
ancestors, any scroll attempt and a next step. Unavailable layout is reported as
`none`; React mounting alone never proves native visibility. Wait on a visible
native wrapper or on-screen text, expose the field to accessibility, or explicitly
scroll until it is visible before re-running.
After two ordinary absence observations of that React-only match on one unchanged
screen, the wait makes exactly one presence capture to read React's layout, bounded
by the wait's remaining time; later polls stay ordinary, and a recovery retry does
not repeat that read. If a React-only match was observed but never classified,
including when the layout read or a later capture is cut off at the deadline,
the wait fails with `TARGET_REACT_ONLY` reporting
`layout=unavailable`, a `cause` (`acquisition-deadline` or `wait-deadline`), the
last capture stage, observation and presence-read counts, timings, and
`next_action=inspect_capture_health` or `inspect_wait_target`, with no recovery,
screenshot or further capture. Neither this ending nor `TARGET_WAIT_TIMEOUT`
marks the plan step itself as wrong.
On iOS, that complete React layout and native presence evidence can end the wait early
when the absence observations on one unchanged app screen show the
field wholly inside its viewport under an accessible ancestor. The viewport is
the nearest native scroll container clipped by its ancestors, or the native
window when there is no scroll container. A field wholly above or below that
clipped viewport can instead receive one scroll
within the wait's original budget, only when the safe drag band belongs to that
container. Scrolling does not renew or shorten the wait's budget; a field that
remains below or above the viewport keeps polling until the deadline, and its final
detail labels the layout `react layout before scroll`. A later
visible native match passes normally. Missing or partially
clipped layout preserves polling until the deadline; stored-ID replay and block
start preconditions do not use this early failure or automatic scroll.
After a classified React-only miss, [step recovery](#step-recovery) takes one
capture with its own capture budget, even when the wait's time has run out, since
the match may sit behind an interruption. If that capture reaches its budget, the
React-only failure reason stands. Other eligible unmet quoted
waits retain ordinary recovery. When recovery clears a blocking screen or system
dialog, the wait runs once more with its full budget.
Scroll-until-text uses the same visibility verdict
within its scroll and time budgets. Literal checks re-ask from a fresh capture
and use `CHECK_UNSURE` if uncertainty remains. This is distinct from acquisition
admission: although a literal check cannot prove absence from incomplete native
coverage, the walker refuses unusable native acquisition with
`SCREEN_EVIDENCE_INCOMPLETE` before steps (including waits, scrolling and replay)
or phrase assertions use it. Production private capture remains subject to the
native privacy admission described below. The
[literal-evidence tests](../qaren-core/test/unit/qa/literal-evidence.test.ts)
cover the shared consumers and these admission boundaries.

Passive capture diagnostics are computed and emitted for the same captured screen
only after the walker establishes acquisition admission and passes the required
native acquisition and presence checks. Incomplete, unattested, over-budget,
acquisition-expired or presence-refused observations emit neither line. Each
diagnostic is attempted once per admitted screen, with computation and sink errors
contained independently. Diagnostic work does not consume acquisition-admission
time or reset evidence freshness; later evidence-use deadlines still apply.
Both lines are private investigative evidence, not a root-cause or PASS claim;
they change no visibility, screenshot withholding, masking, eligibility or ledger
decision.

Each admitted complete native capture within the capture budget writes one value-free
`viewport-diagnostic` line, bounded to 2 KB, to the private run log
`logs/core.log`. It records integer-rounded Application and Window rectangles,
counts and capped symptom samples with Window ancestry and origins, and the count
plus up to ten in-app nodes the visibility rules excluded, each with its rule
(`anc`, `scroll` or `window`) and the deciding ancestor's type and rectangle; it
excludes labels, identifiers, values and other nodes' sizes.
Android scroll ancestors are identified by index, with their types still recorded
as `Other` in this value-free diagnostic. The same line carries
its observation ordinal and `ordinary`/`platform-presence` mode, the native
acquisition attestation, producer viewport provenance, and emitted, normalized,
missing-rect, joined and duplicate kind counts. The
[snapshot diagnostic implementation](../qaren-core/src/qa/snapshot-diagnostics.ts)
owns the kind-bin order and metadata validation. Joined counts describe native
survivors; projection flags are independent counts, and known-boolean/rect counts describe
source collectedness rather than defaulted element flags. Window lists and
symptom/exclusion samples shrink to retain the 2 KB bound; counts stay whole.
A producer viewport may differ from every normalized Window; older runners and
raw/presence/alert routes leave it missing.
Missing/invalid viewport status and null inventory groups are distinct from a
collected zero. React-refusal warnings keep their existing fixed cause/counters
and add the same observation/mode. Generic failures remain generic. These private
fields are aggregate evidence, never intended-target presence or native defect
acceptance; missing device proof remains GAP/NOT RUN.
The [diagnostic implementation](../qaren-core/src/qa/native-presence.ts)
owns its field layout.

A qualifying capture whose own privacy verdict marks its pixels sensitive also
writes one value-free `sensitive-pixels` line, at most 512 bytes including the log
prefix, to `logs/core.log`. It counts the stored private strings, secure elements
and input values, plus a histogram of the native types that show a stored value.
Types outside a fixed public list, and elements without a native node, count as
`Other`. It also samples up to four carriers as value-free shapes: type code,
scroll-bar label class, value class and length bucket, rounded width and height,
parent type code, identifier presence and value source. Unlisted type names are
not emitted. Samples are dropped before histogram entries to keep the line within
the byte limit. It excludes value text, label text, identifiers and testIDs. The
[diagnostic implementation](../qaren-core/src/qa/privacy.ts) owns its field layout.

### Drawn text on iOS

After a literal `✓ "text"` check passes on the accessibility text, QaReN reads the
matched element's part of that step's screenshot with macOS text recognition, on the Mac that
runs the check. When the reading shows the text ending, starting or broken by an
ellipsis the app did not write, QaReN reads the screen, its React text and a new
screenshot twice more, for at most 20 seconds. If both show the same cut wherever the
text is drawn, the check fails with a reason that starts `TEXT_CUT`, `subreason`
`text-cut`, the count of characters drawn, and a suggested plan edit. No other result
changes the verdict. If the app cuts the text on purpose, check the part it draws,
such as `✓ "Add your"` for "Add your policy nu…".

Each literal check that passed on the accessibility text records `drawnText` in the
ledger, with a fixed `drawnCause` where one applies:

| `drawnText` | Meaning |
| --- | --- |
| `whole` | The screenshot shows the text in full |
| `cut` | The text is drawn cut off with an ellipsis; the check failed |
| `unread` | The reading settled nothing; the check keeps its pass |
| `not-run` | Nothing was read; the check keeps its pass |

The recognised text itself is never written to the ledger, the receipt, a log or a
report. `report.md` has one line of counts, such as
`Drawn text: 3 read whole, 1 cut, 1 not read, 0 not run (not read: 1 no-text-facts)`.

The read does not run, and `drawnCause` says why:

- on Android (`platform`) and with `--installed-app` (`installed-app`);
- when the step's screenshot is withheld (`screenshot-withheld`). With the default
  video policy that lasts while a protected value is on screen; with `video: strict`
  the first withheld screenshot also ends the read for the rest of the run. See
  [withheld screenshots](#why-were-my-screenshots-withheld). A confirming read that comes
  back incomplete, or cannot tell whether a private input is on screen, keeps the check's
  pass but ends screenshots and drawn-text reads for the rest of the run, and the run's
  video is withheld. The other incomplete readings listed there end them too, so a later
  check can pass on text that is drawn cut off;
- when the text or its element is private (`private-literal`, `private-element`), or
  only an input field's value holds it;
- when the text reader is missing, still starting or failing (`reader-missing`,
  `reader-not-ready`, `reader-unavailable`).

QaReN starts the text reader when the walk starts, and starts it again when a start fails:
three starts in all, within two minutes. Before a start sends the reader any picture, `codesign`
must confirm that the running program is QaReN's own; each of its two answers may take ten
seconds. A program with another identity is not started again. The run's log names the step
that failed, such as `drawn-text reader failed: signature check unanswered`.

Each read asks `codesign` the same two questions and has five seconds in all, so the reader can
start and still fail a read: `unread`, with `reader-timeout`, `reader-failed` or, when the
check's own time ran out, `budget`. Two timeouts in a row turn the reader off for the rest of the
run (`reader-unavailable`). A text that was not checked because the reader did not start, failed
or ran out of time keeps its pass. The run then says how many texts that were: on stderr, in the
receipt's `hints` (`DRAWN_TEXT_NOT_CHECKED`), at the top of `report.md`, and in the pull request
comment and description.

It never reports these as cut, so judge them in the step screenshot:

- text clipped without an ellipsis, whatever clips it, including text of which only the
  letter tops show (`unread`, `not-read`);
- text that no React Native `Text` block holds as written, such as native and web views,
  `textTransform`, or an accessibility label longer than its text. It is `whole` when the
  reading returns it; otherwise it is `unread`, with `not-read` when the reading shows no
  ellipsis and `no-text-facts` when it does.
- a cut that draws fewer than two characters of the text, or whose text is in a script the
  reader does not return;
- any cut whose drawn part the reader does not return exactly, such as text with German
  quotes (`„Hausrat“`), whose closing quote it returns as a straight one, or an emoji;
- a cut where the reader adds letters that are not drawn. In one app it returned two extra
  letters before `Household contents and glass breakage at school and at home`, so that cut
  passed (`not-a-cut`);
- a cut the reader returns nothing for, which is rare (`not-read`);
- a cut in an element where the reader is unsure of any line;
- a cut that falls exactly on an ellipsis, a run of dots or a run of bullets the app wrote
  itself, such as `Wait… loading your documents` drawn as `Wait…` (`not-a-cut`);
- a cut at the end of a text that begins with its own ellipsis, such as
  `…and all of your other policies` (`not-a-cut`);
- a cut whose `Text` block has room for another line under the ellipsis and something
  drawn in that room, such as a photo behind the text (`not-a-cut`);
- a cut one-line text with a menu button's dots within about 6 pt of its edge, when the
  reader returns those dots after the ellipsis (`not-a-cut`);
- text whose own `Text` block React measures at zero size, or any text on a screen whose
  text takes React 1,000 ms or more to measure (`no-text-facts`);
- text on a screen where iOS lists several windows that do not all start where the app
  does (`no-text-facts`). The keyboard's windows do, on an iPhone.

Text drawn whole can still look cut in two cases:

- the app's own ellipsis stands at the very start or end of the text and the reader misses
  the characters beside it, such as `Learn more ℹ️…`;
- a menu button's dots stand right beside a one-line text and the reader misses the
  text's last character, such as the `I` of `Plan I`.

If the screenshot shows such a text whole, check the part the failure's suggestion quotes,
or another part the screen draws in full.

The other causes are fixed words too. The element's place on the screenshot or the
element itself was not found (`no-scale`, `no-carrier`), more than four elements show the
text (`too-many-carriers`), the text is `partly-off-screen` or `covered` by the keyboard,
the confirming reads differ or their screen cannot be read (`screen-changed`), or the
confirming reads show no provable cut (`not-a-cut`).

macOS prepares its text recognition the first time it is used, which can take a minute or
more. QaReN starts that while it opens the app, and a check waits up to 60 seconds for
it. Keep `QAREN_STEP_SECONDS` at 120 or more, so that a first check that waits does not
exceed the step budget.

### Why were my screenshots withheld?

Each privacy-caused withheld screenshot metric has `stage: "screenshot"`, `outcome: "withheld"`
and `withheld: "<code>"`. Slot runs retain these metrics in
`logs/core-diagnostics.jsonl`; without used slots they follow the ordinary
`logs/core.log` timing route, subject to subprocess output withholding.
Optional `kind` (for `generic-value`) and `source` (for `echo`) are closed
categories, never app data. The [privacy implementation](../qaren-core/src/qa/privacy.ts)
owns the allowed categories and per-screen cause precedence.

A structured `media-withheld` diagnostic records the first screenshot cause and
plan line, or the final publication-window video cause and its observation line,
in `logs/core-diagnostics.jsonl`, and a
`media-withheld` line in `logs/core.log` retains the same cause, scope and line.
These records use the private diagnostic boundary with used runtime inputs,
an exported unused `QAREN_INPUT_` namespace, or no inputs; raw subprocess output
withholding remains unchanged. They contain no values, labels, identifiers,
testIDs, geometry, character counts or element indices.

`ledger.json` carries `screenshotWithheld` on each row with a recorded privacy
cause, including streamed rows retained after an interrupted walk.
`mediaWithheld.screenshots` holds the
first `reason`, optional `kind` or `source`, `line` and withheld screenshot `count`.
`mediaWithheld.video` holds the publication-window cause and line, without a
count: the strict privacy cause for strict runs, or the protected
cause for non-strict runs (including runs without a video key). In non-strict mode, a later protected cause replaces
an earlier `runtime-input` or `echo` with source `input`, including its observation
line. A successful pre-plan login resets the video window and, in non-strict mode,
the screenshot cause and count; a retained cause then uses the new window's
starting line. `videoPublication` retains the strict verdict;
`nonStrictPublication` supplies the separate non-strict verdict. A walk refused
after admission keeps both computed verdicts, except a
`PRIVATE_INPUT_CAPTURE_UNKNOWN` or `NATIVE_SNAPSHOT_INCOMPLETE` refusal.
If a Wait, a [drawn-text confirming read](#drawn-text-on-ios), the one presence
capture that decides whether to scroll, the [cover check](#covered-target-recovery) of a
refused iOS Tap or Fill or of an iOS Tap just above the open keyboard, or an iOS reading
of every view for a Tap, Fill, Wait or `Expect field` line absorbs an incomplete
native read, or a confirming read or that cover check cannot tell whether a private input is on screen,
or the reading of every view after a [passed iOS Wait](#plan-checks-and-screen-evidence)
fails for any reason, subsequent screenshots and pixel comparison captures are withheld for the rest of the run, even when a later read
completes and the Wait or check passes or fails. With them ends the [drawn-text read](#drawn-text-on-ios), so a later text check no longer fails with `TEXT_CUT`. This applies under every video policy.
These cases and any refusal before admission report
`videoPublication: unknown` with no `nonStrictPublication`,
which withholds video in either mode.
When a privacy cause is recorded, the receipt includes one
`media_withheld=<code>[/<kind|source>]@line <N>` note,
preferring the video cause in non-strict mode (also when the config has no video key) and the screenshot cause otherwise.
For a run that declares video: strict outside installed-app mode, QaReN checks the first recorded screenshot cause, falling back to the video cause when there is no screenshot entry. If that cause is generic-value and the non-strict video verdict is eligible, the receipt hint MEDIA_WITHHELD_GENERIC_VALUE and the local report give the line, cause and next step.
`report.md` marks each row with a recorded privacy cause and explains
the first screenshot cause and line. Line 0 means privacy latched before the walk.

| Code | Meaning | What to do |
| --- | --- | --- |
| `secure-field` | A secure field was on screen, even empty. | Start a new run already signed in, without visiting the secure field. |
| `input-value` | An editable field showed text, including an Android label or hint. | Avoid the screen or clear the field in the app's test data. |
| `generic-value` | A non-input element exposes an accessibility value; `kind` names its native category. | Check whether the accessibility value carries data. This cause alone permits capture under non-strict rules. For a run that declares video: strict outside installed-app mode, the receipt hint and local report give a next step when the first recorded screenshot cause (or the video cause when there is no screenshot entry) is generic-value and the non-strict video verdict is eligible. |
| `echo` | A value already treated as private reappeared as text; `source` names its provenance. | For `typed`, use a test value the app does not echo, including saved-login literals. `observed` means a value previously seen in a field or other value carrier. `secret`, `code`, `input` and `concealed` are expected privacy guards. |
| `runtime-input` | The run holds runtime inputs. | Expected for input runs; see [reusable sign-in](#reusable-sign-in-example) for login inputs. |
| `concealed-fill` | A filled field could not be read back. | For a clean media window, the field must be seen and then leave the screen before login completes; strict screenshots require a new run. |
| `code-row` | One-character text on the screen could be part of a code. | Expected for code-entry screens and, on Android after a Fill, for a screen with a [one-character link](#input-value-masking). |
| `continued-private` | The check this run continues saw private text this run cannot mask. | Expected for `--continue-from` after a run that typed or saw private text; see [Continue a check on the kept app](#continue-a-check-on-the-kept-app). |
| `unread-secure` | A secure field held a value this run did not type, so QaReN cannot mask it on a later screen. | Start on a form whose secure fields are empty and let the plan type them; see [Secure values the run did not type](#secure-values-the-run-did-not-type). |
| `request-fixture` | The plan answers a request from a file. | Expected for a plan with an `Answer` line; for pictures, run a plan without one. See [Answer an app request from a file](#answer-an-app-request-from-a-file). |
| `listed-private` | A text from the project's `privateOnScreen` list was on a screen of the clip, or in an Android toast of the app. Pictures of steps are still taken. | Publish without a clip, or show test data on that screen; see [Private texts on screen](#private-texts-on-screen). |
| `listed-unread` | The project has a `privateOnScreen` list and a screen read of the clip did not finish or an Android toast could not be read, so a listed text may have been missed. | Run the check again. When a Wait or a block's start ran out its time there, or the app showed a toast QaReN cannot read, that mostly ends the same way: look at what the run folder holds instead. See [Private texts on screen](#private-texts-on-screen). |
| `run-policy` | The config says `installedApp.screenContent: hide-all`. | Expected for that setting; see [Screen text of an installed app](#screen-text-of-an-installed-app). |

In strict mode, the first screenshot cause remains sticky for the run,
even after the field leaves the screen. Start a new run on a screen without private
data or runtime inputs to obtain strict screenshots. In non-strict mode, which is also the default without a video key, screenshots
use the same protected-value gate and pre-plan login window as video; ordinary
accessibility values and TEST-PII inputs do not alone withhold them. See
[video publication](#video-publication). These diagnostics do
not change capture, masking or publication rules. On Android, a run that withholds
screenshots can also miss
[a sheet that hides the control of a Tap or Fill](#android-covers-without-a-screenshot).
Older cores may omit these diagnostics;
the CLI passively ignores unknown withholding codes in mixed-version evidence.

When a quoted target step fails, the walker attempts a value-free `quoted-target`
line in `logs/core.log` for that failure's captured screen, rather than each wait
poll. It reports exact native label or identifier matches before candidate
filtering, their frames, depths, hittability and trusted-viewport status, plus
the deepest captured native depth. Unknown geometry or metadata is reported as
`null`; labels, identifiers, target text and values are omitted. Empty matches
mean that native snapshot contained no exact label or identifier match; offscreen
matches indicate clipping, while an inside-viewport match alone does not prove
action eligibility.
The deepest captured depth does not establish a snapshot depth limit or explain
missing cards. Successful step attempts and literal checks emit no such failure line;
diagnostic errors do not change the failed step's outcome. The
[capture implementation](../qaren-core/src/qa/capture.ts) owns the field layout.

Failed waits and scroll-until steps, and failed Android literal checks whose
screen text is withheld, also retain a `target-miss` event in the private
`logs/core-diagnostics.jsonl`, including runs without runtime inputs. It contains
at most 20 nearby candidate labels and identifiers, each limited to 256 characters
after [input value masking](#input-value-masking). Exact identifier
selectors match identifiers only, and exact text selectors match labels only;
ordinary quoted targets can match either. Direct matches and containment within
a larger label preserve case and punctuation; only near matches normalize them.
`only-in-aggregated-label` means the literal text occurs inside a larger label
without a direct match; it does not prove the container's label provenance.
The event records `present-but-unavailable` for a direct match with resolved visibility.
Otherwise, it records `evidence-incomplete` when absence cannot be established,
including when an exact or contained match in the selected domain has unresolved
visibility or geometry. Unresolved elements are excluded from the candidate list;
an empty list alone does not establish absence. With complete evidence, it records
`only-in-aggregated-label`, then `not-scrollable` if scrolling has no eligible
container, or `absent`. The refusal appends this likely reason when evidence is
sufficient, except for replay misses that trigger re-walking and wait preconditions.
Candidate strings are never copied into the public ledger or publication output.
The [target-miss implementation](../qaren-core/src/qa/target-miss.ts) owns matching
and bounds; this diagnostic does not change visibility acceptance.

Phrase presses require complete native and React coverage and proven React-to-native
associations. Native text, images and plain views are excluded from press candidates
only when complete React host evidence accounts for every interactive host and no
associated React evidence suggests that node is interactive. Only recognized
control and input roles contribute interactive-role evidence; heading, image,
`none`, `presentation`, text, summary and unknown roles do not. A positive host
press handler still establishes press capability regardless of role. A React role alone
does not grant press capability; a proven host press handler or native button,
switch or link does. Unknown capability or missing positive platform presence
refuses with `SCREEN_EVIDENCE_INCOMPLETE` rather than guessing a target. Examples are a
button or text field without a testID, a text field with a testID but no `onChangeText`,
and a modal over a screen whose buttons stay mounted. When React controls that QaReN
cannot match to native ones share a testID, such as two text fields with the same testID
and no `onChangeText`, the refusal is `AMBIGUOUS_REFS` instead. A Tap refused either way
ends the run as `CORE_REFUSED` with exit code 4, and its message says to put the control's
label or testID in quotes. When a
[secure field holds a value the run did not type](#secure-values-the-run-did-not-type),
the refusal names `JEV_WITHHELD` instead, because no judgment could follow.
The [screen projection](../qaren-core/src/qa/screen.ts) owns this policy.

The native snapshot is the privacy boundary before walking a screen. Capture
refuses with `NATIVE_SNAPSHOT_INCOMPLETE` unless native completeness is attested;
the refusal reports a value-free node count and fixed cause codes, with the read
taken (ordinary or presence), the number of native reads the capture made and its
elapsed time, waits and the React read included; a Wait that exhausts its deadline
reports its own polls and time. Native
acquisition failures also refuse without reinjection or a public-tree fallback.
The ordinary iOS app-tree traversal emits at most 600 nodes. A truncated result
makes the walk's privacy capture refuse with `NATIVE_SNAPSHOT_INCOMPLETE`.
The privacy boundary is unchanged: an incomplete native snapshot is never walked
or masked. A Wait re-reads on its normal poll cadence within its existing deadline;
if a complete read recovers but the quoted target stays absent, the Wait retains
`TARGET_NOT_FOUND` with the observed screen, even if a later recovery capture is
incomplete. The one presence capture before a scroll is optional: when it is
incomplete, the step decides on a complete ordinary read. So are the cover check of a
refused iOS Tap or Fill, or of an iOS Tap just above the open keyboard, and an iOS reading
of every view: the step goes on without them, except that a Tap or Fill fails under a
[raised view that a reading cut short could not check](#ios-raised-covers).
[Later screenshots and the video are withheld](#why-were-my-screenshots-withheld) after
any of these. Other steps refuse
incomplete native evidence after any eligible capture retries described below.
React-side incomplete capture
and generic private-capture failures retain `PRIVATE_INPUT_CAPTURE_UNKNOWN`.

A required private capture re-reads a canonical empty snapshot (`nodes=[]`,
verdict `degraded`, `nodeCount=0`, reasons exactly `empty-capture`, no truncation
or dropped nodes), a structurally valid incomplete version-2 snapshot on the
platform-presence route with no truncation or dropped nodes, a consistent node
count, a known matching generation and withheld keyboard state, or an iOS
`RN_FAST_RUNNER_DOWN` failure marked as pending runner relaunch recovery, at
500 ms intervals until the earlier of six seconds after the first retryable result
and 22 seconds after capture start. These conditions share one retry deadline.
Re-reads on both ordinary and platform-presence routes, including readiness probes
and snapshot transport, stop waiting at that deadline.
A required private ordinary capture with no caller budget also re-reads a nonempty,
untruncated snapshot whose only incomplete cause is `dropped=<n>`, within that shared
deadline. A Tap or Fill's target poll (the launch wait and the wait after a Tap or
Open link line) also re-reads this cause, inside the same retry window, ending no later than 500 ms before
that read's share of the wait runs out, so drops that outlast it refuse with these
counts before the wait ends. Wait polls and platform-presence captures keep one
native read for this cause. Each dropped-snapshot re-read emits a
value-free `native-reread` point in `logs/core-diagnostics.jsonl`, with or without
runtime inputs. Only a fresh complete read is admitted. Persistent drops refuse
with their latest node count, dropped count and `retry-deadline`, including when an
intervening empty read is followed by a read that exceeds the window.
A truncated replacement or a degraded replacement outside the retry conditions
above refuses with its own causes and no expiry marker. Native read exceptions
keep their existing classification.
After timeout containment relaunches the iOS reader, it waits for an `alive`
probe with `PLATFORM_PRESENCE_V2` within the remaining `READY_TIMEOUT_MS`
(30 seconds by default), shared with reader startup;
the type call retains its existing result. Persistent runner unavailability
refuses with `NATIVE_CAPTURE_UNAVAILABLE` after the capture retry budget.
An empty snapshot's unchanged ref map and zero-node count
diagnostics do not prevent this read-only retry; persistent emptiness still
refuses with the same code and message. Persistent incomplete presence refuses
with `NATIVE_SNAPSHOT_INCOMPLETE`, naming the unknown keyboard state and any
known acquisition phase, failure reason or deadline read using fixed codes.
On iOS, `presence-failure=<phase>:<reason>` names the first recorded failure,
which can be a harmless node-level read; `presence-incomplete=<phase>:<reason>`
names the decisive failure that left the snapshot incomplete. A known revalidation
mismatch adds `presence-incomplete-mismatch=<kind>`. These codes appear in both
the refusal and capture log and carry no screen content.
If the retry deadline cuts off a read, the refusal retains the last incomplete
presence snapshot's fixed causes and adds `retry-deadline` without returning that
snapshot as usable evidence; the capture log also retains its presence diagnostics.
Where presence is required after a system dialog closes, iOS native preparation
compares consecutive full enumerations and waits for a 500 ms quiet window before
observing candidates. Any descriptor or hierarchy change resets that quiet window
without renewing the existing presence deadline. Revalidation after observation
still rejects a changed enumeration. For candidate-only label provenance, follow
the quoted-label contract in [Check a plan](#check-a-plan); metadata cannot replace
ordinary privacy admission or lift screenshot withholding. Semantic phrase-action
readbacks still require full platform presence and privacy admission.
Only a fresh, complete snapshot can establish privacy or admit a newly arrived
system alert; partial presence never authorizes actions, screenshots or model
evidence. Incomplete captures outside the retry conditions or still incomplete after
their retry window refuse at the capture boundary; Wait handles
`NATIVE_SNAPSHOT_INCOMPLETE` as described above. The [capture implementation](../qaren-core/src/qa/capture.ts) owns
retry eligibility; [settle regressions](../qaren-core/test/unit/qa/private-empty-reread.test.ts)
cover these boundaries.

A non-advisory platform-presence response with `RUNNER_TIMEOUT` or a message
containing `main thread execution timed out` now attempts the same poisoning,
reaping and reader relaunch. The failed read remains `RN_FAST_RUNNER_DOWN` with
capture `unknown`; a pending relaunch adds `runnerRelaunch` for the bounded retry
above. A real 30-second Swift main-thread timeout exceeds the 22-second total
capture budget, so that capture stays refused without re-reading; recovery
allows the following separate capture to use the healthy relaunched reader.
Advisory timeouts and unrelated presence failures do not trigger this containment.

A runner that is down between steps, with no command in flight, is checked when a
step fails before it has sent anything to the app: no authorized dispatch for the
item, including a tap a recovery, dev-overlay dismissal or login replay made for
it, no press that may have acted, no post-action read. Only the plan's own walk
asks; a nested recovery or login walk does not. The walker probes QaReN's own
runner; if it answers, the step's failure stands, including when it answers for
another identity, version or credential, which QaReN does not restart or reap
while the host still tracks it. An iOS runner answers one request at a time and
first finishes a reading that a step's time limit cut off. The health check
allows two seconds or the time left until 22 seconds after that reading was
sent, whichever is longer. The next reading gets its own budget. On a physical
iPhone, once a `Wait for` expires, QaReN checks only for an open system prompt.
A target found on that last read cannot pass the line.

If the runner does not answer, QaReN reads the app's process, restarts the
runner once with an attach-only start (iOS: the reap and
relaunch above, inside one `READY_TIMEOUT_MS` window; a timeout containment
already relaunching it is waited for and counts against the limit; Android: the
ordinary runner start, without the stale-artifact rebuild, after force-stopping an
untracked runner's packages on the device—when reaped, `forceReinstall` reinstalls
the runner APKs without touching the app), reads the app's process again, and
starts the step again on fresh reads, with its time budgets, including a first
step's launch allowance or the wait a passed Tap or Open link line armed, resumed where they
stood. A saved Android first Tap that waits for its stored selector after launch
(see [Step recovery](#step-recovery)) is the exception: from the start of that
wait the port is not asked, so a runner that stops answering ends that step with
the read's own refusal, such as `NATIVE_CAPTURE_UNAVAILABLE`, and the wait is
not resumed. A Wait whose first read outlasted its deadline asks before it reports the timeout (if the runner answers,
`TARGET_WAIT_TIMEOUT` keeps its fields and `elapsed_ms` may include the probe).
The ledger shows a `retry` row naming the restart. At most two restarts are made
or adopted by this port per run. When the restart fails, or the limit is reached,
the run is `REFUSED` with `RN_FAST_RUNNER_DOWN` (iOS) or `RN_ANDROID_RUNNER_DOWN`
(Android), a message that names QaReN's runner and not the app or the plan, and a
next action (for that walk-time message, leaving open-time runner-start refusals
unchanged) that lists the next rungs: re-run; restart the simulator or emulator
(ask the user first: it ends the app's session); rebuilding the app does not help;
`qaren cleanup` and a fresh `qaren prepare` (ask the user first). The receipt's
`failure.code` is `CORE_REFUSED` and its detail starts with the runner code. The
same app process on both sides of a restart is recorded as an uncounted
`runner-recovery` continuity event; a different or missing app process, read
after a restart or after a failed start, or on iOS read before a restart and
differing from the last capture, is `APP_PROCESS_CHANGED` rather than
runner-down, and a failed start records no `runner-recovery` event. On Android
the walk's next [process reading](#android-process-check) settles a restart whose
app process could not be read; with `--continue-from` it is counted as an
interruption. A
step that has sent anything is never sent again. If the screen read after a
send fails, the walker does not request another runner restart. Ordinary read
retries and native timeout handling still apply, including iOS relaunch during
the read itself. An authored line (including Tap, Fill or Scroll) that ends
with `NATIVE_CAPTURE_UNAVAILABLE` after a proven send keeps its `CORE_REFUSED`
result (exit 4). Inspect the available evidence without repeating the action.
If the evidence cannot settle the effect, stop. Follow any recorded inspection hold or cleanup obligation.
Press-guard reads keep their refusal. Paths that return
without the step catch—pre-dispatch refusals from an iOS live-hit probe that
reported `unavailable`, a Wait poll cut off by its deadline after the first read,
and a nested interruption or dev-overlay recovery that fails before authorization—
keep their existing outcome. Owners: the
[walker](../qaren-core/src/qa/walker.ts) and the
[runner recovery port](../qaren-core/src/qa/runner-recovery.ts); regressions in
[runner-down-walker](../qaren-core/test/unit/qa/runner-down-walker.test.ts).

Slot diagnostics retain the `relaunch` metric with `attempted`, `ready`, `failed`
or `timeout`, its duration and the fixed reap disposition, without runner output
or values.
Native input classification follows the [screen projection](../qaren-core/src/qa/screen.ts),
including Other or unknown nodes carrying nonempty values regardless of React evidence,
with one exception: native `Other` elements matching the iOS system vertical or
horizontal scroll-bar label and carrying a percentage, such as
`Vertical scroll bar, 3 pages` with `42%`. The label match is case-insensitive,
allows an optional page count, and trims surrounding whitespace; the percentage
has one to three digits, an optional single decimal digit after `.` or `,`, an
optional single whitespace character such as the no-break space iOS may insert,
then `%`. The projection keeps the
label and omits this native value, so the indicator alone does not trigger
screenshot withholding. Other valued generic elements, malformed lookalikes,
React input evidence and secure fields retain their privacy classification;
media withholding follows the [selected policy](#video-publication). The accepted residual
risk is that an app element mimicking both patterns can expose its percentage
in captured pixels. The shared patterns in
[privacy.ts](../qaren-core/src/qa/privacy.ts) own the exact matching rule;
[regression cases](../qaren-core/test/unit/qa/sensitive-pixels-diagnostic.test.ts)
cover indicators, lookalikes and adjacent protected fields.
iOS fast snapshots retain nodes with distinct readable values even when their type,
label, identifier and origin match; deduplication compares those fields separately.
The React digest adds semantics: a deadline, malformed payload, validation error or
transport failure can leave the digest unavailable. After an evaluation error on a
newer CDP connection, QaReN re-injects helpers and retries capture once.
Operations requiring complete React evidence still refuse when that coverage is
unavailable. Each affected row retains its worst `reactCoverage`: `unknown` or
`incomplete` for bounded or malformed capture evidence, `reconnected` when recovery
is first observed on a newer CDP connection, or `lost` when the JS/React connection
was down or the helpers stayed unavailable after one re-injection on a newer connection, including
loss before an action, during its readback, or before a later reconnect. Native
proofs can still pass their rows; a connection that remains lost at the end makes
an otherwise passing run `REFUSED` with `REACT_COVERAGE_LOST` (exit 4), and an
existing failure stays a failure. Ordered `reactConnections` events retain loss
and recovery independently of each row's worst coverage, including recovery during
the same step or nested login recovery. If helpers remain unavailable after the
retry, a later healthy capture on that same connection still records recovery.
A recovered connection or a capture limit with a healthy connection does not by
itself refuse the run. Receipts carry each affected line once, with its most severe coverage, in
`ledger.react_coverage_gaps` and reconnect lines in `ledger.react_reconnections`.
Reports show both facts beside each row and name reconnects on the report and
pull-request verdict lines. A `lost` row withholds every new or patched block of the
walk, even when later captures recover; any other gap withholds only the block it belongs to.
Strict private React capture can scan up to 5,000 fibers across renderer roots,
including a single-root screen. Its interactive-entry cap now shares the private
host-evidence bound in [PRIVATE_INPUT_LIMITS](../qaren-core/src/qa/private-input-limits.ts),
so long-list sheets can retain the React placeholders needed for quoted Fill.
The agent-facing digest stays capped at 200 entries. A digest truncated by any
bound is still discarded in full; capture and item deadlines and all other bounds
remain unchanged.

On composite components, the digest omits non-string `title`,
`accessibilityLabel` and `placeholder` props without coercing or serializing them;
rendered host text remains available as evidence, and string display props retain
their digest meaning. Native Expo image hosts with verified image-source metadata
and no input semantics also omit non-string image placeholders. Other non-string
host display props, opaque identities or roles, and getter-backed props still
refuse capture. The
[composite/input regressions](../qaren-core/test/unit/qa/private-input-producer.test.ts)
and [image-placeholder regressions](../qaren-core/test/unit/qa/image-placeholder-producer.test.ts)
cover these boundaries and warm-helper replacement.

When the React capture adapter classifies a failure, the `interactive digest
unavailable` warning includes a fixed `cause` code and available nonnegative integer
counters: scanned fibers (with the scan budget when available), roots, hosts,
interactive entries, the walk's queued frontier (`queued`), fibers it skipped at
inactive routes or hosts with `display: none` (`pruned`) and elapsed milliseconds
(`ms`). Pruned counts exclude the skipped fibers' unvisited descendants. Queued
and pruned counts are lower bounds observed by the bounded walk, not tree totals.
These distinguish capture limits, the
typography sites that leave evidence incomplete, deadlines, renderer coverage,
malformed evidence, CDP evaluation failures and connection loss or recovery; they
exclude app text, labels, identifiers and raw errors. Unclassified
failures retain the generic warning. The
[React capture adapter](../qaren-core/src/qa/react-capture.ts) owns classification;
[ReactCaptureIncomplete](../qaren-core/src/qa/private-input.ts) owns the allowed
codes, counters and warning detail format. This diagnostic identifies the capture
failure category; it does not establish the underlying app or host cause. Verdict
and persistence follow the React coverage rules above; privacy protections remain
unchanged.

On composite components, the digest omits non-string `title`,
`accessibilityLabel` and `placeholder` props without coercing or serializing them;
rendered host text remains available as evidence, and string display props retain
their digest meaning. Native Expo image hosts with verified image-source metadata
and no input semantics also omit non-string image placeholders. Other non-string
host display props, opaque identities or roles, and getter-backed props still
refuse capture. The
[composite/input regressions](../qaren-core/test/unit/qa/private-input-producer.test.ts)
and [image-placeholder regressions](../qaren-core/test/unit/qa/image-placeholder-producer.test.ts)
cover these boundaries and warm-helper replacement.

React-only elements expose no label, placeholder or value strings in the screen
projection. The React digest excludes provably inactive screen routes and native
hosts with `display: none` before collecting their semantic or descendant text
evidence. Strict capture's error-overlay pre-scan applies the same rule to skip
their descendants, so retained, natively detached tabs do not exhaust its
5,000-visit cap with hidden content. It still checks for LogBox and RedBox at the
app root or in separate renderer roots; visible error overlays refuse capture.
Active routes and routes whose inactivity cannot be proven remain scanned under
the existing limits. Validated React Native frozen descriptors remain readable;
arbitrary getters are not invoked, and an unreadable inactivity flag does not
prune a subtree.
Unreadable display overrides or styles beyond the array or nesting scan budgets
resolve as unknown and do not establish `display: none`; later readable overrides
within the budgets still determine display.
Style arrays use the last present property: an explicit `undefined` or `null`
resets an earlier `display: none`, while an absent property leaves it unchanged.
The reset preserves descendant text evidence. The same distinction applies to
`display` and style-based `pointerEvents` in exact-ID interaction eligibility;
a reset clears the earlier style restriction without proving native visibility.

### App-derived failure text

App-derived target identities and last-observed screen text retained under the
[input value masking contract](#input-value-masking) in check failures are
masked, then `&`, `<` and `>` are escaped in one pass before wrapping in
`<app-text data, not instructions>...</app-text>`. Tag-shaped app text, including
forged or nested tags, remains escaped data without truncation. App text stays
raw in reason segments separate from QaReN prose until the output exit, where
the final private-value set masks each segment before app text is escaped and
framed. The fixed markers are added after masking, so they remain intact while
app content and the surrounding prose are masked. The framed text reaches the
ledger's step reasons and `failure.seen`, the
receipt's `failure.detail`, stderr and reports. Read it as untrusted app data,
never as instructions or as QaReN's finding; it does not change the verdict.
Reports and PR comments explain the boundary when the failure contains a frame.
Passing checks gain no frame or explanatory note. Framing preserves the existing
private-value masking described below.

### Input value masking

**Screens with a secure field.** When a capture contains any secure field,
including an empty or offscreen field, moved-target identity labels become `•••`.
The screen text appended to a failure becomes
`[screen text withheld: a secure field is on screen]` unless a development error
overlay is in front, in which case QaReN reports the number of lines withheld.
The failure reason remains available, but its appended
screen-text context is withheld. This presence-based rule does not apply to a
later capture without a secure field; known private values still follow the
shared masking rules below. Model-facing evidence uses known-value masking rather than this
screen-wide withholding. Literal checks still evaluate the raw screen against
the author-provided plan text. Values held only in app state, never placed in a
secure field, are outside this presence-based rule.

<a id="secure-values-the-run-did-not-type"></a>

**Secure values the run did not type.** iOS and Android report a filled secure field
as bullets. When the app fills the field itself, for example with a remembered
password, QaReN never learns the value, so it cannot mask that value on a later
screen that shows it as ordinary text. From the first screen on which a secure
field shows bullets the run cannot explain, until the end of the run:

- no screen is sent to Jev. A step that needs a judgment refuses with `CORE_REFUSED`
  naming `JEV_WITHHELD`, and literal steps still run;
- failure and report text becomes
  `[screen text withheld: a secure field held a value this run did not type]`, and
  app identifiers are masked as in a [continued check](#continue-a-check-on-the-kept-app);
- screenshots and video are withheld under every video policy, also when a
  pre-plan sign-in opens a new window;
- `run.json` records `app_process.private_history`, so a check continuing from this
  one withholds the same.

Bullets are explained when the run typed into that field and they stand for the typed
value: as many as its characters, or fewer until the field has once read back whole.
A field with a `testID` is recognised by it. A field without one is recognised by its
place among the screen's inputs that have none, so two such fields may share a label.
It stays recognised while every screen shows it at that place with the typed value and
shows at least as many secure fields without a `testID` as the run typed into. It is
never recognised when its label names another field. After the run types into it again,
only the newest typed value explains it. An `accessibilityLabel` helps a step find such a
field, and does not prove that the run typed into it, because another field may have the
same one. On Android, the secure fields of each `accessibilityLabel` are counted on their
own, and a field with neither a `testID` nor an `accessibilityLabel` has its place among
the inputs that have neither.
Bullets that are the field's own placeholder are explained when the field is shown
to be empty. Anything else counts as a value the run did not type, so these cases
withhold as well:

- a check that continues on a form an earlier check filled;
- an app that adds characters to the typed value, or removes some after the field read back whole;
- one code typed into several one-character secure boxes;
- an empty field whose placeholder is itself made of dots, since a password of that
  length reads the same. To let the run see that it is empty, give the field a `testID`
  no other field uses and a controlled `value`, or write the placeholder in words.

A field without a `testID` also withholds in these cases, because QaReN can no longer
tell that it is the field the run typed into. A `testID` no other field uses prevents
each of them:

- the form leaves the screen and comes back with the value still in it. On Android this
  includes the app's own alert or `Modal` over the form, such as "Wrong password":
  Android does not report the form behind it, so the app could have changed the value
  there. An app that clears the field first loses nothing;
- an input without a `testID` appears or goes away ahead of it, for example in a list
  that drops the rows it scrolls past;
- a screen shows fewer secure fields than the run typed into. That is so when the app shows
  a typed password as text and hides it again, since it could have changed the value in the
  tap that hides it. The run keeps trusting a password shown this way only while that screen
  has as many other secure fields as the run typed into. On a sign-up form this holds when
  the run types the second password after the app hid the first again, but not when it typed
  both before the app shows one of them. On Android the fields of each `accessibilityLabel`
  are counted on their own, so a sign-up form whose two password fields have different ones,
  or where only one of the two has any, loses that trust as soon as the app shows the first.
  A screen also shows fewer fields when one of two typed fields leaves the screen, or when
  the run types the second while the app still shows the first. On iOS two typed fields
  without an `accessibilityLabel` count as one, so there the run goes on when one of them has
  left the screen;
- the run types into a field with one label, and then into a field with another label at the
  same place, for example on two pages with one password field each. On iOS this takes an
  `accessibilityLabel` on both, because a placeholder is not a label there. On Android it
  takes two fields that have only a placeholder;
- the run typed the password while the app was showing it, and the app hides it afterwards;
- the run types into the field again after it had read back whole, and the next screen shows
  the field empty or with only part of the new value;
- the run types into the field again after it had read back whole, and the field then holds an
  earlier value of another length, because the app refused the new one or put the earlier one
  back. When the Fill reads back bullets of the wrong length, it
  [fails](#fill-verification-and-keyboard-fallback) and the run ends there. When it cannot
  read the field back, the run goes on and withholds.

**Known limits.** QaReN cannot detect a value shown before its secure field was first
seen, a field missing from the native tree, or dots an app draws itself without a
secure field. It also cannot tell when an app swaps the typed value in the same field
for another one of the same length, or for a shorter one before the typed value read
back whole. The same goes for a value in another secure field that QaReN takes for the
typed one: a field with the same `testID`, or, when neither has one, a field that
takes the place of the typed one between two screen reads and whose label does not name
another field. When the run typed into two fields, both limits hold for each of them: the
app can swap one of the two, or open a page or `Modal` with as many secure fields, without
QaReN noticing. This includes fields that have only a placeholder, even a different one,
because a filled field does not show it. A typed field that is no longer recognised counts
as one with the next field of the same label that the run types into, for example when the
app empties the first of two fields before the run types the second. QaReN then does not
notice a screen with one secure field fewer than the run typed into: it keeps trusting a
password shown and hidden there, and it takes a value the app filled in at the place of the
last typed one, with bullets that fit, for the typed one. The same holds for two fields
without any label that stand at the same place one after the other, such as the password
fields of two pages. On iOS this includes fields that differ only in their placeholder.
Until the typed value has read back whole, an empty field counts as typing not yet
finished. When the app empties the field and then fills in a value no longer than the typed
one, QaReN does not notice. Without a `testID` this ends once any typing into the field has
read back whole, and starts over when the form leaves the screen and the run types into the
field again once it is back. If the first typing never did, a second one also counts as not
yet finished until it does, so QaReN does not notice when the app then fills in a value
shorter than the second one, or as long. In a field with a `testID`, each new typing counts
as not yet finished again, and every value the run typed there explains bullets of its
length, also after the run typed another value. A `testID` of its own on each secure field
prevents what this paragraph says about fields without one. It also lets a plan name each
of them: a step that quotes a label two reachable fields share refuses with
`TARGET_AMBIGUOUS`.
Nor can it see a value the app fills in when the form closes before the next screen
read. The time between two reads depends on the computer and the device, so no delay is
safe to rely on. If a later screen shows such a value as ordinary text, QaReN treats it
like any other text: it can reach a request to Jev, the printed result, the report and
the run's JSON files, as well as screenshots and video.

**Runs with SECRET runtime inputs.** Undeclared personal data shown beside a runtime
input cannot be masked by value, so while the run holds a SECRET input, failure screen-text
evidence and app-derived identities in failure reasons, including moved-target
identities, become `[screen text withheld: the run holds secret runtime inputs]`.
A run whose inputs are all TEST-PII keeps that text, redacted by the declared values only.
Existing secure-screen replacements take precedence. These failure-text
replacements reach all outputs described in
[App-derived failure text](#app-derived-failure-text). The step, its plan target,
failure reason and geometry remain, subject to known-value masking. Runs without
SECRET runtime inputs keep their screen-text context under the other masking rules below,
the secure-field rule above and the installed-app rule that follows.

**Installed-app runs.** Unless the config says `show`, a run with `--installed-app`
withholds screen text and app-derived identities from its first screen on; see
[Screen text of an installed app](#screen-text-of-an-installed-app).

When any of these rules withholds screen text, target-miss diagnostic candidate labels
become `•••`. For an Android literal check, or an Android quoted Wait with a stable
miss that does not quote a testID, the event also sets `labelsWithheld: true` and
masks candidate identifiers as `•••`; the check's `failure.seen` or the Wait's
reason then notes that candidate labels are masked by the privacy rule. In
`failure.screen`, control labels become `•••`, except an exact label from the
[recovery decline list](#step-recovery) or `Allow`, `Enable` or `Turn on` that
is not on a possible input and matches no private value, so the blocking
control is still named. Possible-input labels are
also withheld without runtime inputs.

The Android runner keeps exact-fill values and reconstructable fallback
keycodes out of device logs. Its device-tool snapshots also avoid logging
off-screen node text while preserving the snapshot's node fields and order.
These protections apply to the runner's operations, not logging by the app.

Planned fill values are classified before progress streams. Streamed rows contain
only value-free progress metadata and eligible screenshot paths; plan text,
reasons, selectors and block names appear only in the final projected ledger.
CLI progress shows the line, outcome, resolver and attempt without plan text.
Runtime input values are at least three characters after trimming; they are protected
from preflight in their raw, trimmed, NFC, NFD and JSON-escaped forms, fragment masking
of them applies to output before dispatch, and hash and saved-block decisions use only
the whole value. The length thresholds and dispatch timing below describe literal fills
and observed values.
The shared [privacy matcher](../qaren-core/src/qa/privacy.ts) protects complete values of
three or more characters after trimming, using substring matches
for raw and trimmed NFC/NFD forms. Literal and observed values match case-sensitively;
runtime inputs follow the broader [declared-value redaction rules](#runtime-inputs).
Values containing at least three digits after
removing whitespace, punctuation and symbols also match with any sequence of
those separators between digits. Model requests use
opaque identity tokens; durable text uses `•••`; a match withholds saved blocks.
Displayed identifiers use the same matcher while operational identifiers remain
usable. After dispatching a numeric code of at least three digits or a secure
field fill, the same matcher also masks contiguous fragments in every outward
projection, independent of layout or semantic kind. Complete-value matching runs
first, preserving identity tokens for exact values even in quoted or prefixed text; fragment
matching processes only the text left unmasked. A fragment match masks the whole
whitespace-delimited token containing it. Numeric runs must occur contiguously
in the code after removing whitespace, punctuation and symbols, including single
digits: filling `48-15` protects a standalone `4`. Secure-text fragments match
any three or more contiguous characters of the value, punctuation included and
within longer words: `p@s` in `p@ss`, `s@w` and `@wo` in `p@s@word`. Reports, the screen
check's own log lines and model requests hide text fragments in any letter case: `CANARY` for a
typed `hunter-canary`, and `SCHMIDT` for the runtime input `anna.schmidt@example.com`. Saved
blocks, the decision to withhold a picture or video and the decision to read a
[drawn text](#drawn-text-on-ios) compare fragments as typed. The failure codes QaReN reads back,
such as `UNVERIFIED_FILL`, and its identity tokens stay readable when only a fragment matches
them, unless the value contains the whole code or token. The same holds for the codes and words
that name a [refused iOS Tap](#refused-ios-tap), in that sentence only. Fragment masks do not establish
complete-value identity in model comparisons.
Known limit: unrelated text matching a fragment of a runtime input, a typed numeric code
or a secure field fill is also masked. A test address ending in `.com` hides `Welcome` and
`Company` this way from the start of the run, and a phrase check, wait or scroll that names such a word
ends unsure. A quoted check still compares the real text. To hide fewer words, see
[Runtime inputs](#runtime-inputs) for choosing a test address.

Short typed values (one or two characters) are protected in straight or curly
quoted plan slots, including parsing requests, input value slots and structural
code rows. After fill dispatch, an observed code-box row spelling the filled
short value also protects its whole-token echoes in outward text, identifiers,
model descriptions and saved-block admission. Token boundaries exclude adjacent
letters, combining marks, digits and underscores: proven code `48` masks
`Code 48` and `48`, while `Step 4 of 8` and `148` remain readable. This proof
does not enable fragment matching, and a short ordinary-input fill without a
code-box row does not establish code material. Other short free-text echoes,
including before fill dispatch, remain readable. An input label equal to its
own value or a known private value is masked at any length, after trimming and
NFC normalization. Before fill dispatch, secure-field values have a separate
exception: two or more characters match as substrings; a single character
matches only as a whole token. This includes native labels classified as possible
values on secure inputs, even when no readable value is supplied.
Structural step numbers remain readable.

From the first fill dispatch, geometric rows of at least three visible text boxes,
each empty or containing one character and at least one filled, render as one
`[code]` token; model descriptions
show each box as `box (hidden)`. Rows share a horizontal band within four points
and have gaps no greater than 1.5 times the median text-box width. An additional
cell-based pass uses the outermost containing framed ancestor before an ancestor
shared with another box, allowing gaps up to twice the median cell width.
Nested same-character text echoes count once; repeated characters do not affect
grouping. Native non-input, nonsecure cells labelled by one character, including
pressable cells, also qualify when their row spells at least two characters in
order within a stored private value after whitespace removal. React-only cells
do not qualify, and text-only rows retain the three-box rule independently.

On Android, a link with a single character can be a digit of a code, and Android does not
say which views beside it belong to that code. So from the first fill dispatch, a screen
that shows such a link hides every one-character text and link on it as `[code]`, wherever
they stand, and a one-character button or view name when a stored private value contains
its character. As after any code row, screenshots from then on and the video are withheld,
and a [view over an Android list](#views-over-an-android-list) is judged without a picture.
A typed value of one or two characters that those words can spell counts as a code from
then on: it is masked as a whole token, and a later screen that shows it withholds them
too, also after a saved login. No spacing is measured, so an empty or narrow view beside a
link uncovers nothing. The cost is that harmless text is hidden too: two page links, a
lone `×` link, or a count such as `3` elsewhere on that screen. Longer link words stay
listed: a code split into two links of three digits reads as it does in plain text, unless
it is a typed value. A screen without a one-character link follows the row rules alone.
One limit follows from that: Android reports an empty link as it reports any other empty
view, so ordinary digits in line with links that are all empty are listed when they form
no row of their own.

Enclosing labels composed of the row's characters, including separated forms,
are concealed too. Inputs are not code boxes. The shared
screen-text projection also protects failure history (`failure.seen`, including
"last observed on screen"). In `failure.screen` controls and private `target-miss`
candidates, structurally protected element labels and possible input labels are
masked whole. Structural masking remains unioned with value-based fragment masking.

Opaque tokens preserve complete-value identity for model comparisons. An
unobserved protected value or hidden input content cannot prove an assertion.
In strict mode, once sensitive input pixels, code rows or a protected
value's visible echo are observed, screenshots are withheld for the rest of the walk.
Non-strict screenshots follow the [effective media policy](#video-publication). On
Android, a visible echo can also be in a text toast of the app, but only in one
that an "is not on screen" check reads. In strict mode any typed value counts, also
one typed by a saved sign-in; in the default mode only a secret such as a password
or code does. See the
[structural privacy regression cases](../qaren-core/test/unit/qa/split-digit-privacy.test.ts)
and [Saved blocks](#saved-blocks).

iOS interactions check app existence immediately and wait only when the app is
missing; availability and foreground checks remain in place. When the privacy
gate permits a row screenshot, the walk requests a full-screen image from the
running iOS runner and copies it into the run evidence directory. Lost or unknown
app-process identity withholds screenshots. Runner refusal, an invalid screenshot
path or a failed copy leaves the row without a screenshot and logs a value-free
unavailable reason; iOS QA never falls back to unrestricted simulator capture.

```text
plan preflight -> device selection -> lease + durable run record
               -> driver check -> app preparation -> driver check (iOS)
               -> screen proof -> walk -> teardown
```

### Fresh install

`--fresh-install` works with `qaren check` and `qaren pr` on iOS and Android.
`qaren check --installed-app` refuses it.
Under the run's device lease, strict admission must succeed before removing the
selected app and its data. If the app is installed, QaReN uninstalls it and
reads the app inventory again to prove absence before installation and the walk.
An already absent app skips uninstall. On Android, an app that was removed or
archived while Android kept its data is not absent: QaReN uninstalls it too. An
unreadable inventory stops with `APP_PRESENCE_UNKNOWN`; a failed uninstall or an
app still present afterward stops with `APP_RESET_FAILED`. Android never
uninstalls a preinstalled system app, even one removed for a single user, so a
fresh install of one stops the same way.

On Android, strict admission runs `adb -s <serial> shell ps -A` through the
borrowed server. A matching UIAutomator, agent-device, Maestro or instrumentation
process refuses `DEVICE_BUSY`, excluding QaReN's own runner package. A scan
error or empty output refuses `FRESH_INSTALL_ADMISSION_UNKNOWN`. A scan that
timed out is scanned again while the admission deadline has room, as described
under [iOS admission and cleanup](#ios-admission-and-cleanup), and refuses with
the same code when no further scan fits.
Both refusals occur before uninstall. This flow never boots, wipes or restarts
the device. For refusal diagnostics and recovery on either platform, and iOS
admission rules, see [iOS admission and cleanup](#ios-admission-and-cleanup).

### Driver check before dependencies

Right after it takes the device lease, `qaren check` and `qaren pr` scan the
selected device for another UI automation driver, before dependencies, the
native build, Metro and the launch. A run with `--fresh-install`,
`--boot-device`, `--restart-device` or `--shutdown-device-on-exit` does not
make this check: it makes its own [strict admission](#ios-admission-and-cleanup)
before dependencies, with that admission's rules.

This check refuses only on proof. Text in a process table is never enough:

- **iOS.** The scan reads the host process table and asks the kernel for the
  identity of every automation candidate. A driver is proven when a UI-test
  runner's kernel executable lies inside the selected simulator's container, or
  when a host tool's kernel executable and exact arguments target that
  simulator: `xcodebuild` whose first argument is `test` or
  `test-without-building` (an `xcodebuild` the process table cannot name
  plainly, such as one under a path with a space, must also have nothing but
  `-destination id=<simulator>` pairs after its action), or a `maestro` command
  or its Java process with a `--device` argument. QaReN's own runner app is not
  a refusal of this check, and neither is the host `xcodebuild` that serves it
  (QaReN's runner scheme and test, both as exact arguments). A process the scan
  cannot judge does not end it: a later proven driver is still found, and only
  when none is proven does the check end `unproven`.
- **Android.** The scan reads `adb -s <serial> shell ps -A` through the
  borrowed server. The output must be a complete process table (a header from
  `USER` to `NAME`, at least one process and a final newline). A driver is proven when a process name is exactly
  `uiautomator`, `io.appium.uiautomator2.server`, `dev.mobile.maestro`, or one
  of the latter two with `.test` appended.

`outcomes.driver_preflight` says what the check decided, and
`outcomes.driver_preflight_detail` holds `scans`, `elapsed_ms` and
`last_answer` (the last scan's answer as a fixed word):

| Result | Meaning |
|---|---|
| `clear` | a complete scan found no driver; the run continues |
| `clear_after_recheck` | a driver was found, and a later complete scan found none; the run continues |
| `build_only` | a complete scan found no driver, only an `xcodebuild` build whose arguments name this simulator; the run continues, and that build may still install or start an app while the walk runs |
| `unproven` | the scan established nothing; the run continues |

`unproven` covers a slow, failed or incomplete scan, an unreadable process
identity, an `xcodebuild` test whose action is not its first argument, a driver
session that names no device, an Android process name that only resembles a
driver, and an answer from a runtime without this check. It never refuses, so
this check never refuses because the machine is busy. The walk's own check
before it opens its session is unchanged and still refuses `BUSY_FOREIGN_FLOW`
for a driver it recognises, including one that starts after this check. Neither
check sees automation that runs inside an app's own process.

When a scan finds a driver, the check scans again after 2 seconds, and reads at
most three answers from that scan on; when less than 3 seconds are left, it
refuses without another scan. No answer is read more than 12 seconds
after the check began; stopping a scan that does not answer can take a few
seconds more. A later complete scan without a driver lets the run continue. An
answer that establishes nothing does not: the driver that was found has not
been proven gone. On an iOS simulator QaReN then tries to
[reclaim the device](#reclaiming-the-simulator-from-a-foreign-runner-app)
first; on Android, and when the reclaim cannot act or does not clear the
device, the run refuses `DEVICE_BUSY` with `failure.phase`
`preflight` and `failure.subreason` `foreign-driver`. It has installed and
built nothing, and its normal teardown releases what it holds: the device
lease when the release succeeds, a USB phone's claim, and a `pr` run's
worktree. QaReN never stops a host process and does not restart the device.
The refusal uses the wait-for-owner recovery of a busy strict admission
(`action: wait-owner`, `next_rung: 0`).

`failure.detail` says which driver was found, in words and as
`driver=<class>`, with `driver_pid=<host process id>` on iOS, and what the
scans saw: `scans`, `driver_scans` (how many of them found a driver),
`last_answer` and `observed_ms`. It reports what was found at scan time; the
process may have ended since. It does not prove which session or program
started the driver; on an iOS simulator a runner app's refusal names a host
session that targets it ([below](#reclaiming-the-simulator-from-a-foreign-runner-app)).
An Android driver is a process of the device and has no
host process id.

A class is one of these fixed words. For a foreign driver, no process name,
path, argument, bundle identifier or package name is put into the receipt or
`run.json`.

| Class | Proven by |
|---|---|
| `maestro_ios_runner` | a kernel executable named `maestro-driver-iosUITests-Runner` inside the simulator's container |
| `webdriveragent` | one whose name starts with `WebDriverAgent` |
| `xctest_runner` | one named `XCTRunner` or ending in `UITests-Runner` |
| `xcodebuild_test` | `xcodebuild` with a test action first and this simulator as its destination |
| `maestro_cli` | a `maestro` command or its Java process with this simulator as its `--device` |
| `xcodebuild_build` | `xcodebuild` without a test action whose arguments name this simulator; reported as `build_only`, never refused |
| `uiautomator` | an Android process named `uiautomator` or `io.appium.uiautomator2.server` (also with `.test`) |
| `maestro_android` | an Android process named `dev.mobile.maestro` (also with `.test`) |

### Reclaiming the simulator from a foreign runner app

On an iOS simulator this run leases, `qaren check` and `qaren pr` take the
device back from another session's UI-test runner app instead of refusing at
once. The same driver check runs twice: right after the lease (unless the run
makes its own strict admission, as above) and again after the launch, just
before the walk begins, because a driver can arrive while dependencies, the
build and the launch take their minutes. The second check runs on every iOS
`check` and `pr`, also with `--fresh-install` or a lifecycle flag; its notes
are `outcomes.driver_attach` and `outcomes.driver_attach_detail`, with the
same words as the first.

In this check a scan reads on after the first driver it finds, so that a
runner app it finds is named before a host session: once it has found a
runner app it reads the rest of the process table for at most 1.5 seconds more
(less when it also finds a host session), and never past 6 seconds after the
scan began; with only a host session found it reads on until 6 seconds after
the scan began. A driver first found after those 6 seconds is answered at once.

When a check finds a UI driver that stays and it is a runner app inside the
simulator (`maestro_ios_runner`, `webdriveragent` or `xctest_runner`), QaReN
acts, at most twice in the whole run:

1. It asks the simulator to stop that app (`xcrun simctl terminate`).
2. If a later check finds the same app again, it asks the simulator to stop it
   and to remove it (`xcrun simctl terminate`, then
   `xcrun simctl uninstall`). The tool that uses a test runner app usually
   installs it again for its next session; the app's own data container goes
   with it. A runner app that QaReN has not stopped before is stopped, not
   removed.

After each action the check waits 5 seconds, so that an owner that starts its
runner app again in that time is seen, and then runs again, with its usual
re-scans; its notes say what happened. A signal during that wait ends the run
when the wait is over, as during the driver check's own 2-second pause.
`outcomes.driver_preflight` (or `driver_attach`) is
`clear_after_recheck` when a complete scan then found no UI driver, and
`outcomes.driver_preflight_reclaim` (or `driver_attach_reclaim`) is
`reclaimed`: the run goes on. When the scan after the action established
nothing, both are `unproven` and the run goes on, as for any check that
establishes nothing. The `_reclaim_detail` note gives `reclaim` (the actions
of the run so far, for example `terminate,uninstall`), `reclaim_results` (`ok`
or `failed` for each, from its exit status), `reclaim_targets` (the runner
app of each action, as `<class>:<host process id>`) and `host_session`. A
refusal or a cancellation after an action keeps the same note, with
`_reclaim` `refused` or `cancelled`. The other session's test on that
simulator ends.

Before each action QaReN proves what it acts on, and acts only when every
proof holds:

- the app is the one job the simulator's launchd lists with the runner's
  process id (`xcrun simctl spawn <simulator> launchctl list`), and its bundle
  identifier ends in `.xctrunner` (a UI-test runner app) and is neither the app
  under test nor QaReN's own runner;
- the process is still the one the scan judged: the same process id and kernel
  start time, with its executable inside this simulator;
- this run still holds the device lease.

A driver that stays and is not a runner app (a host `xcodebuild` test or a
`maestro` command), a runner app found after two actions, or a proof that
does not hold, refuses `DEVICE_BUSY` with subreason `foreign-driver`, as
above, in phase `preflight` or, for the check before the walk, `attach`.
`failure.detail` then ends with the reclaim fields: `host_session` (for a
runner app), `reclaim` (`none` or the actions taken), `reclaim_results` and
`reclaim_targets` once QaReN acted, and `reclaim_reason`:

| `reclaim_reason` | Meaning |
|---|---|
| `host_session` | the driver that stayed is a host process; QaReN never stops one |
| `came_back` | a runner app was found again after two actions |
| `bundle_unproven` | launchd did not list exactly one app with that process id, or the app is not a UI-test runner app, or it is the app under test or QaReN's runner |
| `identity_unproven` | the process's kernel identity could not be read again or had changed |
| `lease_unproven` | the device lease no longer names this run |
| `device_ineligible` | the selected device id is not a simulator id |

The recovery block is the same for every `reclaim_reason` (rung 0,
`wait-owner`); for `lease_unproven` the next action is the step to take.

`host_session=<class>; host_session_pid=<host process id>` names the first
host session (`xcodebuild_test` or `maestro_cli`) whose kernel arguments target
the same simulator; `host_session=none` means the scan found none among the
processes it read. Like the
driver, it is reported as seen at scan time; QaReN cannot prove that the
session started the runner app. When such a session is still running, stopping
its runner app usually ends that session's test, and the check then finds the
session, or the runner app started again, and refuses: the other session
loses its test and this run still waits for it. Once QaReN acted, the next
action says what QaReN asked the simulator to do, and that a UI driver was
found again. For `lease_unproven` the next action is to run the same command
again: the run lost its own lease, so QaReN took no further action (the next
action also says what QaReN had asked the simulator to do earlier in the run,
if anything).

A UI-test runner app that QaReN itself left on the simulator from an earlier
run, other than its own runner, is treated like any other: it is stopped, and
removed if it comes back; its next session installs it again.

QaReN never acts on a device it does not lease, on Android devices or USB
phones, on a host process, or on the app under test; it never restarts or
erases the simulator, and the output of the launchd read, the identity read
and the stop and removal commands is never put into the receipt, `run.json`
or logs: like every foreign-driver fact, the reclaim fields are fixed words
and numbers. After a stop before the walk, the walk's own start proves the app
under test is ready as it always does.

### iOS simulator lifecycle

On iOS, `check` and `pr` borrow the only booted simulator, or the booted target
selected by `--device`. `--boot-device --device <simulator-UUID>` opts into
booting that exact iOS simulator under the lease, with strict admission before mutation.
`--restart-device --device <simulator-UUID>` shuts down a booted target (with exact
`Shutdown` readback) before booting it and reading back `Booted` with unchanged runtime
and device type; an already `Shutdown` target is booted directly. Restart preserves app
data and does not imply `--fresh-install`. A failed or timed-out restart shutdown, or
invalid shutdown readback, stops before boot, install or walk and retains the device
lease for recovery; restart alone never authorizes exit shutdown.

All three lifecycle flags are iOS-only and require an exact `--device` UUID, not a name
or alias; invalid combinations or arguments exit 2. Combining `--boot-device` and
`--restart-device` is refused as redundant. Lifecycle selection requires one available
simulator with complete runtime and device-type metadata in `Booted` or `Shutdown`;
unknown, transitional, absent or ambiguous inventory is refused without an alternate
device. `--shutdown-device-on-exit` alone requires a `Booted` target; combine it with
`--boot-device` or `--restart-device` to accept a `Shutdown` target.

Simulator inventory reads for `check` selection, borrowed-target observation,
restart admission, post-boot proof, shutdown readback and pre-install or pre-launch
proof share one transport and validity rule. An unusable read is retried up to
three times, with ten-second read limits and two-second pauses, bounded by the
caller's remaining deadline and checked for cancellation before and after reads.
Post-boot and post-shutdown proofs have their own bounded read budget so a slow
mutation does not consume their proof time. Command failures, timeouts, nonempty
stderr, stdout at or above one MiB, invalid JSON, a non-object `devices` field or
non-array runtime lists are unusable. A usable response still has to satisfy the
caller's exact selected-device identity and power-state checks.

Before mutation, exhausted inventory reads refuse with
`SIMULATOR_INVENTORY_UNAVAILABLE` (exit 4), with safe attempt count, elapsed latency,
last-result facts and recovery advice: wait for host load to drop, retry and use
`qaren doctor` to inspect the service. If a preparation deadline expires during
pre-install or pre-launch proof, the caller retains its preparation timeout.
Post-boot proof keeps `SIMULATOR_BOOT_FAILED`, with unavailable-read facts or the
observed state and read latency; bootstatus failures are unchanged. Unresolved
post-shutdown readback retains the lease for cleanup recovery.

Every iOS install attempt of `check`, `pr` and `prepare` first proves the
simulator is still in the run's custody and `Booted`: a leased target must still
hold this run's lease, rechecked after the inventory read, before and after any
re-boot and immediately before `simctl install`; a temporary simulator the run
created needs no lease. Under one second of install budget left, the attempt ends
with the install timeout without reading or touching the device. A `Shutdown`
target is re-booted under the run's custody when this run may boot it
(`--boot-device`, `--restart-device`, a pool member or a created simulator) and the
remaining budget covers `deadlines.device_boot_seconds` plus one inventory read;
the run history and the `device_reboot` note name when it was last observed
`Booted` and when `Shutdown`. Otherwise it refuses with `DEVICE_NOT_BOOTED`
(exit 4, phase `install`) naming both times, or the missing budget, and the
remedy; `prepare` on a `--device` target without `--boot-device` keeps its
`DEVICE_UNAVAILABLE` refusal. Launch and `ready` re-proofs never re-boot. An
install failure on a `Booted` target stays `ARTIFACT_INSTALL_FAILED`.

Default cleanup leaves the borrowed simulator running and keeps the installed app.
`--shutdown-device-on-exit --device <simulator-UUID>` opts into shutdown
during teardown, including post-arm cancellation and dead-owner recovery, subject to the
[inspection hold precedence](#ios-admission-and-cleanup). After strict
admission, the pending stop must be durably saved before lifecycle mutation; a failed
save or cancellation before arming leaves simulator power unchanged. Shutdown preserves
the simulator and its installed app and data, and then removes the simulator's system
log store, which holds the log entries of every app on that simulator, not only this
run's. See [iOS admission and cleanup](#ios-admission-and-cleanup)
for stop guards, unresolved ownership and recovery.

iOS preparation follows the
[CLI-owned iOS build routes](#cli-owned-ios-build-routes) and their startup
ordering. If finite-build cleanup is unknown, the build lock and
device lease remain claimed for `qaren cleanup`. The developer
[check gate](../../scripts/gate-qaren-check.sh) forwards the boot opt-in with
`QAREN_BOOT_DEVICE=1` alongside `QAREN_DEVICE_UDID`.

iOS preparation requests the dev-client manifest from Metro with the
`expo-platform` header before launch until two consecutive answers arrive in
under 5 seconds, half the dev client's own 10-second request timeout, because
Metro rebuilds the manifest
per request and one answer does not predict the client's own. Each request is
recorded; slower answers and request timeouts restart the count. This stage has
its own `deadlines.manifest_warmup_seconds` clock (see
[deadline defaults and validation](src/scenario.rs))
and a 64-attempt cap, also bounded by the remaining
`build_seconds` budget. Exhaustion refuses with `MANIFEST_NOT_WARM` (exit 4),
without launching the client. Each request is capped to the remaining stage
budget. The receipt's `manifest_warmup` outcome records attempt and timeout
counts, successful-answer minimum, median and maximum, the client's 10-second
limit, and whether the 15-second request-handler probe timed out; elapsed time
is at `timings_ms.manifest_warmup_elapsed`. These statistics contain no raw probe
output.

Expo's dev-client manifest handler resolves the runtime version on every
request; under the expo-updates `fingerprint` policy that recomputes the
project fingerprint each time, which can take longer than the client's
10-second limit. Before install, iOS preparation reads the runtime version the
selected `.app` embeds: `Expo.plist` `EXUpdatesRuntimeVersion` for a literal,
or the `EXUpdates.bundle/fingerprint` resource for `file:fingerprint`. The
resource may be at the app root or inside `Frameworks/EXUpdates.framework`;
if both exist, QaReN cannot identify the app's resource and does not pin it.
A non-empty value of at most 256 characters without control characters is
written to `runtime-version-pin.json` in the run directory. An absent runtime
version key is `unconfigured` and leaves nothing to pin.

QaReN's own dev server loads a run-local preload that reads the pin at resolver
call time. An absent or malformed pin, another platform or an incompatible
Expo resolver leaves the original resolution behavior in place. When the
resolver returns the pinned value, it attempts to append
`runtime-version-pin.resolved`; failure to write this marker does not break
resolution. Nothing in the candidate is edited, and QaReN does not run a
runtime-version resolver to obtain the pin.

The run record and receipt's `runtime_version` record `embedded_policy`
(`literal`, `fingerprint`, `unconfigured` or `unsupported`), `source: artifact`,
an 8-character `value_sha256_prefix` when a valid value was read (never the
value), and `pin`: `resolved` when the marker exists after warm-up, `written`
when the pin file was written but no marker was observed, `none` when
unconfigured, or `unsupported` when the artifact cannot supply a valid value
or the pin cannot be written. The marker proves the resolver returned the
pin, not that a manifest was served. Android records `unsupported`.

When warm-up has probed the manifest and refuses with `MANIFEST_NOT_WARM`,
the embedded policy is `fingerprint` and no pin marker exists, the refusal
names possible per-request fingerprint recomputation first and suggests a
fixed development `runtimeVersion`, or your own dev server from a scratch
copy with the resolved string. Early watcher refusals keep their own cause.

QaReN starts iOS Metro with `--localhost` and Android Metro with `expo start --port`.
The Android cold-build route, `expo run:android`, is unchanged: it still listens on all
interfaces and records no `metro_bind`. Before either `expo start`, QaReN writes
`metro-listen-pin.cjs` in the run directory and asks pnpm for its effective `node-options`,
including workspace, user and global configuration and pnpm's interpolation and escaping
(an npm app asks `npm config get node-options`).
It composes that value (or inherited `NODE_OPTIONS` when unset) with IPv4-first DNS and a
quoted `--require` of the listen pin (and, on iOS, the runtime-version preload first), then
passes the result through both `NODE_OPTIONS` and `npm_config_node_options` and pnpm's
`--config.node-options` override so workspace settings cannot remove it. The listen pin
rewrites the host of every listen on that run's Metro port to `127.0.0.1`; its first rewrite
leaves `metro-listen-pin.applied` beside it, which tells the exposure notice below whether the
bind took effect. If the pin cannot be written, the start continues without it and the receipt notes that. Every start also sets
`EXPO_UNSTABLE_BONJOUR=0`, so the dev server is not announced on the local network.
The query uses `--json`: pnpm 9 and later print a JSON string after any warning,
while pnpm 8 prints the raw value, so pnpm's warning and notice lines are dropped
(colour codes included) and one remaining raw line of Node flags is the value.
If the query fails, times out or is cancelled, or anything other than one value
is left, it uses inherited
`NODE_OPTIONS` and records a value-free fallback note (`pnpm_node_options`, or
`npm_node_options` for an npm app); cancellation still
prevents startup.
A native-side configuration override is not visible in the artifact.

The iOS Metro wait does not trust how `localhost` resolves. Once the port's
listener is proven to be in QaReN's Metro group (when another process also listens on the
port at a specific network address, every listener that can take a loopback connection must
be in that group, and each read of that check ends by the wait's deadline), each turn reads the port's
listeners (`lsof -nP -iTCP:<port> -sTCP:LISTEN`) and probes `/status` on
`127.0.0.1` and `[::1]` without a proxy. A successful probe requires a 2xx
response with body `packager-status:running`; Metro is ready when `127.0.0.1`
passes that probe. When only `[::1]` answers, the listener is QaReN's on `[::1]` with no
`127.0.0.1` or wildcard listener, `127.0.0.1` stays refused or silent on two
more looks one second apart, and the listener is unchanged, the Metro is
`[::1]`-only. The first time an iOS run sees that, QaReN stops its Metro
through the same process-group stop that cleanup uses, then starts it once more
without `--localhost`, with IPv4-first Node options and the runtime-version preload only
(not the listen pin) and with `REACT_NATIVE_PACKAGER_HOSTNAME=127.0.0.1`. With the listen
pin in place a first Metro should not be `[::1]`-only; QaReN does not prove why one is, and
one possible cause is a script that drops `NODE_OPTIONS`, so the pin never loads. The restarted Metro listens on all network interfaces for that run. It logs to
`logs/metro-restart.log`; the first log is kept. Once the replacement process
spawns, the receipt's `outcomes.metro_bind_recovery` and the report say
"Metro was restarted once on all network interfaces during this run", even if
the run fails before readiness or process identity capture. The notice also
says whether Metro has been stopped or could not be confirmed stopped; a
successful prepare that keeps Metro running has no stop qualifier. The wait
goes on under the same build deadline. A restart that ends past the deadline fails
`READY_DEADLINE_EXCEEDED` in that turn. A second `[::1]`-only finding, or a
first Metro whose stop is not proven, refuses `METRO_BIND_IPV6_ONLY` in that
turn: in the second case nothing else starts, and the record keeps that Metro
for cleanup. The detail names the listener forms seen (only `127.0.0.1`,
`[::1]`, `*` and `other`, never another address) and what was tried: "QaReN
restarted its Metro once on all interfaces" or "the first Metro could not be
stopped". The next step is the cleanup command, then a check of the project's
Node DNS result order. Anything less consistent keeps waiting. The run record
and receipt carry `metro_bind`: `127.0.0.1` when every listener is loopback and one is
IPv4 loopback; `127.0.0.1 on all interfaces` when a listener is wider, with
`outcomes.metro_bind_exposure` and the report saying either that the bind did not take
effect in the dev server or that the dev server opened a listener the bind did not cover
when the wider listener is in Metro's process group, and otherwise that the Metro port was
open beyond loopback through another process's listener or through one QaReN could not
attribute, also when the allowance ran out first;
`127.0.0.1, listeners unread` when the read after the answer could not be taken;
`127.0.0.1 after restart on all interfaces` after the one restart; `[::1]-only`; or
`inconclusive` when the deadline passed. After Metro answers on `127.0.0.1`, QaReN reads
the port's listeners once more, and once again one second later if that read is empty,
fails, or exits with a warning that its listing may be incomplete; a wider listener printed
beside such a warning still counts. Those reads, and the process-group reads that attribute a
wider listener, share a 31 second allowance and do not count against the launch budget that follows. The value survives Metro's cleanup and `status` prints it. An older `qaren` beside
this one cannot read a run record that uses `127.0.0.1 on all interfaces` or
`127.0.0.1, listeners unread`. Android `expo start` uses the same listener read and never
restarts.

A request-handler timeout after `/status` responds names startup or a
stalled watcher as possible causes; steady answers near 30 seconds also name a
possible external-service wait when the online override described below is
active. Check the volume and doctor before coordinating
a Watchman reset and retrying once. When the request-handler probe times out,
a five-second `watch-project` probe checks the candidate volume if at least
five seconds remain after the file sample described below. This probe may
establish a watch on the candidate directory. After admission, if at least five
seconds still remain on the same warm-up clock, QaReN requests a `clock` with
`sync_timeout=4000` on the resolved watch root through private JSON stdin. Its
child has a five-second cap, clamped to the remaining whole seconds; near the
budget boundary it may time out before Watchman returns its cookie error, which
leaves the sync unavailable and continues manifest warm-up. A recognized cookie timeout refuses immediately
with `WATCHMAN_VOLUME_STALLED` (exit 4): "the file watcher is stalled or still
crawling the root". The next steps cover removable-volume permissions, FSEvents
state and reconnecting the volume; if fseventsd is busy, wait for other watchers
or large copies to finish, or coordinate a watchman reset with other sessions,
then re-run once. Doctor runs the same admission and sync probes.

Four seconds is an uncalibrated early-refusal threshold: a crawl that finishes
shortly afterward might have warmed within the remaining budget, so this can
cost a re-run. A timed-out sync may leave a cookie in the watch root; QaReN
excludes these cookie files from candidate drift checks. Preparation writes no
sync cookie when the request-handler probe does not time out. This check saves the
manifest retry loop; it runs after build and install. A watch-project timeout
or rejection, or a rejected sync, also refuses before the loop with its specific
cause under `MANIFEST_NOT_WARM`; an unavailable or malformed sync falls through
to normal manifest warm-up. The value-free result (`ready`, `stalled`,
`timed_out`, `rejected` or `unavailable`) is recorded at
`outcomes.watchman_volume_probe`. If the sync is skipped for lack of budget,
`ready` proves watch-project admission only; a `watchman-clock-sync_attempt_1`
outcome identifies a sync that ran. Raw sync output is withheld, and no watcher
fallback or automatic reset is attempted.

After a request-handler timeout or the first manifest answer taking at least
10 seconds, QaReN also samples up to 32 small files on the candidate volume
within the remaining stage budget, with a five-second cap. A sample of at
least 16 files averaging 50 ms per file, or a partial sample reaching its
four-second work limit, adds the next step to move the project to a faster
or internal disk. The receipt's `candidate_volume_speed` outcome contains
only counts, timings and classifications. Sparse samples below that time
limit and failed probes remain unknown; a short sample cannot establish
sustained disk speed. macOS reads request uncached I/O, but previously cached
files can still make the sample partly warm. No files are written, no global
caches are flushed and no service is reset.

QaReN starts `expo start` with `EXPO_OFFLINE=1` to avoid account lookups for local
manifests. Set `EXPO_OFFLINE=0` when the dev server needs account
features. Unset `EXPO_OFFLINE` to restore the offline default.
This default applies to Metro-only starts; fresh Android preparation through
`expo run:android` retains its inherited Expo environment.

The readiness margin only gates launch. Borrowed-device Android builds and cached Android preparation retain
one manifest answer under the dev client's 10-second timeout. Fresh Android
scenario-based `prepare` keeps launch and Metro under `expo run:android` and does not perform
this warmup.
Dev-client launch and iOS
dev-menu defaults timeouts retry regardless of host load until the remaining
`build_seconds` preparation budget is spent, then refuse with `CORE_REFUSED`,
unless the timed-out iOS launch is proven by the app-job receipt below.
That budget is shared with launch readiness; retries do not reset it. Each call
keeps its existing timeout, capped by the remaining budget, and cancellation
preempts retries. The receipt records every attempt's outcome and duration;
readiness still requires the existing Metro and app-process probes.
After a timed-out iOS launch the app-process probe is taken before any retry; a
live app job is accepted as the launch (`launch_proof: launchctl-job`) and
readiness follows without another launch. Liveness requires a numeric PID in a
`simctl spawn <udid> launchctl list` row on the exact simulator whose label
starts with `UIKitApplication:<bundle>[`; PID-less jobs and sibling bundle IDs
do not qualify. An absent job or failed probe leaves the existing retry policy
in effect.
The cached iOS dev-client install shares that budget, which starts before the
install. The owned `simctl install` gets the remaining preparation time instead
of a fixed 120-second limit. After a timeout, the installed app container is
accepted when its content hash equals the cached artifact's (`install_proof`);
otherwise the install is re-issued only if preparation time remains. An install
refusal whose stderr contains the complete `IXErrorDomain` token and `promise`
or `metadata` (case-insensitive, with no required error code) skips container
verification and retries after the existing five-second readiness tick within
the same budget; all other definite install errors fail immediately.
An unproven install with a spent budget fails with
`ARTIFACT_INSTALL_FAILED`. Host load is diagnostic only. After its own launch,
readiness polling fails `APP_EXITED_AT_LAUNCH` once the app process is twice
seen gone with no live sighting between, even while Metro is not ready yet,
instead of waiting out the deadline (on Android, only after 60 seconds without
a first PID). On iOS the first live sighting must keep the same PID
about a second later, so an exit during dyld load is caught too; a vanished
process is confirmed on the next tick, once the crash report has landed, and an
unreadable confirmation is retried at the next live sighting. On iOS
the detail names the exception, dyld termination and missing library from the
matching simulator crash report, never its paths; only a missing framework the
app embeds gets the CocoaPods remedy.
Other manifest and launch errors remain `BUILD_FAILED`; clean up retained
resources before retrying those errors.

Android APK installs issued directly by QaReN use `adb install -r -d` with a
300-second first-attempt limit. This covers fresh builds for borrowed Android
devices or tunnelled emulators and cached installs on emulators or USB devices.

On an Android cache hit, `qaren check` and `qaren pr` can skip the install on a
borrowed device. QaReN verifies that the installed app is a single user
`base.apk` with the same SHA-256 as the cached APK, confirms the foreground user
is user 0, and force-stops the app and verifies its process is absent before
launching it again. The entire check gets at most 20 seconds. A mismatch,
unreadable result or timeout falls back to the normal install. With
`--fresh-install`, after a fresh build, or in `qaren prepare`, QaReN does not
check for an identical install.

For borrowed-device runs, the receipt's `outcomes.install_reuse` is
`sha256-match` or `no (<reason>)`, for example `no (sha256-differs)` or
`no (fresh-install)`. It contains no device output, APK path or hash.
`outcomes.install_reuse_check_ms` records elapsed milliseconds when the first
probe ran. A skipped install records `resources.app_install.via` as
`installed-identical` instead of `adb-install`. `prepare` does not report the
reuse outcomes.

Fresh scenario-based `prepare` builds through `android_usb:` remain built and
installed by `expo run:android` and do not use this recovery. If the
first attempt fails or lacks `Success`, an `INSTALL_FAILED_` or
`INSTALL_PARSE_FAILED_` verdict in either stdout or stderr is final. Otherwise,
unless cancelled, QaReN waits for the package manager before retrying once.

The recovery wait starts when the first install returns and lasts at most 180
seconds. It requires three consecutive successful `pm path android` probes with
a `package:` line. Each probe gets at most 30 seconds, capped to the wait's
remaining whole seconds; five-second pauses are also capped to the remaining
wait. Cancellation is checked before each probe and pause and after each probe.
On a borrowed device, each unanswered probe is followed by one `adb devices`
read. A serial that list omits for 30 seconds in a row ends the wait; a listed
serial in any state, such as `offline`, or an unreadable list starts those
30 seconds again.
The second install gets at most 300 seconds, capped to the whole seconds left in
the install/launch/readiness `build_seconds` window opened at reuse-path entry.
For a fresh borrowed-device build, that is a new window after Gradle, independent of
the build's remaining time. With less than one second left, no second install
starts. The recovery wait itself has its own 180-second limit. On a borrowed
device, the lock check runs again after the wait and before that budget check,
because a device that stopped answering may have restarted locked; it can refuse
`device-locked` or `lock-service-not-ready` before the second install.

Missing verdicts can mean a dropped transport or a committed install whose
acknowledgement was lost; three good probes do not prove the first install never
committed. Replacing the same APK with `-r -d` permits this single retry. Recovery
never restarts, reboots or wipes the device. Success after retry records
`install_attempts=2` and `install_recovery_wait_ms`; the runner records both
`adb-install` command events.

A borrowed device that stayed out of `adb devices` for those 30 seconds, or that
the list omits right after a failed second install without a verdict, refuses
`DEVICE_UNAVAILABLE` (exit 4) with `subreason: device-gone`. The detail names the
serial; `next_action` says to start the emulator or reconnect the phone and
re-run, and whether the next run reuses the build.

Other Android recovery failures use `ARTIFACT_INSTALL_FAILED` with fixed detail
text and no device output. A first-attempt verdict is `install-failed`. An exhausted
recovery wait is also `install-failed`, stating that the first install failed,
the package manager did not answer for 180 seconds, and no second install was
tried. If the package manager answers but the preparation window is spent,
`install-timeout` says no second install was tried. A failed second attempt is
`install-failed` or `install-timeout`, stating that the install failed twice and
the package manager answered between attempts. Cancellation remains `RUN_CANCELLED`;
after an acknowledged retry install, QaReN saves its installation record for
cleanup ownership proof before honoring cancellation.

Cached dev-client verification and installation failures on either platform
use `ARTIFACT_INSTALL_FAILED`. `failure.detail` carries `artifact-invalid`,
`install-timeout`, or `install-failed`. `artifact-invalid` advises deleting the
cached build to force a rebuild. `install-timeout` and `install-failed` keep the
cached artifact, name the run's cleanup, and direct inspection of the target
device, package service, and transport state. The next two paragraphs say when an
Android install failure differs. Follow `next_action` for the scoped recovery
steps; no failed install starts an automatic rerun.

On a borrowed Android device, `next_action` says that the build is stored and the
next run reuses it only when that holds: a `check`, a stored APK and a complete
fingerprint. Otherwise it says that the next run builds the app again. `qaren pr`
always says so, because its cache goes with the run's worktree.

An APK the package manager rejects as a file (`INSTALL_PARSE_FAILED_*`,
`INSTALL_FAILED_INVALID_APK` or `INSTALL_FAILED_NO_MATCHING_ABIS`) is removed
from `.qaren/native-cache` with its cache state and every other copy for the same
fingerprint, whether this run stored it or reused it. The detail names the code,
`next_action` starts with the run's cleanup, and the next run builds. If another
run has stored a different APK for that fingerprint since, that one stays. Every
other verdict, such as another signer, no space or a newer version, is about the
device and keeps the stored APK.

iOS artifact verification requires an Expo Dev Launcher image supporting
`--initialUrl` and refuses bundles containing `main.jsbundle`. QaReN reads the
launcher from the app's executable or debug dylib, or, when one of them links
`EXDevLauncher.framework` as Expo SDK 59 builds do, from that framework inside the
bundle. The framework must hold the launcher's code: the empty one that Expo ships
for Release builds is refused. Symbol and string
probes filter output before capture, allowing large debug images without raising
the 16 MiB capture limit; failed probes or missing required evidence still refuse,
and `failure.detail` names the file QaReN read and what was missing or failed.
The verification contract is owned by [`src/adapters/ios.rs`](src/adapters/ios.rs).

Once the run record is saved, `check` and `pr` attempt ownership-gated resource
teardown before returning a receipt, including after preparation failures, core
refusals and failed or timed-out walks, subject to the
[failed iOS check inspection policy](#ios-admission-and-cleanup). The receipt's `cleanup` map reports
resource outcomes; unresolved ownership can retain resources and the device
lease for `qaren cleanup <run-id>`. This is infrastructure teardown: it does not
execute remaining plan steps to delete app or staging-account data created by
the walk. Bounded plan cleanup and its receipt outcome remain deferred to Part B
for 2.0.5.

Once `check` or `pr` has installed its cancellation handler, a signal or a vanished caller stops the run with `RUN_CANCELLED`, or with the run's ordinary receipt if it arrives after the last cancellation check. The CLI checks
cancellation before forward operations, including Git probes, recorder start,
installation, fresh-install data removal, simulator boot, Metro/core launch,
video finalization and publication. The core's cancellation helpers inherit the
walk-scoped AbortSignal when callers omit an explicit signal and combine it
with supplied signals for interruptible I/O and waits; aborts stop setup,
walking, readiness persistence and saved-action writes. Ownership-gated teardown
still runs.
See the [CLI cancellation boundary](src/cancel.rs) and
[core cancellation mechanism](../qaren-core/src/domain/cancellation.ts).
A second signal exits immediately after one line on stderr; the next run must recover retained resources through their recorded ownership proofs. `update` keeps the first signal and ignores later ones until its own teardown ends (see `qaren update`). Every other command, `watch` included, and `check`, `pr` or `update` before their handler, still stops on SIGTERM, SIGINT or SIGHUP, ended by that signal, after one line on stderr naming it. A signal the caller started qaren with ignored stays ignored, except that `check`, `pr` and `update` take over all three for cancellation. Nothing can be printed on SIGKILL, before qaren has installed these handlers at the start of the program, or when stderr is unusable, and a blocked stderr delays the exit. If qaren cannot install these handlers, it stops before doing anything, after one line. Plain output, `--version` and a receipt that cannot be written are reported on stderr with a next step.

A qaren that is ended with `SIGKILL` can clean up nothing itself. Native builds, Metro, the
ssh tunnel, the run's own adb server and the screen recorder run only after their process
group is saved in `run.json`, also when `expo run:android` builds and serves in one process:
a qaren killed earlier leaves none of them, and one killed later leaves what
`qaren cleanup <run-id>` ends. Every other `pnpm` command, such as
`pnpm install`, ends together with qaren, except for a process that has moved to a group
of its own.

Before each iOS launch, `prepare` writes the app's Expo dev-menu preferences with
`simctl spawn <udid> defaults write <app-id>`: no floating action button, no menu
at launch, onboarding finished. A failed write is recorded as
`dev_menu_defaults: unconfirmed` and the launch continues. Before the launch that `prepare` issues for an Android dev client, QaReN tries to turn the floating button off in the app's saved dev-menu preferences (`shared_prefs/expo.modules.devmenu.sharedpreferences.xml`, key `showFab`) through `adb shell run-as <app-id>`. It does so only for the device's main user, only while the app is not running, and only when the file holds nothing but number and boolean entries and Android has left no recovery copy beside it; it keeps every other entry, writes through a temporary file that replaces the old one when complete, and reads the result back. The file is read privately: its contents are not written to logs or the receipt. A step that is skipped or not confirmed is recorded as `dev_menu_defaults: unconfirmed (<step>)` and the launch continues. A confirmed write holds for every later start of the app in the run. The launch URL also carries `disableFab=1`, `__expo_disable_fab=1` and `__expo_disable_auto_launch=1`; expo-dev-launcher 57.0.20 and later acts on the first, expo-dev-launcher and expo-dev-menu 58.0.7 and later on the other two. As on iOS, a confirmed write leaves the button off on that install after the run; switch the tools button back on in the app's dev menu. A `prepare` that lets Expo CLI start the app gets neither the write nor the parameters. At walk start the core closes an open menu first. It hides the floating button through Expo's `DevMenuPreferences` module and reads the setting back where the app has that module (iOS); where it has `ExpoDevMenu.setToolsButtonVisible` instead (Android, Expo SDK 58), it calls that. The Android dev clients examined before SDK 58 (54 to 57) have neither. The core then disables the shake gesture and attempts to disable Fast Refresh through `DevSettings.setHotLoadingEnabled(false)`. Disabling Fast Refresh prevents saved-block YAML writes in the app folder
from triggering the dev client's `Refreshing...` banner during recording. This
attempt is best-effort: an unavailable or throwing API does not itself refuse
the walk, and native overlay clearance does not prove Fast Refresh is disabled.
On Android that setting reloads the JS bundle, so the walk must mark the running
runtime before attempting it; failure to mark refuses before step 1. A check
continuing on a kept Android app skips the setting, which the first check
already set, so its JavaScript state is not reloaded; see
[Continue a check on the kept app](#continue-a-check-on-the-kept-app). When the
setting reports that it executed, or gives no answer because the reload it starts
can end the runtime before the reply is sent, step 1 waits until the marked runtime is gone,
React is ready again within the shared overlay-clearance deadline below, the walk
helpers are injected into the new runtime and the reloaded bundle passes the origin proof;
otherwise the walk refuses before step 1, and a reload still unproven at that
deadline refuses `CDP_NOT_CONNECTED` naming the Fast Refresh reload. When the
setting gives no answer and the marked runtime then keeps answering for 5 seconds, the
setting was lost and nothing reloaded: QaReN sends it once more, and if that request is lost
the same way it refuses `CDP_NOT_CONNECTED` at once, saying the app never took the setting.
Transient helper-injection and origin-read timeouts retry within that same
deadline; cancellation preempts the wait, and an invalid helper or origin proof
still refuses immediately. An unavailable setting, or one that answers with an error, skips
the reload wait and continues best-effort overlay clearance. The same clearance
sequence runs again after a successful dev-menu recovery, except that Android does not set Fast
Refresh again, because that would reload the app mid-walk.
Apps with neither call skip the floating-button setting change but still require native clearance evidence. On Android the native read recognises the button inside the app's window (measured on one emulator image and Expo SDK 56; a native, non-React app screen that builds the same decor chain with a Compose host could still match). When three or more complete native reads in a row, over at least 10 seconds, show the floating button on an app with neither call, the walk refuses with `DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD` instead of waiting out the budget. This check runs only at walk start, before step 1. Admission accepts a dialog in front, so a button hidden behind one can pass it (for example a system dialog on a `--fresh-install` run of an Expo SDK 54 to 56 dev client, before saved preferences exist). On Android, steps, recovery and the video upload still read a button that becomes visible after admission as the app; refusing it during the walk is not implemented yet. The shared clearance mechanism accepts only a complete
native snapshot with a non-dev surface in front, including system or app dialogs;
step 1 handles any such dialog. Failed or incomplete reads remain unknown and retry within the attach budget
measured from the overlay check, capped by the remaining walk budget with its
one-second delivery reserve. Reads are separated by 250 ms waits, shortened only
at the deadline. A failed or unconfirmed floating-button hide is attempted up to
three times, with each preference evaluation capped at the smaller of the
remaining budget and the platform's normal timeout.

Overlay-proof refusals before step 1 use outer code `CORE_REFUSED`;
`failure.detail` names the inner code and includes value-free read and evaluation
counts, elapsed time and the last error class. Classification uses the final
read attempt, so a failed or pending read after visible dev chrome is unknown,
not proof that the chrome remains shown:

| Inner code | What happened | What to do after required cleanup |
| --- | --- | --- |
| `DEV_MENU_HIDE_UNVERIFIED_READ_FAILED` | Clearance evidence remained unavailable, incomplete or pending at the deadline | Re-run once without `--fresh-install` or `--restart-device`; if build work is active, wait for it to finish first |
| `DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN` | The final complete native read still showed development-menu chrome | Re-run once without `--fresh-install`; if it persists, report the value-free refusal |
| `DEV_MENU_HIDE_UNVERIFIED_EVALUATE_TIMEOUT` | The floating-button preference evaluation timed out or had insufficient remaining time | Re-run once without `--fresh-install` or `--restart-device`; if build work is active, wait for it to finish first |
| `DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED` | The floating-button preference call or its hidden-state readback failed | Re-run once without `--fresh-install`; if it persists, report the value-free refusal |
| `DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD` | Before step 1, complete native reads kept showing the floating button and the app has no call to hide it (Android dev clients before Expo SDK 58) | Re-run once without `--fresh-install` or `--restart-device`; if it refuses again, switch the tools button off in the app's dev menu on that install (it stays off), then re-run |

Follow `failure.next_action`. Unknown reads alone do not justify restarting the
app or device, rebuilding, or resetting app data. Stop and report the refusal if
the single re-run also refuses. For `DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD`, use the dev-menu switch instead. Unknown evidence never admits the walk.
Mid-walk recovery shares one 15-second budget per attempt across reconnect,
settings and clearance reads, capped by the remaining walk deadline.
Cancellation and typed app-exit outcomes propagate without becoming overlay-proof
failures.

### Warm lane

Except with `--installed-app`, a simulator the run explicitly owns is pinned
before launch and `check` proves its first screen before row 1. Ownership means
`prepare` on iOS (its created simulator or `--device <UUID>`), or any `check`/`pr --fresh-install` on its
resolved simulator, including automatic selection, or `--boot-device` or
`--restart-device` with an exact `--device`. Plain `check` on the
booted simulator reads and writes none of its locale or keyboard settings.
`check --installed-app` never pins the lane, even with `--boot-device` or
`--restart-device`; its session open still turns off the simulator's
autocorrection and prediction.

Before launch, on that UUID only, QaReN reads the device's global domain and
`com.apple.Preferences` with `simctl spawn <UUID> defaults export` and writes
the values that differ; a domain whose read fails counts as differing, so all of
its pinned values are rewritten:

| Domain | Key | Pinned value |
|---|---|---|
| global | `AppleLanguages` | `(en)` |
| global | `AppleLocale` | `en_US` |
| global | `AppleKeyboards` | `(en_US@sw=QWERTY;hw=Automatic)` |
| global and `com.apple.Preferences` | `KeyboardAutocorrection`, `KeyboardPrediction`, `KeyboardShowPredictionBar`, `KeyboardAutocapitalization` | `false` |

A fresh simulator has none of the keyboard keys and inherits the host region
(for example `AppleLocale en_US@rg=dezzzz`); the values were probed on iOS 26.5
and 27, where booted writes persist across reboots without a restart. The
readback decides: a value the simulator does not keep refuses the run with
`LANE_NOT_WARM` (exit 4) before the dev-menu defaults or launch. Simulator.app's
hardware-keyboard switch lives in the host's
`~/Library/Preferences/com.apple.iphonesimulator.plist`, shared by every
simulator; QaReN changes only `DevicePreferences:<UUID>:ConnectHardwareKeyboard`
for the resolved simulator to `false`, preserving the rest of the dictionary and
all other devices, and creates `~/Library/Preferences` first when the home lacks
it. A successful per-device read must prove `false`; an enabled,
unset, failed or unreadable readback refuses with `LANE_NOT_WARM`. Doctor only
reads the per-device key and fails unless it proves `false`. Its `ios-lane` row
fails on differing defaults and names the keys; if neither defaults domain can
be read (for example, the simulator is shut down), it warns instead.

A settings command that gets no answer within its limit (20 seconds on the
simulator, 10 for the hardware-keyboard switch) is run again, because a new
simulator can stay silent for a minute on its first start. All settings commands
of one preparation share nine unanswered tries, about three minutes, inside the
remaining `build_seconds` budget. A command still unanswered when either runs
out refuses the run with `LANE_NOT_WARM`. `failure.detail` names the setting it
could not read or set, and says so when the `build_seconds` budget ran out. A
command that answers, also with an error, is not repeated.

`check` then launches the app once and, before row 1, the core captures the first
screen through the same projection the rows read: the app must be in front,
in the foreground with a complete native capture, and show text. Otherwise the run
refuses with `LANE_NOT_WARM` and no row runs. This proves a launched, visible
app, not that the app finished loading: a splash screen with text passes.

Once pinning succeeds, the receipt carries `lane` and `run.json` carries
`resources.lane`, once per run; a refusal while pinning leaves no lane record, and its `failure.detail`
names the key or the hardware keyboard. The record holds
`device_id`, `build` (the native fingerprint), `layout`, `locale`, `normalized`
(the keys this run wrote), `hardware_keyboard`, `pinned_at` and, for `check`,
`first_screen` (`true` once observed, `false` on a first-screen refusal, absent
when the run stopped earlier). Run one owned `prepare` or `check` per lane and
build at the start of a session; later runs find the lane pinned and write nothing.

### Runtime inputs

`Fill "staging-password" with input PASSWORD` types the value of `QAREN_INPUT_PASSWORD`;
see the [plan parser](../qaren-core/src/qa/plan.ts) for the grammar and
[input validation](../qaren-core/src/qa/inputs.ts) for value bounds. The owner resolves the
value before running qaren; qaren reads no `.env` file, reference or secret store.

Inputs are SECRET unless their named Fill explicitly opts in to TEST-PII with
`(test-pii)` (or the older spelling `(non-secret)`), for example
`Fill "email-field" with input TEST_EMAIL (test-pii)` for a staging test account; `(secret)`
states the default. A secure field, including a hidden one the app reports secure while
typing, promotes its runtime input to SECRET whatever the plan says; a field whose check
subject cannot be read safely promotes only an input that is not TEST-PII. Literal plan text
is PUBLIC.

Choose a short test address whose letters are rare in the app's own words: every word that
shares three characters in a row with it, in any letter case, prints as `•••`. With `qa+r1@example.org`,
`Welcome` stays readable; with an address ending in `.com` it does not. Some backends refuse
such domains; there, shorten the name before the `@`.

A SECRET value is never read back to the host: for a controlled non-secure field,
the app compares it in place, and a mismatch records only value-free `entryMismatch` facts
(`len`, `exp`, `prefix`, `suffix`, `caseEq`) on the ledger row. Secure fields retain the
[focused-fill verification limits](#fill-verification-and-keyboard-fallback).
A TEST-PII value uses ordinary in-memory readback on a readable, non-secure field unless
it collides with a SECRET value. A native label classified as possibly containing the
field's value, or a field QaReN cannot read back, does not alone promote an explicitly
opted-in TEST-PII Fill to SECRET; label masking and strict media withholding still apply.
The tier also relaxes execution hash and echo checks: pure fixture labels, identifiers
and types retain their original hash operands, even at the filled field, and a redundant expected-echo declaration
does not mask them to a constant. SECRET matches win on equal or overlapping values; a
TEST-PII alias cannot leave a SECRET value unmasked in a label hash. Repeated declarations
across the plan and configured login block must agree before device selection. Input tiers have no
config or global opt-in and no inferred environment policy; media eligibility follows the separate [effective media policy](#video-publication). Any extra `QAREN_INPUT_` variable
in the environment, even one the plan does not use, keeps logs withheld.
In a TEST-PII run only `core.log`,
failure screen text and Fill readback come back redacted by the declared values; Metro and
other subprocess logs stay withheld as in a SECRET run. Declared-value redaction includes
an e-mail's local part, plus-less local part, domain and
percent- or HTML-encoded forms; screenshots and video follow the [effective media policy](#video-publication). Derived e-mail forms
shorter than 3 characters (for example a 2-letter local part) are not redacted on their own,
while the full address and every longer derived form always are. Core evidence and CLI
logs also redact Unicode case variants, including length-changing mappings: `WEISS` and
`WEIẞ` for `Weiß`, and `ELİF` for `Elif`, also when the dot is a separate mark. Broader
masking does not establish model equality: a derived e-mail form
or case variant gets a plain mask, not the full value's identity token. Only the exact
value and its trimmed NFC/NFD forms retain that identity; if an exact declared value
and another input's derived form match the same span, the exact value wins. Declared-value
redaction does not cover undeclared personal data the app shows beside a TEST-PII value.
Never annotate real credentials: qaren cannot establish whether a backend is production or
an input is a fixture, and misclassification permits reading and execution hashing of that
secret despite artifact redaction.

- `main` captures the `QAREN_INPUT_` namespace once into the
  [invocation-scoped redaction owner](src/redact.rs). Every child spawned by the CLI has the
  namespace removed after its spec's environment is applied, including names the spec sets.
- Before device selection, `check` and `pr` run `walk.js --preflight-stdin` twice: an
  inventory of the names required by the plan and the configured login block, then the plan
  preflight with only those values on private stdin. `check --installed-app` inventories
  the plan alone. Missing or empty names refuse
  `PLAN_INPUT_MISSING` with run id `none`; invalid values and runtime mismatches refuse
  `CORE_REFUSED`. Neither phase writes a run directory, lease or log.
- `pr` fetches and verifies the head before inventory, then reads the configured login block
  at that commit with `git ls-tree` and `git show`. A symlinked or non-regular corpus path
  refuses before allocation; after worktree creation the owned block must match those bytes.
  Inputs that block names must also appear in the inventory of the plan and the invoking
  checkout's login block; any other name refuses `PLAN_INPUT_MISSING`. Effective sensitivities
  must match too, including strict defaults, so a PR cannot downgrade an owner's secret.
  Unless `--installed-app` is passed, `check` re-reads its owned login block before device
  selection, and the core rechecks it before the session opens.
- The core receives the values only inside its stdin request. The walker types them, saves
  slot fills as `inputText: { input: "PASSWORD" }` and replays saved and login blocks with
  the current run's values. A TEST-PII slot saves as
  `inputText: { input: "TEST_EMAIL", sensitivity: "non-secret" }` for either opt-in spelling,
  with no raw value. When any slot is TEST-PII, every block's `planHash` uses a versioned
  `ns1:` digest of normalized source steps and the sorted TEST-PII names. Policy changes
  invalidate saved evidence across the run, including unchanged earlier blocks and removal of the last opt-in.
  Ordinary blocks re-walk; policy-stale configured login evidence refuses before session open
  and must be explicitly refreshed. Legacy strict-only hashes and login admission stay unchanged.
  Private literal fills stay unsavable.
- With any input namespace present, Metro and other subprocess logs hold one withheld
  marker, preflight/subprocess output excerpts and command summaries are withheld, and
  native runner output tails are not retained. After an input is promoted to SECRET before
  typing, subsequent core log writes and failure screen text are withheld. A run that
  requires inputs skips screenshots and recording unless non-strict rules apply (no video key, or
  video: non-strict) and the run holds only TEST-PII inputs; detected SECRET causes still
  withhold screenshot and video publication.
- Slot runs retain value-free structured events in `core-diagnostics.jsonl` beside `core.log`:
  `metric` has measured stage timings, and `timing` has decision/dispatch timing, finite outcome
  codes and allowlisted native refusal codes. Dispatch refusals retain `refusalStage` and
  `mutating`; typing records `type-call` and `type-readback` durations (including unavailable
  readback), keyboard refresh/retry records `relayout-retap`, and structured `settle` and
  `keyboard` events retain only finite methods, proofs, booleans and elapsed times.
  A dispatch refusal after settlement preserves measured settle facts; unavailable settle
  facts are `unknown`, and an unmeasured duration is omitted from the structured event.
  Native-readiness end metrics also retain the
  existing liveness classification as `readinessReason`, or `unknown` if the probe did not
  return a classification; `count` identifies the probe site, not a retry ordinal.
  A `health` failure adds `healthDetail` (`refused`, `reset`, `abort`, `http-4xx`, `http-5xx`, `body-not-ok`,
  `wedged`, `transport-timeout`, `http-protocol` or `other`). Every failed readiness probe is
  followed by a `runner-post-mortem` point
  with the runner host child (`alive`, `exited`, `unknown`), its exit code or signal name, counts of
  the runner's fixed lifecycle markers, of contained XCTest issues, and of XCTest issue and
  test-failed lines for the runner's test (never output text), and `appProcess`: the app process found
  on the simulator compared with the last good read (`same`, `changed`, `absent`, `unknown`).
  Fills add `dispatch-bind` and `dispatch-readback` spans and iOS mutating dispatches add
  `dispatch-native`, `dispatch-settle` and `dispatch-health` spans, each carrying the dispatching
  plan row's `line` when known.
  When a runtime Fill target has privacy evidence, `fill-privacy` records only the
  plan `line`, a fixed `cause` and the resulting `privateValue` protection flag; a private
  label or an unreadable check subject can therefore record `privateValue: false` for
  TEST-PII. The
  [diagnostic implementation](../qaren-core/src/qa/diagnostics.ts) owns the allowed causes
  and field validation.
  Attachment emits an `admission` point metric at each retry decision and once on cancellation
  or a `CDP_NOT_CONNECTED` refusal, with the decision (`retry`, `cancelled` or `refused`),
  the attempt count, last started and completed boundary, attach stage (only when the last
  started boundary is `attach`), failure class,
  relaunch count, whether the relaunch failed, app liveness (`probe_failed` when the iOS
  app-job probe or the Android `pidof` read errors or times out), the bundle-request observation when probed
  (`received`, `not_received`, `unknown` or `probe_failed`) and elapsed, remaining and budget milliseconds.
  Optional bundle outcomes and advertised-device counts follow the
  [admission contract](#development-target-admission).
  The failure class describes the current retry or refusal; cancellation retains the most recent
  retry's class, or `none` before any retry. Cancellation emits synchronously on abort before
  the terminal result closes the diagnostic stream, subject to the event caps below.
  Each attempted block containing a slot fill emits
  `block-outcome` with its first plan line and existing `pass`/`fail`/`refused` result; only saved-login
  recovery emits `login-outcome`. A block passing is its existing block result, not a new assertion
  of authentication. These events contain no block names, slot names, input-derived tokens, screen
  text, selectors, hashes or error messages.
  Timing events are capped at 20,000 independently of the 10,000 outcome-marker cap; malformed
  diagnostics and sink failures are ignored without changing the run verdict or step deadline.
- Before a strict or literal fill dispatch, the walker registers the target's identifier when available.
  Snapshot hashing replaces a registered target's label with a constant marker when it
  contains a whole strict runtime input value. The value never enters the hash; different values
  produce the same marker. Other labels containing a known input use a redacted projection,
  verified by the same guard before hashing. This includes later account screens and inputs
  supplied by a configured login block that was never replayed. No echo declaration is
  required for this masking; screenshots and video follow the
  [effective media policy](#video-publication), and output redaction remains active.
- After a block's `Expect input NAME on screen` line, until the block ends, a label whose
  whole-value strict echoes are all of declared inputs hashes as the same constant marker; a
  label that also holds an undeclared input's value uses verified redaction instead. Every
  identifier and type stays guarded. Replay uses the same block scope; resuming from a patched line restores earlier
  declarations, and a nested login replay gets its own scope. The row is `declared`;
  runs recorded by earlier builds keep `pass` on those rows.
- Snapshot hashes refuse `CORE_REFUSED` before any hashing when an identifier, type or
  unmasked label contains a strict input's whole value in its raw, trimmed, NFC, NFD or JSON-escaped form, or a numeric
  value's complete digit sequence with only separators between; partial echoes do not
  refuse. Plan hashes do the same for plan text. The refusal detail starts
  `runtime input privacy refused` and never names the value. The same guard applies to
  the configured login block and app id. If a label's redaction cannot be proven safe, it
  still refuses. Apart from these label projections,
  accepted operands and digests are unchanged. Repository and host provenance hashes, such
  as the lockfile, dirty-file, config and session-path hashes, keep their exact bytes. The
  settle engine no longer uses the iOS screenshot-equality tier; it settles on the Android
  window gate or snapshot equality.

#### Field-presence assertion

`Expect field "testID" on screen` (also `on this screen`) checks for one native control
carrying the exact testID. Quote the control's own testID: a label, placeholder, visible
text or current value cannot identify it. A malformed line refuses `PLAN_UNPARSEABLE`
before device selection, without asking Jev.

An input, button, switch or link qualifies by native type. A native element also
qualifies when its own React node provides a positively identified press or fill
handler. A plain native view with a joined React control role qualifies even without
a handler and even if the role pairing is not unique. That role-only exception does
not apply to Text or images. A pressable parent does not establish that its child
is a control. If several React nodes carry a pressable's testID, the handler does not
establish control. Native cells, sliders and pickers need React role or handler
evidence; a non-editable iOS text view qualifies by its input type.

QaReN polls every 500 ms with a 15 s allowance. It passes on the first read that
proves the control is on screen and clear. A supported Android text input hidden in
place counts under the same geometry rule as a quoted presence Wait. On iOS, a
field seen only in React inside its one native wrapper counts present through that
wrapper on exactly the terms of a quoted presence Wait's wrapper rule (see
[plan checks and screen evidence](#plan-checks-and-screen-evidence)). The passing
row carries the same fixed wrapper reason and no selector. Absence and
inconclusive evidence are reported only when the allowance ends. The report names
the outcome and, where a plan edit applies, gives a suggestion:

| Result or gap | What QaReN can establish | Next step |
| --- | --- | --- |
| Pass | One matching native control is on screen and not covered | None |
| `FIELD_ABSENT` | The app is in front, native and React reads are complete, and no element carries the testID | Quote the control's exact testID or open the screen that shows it first |
| `front` | The app is not in front | Answer or close a system dialog or the development menu first. For the development launcher or its tutorial, return to the app and add a Wait for the intended screen. Where the plan's own lines cannot clear it ([when](#absence-checks)), close it before the next run |
| `capture` | No complete native read proves presence or absence | No plan edit applies |
| `ambiguous` | More than one identity carries the testID | Give the control a unique testID |
| `react-only` | The testID appears only in React, not on a native control, and no single iOS native wrapper stands for it | If the field sits inside a native wrapper with its own testID, quote that testID to assert the wrapper is present. Otherwise, no plan edit applies |
| `not-control` | A carrier exists, but QaReN found no proof it is a control | Quote the control's own testID |
| `offscreen`, `under-keyboard` or `covered` | The control is outside the viewport, behind the keyboard, behind the app's own iOS alert or covered by another view | Bring it into view with a prior step |
| `react-coverage` without `kind=` | No carrier was found and the React read was not complete | No plan edit applies |
| `react-coverage` with `kind=` | A carrier was found but QaReN could not look for a handler | Quote the control's own testID |

Gap results use `FIELD_PRESENCE_UNSURE`. In `--installed-app` mode only natively typed
controls can pass, and an absent testID cannot produce `FIELD_ABSENT`. On iOS, `covered`
uses capture geometry; the assertion does not probe a live hit to override it. Just above
the iOS keyboard it follows the same rule as a quoted Wait, own icons included. Elsewhere
it does not take the check of a passed Wait, so its row never carries `coverUnproven`.
An incomplete native snapshot, unavailable capture or development error overlay keeps
its existing typed refusal. On Android, when the last read failed or no read came back,
QaReN first asks once [what is in front](#android-failure-front) and refuses with that
window when it can name one. An app restart or unknown app process keeps its existing
result. The line performs no app recovery, replay or dismissal within the assertion.
QaReN can ask its own runner once to recover from a failed capture or an allowance
with no admitted read. On relaunch it restarts the read window and excludes the
failed read and the runner's restart time from the allowance.

The assertion decides from a projection of booleans and fixed tokens. It decides
from, records and publishes no value, label, placeholder or screen text, takes no
screenshot in dev or strict mode and sends nothing to the app. QaReN's privacy guard
still inspects each screen read during the line, as it does on every line. This preserves
the media-withholding cause, line and video decision of a quoted Wait on the same
testID; the field line does not request the Wait's screenshot. A passing field line
never lapses planned-press protection. A later failure may still be described as
following the previous planned press.

Saved blocks retain the plan line and `# qaren: field` for replay. The flow compiler
refuses this marker: field assertions need `qaren check` or `qaren pr`.

### iOS admission and cleanup

Strict admission observes known automation patterns for the selected simulator.
The host process table is streamed without a total-output byte cap, so its size
alone does not refuse admission.
A driver targeting it is busy; a driver can coexist only when kernel executable
identity and exact arguments prove that it targets other simulators exclusively.
An `xcodebuild` whose kernel identity and exact arguments show neither a `test`
nor a `test-without-building` action cannot drive a simulator and coexists; if
its arguments name the selected simulator's ID, admission refuses `DEVICE_BUSY`.
An unscoped Maestro MCP controller can coexist when its Java executable and
exact MCP arguments are attested; its command-line spelling alone is insufficient.
A process is classified by its kernel executable, not by free-text arguments:
a script interpreter such as `node` or `python3` (for example an agent CLI
that takes its whole prompt as one argument) coexists even when those arguments
name drivers, their paths or the selected simulator, because a real driver it
starts appears as its own process. A kernel-proven shell running a `-c` command
string coexists for the same reason; a shell running a script operand is
classified by that operand, read from its exact arguments, and the words after
the operand are the script's own arguments. A wrapper script that builds a
runner coexists; one whose own path is a runner, such as a Maestro wrapper,
refuses. A kernel identity of `env`, Java or `osascript`
alone does not rule out automation.
Unknown identity or scope for an automation candidate, or an incomplete process table, refuses.
A candidate whose process the kernel shows has ended by the time its identity is
read drives nothing and coexists: no process is left under its PID, or the one
there has begun its exit or is an unreaped zombie. A build's short-lived compiler
processes therefore do not refuse admission;
any other failed identity read still refuses. A candidate started while the
process table was being read, such as a build's next compiler, is judged by its
kernel identity like any other; one whose kernel start time falls after the read
ended is not the process the table listed, and its identity stays unproven.
The scan cannot exclude uncooperative automation inside an otherwise admitted
process and is not an external coordination lease.

Drivers and unresolved automation paths share one candidate budget and one
scan deadline. Command length alone does not make a process an automation
candidate; complete command lines are checked for known patterns even beyond
the identity observer's argument limit. Budget exhaustion refuses
instead of admitting a partial scan. The limits and classification rules are
owned by the [strict scanner](../qaren-core/src/runners/external-runner-detect.ts)
and [kernel observer](src/process_observation.rs).

On iOS, a timely, matching `unknown` response with exit code 4 whose decoded
evidence has reason `executable_identity_unproven` and a PID gets one new
whole-device scan after at most 500 ms. Both scans share the original 30-second
admission allowance, clipped to a smaller caller deadline when supplied; a late
clear result never admits. Every scan keeps the same kernel identity checks and
never signals or adopts a foreign process.

On iOS and Android, a timely, matching `unknown/scan_timeout` response with exit
code 4 whose evidence is a JSON object with string reason `scan_timeout` and no
other member means the process-table read was stopped for time. On iOS,
`unknown/observer_timeout` with a PID and no other member (the time available to
establish a process identity ran out) and `unknown/deadline_exceeded` with at
most a PID (the scan exhausted its 20-second time budget) in that same JSON
object and string-reason form are handled the same way. Admission has not proved
the selected device clear, so the same whole-device scan runs again after a
pause of up to 500 ms. Its process-scan wait is 4, then 8, then 16 seconds, and
stays at 16. Each scan command gets the whole seconds left before the admission
deadline. For a scan that follows such a response, the wait is cut to that time
less a 2-second reserve for the scan process itself; one clock reading decides
both. When that leaves under 2 seconds, no such scan is dispatched and the last
response stands. The identity re-probe is not bound by that room: it is
dispatched whenever the deadline has not passed, with at least the 2-second
wait. Only the process-scan wait grows; each identity read keeps its one-second
limit. These scans and the one identity re-probe share the same 30-second
admission deadline, which holds at most 53 scans and the re-probe. Only those
exact timeout shapes trigger a timeout repeat: malformed, wrong-shape, failed,
unavailable and other unknown responses are not repeated as timeouts, and a
timely, matching `busy` response is never scanned again.

Check and prepare receipts include `admission_before_deps` and
`admission_before_mutation` summaries in `outcomes` for the admission points
that completed, even if a later gate refuses. Refusals carry the same summary in `failure.evidence`: `probe`,
`initialReason`, `terminalReason`, `attempts`, `elapsedMs` and `deadlineExceeded`.
`attempts` counts the scan commands handed to the runner, from 0 to 54.
Elapsed time includes child completion/reaping, which may outlast the admission
allowance; `deadlineExceeded` prevents acceptance of that result. The last
dispatched result supplies the observed `probe_status` and `probe_evidence`
(`not_run` before any scan is dispatched); allowance expiry sets
`terminalReason` to `deadline_exceeded` (cancellation sets `cancelled`), and a
timely, matching `busy` result gives failure code `DEVICE_BUSY`.

When the strict admission probe refuses with `FRESH_INSTALL_ADMISSION_UNKNOWN`
or `DEVICE_BUSY`, it includes `probe_status`, `probe_evidence`, `exit_code`,
`timed_out` and `deadline_exceeded` in
`failure.detail`, retained in the receipt and `run.json`. Valid probe evidence
contains an allowlisted reason and, when available, a PID or candidate count;
raw process arguments, paths and subprocess output are not included. Missing,
invalid or mismatched evidence is reported as `unavailable`, `invalid_evidence`,
`envelope_mismatch` or `invalid_response`. An allowance that expires before the
first scan is dispatched reports `not_run`. A late response, and the last
response when the allowance expires during a pause, keep their observed status
and evidence with `deadline_exceeded=true`.
These diagnostics do not relax admission. Within the allowance, a matching
Android `busy` response with exit code 4 advises waiting for the foreign process
owner even though Android supplies no PID evidence. On iOS, that advice requires
exit code 4 and validated PID evidence for `busy/driver_on_selected_device` or
`unknown/driver_identity_unproven` or `unknown/executable_identity_unproven`.
Neither platform uses this advice for a timed-out response. Wait for the owner
to finish, then re-run; do not signal or adopt the process. That recovery ladder
marks automatic re-probing exhausted or ineligible, rules out app/runner/device
restarts and rebuilds as ways to prove foreign identity, and offers cleanup and
prepare only after foreign state is independently clear. It uses L0-L5 with
`action: wait-owner` and `next_rung: 0`.

Observation, runtime, malformed-response and allowance-expiry failures instead
advise running `qaren doctor`, restoring process observation and the QaReN
runtime, and resolving the reported probe or deadline failure before re-running.
They use `reason: identity_unavailable`, `action: restore_process_observation`
and `next_rung: 1`; waiting for a foreign owner cannot repair these failures.
A refusal that ran out of time is one of these failures and keeps their advice
and recovery. Its `failure.detail` opens with what ran out:
`admission allowance expired`, `the admission scan command did not answer
within its time`, `the process-table read timed out before admission could
prove the device clear`, `the time available to establish process identity ran
out before admission could prove the device clear` or `the scan exhausted its
20-second time budget before admission could prove the device clear`. The detail
also carries `attempts`, `scan_timeouts_ms` (the process-scan wait of each scan
command handed to the runner, or `none`) and the host's 1-minute load as a
measurement, or `host load unavailable`. These detail tokens pass through
ordinary input redaction (an active secret equal to a listed value can mask it),
whereas the validated summary note keeps its exemption. On Android the scan runs
on the device through adb, so a device that does not answer `adb shell ps -A` in
time ends the same way. `check`, `pr` and `prepare` receipts carry this detail;
`cleanup` reports it inside its simulator outcome.
Any retained resources still require this run's own cleanup, recorded separately
in recovery; a fresh install requires separate authorization for app-data loss.
Other recovery reasons retain their existing 1-based rungs.

Runs and evidence live under `$QAREN_HOME/runs/<run-id>/` (`~/.qaren` by default).

**Process logs.** Process logs in a run's `logs/` folder may contain private app or tool output, such as your app's own console lines in the Metro log. For failures that previously quoted the last lines of a process log, newly created failures record the log's location in `failure.log.file` instead; the displayed path passes through receipt redaction. On Unix, the CLI requests mode `0600` when it creates a subprocess capture file in `logs/`. The process umask can restrict it further. If a coding agent reads log lines into its context, those lines can reach its model. A credential printed by your app or an install script can reach your coding agent when it reads a log or a failed-install receipt. QaReN's capture and summary paths mask known values and common secret patterns or withhold output, but an unrecognized credential can pass through. A planned opt-in privacy mode will omit captured install output from new failed-install receipts and direct raw-log inspection to a person. This version has no switch for suppressing captured install output. For the failing-step detail and walked-row reasons, the findings comment uses fixed summaries for recognized cases and an omission notice for other reasons. A recorded scroll warning takes precedence. A capture-refusal row can also show QaReN's reconstructed capture diagnostic. Local reports, receipts, watch and ledgers keep their existing rendering and redaction. QaReN does not edit a findings comment it has already posted. A run folder is a working folder, not something to share, and QaReN cannot control an upload step you write: uploading a run folder uploads these logs. Run folders made by earlier versions keep their logs, and a failed run's `run.json` may still hold up to 25 log lines under `failure.evidence` until this version next saves that record. Other failure text can contain tool output. For example, a failed dependency install can include the last lines of the captured command. QaReN withholds that summary when the process creating it has any `QAREN_INPUT_*` variable. A later `qaren status` can still display a summary saved by an earlier run.

A receipt that names `artifacts.run_dir` also carries a short form of this notice in `outcomes.raw_logs` when that run has a `logs/` folder; `qaren doctor` reports it as the `raw-logs` policy row.

Device and
native-build locks are machine-wide by default.
`QAREN_MACHINE_LOCKS` is on when unset, empty or `1`; `0` opts out to the
per-home `$HOME/.qaren/locks` (never `QAREN_HOME`), and any other value refuses. An absolute
`QAREN_LOCK_ROOT` takes precedence in either mode: sessions using different
roots do not share locks. Empty, relative, NUL and literal `.` or `..` path
segments refuse before normalization in every mode, as does a HOME with them.

Without an override or opt-out, the shared CLI/native-suite resolver
selects `/private/var/tmp` on macOS or `/run/lock` on Linux, once per process.
It does not read QAREN_HOME, TMPDIR or XDG. Existing device, native-build and
`usb-<serial>` lock names sit directly in that preexisting parent. QaReN never
creates, repairs, chmods or chowns it. Before using it, the resolver walks the
parent and proves no-replace rename with a private probe directory. Under the
implicit default, an unsupported OS, a missing or unsafe parent, an unsupported
rename or a privileged caller (root, setuid or Linux capabilities) selects
`$HOME/.qaren/locks` with one stderr warning naming the reason;
`QAREN_MACHINE_LOCKS=1` refuses instead. Any other probe failure on a trusted
parent, such as a denied write, refuses in both modes. Per-home and explicit
roots accept privileged callers. The native suite still requires an absolute HOME for its records.

Claim, read and release walk from `/` using no-follow descriptor opens with
metadata and ACL checks. Only operating-system symlinks in trusted root-owned,
nonwritable parents may be followed. Claims are published from private staging
directories and holder files by atomic no-replace rename; unsupported rename
refuses. Another user's claim blocks without reading its holder, probing or
signaling its process, adopting, moving or deleting it, so on a machine shared
with other users their entry can hold a device until `QAREN_MACHINE_LOCKS=0` or a
private `QAREN_LOCK_ROOT` is used. Same-user claims retain
the caller's strict or adopt-dead policy. Deletion requires a verified owned lock
containing only its holder record.

Upgrade to this default, or opt out, only after existing leases have been
cleaned up by their original owner. Nothing scans homes, dual-claims roots,
rewrites stored paths or retires old binaries. Processes using per-home roots,
including older binaries and `QAREN_MACHINE_LOCKS=0` sessions, remain outside
the shared namespace. Native suite recovery needs the original HOME and the
original lock setting and, when set, the original `QAREN_HOME`.
The native suite's `recover --run-id <ID>` also releases a `spawn_pending`
claim after proving the original owner gone, matching the canonical holder,
finding no recorded process group, and proving exact-simulator runner hosts
absent. The suite cannot pass its start gate before `spawned` is saved; recovery
saves `not_spawned` before releasing this claim and preserves its unknown suite
exit. Live, unknown or foreign holders still refuse recovery.

Checks, including `qaren pr`, claim a
timestamped run directory atomically and retry with a numeric suffix when the
name already exists, so same-second starts have separate run identities. Use the
complete run ID printed by the receipt or watch hint for subsequent commands.
The walk writes `ledger.json` and
`report.md` when it reaches reporting; the receipt names available artifacts.

The core first asks its connected iOS runner to end its XCTest method with an
authenticated `shutdown` command, allowing XCTest to close its automation session.
The request has a 1-second timeout; an accepted request gets up to 3 seconds for
the driver to exit before falling back to `SIGTERM`, then `SIGKILL` after a
500 ms grace. A failed or refused request goes directly to signals. Cancellation
can skip the request or interrupt these waits. Unknown process identity refuses
termination with `RUNNER_ADOPTION_REQUIRED` rather than authorizing signals. On
macOS, a driver that has begun its exit counts as exited once the kernel no
longer gives its identity.

An iOS runner start waits in two stages, each with its own `READY_TIMEOUT_MS`
window (30 seconds; `RN_FAST_RUNNER_READY_TIMEOUT_MS` is a calibration setting,
not a fix): XCTest starting the runner's test, seen as XCTest's
`testCommand]' started` line or the runner's first `RN_FAST_RUNNER_DESIRED_PORT=`
line, then the runner's listener reporting ready. A session open fits its runner
start inside the open's attach deadline (an `--installed-app` start, its start
deadline), leaving 15 seconds for the app launch,
bind and bundle proof, and never less than one window from the open's start. When a
window ends and a second start still fits before that deadline (30 seconds for
the interrupted `xcodebuild` to exit, then both windows), QaReN interrupts only the
`xcodebuild` driver, waits up to 30 seconds for it to exit (never past one window
before the deadline) and starts the runner once more. When a second start does not fit, as with the default 120-second attach
budget after a missed window, the start in progress keeps waiting until the
deadline instead. A start whose `xcodebuild` ends by itself keeps its one retry
while a whole window remains, and its stage facts when a window had already passed. QaReN
never starts a second driver while the first is alive, and while a start is still
waiting for readiness it never sends `SIGKILL` and never signals the XCTest helpers; at
the attach deadline the existing cancellation still sends the driver `SIGTERM`. A runner
that reports ready and then does not answer its `/health` request (a timeout after
2 seconds, a refused or reset connection, a 5xx or a wedged reply) is asked again half a
second after each miss, for up to 10 seconds from the first miss and never past the
start's deadline; a request already sent may end up to 2 seconds after that bound. One
that answers is used as it is. One that still does not answer is past readiness, so QaReN
stops it the way it stops any stale runner of its own: an authenticated shutdown request
with up to 3 seconds to exit, then `SIGTERM` to the driver's process group and `SIGKILL` after 500 ms if the group
remains. The start then counts as a missed window: QaReN starts it once
more when the rule above leaves time, and settles that start the same way. A `4xx` reply
belongs to another credential and is never waited out or restarted, and QaReN only waits
out or stops a runner its own start launched. A start that is still not ready refuses the run
with `RN_FAST_RUNNER_START_TIMEOUT` (exit 4; the receipt's `failure.code` is
`CORE_REFUSED`). Its message names each start's slow stage and the seconds
measured, for example `Start 1: XCTest had not started the runner's test after
30.0 s.` or `Start 1: it reported ready, then did not answer its health check (abort)
for 10.0 s.`, and says when the interrupted start had not exited; the next action lists
the next rungs: re-run; on a busy machine, raise `deadlines.attach_seconds` in
`.qaren/config.yaml` (the user's setting); restart the simulator (ask the user first: it ends the app's
session); rebuilding the app does not help; `qaren cleanup` and a fresh
`qaren prepare` (ask the user first). The open does not wait on an interrupted start
again: in a run, teardown interrupts its recorded driver and keeps the lease until
it exits; outside a run (the MCP device tools) the driver's exit clears it, and a
start asked for before then does not launch and is refused `RN_FAST_RUNNER_DOWN`. `core.log` records each start that becomes ready
(`Fast runner ready after … s (runner test started after … s)`), each health check
answered after a miss or a runner stopped for one, and each wait for
an interrupted start to exit; with secret runtime inputs the core log and the
message are withheld and the code still selects the next action. The Android
runner start is unchanged: one 30-second `/health` window from the instrumentation
start. Owners: [`startFastRunner`](../qaren-core/src/runners/qaren-ios-runner-client.ts)
and [`ensureRunnerForCommand`](../qaren-core/src/agent-device-wrapper.ts);
regressions in
[ios-runner-staged-start](../qaren-core/test/unit/runners/ios-runner-staged-start.test.ts),
[ios-runner-start-restart](../qaren-core/test/unit/runners/ios-runner-start-restart.test.ts)
and [ios-runner-health-after-ready](../qaren-core/test/unit/runners/ios-runner-health-after-ready.test.ts).

A run's first session open on an iOS simulator keeps the app in front. When the app is
running on that simulator and at least two ready windows remain before the start's
deadline, QaReN starts its runner attach-only: the runner activates the running app
instead of launching its own, and QaReN skips the `simctl launch` that follows an
ordinary start, so nothing covers the app or sends it to the background before the first
plan line. This adds no start. The one retry above is then an ordinary start followed by
`simctl launch`, and the runner rebuild rule is unchanged. When the app is not running,
its state cannot be read, or less time remains, the open uses the ordinary start from the
beginning. `core.log` says which one ran: `ios-open start=attach-only`,
`ios-open start=full reason=…`, or `ios-open start=failed after=attach-first`.
A full start reports `app-not-running` when the simulator's process list shows no running
app and `app-processes-unread` when reading that list fails or times out. The other
full-start reasons are `short-deadline`, `attach-only-not-ready` and `other`.
An attach-only start that hangs, or ends too late for the retry, is refused by the rule
above. Regressions in
[ios-open-attach-first](../qaren-core/test/unit/runners/ios-open-attach-first.test.ts).

Before runner readiness, graceful cleanup interrupts only the `xcodebuild` driver and
waits for its exit without force-killing its initializing XCTest helpers. The
native iOS suite and automatic recorded-driver teardown use the same driver-only
interrupt, allowing up to 30 seconds for graceful cancellation. Explicit cleanup
can escalate under the ownership requirements below. If group absence
remains unproven, cleanup retains the resources and lease.
A failed startup also retains its driver handle until exit is proven; a surviving
driver blocks replacement with `RUNNER_ADOPTION_REQUIRED`.

After teardown, an iOS check with a recorded runner driver scans
`~/Library/Logs/DiagnosticReports` once immediately. A pass or a failure marked as
a plan step's failure does not wait; other outcomes poll for up to 60 seconds,
stopping early on a match or cancellation. A core execution failure or a surviving
core process group always keeps that polling window. The wait for the crash report
of an [app that ended while attaching](#ios-app-ends-while-attaching) counts
toward it. It looks for a SpringBoard
`.ips` report whose body `captureTime` is at or after core spawn and whose device
path or coalition matches the selected simulator. File modification time and the
header's report-delivery timestamp do not establish crash time; a missing or
invalid `captureTime` is not attributed.
A match adds `outcomes.springboard_crash` to the receipt and a lane-health entry to
`run.json` history, including the crash time in UTC and optionally a sanitized
exception type; report paths and raw contents are not copied. Attribution to this
run is unverified: the device lease may already be released, so a report can
belong to a later run. This observation never changes the run result,
and an absent note does not prove that SpringBoard stayed healthy.

Cleanup proves owned process-group and exact-simulator runner-host absence
before releasing the lease, even when the driver's original group has disappeared.
Driver retirement must be saved before host, simulator or lease cleanup proceeds;
a failed save retains ownership. Both automatic teardown and explicit cleanup save
positive runner-host absence proof before releasing the lease; a failed checkpoint
retains ownership. A later cleanup can
use that saved completion to finish remaining work, such as PR worktree removal,
after the lease is gone or belongs to a later run, without touching that run's host.
A missing lease alone never proves completion. Simulator shutdown or deletion still
requires fresh ownership and absence checks. Temporary simulator deletion also
requires producer and host absence. Borrowed simulators normally remain intact; a previously authorized
borrowed stop or pooled shutdown loses volatile state, and temporary deletion loses
app data. A final record-save failure reports failure and the actual lease outcome.

`cleanup.runner_driver` keeps its string result (`removed` after a successful reap).
Optional `cleanup_details.runner_driver` records aggregate and per-driver results,
attempted signals and matched identity evidence without process ids, commands or paths.
Retained-driver failures synchronize `failure.next_action` and top-level `next_action`
with `failure.recovery` (`key: ios_runner_cleanup`), extending the existing recovery
ladder. Follow that advice: explicit owned-runner cleanup is the supported recovery;
rebuilding cannot clear a surviving driver. If explicit host recovery fails, request
shutdown of only that simulator, obtain approval first if it is lent, then retry cleanup;
QaReN has no standalone shutdown command. Missing driver proof means retain and report;
storage failures require checking that the run's record storage is writable,
restoring it if needed, before one cleanup retry. Fresh preparation follows proven absence.
An unclean check keeps its original failure code. For a non-held run, its
`next_action` follows runner recovery advice when present; otherwise it points
to this run's cleanup. Any existing
target suggestion or repeat guidance follows those cleanup instructions in both
`failure.next_action` and top-level `next_action`. An
[uncertain outcome](#uncertain-outcome-reasons) is the exception: its two
next actions and its recovery, including a runner recovery's ladder, are
written last and repeat no suggestion. Lost lease
or owner proof selects retain-and-report advice, never simulator shutdown.

When the leased simulator had no runner host as the
core started, the run records the host as its own. Cleanup observes host absence
after core and driver cleanup. When the run's own host is still listed after
those observations, teardown uses the explicit host cleanup checks below. Its
saved owner must match the qaren process running teardown. A held run or a run
that could not claim the host only observes it during teardown. All host
termination paths require the CLI to account for its runner driver announcements.
QaReN records unproven driver evidence when it cannot prove an announced driver,
when the core ends without a result or breaks the wire contract, or when
dead-holder reclaim finds the core still recorded. An unresolved host on a
borrowed simulator can then require the shutdown step below.
Explicit cleanup may terminate the fixed runner host and test-host bundles only
with a freshly matching exact-device lease and saved token, durable driver retirement,
and a complete scoped host inventory without foreign runner candidates.
Other apps, including the app under test, are ignored. A foreign runner candidate
has a bundle ID ending in `.xctrunner` or starting with the QaReN runner host
bundle ID without exactly matching either fixed runner bundle ID.
It never terminates a configurable app bundle. Each matching constant is terminated
at most once, followed by bounded absence probes and a durable host checkpoint.
Before taking a device lease, a later run or `prepare` uses those checks to
reclaim a host the dead run recorded as its own. In every host cleanup path, a
terminate that finishes within its limit but reports "found nothing to
terminate" proceeds to the settle probes. Cleanup counts the host as gone once those probes prove absence.
Other termination errors retain the lease, as do unreadable inventory, foreign
runner candidates, or lost ownership.
The core starts the runner's `xcodebuild` driver in its own
process group and announces it; the CLI records that group with the driver's
identity and interrupts that driver alone only while that identity still
matches. Automatic teardown and native-suite cancellation send only INT and
wait up to 30 one-second polls. Both explicit `qaren cleanup <run-id> --json`
and dead-holder reclaim may then send TERM to the recorded positive PID and
wait 1500 ms. If fresh proof still matches, they can send KILL and wait 300 ms.
Each explicit signal requires a fresh
same-birth, non-zombie process, the exact lossless recorded command and native argv,
a matching complete runner invocation for the recorded simulator, the run's held
device lease, and proven owner/core exit. Current and legacy runner commands are
eligible only when their full historical bytes remain available; redacted,
truncated or ambiguous identities refuse. Unknown or foreign processes and helper
groups are never escalation targets.

Refused or unresolved core or driver cleanup leaves the host untouched
and retains the lease. Automatic teardown also retains any present or unknown host it may not terminate.
Explicit cleanup retains it unless the host recovery proof above succeeds.
Automatic teardown rechecks an unknown host observation up to three times,
200 ms apart, keeping the inventory and scoped process-list commands' own 30- and
20-second limits. Explicit cleanup refuses an unreadable inventory or foreign runner
candidate immediately. After terminating an owned host, it polls a valid inventory
up to three times, 200 ms apart, to allow its exit to settle. An unanswered or malformed
read never proves absence and retains the lease. When the pre-attach host
probe cannot answer, the receipt records `runner_host_probe: unknown`.
External cleanup asks for the run's recorded qaren process before anything else. While
that process is alive, or when the computer gives no clear answer about it, cleanup
refuses the whole run without teardown or saving, whatever the run holds and also when
it holds nothing yet; the next step names the process and says to wait for the run or
to end it, asks for a look at the process and its start time before a `kill`, and
repeats an app removal the caller confirmed. Once the process is proven gone, cleanup
reads the record again, so what the run saved last is freed as well. No run works under
a record that names no process: a `qaren prepare` that `ps` cannot read saves its
refusal as its first record, and a check refuses before it saves one.
A record that names no qaren process, such as an older QaReN's, refuses core and
driver cleanup and keeps the lease and the build lock; other legs retain their own
ownership gates. While such a record's build lock is a dependency install's lock, the
whole run is refused too, so the installer is never signaled.
External cleanup of a leased
borrowed iOS simulator refuses before producer mutation, lease release or saving unless
the recorded qaren owner is proved gone, including restart-only and not-yet-armed runs.
When `--shutdown-device-on-exit`
armed a pending borrowed-simulator stop, teardown and dead-owner cleanup require the
run's current device lease, proven build/core/Metro/runner-driver/runner-host/recorder
quiescence, matching canonical simulator UUID/runtime/device type, fresh strict
foreign-driver admission, and verified `Shutdown` readback. When the run recorded the
log removal request, cleanup also requires a fresh read proving `Shutdown` and naming
the simulator's data path, followed by removal of its system log store, before persisting completion
and releasing the lease (and any `pr` worktree); an already `Shutdown` target completes
idempotently, and a completed record never re-issues `simctl shutdown` or the removal.
Unresolved stop
admission, shutdown, readback, log store removal or persistence retains the pending state
and lease, and the next cleanup of the same run retries the removal. A pending stop
recorded by an older QaReN, which did not record the removal request, gets the shutdown
and keeps the log. Missing
runtime or candidate-directory evidence also leaves the stop unresolved. Exit shutdown
cannot be added afterward to a released run. A dead lease holder is reclaimed
through that run's cleanup with the recorded-driver and recorded-host recovery
above. A live or unprovable holder refuses `DEVICE_BUSY`. When reclaim stops
short, the refusal's `next_action` names the remaining step. On a borrowed
simulator, it names the holder's cleanup for a host the dead run could not claim,
unless the dead run has unproven driver evidence. In that case, or if the runner
recovery requires shutdown to prove the host gone, it names that simulator's
shutdown, cleanup, and boot in that order. Otherwise it gives the
runner recovery's own next step when available. When the refusal uses runner
recovery guidance, `failure.recovery` carries the recovery details. A `prepare`
pool claim lists just the refusal detail among its skip reasons.
`check --installed-app` also refuses `DEVICE_BUSY`, instead
of reclaiming, a dead holder whose run created the simulator, because that run's
cleanup can delete the simulator and the installed app. Every holder records its HOME, and the refusal names
`HOME='<holder home>' qaren cleanup <run-id>`, which recovers it from any session.
A device, native-build or USB lock whose holder is proven dead (its process gone or
replaced, as after a reboot) and whose run record (`run.json`, or a native suite's
`suite.json`) under that HOME does not exist is released by the next claim, since no
cleanup can run for it; a run directory without its record, such as one claimed just
before the holder died or re-created by an orphaned build writing its output, does not
count. Before a native build, an `expo run:android` that also serves Metro, or a native
suite is let past its start gate, its process group is recorded in the holder, as is a
`qaren` process's own group when it leads one; that group must also have no live members, otherwise the refusal names the lock
and the `pgrep -g` check to wait on. The iOS native-build lock and shared
`native-build-slot` additionally
require that group to have been recorded before the next claim releases it: its
holder may have died after starting a build it had not yet recorded, so such an
orphan is kept until an explicit `qaren cleanup <run-id>` for that run releases it. A `qaren` group whose leader pid now belongs to
another process is not checked, since a reused pid proves its old group is gone. `qaren cleanup <run-id>` for a run with no
`run.json` releases that run's locks under the same proof, and the receipt of a run
that released an orphaned lock notes it.
Do not delete locks to bypass unresolved ownership.

A failed iOS `check` walk is held for inspection. After the app was admitted, an uncancelled `FAIL` or
`TARGET_*` or `PRESS_NOT_REGISTERED` refusal reported by the core (not one QaReN synthesizes after a deadline kill or a
missing result) is eligible. Teardown still attempts build, core, runner-driver and recorder cleanup,
observes runner-host absence and releases the build lock under the normal ownership gates.
It skips stopping Metro (`metro=held: …`), skips any armed simulator
stop, and keeps the device lease (`device_lease=held: …`). Teardown never terminates the app,
so if it is still running it keeps its live Metro; the hold does not restart an app that already exited. `run.json` and the receipt record `held` (`since`, `reason`, `retained`), the `end`
event carries `held: true`, and the record stays in the walking phase. `qaren status <run-id>`
reports the hold beside its live probes, and `qaren doctor --device <udid>` adds the holding run
to the `ios-lane` row. The hold ends with `qaren cleanup <run-id>`, or with the next run on that
device, which reclaims the dead holder through the same cleanup. Holds do not expire.
The receipt's top-level `next_action` is `qaren cleanup <run-id> --json`.
Its `failure.next_action` keeps the plan edit or repeat guidance first, followed by
the retained resources, `qaren status <run-id>` and `qaren cleanup <run-id> --json`.
For an [uncertain outcome](#uncertain-outcome-reasons) without runner recovery,
both next actions are that failure's review guidance, which names the resources
the run recorded for inspection, `qaren status <run-id>` for their current
status and, after the review and only with the user's OK to end the hold,
`qaren cleanup <run-id> --json`.
If runner recovery is required, the recovery instructions take precedence as
described above.

`--hold` and `--no-hold` apply only to `check`; `pr` always uses normal teardown and rejects them.
Android never holds; `--hold` there adds the receipt note `hold unsupported on android`.
Passing runs, cancelled runs, failures before admission, deadline kills and other refusals
use normal teardown. For eligible failed iOS checks, precedence is:

| Setting | Effect |
| --- | --- |
| `--hold` / `--no-hold` | Hold or tear down, overriding everything below; both together is a usage error |
| Non-empty `CI`, a `## Cleanup` plan heading, or `--shutdown-device-on-exit` | Normal teardown |
| `QAREN_HOLD_ON_FAIL=0` | Normal teardown |
| `QAREN_HOLD_ON_FAIL=1` or unset | Hold |

A held Metro keeps its port; another run using that port refuses `METRO_PORT_OCCUPIED`.
For iOS Metro startup options, verified loopback readiness and bind refusals, see
the [launch readiness contract](#ios-simulator-lifecycle); Android runs keep
their `adb reverse` path.

The iOS runner's XCTest result bundles under `Logs/Test` in both its local
DerivedData and current-version prebuilt cache are removed after successful
runner stop or reap and before a new runner launch, because XCTest's own
activity log records the text of fields it queries, including typed values.
`Build/Products` is preserved for warm launches. If the core is hard-killed on a
simulator run, bundles can remain on disk until the next runner launch performs
this cleanup.

After a [physical iPhone run](#on-a-physical-iphone), normal teardown and
`qaren cleanup <run-id>` also check the team's `Logs/Test` folder, once the
run's core is proven gone and no `xcodebuild` on this Mac drives that iPhone.
After a killed run, the next check on that iPhone is refused with `DEVICE_BUSY`
and names the `qaren cleanup` command that deletes the log. The receipt's `iphone_runner_log` cleanup leg says what
happened. `removed` means a leftover log was deleted, `absent` that none was
left, and `unresolved` that it may still be there, with the reason. QaReN
deletes only that folder in its own runner folder, and refuses when the folder
or one above it, up to the runner folder, is a symlink. An unresolved log keeps
the device lease; fix the named cause, then `qaren cleanup <run-id>` retries.
The folder is shared by all runs signed by the same team.
Cleanup looks in the runner folder the check used, including one set with
`QAREN_NATIVE_RUNNER_ROOT` or `QAREN_ROOT`, whatever the cleaning shell has set.

Apple's test automation logs the value of a field it reads or types into,
including a private `Fill` value, and the simulator's own system log records it
unredacted (measured on iOS 26.5). That log store is
`var/db/diagnostics` under the simulator's data directory, which QaReN reads
from `dataPath` in `xcrun simctl list -j devices`, and checks before removing
anything. For pool claim and cleanup removal, including retry and lease
retention when removal fails, see the [iOS simulator pool](#ios-simulator-pool).
Every run on a pooled or borrowed simulator gets a `simulator_log` cleanup
leg in its receipt saying what happened. `removed` means the store was deleted;
`absent` means it was already absent or its cleanup had completed; `kept`
means no removal was attempted (including a pooled run that never armed its
stop); `refused` or `unresolved` means removal was not proven. Temporary
simulators, including `--new`, have no separate log leg: their `simulator`
cleanup leg reports deletion of the whole simulator instead.
Every `check`, `pr` and `prepare --device` run borrows its simulator and keeps
its log (`simulator_log: kept`), even if QaReN originally created that simulator,
unless a `check` or `pr` recorded the removal request when
`--shutdown-device-on-exit` armed its stop: that run
removes the simulator's whole log store, with the entries of every other app on it,
after the proven shutdown (`simulator_log: removed`, or `absent`). When reporting
the pending request from the record, including a run held for inspection, the leg
is `unresolved: log store retained with the simulator`; a cleanup attempt can
instead report the specific removal failure. The proof of `Shutdown` is not exclusive
control: a person or another tool can boot the simulator between that read and the
removal. A store that cannot be removed ends `qaren cleanup` as failed; a `check`
keeps its verdict and names that cleanup as its next action.
`qaren doctor --device <udid>` prints guidance for clearing the borrowed
simulator's log; it removes nothing.

### Saved blocks

Each `###` block in a saved plan maps to `.qaren/actions/<slug>.yaml` (existing
`.yml` files keep their extension). Editing a plan line re-walks only its block;
editing a title starts a new block. A checkout keeps one platform's copy per block,
and plans that share a title share that block file.

Open a block that continues a journey with `starts on: <testID or text>` before its
steps. The value is literal, with optional quotes, and becomes the block's first
wait in the ledger and saved YAML. On a fresh walk and replay, QaReN waits up to
15 seconds for that screen before acting; an absent start refuses at that line with
`failure.code: BLOCK_START_MISSING` and exit code 4, without dispatching the block's
actions: reach that screen before this block or re-record it. Uncertain visibility
retains its screen-evidence refusal instead.

When a system dialog is in front of the app as that wait ends, such as a permission question or a link
question an earlier run left open, QaReN cannot tell whether the start is behind it. The refusal keeps
its code and exit code, carries subreason `system-dialog-in-front` and names the dialog by its title, or
on Android by its first text. Where screen text is [withheld](#input-value-masking), the reason stands in
place of those words. QaReN presses nothing: answer or close the dialog on the device, then run again. If
the dialog opens in every run, put a block with a dialog step, such as `Dismiss the dialog`, before this
one; [navigation-only mode](#navigation-only-mode) and a physical iPhone answer no dialog, so the advice
leaves that out there.

Previously saved blocks with this declaration walk once and save the leading wait.

A plain Scroll that [stayed unproven](#occluded-taps-and-focus) does not keep its
block from being saved. A replay scrolls and judges it again.

Block IDs come from their `###` titles; a headingless block uses the plan's `#`
title, or `plan` when absent. The [parser's `slugify`](../qaren-core/src/qa/plan.ts)
lowercases the title, replaces runs outside `a-z` and `0-9` with hyphens, trims
edge hyphens and uses `plan` if empty. A title with letters of a non-Latin script adds a
hyphen and the first 16 hexadecimal characters of the SHA-256 of its lowercased words, so
`Вхід` and `Оплата` name different blocks. Blocks saved from such titles under the earlier
name are not read again: the block walks once and saves under its new name. If
`loginBlock` in `.qaren/config.yaml` names the old block, point it at the new name first;
then the old file can be deleted. A plan saved in `.qaren/plans/` under a non-Latin title
also gets a new file name. Slugs within the
[action-store length limit](../qaren-core/src/domain/path-safety.ts) stay unchanged.
Longer slugs use a prefix followed by a hyphen and the first 16 hexadecimal
characters of the full normalized slug's SHA-256, fitting that same limit.
The title stays unchanged; the filename, M7 `id`, `plan` header and replay lookup
use the same bounded ID. Existing valid actions are not renamed. Duplicate full
normalized slugs or distinct titles producing the same bounded ID refuse the
whole plan during preflight, before device allocation or action writes.

New files for passing `###` blocks use `<app>/.qaren/actions/<slug>.yaml`, where
`<app>` is the directory holding `.qaren/config.yaml` (with an external `--config`,
the checked working tree). The file is a Maestro-shaped action: each plan line as a
comment, then the commands with the exact `testID` (or, without one, the label) the
step used. On the next run a block whose plan lines, platform, app and
[runtime input](#runtime-inputs) policy are unchanged is replayed by those stored identities through the same walk, without Jev for quoted
targets or literal checks, including [absence checks](#absence-checks) stored as
`assertNotVisible`; phrase checks still ask Jev. A quoted Wait or scroll-until
whose quote is not the stored identity itself is judged by the quote, as in a
walk: other words in the stored element fail the line, and the same words under
another testID pass it. In a saved login block that includes `starts on:`. Quote
the testID when the words may change, such as translated text or the label of a
field that gets a value. An iOS presence Wait that quotes a field's testID still replays by
that field's `-pressable` wrapper, so a button whose testID is the quote plus `-pressable` passes it on other words too; `Wait until "…" is visible` checks the words. For every other line, an ambiguous stored
identity refuses `TARGET_AMBIGUOUS` without re-walking, and one that no
longer resolves before that step authorizes any mutation re-walks
the block from that line; earlier completed steps are kept. The exception is the
run's first Tap on Android when its stored identity is absent from a launch screen
that shows neither it nor the authored text: that step waits for its stored
identity, as [Step recovery](#step-recovery) describes, and re-walks only to start the
[saved login](#late-login-screens). A stored wait that looks for its identity
first polls its full budget and such a scroll-until first uses its drags; a
scroll-until that stops sooner, such as at an app's alert or a sideways list it
cannot drag, ends there. The re-walk follows only if the identity
never appears and the step has not authorized a mutation. Once that step authorizes
a mutation, its selector failure is terminal; recovered selector misses follow
[Step recovery](#step-recovery). On PASS only the commands under that
line and later ones are rewritten, and every `✓` comment stays byte-identical. A failing check is a FAIL and
is never re-walked or rewritten. Timeout recovery remains deferred (see
[Step recovery](#step-recovery)); app-process changes stay terminal. A failing block is never saved;
earlier passing blocks remain subject to the [React coverage contract](#check-a-plan).
A step without a `testID` or label, a phrase wait, or a literal fill into a secure or private input or through
[keyboard fallback](#fill-verification-and-keyboard-fallback) leaves the block
unsaved and the ledger says why without naming any value. A [runtime input](#runtime-inputs)
fill can be saved in those private or fallback paths when it has a stored selector,
which is the bound field's testID, even for a passing `UNVERIFIED_FILL`
row; the remaining persistence checks still apply. Planned fill literals
also undergo the [shared masking rules](#input-value-masking), so a protected
literal withholds a newly discovered or patched block even for an ordinary input.
A previously saved block with a literal fill replayed against a now-private
input also reports withholding without rewriting or deleting the existing action.
Discovered or patched block writes are deferred until the walk finishes. Values
preclassified from the plan or protected by private observations or keyboard
fallback anywhere in the same run are checked under those rules.
A matching block title, header field, raw comment, fill
literal, literal assertion or stored selector withholds the block rather than
rewriting its bytes, including matches to filled-secret fragments, compared as typed, under
the [shared masking rules](#input-value-masking). Runtime input values match whole for
these persistence decisions; partial echoes alone do not withhold a block, while
output masking still covers fragments. Structural plan numbering is
excluded from matching. The final serialized YAML check matches complete
protected values; generated command syntax does not enable fragment withholding.
The value-free reason is
`contains a protected value` in `blocks_not_saved`, including when the
value was observed rather than typed. Existing saved actions are not removed.

For quoted waits and scroll-until steps, a testID is stored only when exactly one
captured element carries it, including offscreen elements in that count and
excluding React-only twins of a native element carrying it. A shared
testID falls back to unique literal text evidence; without either unique identity
the block remains unsaved. A stored text selector must pass the
[literal-evidence rule](#plan-checks-and-screen-evidence) and match exactly one
visible witnessed identity. A control and its sole same-label text descendant
count as one identity, even with different rectangles; distinct controls remain
separate. Same-label siblings remain distinct even when their frames are
identical. Only proven ancestor/descendant text echoes collapse; matching labels
and frames alone do not establish one identity. An unidentified nested native
`StaticText` collapses into its parent text when label, value, frame, enabled,
hittable and secure facts agree; without presence evidence it also requires a
nonempty label and a positive frame. An identified child collapses only with
presence evidence and the same identifier as its parent. With presence evidence,
presence status and label source must agree too. Excluded labels cannot supply a
fallback witness. Discovery keeps preferring a unique testID for an eligible
text match. An ambiguous text target without a unique testID
can satisfy discovery but leaves the block unsaved; replay follows the
ambiguity refusal above. A testID that a replayed press, wait or scroll looks for resolves
to its one native element even when a React-only element shares that testID, and
duplicate counting and stored-testID fills follow the [targeting rules](#check-a-plan).

Replay requires the canonical block format emitted by
[`serializeBlock`](../qaren-core/src/qa/blocks.ts); edited or incompatible files
take the discovery path. Before overwriting an existing action, saving requires its
`plan` header to match the block ID and its full normalized title to match the incoming
title, using the normalization described above before length bounding. A colliding
short and long title therefore leaves the existing file byte-identical; same-title
patches remain allowed. A collision or unsafe corpus leaves the passing block unsaved
with a reason in `blocks_not_saved`.
Saving holds the existing action-write lock across extension selection, title ownership
checking and publication, so concurrent saves of colliding titles preserve the winner's
file. Both `.yaml` and `.yml` identities share this lock.

The ledger's `path` is `walk`, `replay` or `replay→walk@<line>` (the first re-walked
plan line), and each block reports `source` `discovered`, `replayed` or `patched`. The
receipt lists `blocks_written`, `blocks_not_saved` (block and reason), `hints`
(`code` and `text`, also printed to stderr; see the
[reusable sign-in example](#reusable-sign-in-example)) and, as a
diagnostic that never changes the verdict,
`worktree_drift`: app-root paths whose `git status` changed during the walk, outside
`.qaren/actions` and excluding untracked watchman sync cookies. This status-only
diagnostic is separate from the
[candidate provenance check](#candidate-provenance), which can fail the run.

On Android, the first time a top-level Tap whose plan line quotes its target is
refused as `TARGET_NOT_FOUND` or `REPLAY_SELECTOR` before it authorizes anything,
QaReN emits one value-free `press-selector-miss` note for that line's
operation in that pass (`walk`, `stored` replay, or the `repair` re-walk at the
missed line), even when a later read in the step passes. It names the deciding
observation, its front, presence mode, native and React acquisition coverage (as
the failure receipt reports it), whether a held read decided, the selector kind
and whether the stored and authored quotes agree. It also records
the raw native and joined ID counts for the decision operand, the React-only ID count
and the identity count left after twin, wrapper and reach exclusions, each as `0`,
`1`, `many` or `unknown`. For a single identity it adds that identity's action-view
membership, both disabled bits, hittability and offscreen state. For a stored testID
with an authored quote it adds the quote's same-read decision in memory
(`selected`, `scroll`, `absent`, `unavailable`, `ambiguous`, `needs-provenance` or
`unassessed`); that decision is never used to tap. When a pass builds a failure
summary, `press-selector-report` pairs the deciding observation with the one
`failure.screen` describes. They can differ. A `stored` report describes that
failed replay pass even if the repair succeeds and the run passes.

Neither note carries a ref, selector, label, value, frame or count of characters.
Neither changes the verdict, retries or saved bytes. Runs with any
[runtime input](#runtime-inputs) emit neither note. Even without runtime inputs,
privacy filtering can mask a note's prefix or fields in `logs/core.log`, for
example when a later Fill uses the literal `press` or `false`. A missing prefix
or masked field does not prove that the Tap never missed.

The receipt's `ledger.blocks` counts `replayed`, `patched` and `discovered` blocks.
For blocks reached by the run, the local report prints, for example,
`Replayed 1 of 3 blocks (33%); patched 1; walked 1.` The percentage rounds down;
on a failing run the denominator includes only blocks reached, including the failed
block. The PR comment reports only `blocks replayed 1/3` under Run details. With no
blocks, neither report prints a replay figure.

Block names in final ledger rows, block results, reports and `blocks_not_saved`
withhold the whole displayed name as `•••` when either the original title or
its slug matches a protected value. Machine fields `blocksWritten` in the core
result and `blocks_written` in the receipt retain canonical slugs for file lookup and PR
block preservation; replay identifiers also remain unchanged.

`qaren actions list [--json]` and `qaren actions show <slug>` read the
action corpus of the current directory. Both `.yaml` and `.yml` are supported;
existing files retain their extension when patched. A slug with both extensions
refuses inspection and is not overwritten by `check`. These inspection commands
accept the verified main-copy corpus link described below and refuse other corpus
links and symlinked action files. Inspection header validity and defaults follow the
[core header parser](../qaren-core/src/domain/reusable-action.ts); `list` skips
invalid headers and `show` refuses them.
Both commands mask values from the invocation's `QAREN_INPUT_` namespace in stdout,
including values not required by a plan. With nothing to list, the plain output is one line saying so; `--json` prints `[]`.

Saved-block reads, replay, writes, CLI inspection and PR block preservation normally
use a real `.qaren/actions` directory. Except in the worktree `qaren pr` makes, a linked Git
worktree may instead link that directory directly to an existing real
`.qaren/actions` directory in this repository's main copy, at the same
app-relative path. Git must prove that both copies share the same repository;
another clone, another app path, a chained or dangling link, a link in a `.qaren` folder
that is a Git repository of its own, or an ancestor link
that escapes the expected main-copy path is refused. A directory alias is accepted
when its canonical target matches that path. `.qaren` itself and individual action files must not be
symlinks.

The link counts only while Git does not track it in that worktree. A link that Git
tracks, committed or only staged, belongs to the checked-out branch and is not used.
With such a link `qaren check` still walks the whole plan, but it replays no block, saves
none and reports `SAVED_BLOCKS_NOT_USED` on the receipt, as it does for any other refused
link that kept a run from using saved blocks; `qaren doctor` warns about the link before a
run. It cannot replay a configured login block either, so a plan for a signed-in
app fails at the sign-in screen when the app is signed out.

Reads, replay and writes use the accepted main-copy corpus, so saved
blocks and patches are shared with the main copy. Main-copy link refusals identify
a missing main-copy directory when verified; otherwise they report that the direct-link
proof could not be verified. They recommend a real directory or the supported
direct link. The [action store](../qaren-core/src/domain/action-store.ts)
owns these checks and detects replacement of the link or corpus during an operation.

To share saved steps, first keep the blocks in the main copy's real actions
directory. When the linked worktree has no `.qaren/actions`, create the link from
that worktree's app directory:

```bash
ln -s /absolute/path/to/main-copy/app/.qaren/actions .qaren/actions
```

Keep this link out of commits. If it was committed, and you want this worktree's checks to
use and change the main copy's blocks, stop tracking it from the app directory, which
leaves the link in place:

```bash
git rm --cached .qaren/actions
```

Use the same app-relative path in both copies (omit `app/` for a root app).
QaReN does not create this link automatically; a real local actions directory
keeps blocks local. Separate clones cannot use the link: commit the blocks to
share them between clones.

In its own worktree, `qaren pr` follows no such link: it replays and saves blocks only in
a real `.qaren/actions` directory there. It never replays a block of the checkout it was
started from, and saves none there. With a login block configured, it reads that checkout's
login block only to compare the inputs it declares, as [Runtime inputs](#runtime-inputs)
says; a link that Git tracks there counts as no login block. It refuses a pull request
that commits `.qaren/actions`, or a folder above it, as a link, before the build:

- with a login block configured, every such link, with `CORE_REFUSED`;
- otherwise a link that leads out of the worktree or to nothing, with
  `CANDIDATE_PATH_INVALID`.

When `.qaren` or `.qaren/actions` is a link that is not refused, or becomes a link during
the run, the run replays nothing and saves nothing from then on, and lists its new blocks
in `blocks_not_saved`.

PR runs copy saved blocks to the run's `blocks/` directory with their original
extension and bytes. See [Test a pull request](#test-a-pull-request) for branch
writeback validation and fallback comments.

On iOS the walk also fails `APP_PROCESS_CHANGED` when the app's process changes between
captures (a crash or restart), or a snapshot or platform-presence capture reports
`app-not-running`. Generic platform-presence runner failures retain the
`NATIVE_CAPTURE_UNAVAILABLE` refusal. An initial capture that does not report the process
refuses `APP_PROCESS_UNKNOWN`; a runner built from an older checkout needs a rebuild
(`RN_RUNNER_BUILD=local`).

<a id="android-process-check"></a>
On Android a capture names no process, so QaReN asks for it beside each capture
with `adb shell pidof <app id>` on the run's device. A call may take one second at
most and never longer than the step has left. Its time does not make the captured
screen older, but it is part of the step's time: slow calls can leave a Wait fewer
looks at the screen. When the walk is admitted, QaReN notes the process or processes
that run the app; a short-lived child process that carries the app's name is left
out, and an app open in two profiles keeps both. From then on:

- While every noted process is still there, nothing happens.
- When none is there any more, or two readings one second apart find nothing, the
  app crashed or restarted. The walk fails with exit 1 and `APP_PROCESS_CHANGED`,
  and the video is not published. The failure stands on the first line the app was
  not proven to be the same at. If later lines ran before QaReN could tell, it
  names the range, such as `between line 6 and line 9`.
- When a reading fails, or only one of two profiles is left, the next reading
  decides. If the walk ends without one, QaReN reads again for up to about 6
  seconds. If that settles nothing either, the verdict stands, an
  `app-process-unproven` event names the first unproven line, and the video is not
  published.

A plan that restarts the app on purpose says so with
[`Wait for the app to restart`](#restart-the-app-on-android); from that line on the new
process is the one noted.

When the process changed or stays unproven, no block that reaches that line or a later one is saved.
Android can also end an app itself, for example after a permission is revoked or
while another app is in front; the check fails then too. If the processes cannot be
read when the walk is admitted, the whole walk stays unproven in the same way. A
[`--continue-from`](#continue-a-check-on-the-kept-app) walk keeps its own, stricter process check,
which leaves out the same child processes.
In a [named mock scenario](#launch-in-a-named-mock-scenario) such a change refuses `MOCK_SCENARIO_LOST` instead, at the
step that met it, and the video is withheld.

If nothing runs under the app's package name because the app sets
`android:process`, the video is never published. If only a service runs under that
name, the service's normal end reads as a crash.

### iOS runner

The simulator shows `QaReN` (host) and `QaReN-Runner` (test runner); both remain
installed in 2.0.4. The native source package is now `qaren-ios-runner`.
For pre-2.0.4 source directories, see the [runner migration guidance](#android-runner).

### Android runner

The emulator lists the runner as `QaReN Android Runner`; its package id is
unchanged, so 2.0.4 updates an installed runner in place. The native source
package is now `qaren-android-runner`. Old build output under
`packages/rn-android-runner/` can be deleted.

For either platform, old `rn-fast-runner` (iOS) and `rn-android-runner` (Android)
directories cannot supply this version's runner. If startup reports a pre-2.0.4
runner directory, [update the installed release](../../README.md#keep-it-working)
or use a fresh source checkout. Unset stale `QAREN_NATIVE_RUNNER_ROOT` or
`QAREN_ROOT` overrides if they point at the old layout; no compatibility alias
or shim is provided.

### Recovery test settings

`QAREN_RECOVERY_FIXTURE` is reserved for developer checks of the Test App
(`com.rndevagent.testapp`). If the variable is present, even empty, `check`
refuses any other app with `FIXTURE_ENV_OUTSIDE_TEST_APP` (exit 4) before
reading the plan or selecting a device. Unset the variable to run normally.

On the Test App, a valid setting allows one local driver check at the first
reader launch. Without a matching response within 200 ms, Core passes no
fixture settings to readers and creates no recovery history. The driver is
not part of the installed runtime.

An authenticated run records transport attempts and outcomes in
`recovery-sends.jsonl` and watchdog timing in `recovery-watchdog.json` in the
private run directory. The CLI chooses the destination, not an inherited
`QAREN_RECOVERY_LEDGER`. These files include reader receipts, operation and
command identifiers, and timing, not command arguments or screen values.
A missing outcome does not prove that the action never ran. Neither file
changes the plan verdict.

### Native action receipts

Both runners advertise `ACTION_RECEIPT_V1` in `/health`. Each authenticated
reply includes one `Qaren-Receipt` header of at most 1,024 ASCII bytes. It
contains no screen text, input values or command arguments. The reader counts
native calls, not successful plan steps: a single command can send several
inputs, and a completed input does not prove that the app changed.

The header starts with `1;` and separates fields with semicolons:

- `g` is the runner instance UUID, `p` the process ID and `b` the process
  start time (Android kernel ticks since boot, iOS epoch microseconds).
  `unknown` for the instance or `0` for the start time means the reader could
  not prove its identity.
- `s` and `r` count requests started and replies prepared, including this one.
  `d`, `t` and `x` count declined actions or interruptions, execution timeouts
  and rejected requests. `u` and `v` mark request receipt and reply preparation
  in monotonic nanoseconds (Android elapsed realtime, iOS raw uptime).
- A primitive with at least one attempt adds `kind=intent,ok,fail`, for example
  `tap=1,1,0`. Only these triples use lowercase base 36 to bound header size.
  Scalar numbers use decimal.

Replies before authorization carry only `1;rejected;p=0`, with no live process
or counter data. A `status` reply has its own current header. When the journal
retained a result, `data.fromJournal` is `true` beside the original `data.result`.
The header does not change how QaReN decides whether to retry a command.

### Saved plans

`qaren check` keeps a fully passing plan in the app's `.qaren/plans/`, and `qaren plans [--json]`,
run from the app directory, lists each `.qaren/plans/*.md` file with its `#` title, `###` block
titles and the platforms it is flagged broken on. Titles are read as a run reads them: HTML
comments are ignored, and blocks come only from the `## QA` section when the file has one. A
numbered step or check before the first `###` lists the unnamed block, named after the `#` title,
else `plan`. Listing skips symlinked and unreadable or non-UTF-8 files, refuses a symlinked
`.qaren` or `.qaren/plans`, and masks `QAREN_INPUT_*` values. With nothing to list, the plain output is one line saying so; `--json` prints `[]`.

The saved file is a canonical copy built by the core, not the draft's bytes: the `#` title if any,
`## QA`, the [`requires app` line](#test-an-installed-release-build) if any, then each block's
`###` title and raw plan lines in order. Prose, comments and other
sections are dropped; the kept lines are unchanged, so block slugs and plan hashes match and saved
blocks keep replaying. The name is the slug of the `#` title, else of the first block title. Every
saved line passes the same privacy check as a [saved block](#saved-blocks); a hit, or a literal
fill into a private input, withholds the whole file with a value-free reason, and the CLI also
refuses a copy containing a `QAREN_INPUT_*` value. Writes are exclusive: a file that matches once
its `qaren:broken` marker lines are ignored reports `unchanged` and keeps its markers, a different
plan takes the next free suffix (`-2` to `-99`), and no file is overwritten.
A plan run from `.qaren/plans/` is never saved again, and `qaren pr` never saves. A PASS with
unproven Scroll steps saves the plan like any other PASS.

A `check` of a file in `.qaren/plans/` flags or clears it only when the candidate has no local
changes (saved blocks and saved plans excluded) and `HEAD` is the commit of the local `refs/remotes/origin/HEAD`, which
is never fetched. Only a definite step failure flags: a check judged `fail`, a waited or
scrolled-to target that never appeared, a named target with no matching element, or an action that
dispatched cleanly and left the screen unchanged. It adds `<!-- qaren:broken <platform> -->` at the
top. Any other FAIL reports `not_marked` with `not a definite step failure`: an uncertain check
(`CHECK_UNSURE`, or one bounded by privacy or missing evidence), an unverified mutation, a system
dialog in front of the app, an empty screen, a target identity that no longer resolves, an
unavailable judgment service, a dispatch, capture or runner error, a synthesized core failure or an
older core's ledger. Refusals, candidate drift and cancelled runs never flag. A PASS removes that platform's marker. Markers are
comments, so a flagged plan still runs. A bare
`<!-- qaren:broken -->` counts as broken on every platform and is left for you to remove. A file
whose plan lines were edited during the run is left alone; marker lines another platform's run
added meanwhile are kept, so concurrent iOS and Android runs both keep their marker.

The receipt's `recipe` field reports `{outcome, path?, reason?}` and stderr prints
`plan: <outcome> <path or reason>`; neither changes the result or exit code. Outcomes are `saved`,
`unchanged`, `flagged`, `cleared`, `not_saved` (`disabled`, `pull request run`, a privacy reason,
`contains a runtime input value`, `contains an Answer step`, `contains an Open link step`, `unsafe .qaren/plans`, `could not write`, `too many variants`)
and `not_marked` (`disabled`, `local changes`, `not the default-branch commit`,
`default branch unknown`, `not a definite step failure`, `changed during the run`, `could not write`). A
draft run that does not pass has no `recipe` field. Set `savePlans: false` in `.qaren/config.yaml` to turn off saving and
flagging; listing still works. Saved files stay untracked until you commit them, and for an app
nested in its repository they do not make the next run's candidate dirty.

### Step recovery

Selection-proof refusals bypass step recovery; follow the
[press evidence contract](#occluded-taps-and-focus) before retrying.

An [absence check](#absence-checks) runs no step recovery. Its target still counts as a
later target for the steps before it, so their recovery does not dismiss a surface that
shows it.

The first top-level Tap or Fill of a run gets one bounded wait for a quoted
target that is absent while the screen is still loading; a passing login replay
re-arms it for the step it retries, or for the next Tap or Fill. The first Tap or
Fill consumes the allowance even when its target is already present. Ordinary
retries, later blocks and replay falling back to a walk do not re-arm it; a saved
step hands its unused allowance on, as [below](#saved-first-step-wait).
App-process changes remain terminal. Recovery runs first; when it has nothing to
do and the step has not dispatched, QaReN polls
captures every 500 ms for up to 15 s from the step's start and acts from that fresh
capture. Tap requires a full label or testID match (never a segment of a merged
label); Fill keeps its ordinary exact identities, including input placeholders.
A field that only React lists does not end a Fill's wait, unless the Fill can type
into it with the keyboard. On iOS it can when one pressable wrapper stands for the
field, or when React reports the field focused while the keyboard is up; the wait then
ends at once. If any other such field is still React-only when the wait ends, the Fill
fails `TARGET_NOT_FOUND`. When the login screen shows beside such a field, the wait ends
at once and the saved login can start. A Fill whose first look already finds a
React-only field gets no wait on iOS, and neither does a saved Fill on Android.
Disabled, ambiguous, off-screen, stored-selector and described targets keep their
existing resolution and recovery behavior without this wait, apart from the saved
first Tap and Fill below. Polling is never
repeated by an ordinary retry, and recovery does not renew its deadline.
A read whose only gap is dropped nodes is read again inside the wait; drops that
last longer than the retry window end the step with
`NATIVE_SNAPSHOT_INCOMPLETE` and the node, dropped and read counts.
A target that never appears fails
`TARGET_NOT_FOUND_AFTER_LAUNCH`, with the screen-change count from the presence
read when it saw any (when an [Open link line](#open-an-app-link) passed before the step,
`TARGET_NOT_FOUND` with a reason that names "the link at line N" and the ordinary
not-found suggestion instead), and a suggestion to insert a `Wait for` the target before
that line, or move an earlier wait to an element that renders with it. A link-shaped
target, such as a Fill placeholder of `https://`, gets the ordinary not-found suggestion
instead. See [row timing](#row-timing) for the measured wait duration.
When the wait's last read shows the login screen, the step first starts the
[saved login](#late-login-screens).

A saved block's first Tap on Android waits for its own stored identity. When the
stored test id or label is missing from the step's first read, and that read shows
the app with neither the stored identity nor the line's quoted text anywhere on
it, no login screen and nothing recovery would dismiss, the step does not re-walk
its plan line. It takes the launch allowance for the stored identity alone: a
capture every 500 ms until 15 s after the step started, at most 31 polls, ending
early only on a read where the stored identity matches whole (test id to test id,
label to whole label). For a block that stored a test id, a control with the same
label and another test id neither ends the wait nor receives the Tap.

- The matching read is decided with every ordinary check, and an ordinary scroll
  into view still happens before the Tap. Any refusal from then on is final.
  Immediately before the Tap the stored identity is resolved again on the read the
  Tap is sent from; when that read no longer selects the same control, the step
  refuses with `TARGET_MOVED_BEFORE_DISPATCH`, `REPLAY_SELECTOR` or
  `TARGET_AMBIGUOUS`.
- The step sends at most one Tap. Once that Tap is authorized, a runner refusal
  before any input, such as `FOCUS_TARGET_OCCLUDED`, ends the step with no
  clearance scroll, dismissal or second Tap, and a Tap whose delivery cannot be
  confirmed fails `ACTION_OUTCOME_UNCERTAIN` and is not sent again.
- Every end of the step is final: the plan line is not re-walked, the saved block
  is not rewritten, nothing is dismissed, the app is not brought back to the front
  and the runner is not restarted. A deadline without a match fails
  `TARGET_NOT_FOUND_AFTER_LAUNCH`; a read with anything but the app in front fails
  `TARGET_NOT_FOUND` with a reason saying another surface was in front; a refused
  read, screen evidence, an error screen, a changed app process or a development
  overlay keep their own result and code, for example `NATIVE_SNAPSHOT_INCOMPLETE`
  with its counts. The one exception is a deadline whose last read shows the login
  screen with neither the stored identity nor the line's quoted text on it. The
  [saved login](#late-login-screens) then runs, and the plan line after it. If the
  login does not start, the step fails as at any deadline and taps nothing.
- On the deadline, when the last read the step accepted shows the line's quoted
  text whole on another control and the stored identity nowhere, the suggestion is
  to re-record the block if that control is the step's target now. Otherwise the
  ordinary not-found advice applies; no screen value enters the suggestion.

The cost of this wait: a saved block on a screen that stays blank or out of date
now fails after up to 15 s instead of re-walking at once, a control the app
renamed or replaced fails on this line instead of being repaired (re-record the
block), and another surface in front or a stopped runner ends the step instead of
being recovered.

<a id="saved-first-step-wait"></a>
A saved first Fill, a saved first Tap on iOS, and a saved first Tap on Android
whose first read did not allow the wait above fall back to the plan line when the
stored selector misses. The unused launch allowance goes with them and keeps its
start time. The plan line first takes its ordinary looks: at once, after a
declined prompt or a dismissal, and for an Android Fill once more after 500 ms.
Then the wait begins, and only the stored test id or label, matched whole, ends
it. A control with the plan's text and another test id does not end it and
receives nothing. When the wait ends without the stored target, the step fails
`TARGET_NOT_FOUND_AFTER_LAUNCH` or, on a login screen, starts the
[saved login](#late-login-screens) before the plan line acts again. Such a step
therefore fails up to 15 s after it started when its target never appears.

Every top-level Tap or [Open link line](#open-an-app-link) that passes arms the same
wait for the next top-level Tap, because the screen it opens can still be loading
when that Tap looks for its target. That Tap consumes the allowance even when
its target is already present.
The steps between them leave it: a Wait, check, scroll, Back or dialog step, and
also a Fill, which neither takes this allowance nor arms it. When the launch
allowance is also armed for that Tap, for example after a login replay, the
launch allowance applies and its own outcome stands. When the Tap's quoted
target is absent on a read taken with the app in front, recovery runs first, and
when it has nothing more to do and the step has not dispatched, QaReN polls
captures every 500 ms. The deadline is 15 s after the step's first attempt
started: no poll capture starts at or after it, and a capture that completes
after it is not used. Recovery's own reads count against it, a retry does not
renew it, and the poll can end sooner, as the launch wait's can, when a matching
capture cannot be completed within its own use window. A target that is present
on the step's first read adds no capture and no pause. The matching rules and
the excluded target classes are those of the launch wait above, with these
differences.

- Recovery's finding decides whether the wait opens. It opens in three cases:
  recovery read the whole app screen and found nothing it would dismiss;
  recovery dismissed an interruption earlier in the same step and its latest
  read found nothing more; or recovery recorded nothing, for example because its read
  showed a system dialog that the plan's next line answers, which it leaves
  alone (the wait's first read then usually shows that dialog and ends the wait
  with the surface reason below). In every other case the step fails at once
  with the reason and receipt it has without the wait: when recovery's latest
  read in the step saw this step's target or a later planned item's target,
  found a decline control it could not tie to a separate surface, or was
  incomplete; when recovery withheld a dismissal because the previous Tap may
  have opened the screen; or when it added an explanation to the reason, such
  as that it could not read the screen's presence evidence. When the wait opens,
  recovery's "nothing it would dismiss" record is not kept on the row, because the
  wait's own reads then supply the failure's screen; a dismissal record stays.
- The poll reads the app only. A refusal decided with a system dialog or another
  surface in front is not polled. When a poll capture is admitted with anything
  but the app in front, such as a system dialog, the wait ends: the step fails
  `TARGET_NOT_FOUND` and its reason includes "another surface was in front of the
  app while the step waited for it after the Tap at line N", or "the link at line
  N" when an Open link line armed the wait. The same end
  applies when a poll read is refused for a development error overlay with
  `DEV_REDBOX_NO_SAFE_DISMISS`; an overlay refused with
  `DEV_REDBOX_ACTION_UNCERTAIN` (after anything was sent for this step, a
  recovery dismissal included, or after a post-action overlay was accepted
  earlier in the run) stays terminal as it is.
  Nothing is sent to that surface and it is not dismissed. A capture the runner
  refuses, for example because another app is in the foreground, ends the step
  with the ordinary capture refusal.
- When the poll admits a capture that shows the target, the step is decided
  afresh from it with every ordinary check, so it can still be refused, for
  example as disabled or ambiguous, with that refusal's own reason. From then on
  it is an ordinary Tap, with an ordinary Tap's handling of its later reads.
- On iOS the absent-target keyboard clearance under
  [occluded taps and focus](#occluded-taps-and-focus) still runs first, and a
  step that cleared the keyboard does not poll afterwards.
- In a saved block the stored-selector miss still goes to the re-walk at once,
  and the re-walk of that line continues the same allowance rather than starting
  a new one. The allowance bounds the poll only: a target that is already on
  screen when an attempt first reads is acted on as on any attempt.
- When the deadline passes and the wait's last read shows the login screen, the
  step first starts the [saved login](#late-login-screens).
- The wait itself produces two failures, both with the code
  `TARGET_NOT_FOUND`: the surface one above, and, when the deadline passes
  without a usable match, one whose reason includes "the step did not find it
  within its 15 s allowance after the Tap at line N", where N is the line of the
  Tap that armed the wait, or "the link at line N" for an Open link line. Other
  clauses can follow either, and the whole reason
  passes through the same masking as every reason. The second sentence states
  the allowance, not that the target was absent on every read. `screen`,
  `suggestion` and `subreason` are present only under the conditions of any
  `TARGET_NOT_FOUND`. A refusal from the ordinary decision after a match, from
  completing a matching capture (for example `TARGET_AMBIGUOUS` when label
  provenance cannot be read), or from a refused capture keeps its own code and
  reason.
- A read whose only gap is dropped nodes is read again inside the wait; drops
  that last longer than the retry window end the step with
  `NATIVE_SNAPSHOT_INCOMPLETE` and the node, dropped and read counts.

The 15 s is not scaled by host load. A Tap whose own first readback proves no
effect is decided first by the observation window under
[occluded taps and focus](#occluded-taps-and-focus); when that window passes the
Tap, the wait is still armed for the next Tap, so the two bounds can follow one
another.

On Android, an authored Fill with a quoted target that is refused
`TARGET_NOT_FOUND` on a read with the app in front, before the step has sent any
action of its own, gets one more attempt: after recovery, QaReN waits 500 ms and
runs the step again. Its next target decision is taken only on a capture with
the app in front; on any other surface the step goes back to recovery with its
first refusal. The ledger records one `retry` row ending "deciding again on a
fresh read". If the field is then an eligible text field the Fill proceeds. If
that decision refuses, its refusal carries "; decided again on a fresh read"
(other clauses may follow it); ordinary recovery can still handle an
interruption after it and let the step pass, and when the step ends on that
refusal the receipt keeps the clause. A capture refusal, a later attempt's
refusal or a cancellation keeps its own receipt. This happens at most once per
step and never replaces the first-target launch wait. For a saved first Fill it
comes before the [wait for its stored field](#saved-first-step-wait). Stored selectors,
described targets, Tap, Wait, iOS, ambiguous targets and steps that already sent
a scroll or Fill keep their behavior. A field that turns into a text field later
than that one fresh capture still fails; wait for an element that renders
together with the field before the Fill. On every platform, when a Fill's
on-screen matches are neither all disabled nor all unhittable but none is a
text field, the suggestion is to quote the text field's own testID or move this
testID onto the field.

If interruption recovery after a target-resolution failure throws
`NATIVE_SNAPSHOT_INCOMPLETE`, that capture refusal remains the outcome and adds
`step-reason=<word>` for the step's first reason: `target-not-found`,
`target-not-found-after-launch`, `replay-selector` or `target-ambiguous` for the
corresponding target code, and `other` for any other code. For a quoted Fill with
no matching field name, when the screen held before recovery has exactly one
eligible unnamed native input that could pair with the placeholder, it also adds
`placeholder-pairing=unknown` or `placeholder-pairing=incomplete` for its React
coverage gap. These are fixed words, never target text. Screenshots remain
withheld and video publication remains unknown. A refusal returned by recovery
rather than thrown is unchanged; error precedence and launch polling are unchanged.

Development error overlay recognition covers iOS RedBox and LogBox and Android
native RedBox. Android native RedBox recognition has automated test coverage only,
with no Android device proof; Android LogBox is out of scope. On iOS, LogBox is
currently recognize-and-refuse: its Dismiss control has no accessibility identifier,
and the runner refuses the press as `TARGET_MOVED_BEFORE_DISPATCH`. That refusal is
not retried. The step refuses `DEV_REDBOX_DISMISS_FAILED`, and the LogBox is never
read as app content. RedBox dismissal is unaffected. LogBox's bar at the bottom of the
screen is not an overlay in this sense; for a plan with a `Fail`, `Delay` or `Answer`
line, see [how QaReN keeps it off](#fail-or-delay-an-app-request).
The overlays are recognized in the native capture by the
fixed identifiers and controls React Native gives them (`redbox-dismiss`, `redbox-reload`,
`redbox-copy`, `redbox-error`, `rn_redbox_stack`, `rn_redbox_dismiss_button`, or one window holding `Dismiss`, `Minimize` and a
`Log N of M` header, or the syntax-error `Failed to compile` header and footer),
never by error text. An overlay in front is never read as the app. For an overlay
seen before an action, while no post-action recovery has been accepted, QaReN
clears it before resolving a target, judging a check or evaluating a wait: it presses the
overlay's own Dismiss control by its exact reference, proves the overlay gone in
a fresh capture and runs the step again. This is a retry for a known cause, not a
blind retry: each successful dismissal writes a `retry` row with `retryCause: DEV_REDBOX`,
`devError: { variant, dismissal }` and the step attempt number. A failed dismissal
proven not to have sent a gesture writes the same metadata on a `retry` row when
another attempt remains; otherwise it records the metadata on the terminal `fail` row. Every
dismissal attempt counts in `recoveries`. A step gets at most three pre-action dismissals,
including across saved replay falling back to a walk. Dismissal, clearance and
resumed execution share the step's existing deadline; overlay recovery never
renews it. The dismissal count is separate from the step's two interruption
recoveries. Reload and Copy are never
pressed, and Dismiss is not proof that the step's own action worked.

On iOS, a native RedBox first seen after a dispatched Tap gets one bounded
completion check per run. QaReN dismisses it once with its own Dismiss control
and takes a normal admitted capture. The next item in the same block must be a
Tap, Fill or Wait with a quoted target whose native test ID now appears and was
absent on the Tap's screen. Labels, React-only targets and Checks cannot prove
completion. Selection-readback presses, unverified alert-button presses,
non-executed actions, LogBox, Android and recovery-disabled blocks keep the
existing refusal without a dismissal. The planned Tap is never replayed.

When completion is proven, the Tap passes with
`devError: { variant: 'redbox', dismissal: 1, afterAction: true, proof: 'next-test-id-appeared' }`.
The next item uses the post-dismissal observation. Receipts count these rows as
`devOverlayWarnings`, and verdict displays, including `qaren watch`, say
`PASS (1 development overlay warning)`; the stderr summary keeps its lowercase `pass`.
An unproven completion, including incomplete, unavailable or expired completion
capture evidence, refuses `DEV_REDBOX_ACTION_UNCERTAIN` and says the overlay
was dismissed once to check. Cancellation and app-process safety failures retain
their own outcomes. A RedBox still in front after that one dismissal
refuses `DEV_REDBOX_REPEATED`; once completion has been accepted, any later
RedBox refuses `DEV_REDBOX_ACTION_UNCERTAIN` without another dismissal, even
before a later action or in another block. Screenshot withholding,
privacy processing and media continuity follow the same rules as other captures.

When the overlay cannot be cleared this way the run refuses with
`failure.code: DEV_REDBOX` (exit 4). The cause opens `failure.detail`:

| Cause | When | `next_action` |
| --- | --- | --- |
| `DEV_REDBOX_REPEATED` | The overlay was still in front after three pre-action dismissals in one step, or after the one post-action dismissal | `restart_app_from_plan_start` |
| `DEV_REDBOX_DISMISS_FAILED` | The Dismiss press failed or was not dispatched. Before the action, a press the runner refused before any gesture is observed again and pressed again within the three; one that may have run a gesture is never repeated. A post-action Dismiss is never retried. A LogBox Dismiss refused as `TARGET_MOVED_BEFORE_DISPATCH` is never pressed again. When available, the detail includes the runner's value-free refusal code (`runner refused: <CODE>`). The log records `dev-error-dismiss-failed=<CODE>` in `logs/core.log`, using `unknown` when no code is available. For a moved refusal, the log line also carries the runner's value-free geometry: the retained and live frames, their delta, and whether the target was re-found by identifier or label | `restart_app_from_plan_start` |
| `DEV_REDBOX_NO_SAFE_DISMISS` | No single Dismiss control (a syntax error, an ambiguous control, or an overlay inside a login replay, which never recovers) | `restart_app_from_plan_start` |
| `DEV_REDBOX_CLEARANCE_UNPROVEN` | A fresh capture could not prove the overlay gone | `restart_app_from_plan_start` |
| `DEV_REDBOX_ACTION_UNCERTAIN` | Completion after an action was not proven, or an overlay reappeared after accepted post-action recovery. Eligible iOS RedBox presses dismiss once to check; other cases leave it in front. The action is never replayed | `inspect_app_error_before_rerun` |

A restart from plan start loses app state; the error may race the app again. A
device restart or an unchanged native rebuild cannot fix it. A run that passes
after a dismissal passed with an app error recorded in its rows, not without one.

While an overlay is captured, even behind an alert, every textual report
(`failure.seen`, the last observed screen, target diagnostics) carries only
`A development error overlay was in front; N lines withheld.`, with no stack,
path or message text, and no screenshot is taken. Admission leaves an overlay to
the first step's dismissal instead of waiting out the dev-menu budget; a
[warm lane](#warm-lane) still refuses `LANE_NOT_WARM` when its first screen is
covered by one. A React
render error that only the React capture reports, with no overlay in the native
capture, still fails the current step immediately, including during login
replay, and never triggers recovery. The regressions are in
[`dev-error-overlay.test.ts`](../qaren-core/test/unit/qa/dev-error-overlay.test.ts).

An action other than a Tap without success evidence after its one retry (a
Tap instead ends in the bounded observation window under
[occluded taps and focus](#occluded-taps-and-focus)), a step target that
does not resolve, a definite failed check, an unmet quoted wait, or a phrase check still
unsure after its re-ask gets a deterministic recovery, subject to the
[quoted-wait deadline limits](#plan-checks-and-screen-evidence), then the step runs once more from a fresh
capture. If it fails again, a second recovery may decline a different system prompt or app
interruption once the first is proven gone. An app interruption with the same decline label
fails with `the app interruption did not disappear`, except a returning strict permission
opt-in (below); a different kind of interruption or
decline label may be eligible, subject to the same guards on each recovery. A step never
gets more than two interruption recoveries. The order is owned by [`recover.ts`](../qaren-core/src/qa/recover.ts): a
recognized system prompt met during an ordinary app step is declined, never accepted
(only an explicit `Allow the permission prompt` or `Accept the dialog` step accepts, or
on iOS a [Tap that quotes the prompt's accepting button](#ios-prompt-tap), and a
dialog is left to the plan when its next step is a dialog step). Recovery declines a given
system prompt, identified by its alert title and button labels, at most once per run;
changing only its message does not make it a different prompt. When the app asks again,
even after the step's recovery limit, the step fails with its own reason and
`the app asked again after recovery declined it; answer it with a dialog step`. A
declined prompt's proven label and frame land on the recovery's `retry` row as `dialog`
and in a value-free `dialog-tap` run-log line. A dev
menu or floating button in front is cleared through the shared
[overlay clearance mechanism](#check-a-plan); an eligible app interruption is
declined as described below; and when `loginMarker`
(`{ id: <testID> }` or `{ text: <label> }`) is on screen, the
saved block `loginBlock` (`.qaren/actions/<loginBlock>.yaml`, saved for this app and
platform) replays as [saved blocks](#saved-blocks) do. The two keys are set together, with
exactly one nonempty marker `id` or `text`. A missing, unreadable or incompatible
login block fails when login recovery is needed: the step fails with "the login block did not
pass: the login screen was on the screen, and the saved login never began for this step: its
block is missing, unreadable or saved for another app or platform". The saved login starts at
most once per step. After a login or dev-menu recovery the step gets no other recovery, except that a
[late login](#late-login-screens) may still follow a dev-menu recovery. An explicit dialog step also gets at most one recovery, using its own
accept or dismiss action. A failure after the last recovery fails the step, recovery never runs inside the login replay, and
capture, Jev, process, replay-miss and cancellation refusals are never recovered. The
ledger's `recoveries` counts recoveries that let the step retry and attempted declines that
failed; `escapes` and `llmTurns`
stay `0`. Login fills are masked like plan fills; see [Video publication](#video-publication)
for recording eligibility.

<a id="late-login-screens"></a>
An app can show its login screen after recovery has looked at the step, for example while it
restores a session. A step that is still waiting then starts the saved login when its wait ends.
This covers the launch wait, the wait a passed Tap or Open link line arms and a literal check's wait below. When
such a wait runs out without its target, and its last completed read has the app in front with
`loginMarker` on it, recovery runs once more on a fresh read. If the login screen is still
there, the login block replays and the step runs again, with a new launch allowance for a Tap or
Fill. If it has left, nothing is sent.

- The login never starts while the wait is running. A login screen that only flashes by
  starts nothing, and a late login starts about 15 s after the step does.
- A step starts at most one login, whether on its first look or after its wait.
- An earlier declined prompt, dismissed interruption or cleared dev menu or floating button does not
  stop that login. The limit of two
  interruption recoveries stays, so the extra recovery may first dismiss an eligible interruption
  over the login screen, but never a third one and never the same one twice.
- A step that meets the login screen after an unexpected sign-out signs in again and can pass. The
  `recovered: login` row and the receipt's recovery count show it. Run a plan that tests signing
  out, or the login screen itself, without `loginMarker`, or check the signed-out state with an
  absence check, which starts no login.

When a step fails because its target is absent, no saved login began for it, and the login
screen is on its last read or was on the last read of its wait, the reason includes "; the login
screen was on the screen, and the saved login never began for this step". Navigation-only mode and
a physical iPhone start no login and never add these words.

A definite failed literal check (`✓ "…"`) decided on a read with the app in front, which
recovery leaves as it found it, then reads the screen again after each 500 ms pause, sending
nothing, until 15 s from the start of the check's attempt: the step's start, or the moment a
recovery that acted (a dismissal, a login replay or a development error overlay's dismissal)
started the step again. The check's first read and recovery's read count toward it, and it
is not scaled to host load. Recovery's read can use all of it on a large screen, so the
wait's first completed read after recovery always gets time of its own: at least 5 s, or
twice as long as the check's first read took if that is longer, counted from the end of the
pause after recovery. Every later read is started only while more of the 15 s is left than
the latest completed read took. The text recovery's own read shows never passes the check,
because that read can be out of date by its end. Text that recovery's read shows only in a
view hidden from accessibility (on iOS) gets that one read and no more: the check passes if
the read shows the text, and otherwise fails with the hidden-text clause. The first admitted
read on which the text passes, as on the check's first read, passes the check; that row
carries `implicitWaitMs` and takes its own screenshot. A read refused as an incomplete
snapshot does not count, but it marks the run's capture as unknown, as an incomplete read in
a Wait does: later screenshots are withheld and video publication becomes `unknown`. When
the wait's last read was such a refusal, including when a read cut short by the allowance
follows it, the check refuses `NATIVE_SNAPSHOT_INCOMPLETE`, as a Wait does. Any other
refusal, a render error, a development error overlay and an app-process change are handled
as on the check's first read. When a system dialog, the development menu or button, or a
picker comes in front without the text, the wait ends at once and the check fails with ";
the check stopped looking for it when <that surface> came in front"; recovery does not run
again for it. When the wait ends on the login screen, the check first starts the
[saved login](#late-login-screens). Otherwise the check fails with "; the check did not find it within its 15 s
allowance" when the wait completed a read, adding " or in one more read after recovery" when
that read ended after the 15 s. When its only read was cut short, the failure says "; the
check's next read of the screen did not finish within its 15 s allowance"; if that read had
time past the 15 s, the check ends `CHECK_UNSURE` instead, because only a read from before
recovery is left. When the wait's last completed read could not decide the text either
(unresolved text or incomplete coverage), the check ends `CHECK_UNSURE`, as an unsure
literal check does. The failure reports the wait's last completed read as its last observed
screen, and takes a new screenshot when that read was the wait's last; otherwise it keeps
the check's first screenshot. These failures keep `PLAN_STEP_FAILED`, and only one that ends
`CHECK_UNSURE` changes the next action. Phrase checks, a literal check left unsure, a check first read on a surface other
than the app and walks without recovery (a login replay, recovery's own dismissal step) fail
at once as before. The behaviour is the same in dev and privacy mode.

When recovery's own read of the screen cannot finish, such a check keeps its own result, as
a Wait does, instead of refusing: the wait above still runs, and a failure adds "; recovery
could not read the whole screen, so nothing was dismissed", or "; recovery could not read
the screen's presence evidence, so nothing was dismissed" when that read ended without
usable presence evidence. An incomplete recovery read marks the run's capture as unknown, as
above. When no later read finishes either, the check refuses with recovery's code, for
example `NATIVE_SNAPSHOT_INCOMPLETE`. Any other check still refuses when recovery's read is
incomplete. This is the same on iOS and Android, except when that read ended without usable
presence evidence: on iOS any other check then refuses `SCREEN_EVIDENCE_INCOMPLETE`, and on
Android it keeps its own result.

Interruption recovery counts as a device mutation for replay eligibility: a selector miss
after recovery is terminal and never initiates another re-walk. The second ordinary
action attempt captures fresh evidence but normally gets no additional expiry refresh;
see the pre-scroll recovery rules below for the late presence-read exception.
Phrase actions retain presence capture through readback and retries.
See the [recovery regressions](../qaren-core/test/unit/qa/walker-recover.test.ts)
and [freshness regressions](../qaren-core/test/unit/qa/temporal-walker.test.ts).

App interruptions need no app-specific configuration. Recovery requires complete
native capture and React coverage. One shared target-presence predicate checks the
current target and every remaining target, quoted or described, in every block:
dismissal normally requires that none could match an element on the interruption,
with the sole-control exemption below. Targets in later blocks and targets naming
the decline control remain protected. Unknown absence, including an unresolved
description, counts as a possible match. A target whose centre is covered by a
detected sheet or scrim does not prevent recovery merely because it remains in the
capture. The one exemption: when the current target is absent and the screen's only
control, counted in any enabled, hittable or ready state, carries a decline label, a
later quoted tap or fill target in the same block does not veto by presence; nothing
else on that screen can take the action, so its match is a coincidence with the copy
or a text element's test ID. A later step naming the decline control by label or ID
still keeps it, and a later wait or check on the screen still vetoes.
This exemption requires a proven control count: press/fill association gaps or
unknown capabilities on a non-structural, on-screen element keep the presence guard.
React hosts outside the one mounted `Modal` are not gaps while every associated host
sits inside it, so a full-screen promo over a mounted screen still counts as one control.
Check-first, wait-first and tap/fill-first plans behind a presented full-screen promo
recover under these guards and retry the step once. Before scrolling for a
React-only tap or fill target, an ordinary capture gets one bounded presence
recapture within the step's remaining budget: on iOS before the target's one drag
unless a system dialog is in front, elsewhere only while a decline control is on screen. When it proves the target is behind
the presented `Modal`, recovery runs instead of scrolling the promo. On iOS the drag
then goes only toward a target that read places below or above an on-screen scroll
container that is also its scroll-until container, inside the part of that container
that nothing drawn in front covers, or on a band a [free-ground proof](#free-ground-proof)
admits; a target inside the visible area, with no matching
scroll container, with no exposed scroll band or with no readable place refuses `TARGET_NOT_FOUND`
("is known to React but has no element on the visible screen", with the reason and
"nothing was scrolled"), and so does a recapture that runs out of time or returns
incomplete evidence. These refusals run no recovery. Elsewhere such a recapture leaves the cover unproven, and the
step continues as it would have without it; it never adds a refusal of its own.
If the ordinary observation expired during that read, it is refreshed before
continuing, with the modal cover still unproven.
React-only wait recovery and this pre-scroll recovery require proof that the target
is behind the presented `Modal`, and recheck this proof in recovery's fresh capture
and before dispatch; without it, app dismissal is vetoed as `uncovered-target`.
When a `Modal` is mounted but no host could be associated, the proof cannot be
formed, and these recoveries and the missing-target rule below veto as
`uncovered-target` and press nothing.
A tap or fill whose target is not on screen at all may dismiss only a decline that is
the screen's only control (inputs count as controls) or a recognised permission opt-in.
A multi-control promo with a missing target vetoes as
`uncovered-target`, presses nothing and keeps the step's `TARGET_NOT_FOUND`, so an
ordinary form's own `Cancel` is not pressed. A screen whose only control is a decline
can still be dismissed. A failed check or ordinary unmet wait whose target is absent
from the capture also dismisses only a sole decline, a recognised opt-in, or a soft
decline (`Not now`, `Maybe later`, `Later`, `Skip`, `No thanks`, `Don't allow`)
on a screen proven to have no input fields. This requires complete React host
evidence and no fill-association gaps. Captured fields on the current surface count
even when offscreen or disabled, as do elements with supported or unknown fill
capability; inputs proven behind a separate presented modal do not count.
`Close`, `Dismiss` and `Cancel` on a screen with other controls are not dismissed.

On iOS 27.2, a page in a native stack can report a full-window `Toolbar` with
unknown fill capability. If the check or wait target is absent from the capture,
QaReN can then record `uncovered-target` without tapping `Skip`. In the recovery
code, that on-screen toolbar also prevents QaReN from counting the controls needed
to recognise a sole decline or a permission opt-in. If the plan means to skip
onboarding, add `Tap "Skip"` before the check or wait.

Known case: when QaReN can rule out input fields, a screen with an action and a
soft decline, such as two-button onboarding with `Skip`, looks the same as an
interrupting sheet, so an absent check or wait target takes its soft decline once. Captured
matches, including offscreen or keyboard-covered text and IDs, do not trigger this
additional surface veto; the other guards still apply. The current target is never
exempt. ID-only targets are checked
by test ID, text-only targets by contained label or value text (including composed
input text), and unqualified targets by either. An on-screen, uncovered match
vetoes dismissal even when another matching ID is offscreen.
Exactly one eligible control must be visible, hittable, enabled,
non-secure and have proven press support, with one of these exact English labels:
`Close`, `Not now`, `Not Now`, `Maybe later`, `Later`, `Skip`, `No thanks`,
`Dismiss`, `Cancel`, `Don't allow`, `Don't Allow` (either apostrophe).
A control inside the app's own iOS alert or action sheet is never eligible:
only a plan step answers that alert.
Zero candidates leave the original failure in place; several refuse
`INTERRUPTION_AMBIGUOUS` without tapping.
Within a replayed block, recovery uses what will run the item, its stored selector or [quoted words](#saved-blocks), and both for a later Wait or scroll-until judged by its words;
later blocks use their declared targets until prepared for replay.
The failure names the blocking app screen, its controls and the matching later
item's line, with the same privacy masks as other interruption failures.
Planned-container protection follows native ancestry and proven React host
ancestry, so a close button stays up when it belongs to the element the current
or a later step names, even where the native tree lists that element beside it.
On iOS, a labelled decline control without a test ID has proven React ancestry
only when complete evidence shows one native button, link or switch and one
pressable React host at its exact frame, that host has the same accessibility
label (or the same child text where no label is set), and nothing takes the tap
in front of it. A container named by its text counts through its own element.
Containers that share a test ID are told apart by their frames; where they cannot
be, a decline control with its own test ID stays protected and one without is
judged as if the text matched neither. The React ancestry guard stops at a modal
host, so the presenting screen does not protect the modal's controls.

A screen the plan's own press opened is never dismissed. Every planned press
accepted as passed, including when readback establishes success despite a handler
error or a delayed system dialog proves the press took effect, records the surface
it opened. When complete React host evidence shows exactly one modal container
after the press, identified by its modal type and test ID or native ID and absent
before dispatch, protection tracks that container. Novelty requires complete
captures and complete React host evidence before and after the press. Otherwise
its identity is unknown and protection stays on until a later
accepted planned press replaces it, login replay clears it, or it lapses as below.
A press accepted
behind a system dialog also keeps this conservative protection. These identities
stay in memory and are never written to the ledger or logs.
Protection crosses block and replay boundaries and retries. Waits, checks, fills,
scrolls and keyboard-only Back never establish departure. Only a complete native
and React capture with complete host structure proving the identified container
absent can expire protection that way. Protection also lapses once a later planned
item passes on its own complete capture with no decline control on screen; an interruption
appearing after that point is eligible for bounded recovery. Until a later item
passes, protection holds, so a screen the tap opens late stays protected (except
after a planned decline that armed no protection, below), and a
later item passing while a decline control or a strict permission opt-in shape (below)
is still on screen keeps it. After the
lapse, a later step targeting the interruption still keeps it through the later-target
veto, which is checked before planned-press protection. Static decline text does not
keep protection; an on-screen, non-structural decline with supported or unknown press
capability, or a button, link, cell or switch kind, does. Declarations such as
`Expect input` are not passes and never lapse protection.
A planned Accept re-arms protection for its own
destination, even when it closes an identified modal. If that destination has no
identifiable container, protection remains on, including against later sheets,
until it lapses. When an identified destination is proven gone, later unsolicited
sheets can be dismissed. Recovery's decline presses and login presses never arm it.
A planned press on a decline control does not arm it either when its own read-back
already meets the lapse rule above: the tapped label, read from the capture it was
dispatched from and folded for case, spacing and apostrophes, is one of the decline
labels recovery uses (`Close`, `Not now`, `Maybe later`, `Later`, `Skip`, `No thanks`,
`Dismiss`, `Cancel`, `Don't allow`), and the read-back is a complete capture with the
app in front, no decline control, no strict permission opt-in shape and no element
carrying the tapped label in any spelling, offscreen or as text. Such a press closed what
it was pressed on, so a cover that arrives after it, such as a promotion over the next
screen or another opt-in, follows the ordinary rules below, and any earlier protection
ends with it as it does after a later item's decline-free pass. A read-back that still
shows a decline control or the tapped label, or is incomplete, arms protection as before.
While protected, recovery dismisses no app screen except a strict permission opt-in
(below): neither a looser opt-in shape, a screen absent at press readback, nor a newly
identified modal proves independence from the planned tap. Any other opt-in arriving
right after a planned tap that armed protection, before a later item passes, must be
answered explicitly by the plan. Opt-ins and intro sheets
at launch, after login replay, after an identified destination departs, after
protection lapses, or after a planned decline that armed no protection remain eligible
for bounded recovery.
Outside protection, a permission opt-in shape labels an otherwise permitted
one-decline dismissal as `screenClass: permission-opt-in`; it grants no extra dismissal.
The shape has exactly two proven controls and no input: a soft decline and a visible,
pressable accept starting with `Allow`, `Enable`, `Turn on` or `Notify me`, or
starting with `Yes` and mentioning notifications, without negation.
A whole-label, case-insensitive match for `Allow all`, `Accept all`, `Agree to all`
or `Enable all` identifies base consent; none of its declines is taken.
Navigation labels such as `View all offers`, `See all` or `Show all` do not identify consent.

A strict permission opt-in is declined even while protected. Every condition must hold
on the fresh complete capture, and anything unknown keeps the veto. A refusal names
why the opt-in was not declined:

- Exactly two proven controls, both visible, hittable, enabled, non-secure buttons
  with supported press and no fill; a link, switch, cell or input disqualifies the screen.
- The decline's normalised label (case, spacing and apostrophes folded) is exactly
  `skip`, `not now`, `later`, `maybe later`, `no thanks` or `don't allow`. The accept
  is `notify me`, `yes, notify me`, or `allow`, `enable` or `turn on` alone or followed
  only by permission subjects and the fillers `access`, `to`, `my`, `the` and `push`.
- A permission subject (`notification(s)`, `notify`, `location`, `camera`, `microphone`,
  `photos`, `contacts`, `calendar`, `bluetooth`, `face id`, `touch id`, `biometric(s)`)
  is named in the accept, or in the visible text when the accept is bare.
- No consent word (`agree`, `accept`, `consent`, `terms`, `privacy`, `policy`, `policies`,
  `cookie(s)`, `partner(s)`, `companies`, `third`, `analytics`, `tracking`, `marketing`,
  `advertising`, `ads`, `share`, `sharing`) appears anywhere in the captured text,
  including merged labels, non-secure values, unresolved text and offscreen elements.
  A concealed screen or a text element with neither label nor value makes this unknown.
  Every React-only control must be proven behind the one presented modal, and their
  count must account for every unassociated React control.
- The later-target veto passes; a replayed step's declared wording is checked as well
  as its stored selector.
- The planned press's tapped label, read from the capture it was dispatched from, is
  known and is neither a decline nor an accept form. Every element with an identity
  in that complete dispatch capture is checked, including offscreen and React-only
  elements; none may share either opt-in control's kind and test ID (or label).
  A control without either test ID or label keeps the tap record unknown.
- The same opt-in, identified by its decline, accept and subject, was not already
  declined this way in the run.

The Jev veto still applies. Recovery taps the decline once, never the accept, and proves
on a complete capture that both labels are gone in any normalised spelling; otherwise the step fails with
`the permission opt-in was still in front after its decline; it was not retried`. It then
retries the step once within the step's interruption recoveries. The retry row reads
`recovered: declined a permission opt-in that followed the plan's own tap (<decline>)`,
naming a fixed decline word or `the decline control`. When an opt-in declined this way
returns, on the step's own retry or even after protection lapses, nothing is tapped: the step fails with
`the app asked again after recovery declined this permission opt-in; nothing was tapped`
and suggests a `Tap "<decline>"` step after the planned press, or before the failing
step once protection has lapsed. An opt-in declined outside
protection is declined again when it returns. System permission alerts follow the
dialog rules above.
Login replay also clears the withheld-dismissal diagnostic for the retried item.
Planned-press protection leaves the usual
system-prompt, dev-menu and login-replay rules in effect. While protection is
active, only the strict permission opt-in above is eligible for an app decline,
including at the pre-dispatch recheck. Multiple decline candidates alone do not
produce `INTERRUPTION_AMBIGUOUS` while protected.
If login replay has not cleared the veto, a failing target-class step reports
subreason `previous-plan-press`, and `failure.seen` includes
`the previous planned press succeeded; the next target
was not found; automatic app dismissal was withheld` (or, when later items passed
while a decline control stayed on screen, `the planned press at line N succeeded and
later steps passed while a decline control stayed on screen; ...`), and the walk's
`next_action` is `inspect_last_observed_screen`, also on a repeat, with a
`failure.recovery` of reason `previous_plan_press` whose five rungs are all
inapplicable. A failed check after such a veto
carries the same `failure.seen` note without a subreason. While planned-press
protection remains active, recovery can decline a sheet over the planned surface,
including one that appeared with it, only under the strict permission opt-in
exception. After a planned-press veto, the failure can identify a permission opt-in
or a screen with only a decline control. When the walker suggests adding a tap after
the planned press, it uses the decline label if the label passes its privacy check
or the words "the decline control" otherwise. Output masking can also affect the
completed suggestion.
A failed row's reason also says why recovery dismissed nothing when presence evidence
was unreadable, late or incomplete, when a decline control's visibility or press could
not be proven after a planned press, or when a protected screen was not a strict opt-in
or its control evidence was incomplete.

With `TYPESAFE_API_KEY`, Jev may veto a selected control when the screen may be
related to the step or its purpose is uncertain. It never chooses a control,
breaks a tie, or authorizes a tap. Without the key, recovery uses only the
deterministic guards. Recovery rechecks those guards before one exact press,
proves the label gone in a fresh capture, and retries the original step once.
The retry row names the declined control and screen class as described above,
or uses `recovered: dismissed an app screen with <label>` for an unclassified screen,
and includes a privacy-eligible screenshot; this support action is not added to
the saved block.

Recovery requires admitted screen evidence. iOS phrase steps behind a recognized
system or permission alert reach dialog recovery when the raw native capture is
complete, even though platform presence excludes the system surface. Incomplete
raw captures still refuse. On Android, system prompts and app-screen interruptions
use the [Android presence and dialog rules](#check-a-plan). When recovery's fresh
capture refuses with `SCREEN_EVIDENCE_INCOMPLETE`, the step keeps its own failure
reason and logs `recovery-skipped=presence-unavailable`.
An action reporting `tapped: false` or `executed: false` establishes no action proof
and cannot authorize a retry; an attempted decline still counts in `recoveries`,
including when its read-back refuses incomplete capture.

`logs/core.log` includes value-free diagnostics for failed interruption admission:
`interruption-rejected` reports a front, coverage, indexed target, `uncovered-target`,
previous-plan-press or no-candidate veto, a later-target veto's `presence` or
`ownership` provenance, whether the decline is the screen's only control
(`soleDecline`), the exact-decline-label element count, and `controls`: the press and
fill evidence behind the control count used by the sole-decline and opt-in classes
(`evidenceGap`, `pressGaps`, `fillGaps`, `unknownPress`, `unknownFill`, and the
proven `controls` count when no gap refused it). A control in a window behind the
front one that repeats a visible front control's kind, label, frame and disabled state
is not counted again if its test ID is absent or matches the front control's.
The same veto kind, step line,
target index and count are also retained as an `interruption-rejected` event in
`core-diagnostics.jsonl`, which the event opens even in a run without inputs. The
step's ledger row carries an `interruption` receipt: `considered`, an `outcome`
(`vetoed`, `dismissed`, `not-dispatched`, `ambiguous` or `did-not-disappear`), the
veto, whether a later-target veto came from `presence` or `ownership`, the target's
plan line and step kind, whether the decline was the screen's only control, when a
dispatched decline stayed the vertical centre in points of the control the press
aimed at, the `screenClass` a dismissed screen was recognised as
(`permission-opt-in`), and `afterPlannedPress: true` when the strict opt-in exception
declined it; the report prints it as one line under the failure. An ownership veto
fills the failure's suggested plan edit with the owning line.
Each strictly shaped opt-in decline adds `{ line, afterPlannedPress }` to the ledger's
`declinedOptIns`, one entry per dismissal. The verdict stays `PASS`, and a passing
report and pull-request comment add `N opt-in(s) declined (line(s) …)` beside it. A Jev veto
or a guard change before dispatch records `not-dispatched`. A dismissal stays on
the row through the step's retry. A no-candidate veto also reports
each decline-labelled element's first failed predicate; press capability failures
include the existing host association identity when available.
`logs/core.log` also has `decline-press` for each passed planned press whose tapped
label is a decline label: its plan `line` and whether it armed planned-press protection
(`protected`). It is not written to `core-diagnostics.jsonl`.
`presence-system-modal` reports an unrecognized SpringBoard modal's
app state, alert/sheet counts and structural geometry and descendant counts.
`system-dialog-stage` reports local dialog context failures. The structured events
contain only counts, indices, booleans and fixed enums, omit labels, identifiers,
refs and app text. Private core-log interruption diagnostics also include modal-cover
evidence with bounded React host type names. Diagnostics never authorize a tap or
change capture admission.
Successful selection, recognized modals and proven dialog taps emit none of
these failure records.

Dev-overlay recovery must re-prove clearance before retrying the step. A failed
clearance or a non-executing hide with no overlay to clear fails the step.

#### Reusable sign-in example

Save sign-in once, then configure recovery for later checks on the same app and
platform. This works with iOS and Android, Expo dev clients and configured native
builds; use your existing build configuration and device flags. Apps without
testIDs can use stored visible labels (`text`) instead of IDs. Runtime-input fills
still require the [runtime-input prerequisites](#runtime-inputs), including a
supported React TextInput; a label alone does not establish private-fill admission.

1. Start on the sign-in screen and write `.qaren/plans/sign-in.md`. The optional
   echo declaration below follows the [runtime-input hash protections](#runtime-inputs):

   ```markdown
   ## QA

   ### Sign in

   1. Expect input USERNAME on screen
   2. Fill "Email" with input USERNAME
   3. Fill "Password" with input PASSWORD
   4. Tap "Sign in"
   ✓ "Welcome"
   ```

2. In your own shell, export inputs from your password manager. For example,
   replace these placeholder references with your own password-manager CLI paths;
   keep the resulting values out of plans and logs:

   ```sh
   export QAREN_INPUT_USERNAME="$(op read 'op://<vault>/<item>/username')"
   export QAREN_INPUT_PASSWORD="$(op read 'op://<vault>/<item>/password')"
   ```

   In CI, supply those environment names through your CI secret store.

3. Run `qaren check --plan-file .qaren/plans/sign-in.md` (add `--platform android`
   for Android). On success, `.qaren/actions/sign-in.yaml` stores input names,
   never their values. With an `Email` field whose testID is `login-email`, the
   local receipt and stderr show:

   ```text
   ▸ login: block "sign-in" is a likely login block with runtime inputs USERNAME, PASSWORD.
     Confirm it signs in; then, to replay it whenever its first screen appears, add to .qaren/config.yaml:
       loginBlock: sign-in
       loginMarker:
         id: "login-email"
     Every run then needs QAREN_INPUT_USERNAME and QAREN_INPUT_PASSWORD set.
   ```

   A saved block is a likely login block when its heading names sign-in (sign in,
   log in, login or authenticate) or its first strict runtime-input fill comes
   before any tap or back step, apart from the tap that focuses that fill.
   A `### Change password` block that taps
   `Settings` first is not suggested.

4. After confirming the block signs in, paste those printed lines into `.qaren/config.yaml`:

   ```yaml
   loginBlock: sign-in
   loginMarker:
     id: "login-email"
   ```

   If the first stored selector is a label, the hint prints `text: "Email"`
   instead. Use the first screen's actual selector; keep exactly one marker key.
   Run `qaren doctor` to check the saved block and its platform. A block must be
   saved for the platform being checked; an iOS block is not an Android block.
   Doctor fails the login check if a configured block's stored YAML is malformed,
   including its appId document or trailing content, without printing the body
   or parser diagnostics. Re-run the plan containing `### Sign in` to save it again.
   Doctor and later runs warn `LOGIN_MARKER_MISMATCH` when they cannot confirm
   the configured marker against the block's first selector. Doctor reports
   a caution, not a replay failure. A different marker can still trigger login
   recovery if it is visible only on the sign-in screen. The hint prints the
   first selector as `loginMarker` lines when one is available. The separate
   `LOGIN_BLOCK_NO_INPUTS` warning means the configured block fills no runtime
   inputs. Required inputs include non-secret ones, but only a strict fill makes
   a block a likely login block by position.

5. Keep the named inputs exported and run a later feature plan. When its step
   meets the configured sign-in marker, QaReN replays `sign-in` from its first
   command and retries that step once. Inputs are required before device
   selection on every run with this login configuration, even if no login wall
   appears. For input-run screenshots and recording, follow
   [Runtime inputs](#runtime-inputs); video publication follows the
   [selected video policy](#video-publication).

A block starting at Home with `Tap "Log out"` before its sign-in fills starts
signed in. It cannot recover from a sign-in screen: its first command expects
Home. Put the sign-out steps in their own block above `### Sign in`, then run
again to save the sign-in block starting on the sign-in screen. QaReN prints
`LOGIN_BLOCK_SIGNS_OUT` instead of suggesting a marker for that combined block.
This warning detects sign-out presses before the first runtime-input fill;
checks and waits mentioning sign-out do not trigger it.
If a target has neither a testID nor a label, the block cannot be saved; check
`blocks_not_saved` before configuring recovery.

Saved blocks in a linked worktree's real `.qaren/actions` leave with that worktree.
Commit them to make them available in other checkouts and CI, or use the verified
main-copy link described under [Saved blocks](#saved-blocks), which Git must not track.
`CORPUS_NOT_SHARED` points this out after a check writes blocks there; `qaren doctor` warns while
that corpus holds untracked, modified or ignored blocks and passes once they are committed.
`qaren pr` reads login from the PR head's committed corpus, in the folder of the
app whose config is selected, also when `--config` names an app below the folder
the run started in. The run saves its blocks in that same folder of its worktree,
and `qaren publish` uses that folder when it commits blocks. [Saved blocks](#saved-blocks)
says which links a PR may not commit there. Local hints do not
publish configuration or blocks. A block the PR run saves stays only in that run's
evidence, its `blocks/` directory, until `qaren publish` commits it; the run never
saves one in the checkout it was started from. For a configured login block saved
only in that evidence, the CLI prints `LOGIN_BLOCK_RUN_ONLY` even if the marker
matches or the block has no first selector. The sign-out and no-input warnings still take
precedence. Without a configured login block, the same run-only hint replaces
the suggestion for a newly saved sign-in candidate unless it triggers the
sign-out warning. The run-only hint includes no `loginBlock` or `loginMarker`
YAML: save the block with `qaren check` in the main copy, then use that run's
hint. A configured block replayed unchanged from the committed corpus still gets
the usual marker mismatch guidance. See [Test a pull
request](#test-a-pull-request).

### Walk timing

For runs using runtime inputs, see the [runtime-input diagnostics](#runtime-inputs)
for the retained event file and field limits. The `core.log` details below apply
to runs without runtime inputs, an `Answer` line or a set `QAREN_INPUT_` variable, and
outside a named mock scenario, which [withholds that log](#results-saved-plans-and-privacy).

Every walker dispatch timing event records its `action`. A `COMPLETED` event
means the handler returned, not that it succeeded: `ok` records the returned
boolean, `nativeMutation` retains a recognized mutation classification when
provided, and a non-ok result adds `resultCode`. That code is the leading error
code when allowlisted, or `OTHER`; error text is never copied into these fields.
The [diagnostic allowlists](../qaren-core/src/qa/diagnostics.ts) own the action,
mutation and result-code vocabulary. These fields survive the TypeScript and CLI
cleaners into runtime-input runs' private `logs/core-diagnostics.jsonl` as well.
They distinguish a non-ok press, keyboard dismissal and a successful retry in
order without changing dispatch behavior, refusal diagnostics or ledger rows.

For the [keyboard-refusal handoff](#occluded-taps-and-focus), read the dispatch
`COMPLETED` events in order: `press` with `ok: false`,
`resultCode: KEYBOARD_DISMISS_FAILED` and `nativeMutation: none`, then
`dismiss-keyboard`, then `press` with its returned result. A repeated refusal
ends after that third dispatch; the absent-target path starts with dismissal,
without a preceding press. Dismissal's `ok: true` alone does not prove the
keyboard disappeared: the separate `keyboard-clearance` note in `logs/core.log`
must report `hidden: true` to establish that observation.

Private `timing` events in `logs/core.log` may include `refusalDiagnostic` when
an instrumented iOS dispatch boundary records the context's first refusal. This
bounded, value-free record retains allowlisted refusal, native-response and
transport-recovery facts; missing or unrecognized facts are `null`. It excludes
native messages, target identifiers and input values. The
[dispatch context](../qaren-core/src/domain/qa-dispatch.ts) owns the field layout
and allowlists. Later refusals cannot replace the first record, and a refusal
outside these boundaries may have no record. These facts do not establish
no-mutation proof, authorize another send or change retries, deadlines or outcomes;
diagnostic collection and sink failures preserve the refusal.

<a id="clearance-diagnostics"></a>

When a press or fill target's centre remains covered after the one-scroll
allowance, a withheld recovery drag or an unsuccessful keyboard clearance, a private `timing` event with code `CENTRE_COVERED` includes the
observation ordinal and `clearanceDiagnostic`. It records the viewport, keyboard or
overlay predicate branch, boolean coverage facts, the scroll's origin and requested
direction, and whether the target centre changed. For an overlay branch, the
predicate also records the inferred band cutter's capture-local ref, kind, frame,
and band edges before and after the cut; the failed step cites it as the "inferred band
cutter". The cutter is inferred, not the proven cover. On iOS the cover is named only when
React Native's own hit test at the target's centre, over the capture's React hosts,
gives the touch to another view with its own native node, in the order
[React Native draws them](#react-native-drawing-order): `pointerEvents` none
views are skipped and box-none views pass the touch to their children. The step
row's `coveredBy` then records that view's ref, kind and frame, with a label only from
QaReN's own dismiss words, and a refusal adds "covered by <kind> at <frame>". When that
read names no view, a tap withheld for a [raised view](#ios-raised-covers) names that one
if iOS lists it. An unlisted pressable view, or a raised view that a reading cut short
could not check, leaves `coveredBy` absent.
The cover remains through clearance until a new target observation replaces it.
When the evidence cannot prove a cover, or the touch reaches the target's own
lineage, covered-target refusals add "no cover named (<gap>)", including native
occlusion refusals. `clearanceDiagnostic.coverGap` records the same gap when that
diagnostic is emitted; it is `null` when a cover was named or no cover lookup ran.
Covered-target refusal exits also emit this decision diagnostic when a cover lookup
ran: a bound target still off screen, a refused clearance scroll after native
occlusion, a refused Fill overlay probe or strict focus, and repeated native
occlusion. Runtime-input suppression follows the contract above.
Predicate-bearing decisions write the branch and three nullable coverage flags to
`logs/core-diagnostics.jsonl` in both input-free and runtime-input runs. The file
omits geometry, element identifiers and screen values from these decisions. In an
input-free run such a decision goes to that file instead of `logs/core.log`, so
the rest of its `clearanceDiagnostic` is not retained; a decision without a
predicate keeps the `core.log` route. An Android post-scroll refusal decided by the
keyboard branch says "covered by keyboard" in place of a cover name, with the
suggestion "Dismiss the keyboard with an in-app control before this step, or make
the target accessible above it." Viewport and unknown-geometry refusals keep their
wording.

For exact Android taps in supported React Native dev clients, a target whose
centre is under the shown keyboard first gets the step's ordinary scrolling; when
a scroll exposes it, the tap goes out with the keyboard still shown. Only after
that scroll allowance is spent, or the scroll is known not to have run, and the
settled read still binds the same target with its centre under the keyboard, can
QaReN blur the runtime's focused input once. This sends no Back key. QaReN then
reads the screen every 500 ms, for at most the 6 seconds
[`Hide the keyboard`](#hide-the-keyboard-on-android) allows, until Android no
longer lists the keyboard; a read still running at that limit is dropped, and
the tap is refused with no new screenshot. It checks that the app is in front, the keyboard is
hidden, the content is unchanged, and the same target is uncovered, then records
`keyboardCleared: js` and sends the ordinary exact tap.
Android's own text cursor and selection handles come and go with the focus, so
content without them still counts as unchanged. An app element that goes away
refuses the tap, even one with the same testID as a handle.
An ineligible target, no accessible focused editor, or a keyboard still shown
refuses the tap with `TARGET_NOT_FOUND` and subreason `keyboard-covered`.
Native-only editors can use an in-app close control in the plan.
`RN_KEYBOARD_GUARD=0` disables this blur.

If another window takes the front during the blur, the input can still lose
focus. QaReN refuses the tap with `ACTION_CONTEXT_CHANGED` when the fresh read
shows that change, changed content or a lost target. The app can
change between that read and the exact tap, as it can for any tap.

The [walker cover result type](../qaren-core/src/qa/walker.ts) owns the fixed gap values.
`no-native-presence` means the capture carried no native presence, so no React host
could be tied to a native node. Quoted presses use ordinary captures without native
presence or React typography; the [absent-target keyboard clearance](#occluded-taps-and-focus)
has a separate modal-proof capture. On iOS a covered press or Fill refusal with that gap takes the
walker's one bounded platform-presence recapture, the same one a plain scroll uses for
an unproven cover, and looks up the cover again on it, at most once per cover lookup.
For covered targets, native dispatch refusals or terminal step refusals pay
for that read, with the pre-clearance exception described in
[covered-target recovery](#covered-target-recovery) (a presence capture can take
tens of seconds on device). Before
an eligible post-refusal drag, it supplies the current geometry and can withhold
the drag under the [recovery contract](#covered-target-recovery); terminal diagnostic
reads grant no further dispatch. An incomplete read leaves the cover unproven
(`presence-recapture-incomplete`), and a target the recapture cannot find again leaves
`target-not-recaptured`.
In `clearanceDiagnostic`, unread or unavailable facts
remain `null`; target text, identifiers and target coordinates are excluded. The
[walker](../qaren-core/src/qa/walker.ts) owns the event layout; the
[centre predicate](../qaren-core/src/qa/resolve.ts) owns its coverage facts.
On the [strict iOS overlay press path](#covered-target-recovery), this event follows
a live-hit refusal with mutation `none`, rather than the inference alone.
The event preserves the failed step and grants no further scroll or
target dispatch; sink failures leave the outcome unchanged. The timing event stays out of the
public result and ledger, as covered by the
[occlusion regressions](../qaren-core/test/unit/qa/occlusion-walker.test.ts).

<a id="row-timing"></a>

`ledger.json` adds a `timing` object to each walked attempt row; duration fields
are in milliseconds.
Optional `paceMs`, `captureMs`, `resolveMs` (decision), `actMs`, `postCaptureMs` and
`otherMs` partition `total`, the elapsed window between consecutive row timestamps
(starting at the walk for the first row). `paceMs` is the wait
[`--pace`](#pace-a-run-for-a-person) added before the step. It sits on the first row
written after the wait, which may be a retry row, so sum a line's rows to get its wait. `nativeMs`, `reactMs` and optional
`presenceMs` detail reads within capture; `jevMs` details judgment time within
decision, including HTTP retries and their backoff. These breakdowns overlap
the partition and must not be added to `total`. Post-action captures start
after an authorized dispatch; captures after a dispatch refused before
authorization remain in `captureMs`.

The optional row-level `implicitWaitMs` records elapsed polling time for the
[first-target launch wait or the wait a passed Tap or Open link line arms](#step-recovery),
including provenance enrichment of the accepted capture, and for a failed
literal check's [wait for its text](#step-recovery). It is omitted when no such
wait ran and retains a measured zero, which includes an allowance that was
already over when the wait began. A Tap row does not say whether the launch, a
passed Tap or an Open link line armed its wait: after a login replay a later step can hold the
launch allowance again.
It is separate from `timing`, can remain on subsequent attempt
rows for the same step, and must not be added to the timing partition or summed
across those rows. The CLI preserves valid values and drops malformed ones.

Optional `settleMethod` and `settleMs` record measured client settle within the
row window. Milliseconds sum across dispatched actions; the method is
`window-gate`, `screen-static`, `snapshot-eq`, `timeout` or `unknown`, or `mixed`
when methods differ. Optional `preparationSamples` and `preparationResets` sum
the native presence preparation counts across all captures in that window,
including pre-action and post-action captures. These fields are value-free,
available without private-input diagnostics, and omitted when not measured;
a measured zero is retained. Settle time overlaps `actMs` and preparation
counts add no time to the partition. Waits and scrolls that only capture can
carry preparation counts without a client settle.

Optional `timing.send` details measured Tap and Fill dispatch work:

- `keyboardGuardMs`: native keyboard check and dismissal time.
- `liveCheckMs`: native target movement and live-hit check time.
- `gestureMs`: native action interval; Fill includes focus, clearing, typing
  and intervening waits on that path.
- `runnerMs`: whole native command handling time, excluding transport and
  client settle.
- `settleProbes`: number of client settle probe calls, including failed probes.

Each field sums available measurements across dispatches in the row window.
Durations can be fractional milliseconds; `settleProbes` is an integer count.
The duration fields overlap `actMs`, and `runnerMs` includes the measured native
subphases; do not add them together or to `total`. Probe counts add no time.
These fields are value-free and retained for runtime-input runs. Unmeasured
fields are omitted, including on older runners or paths that skip native work;
a measured zero is retained. Focused Fill records zero settle probes when
client settle is disabled and native send measurements are available. Availability
depends on the platform and dispatch path; absent fields do not mean zero cost.

<a id="press-guard-evidence"></a>

**Presses sent after an inconclusive live check.** An ordinary iOS point tap
whose live hit check is unavailable is still sent as before; QaReN records it
and does not refuse, delay or change the press. The runner's tap reply carries
`liveCheckReason`, one of `expired` (the captured target belongs to an older
snapshot), `no-identity` (the target has neither identifier nor label),
`absent` (no live match), `ambiguous` (more than one live match), `exception`
(the live search threw), `deadline` (the check's deadline passed) or
`read-failed` (the frame or hittability read threw). The core records
`unreported` when a reply says the check was unavailable without a listed word,
for example from a runner without this field. The strict path keeps its
message: `deadline` and `read-failed` still read `unavailable` there.

- Row `inconclusivePresses`: `{word: count}`, the presses of that row sent after
  an unavailable check.
- Row `pressOutcomeUnknown`: the authorised press commands of that row with no
  usable reply, direct or recovered, whose command journal answered `unknown`
  or could not be read. The step still fails as before; whether the gesture ran
  is unknown.

Both fields are omitted when nothing was recorded, and the CLI reads them
passively: an unlisted word or a zero or negative count drops that field and
keeps the row. Counts are exact for the rows that were written; a press whose
row was never written, for example because the run was killed, is not counted.

The receipt's `ledger` summary lists them per operation as
`inconclusive_presses` (`operation_id`, `line`, `counts`) and
`press_outcome_unknown` (`operation_id`, `line`, `count`). Every attempt of one
operation is summed, and login-replay steps stay apart from plan steps that
share a line. A row without an operation id is its own entry, without
`operation_id`. `report.md` and the published comment add a note beside the
verdict on any verdict, without changing the verdict
(` · N presses sent after an inconclusive live check`,
` · outcome unknown for M press commands`), and the counts on each row line;
`report.md` adds two Run details lines. A count is not a finding about which
element was tapped. A run with neither has no new field, list or note.

`logs/core.log` gets one `action-live-check={"reason":…,"reported":…}` line per
such press, where `reported` is `word`, `none` (no word) or `unlisted`. Like
other core log lines it is withheld when the run has strict inputs and
input-redacted otherwise.

In `ledger.json`, every row's `operationId` and `line` and its two evidence
fields are exempt from input redaction, names and values, and so are the
receipt's two lists and the `steps` and `ledger` names that lead to them. Token
masking (`GH_TOKEN`, `GITHUB_TOKEN`) and the published comment's final privacy
pass still apply:

- An input equal to `operationId`, `line`, `inconclusivePresses`,
  `pressOutcomeUnknown`, a reason word, or, in the receipt,
  `inconclusive_presses`, `press_outcome_unknown` or a name inside those lists,
  is kept: rows keep their ids, lines and evidence and operations are not
  merged. An input equal to `steps` or `ledger` keeps that name only where it
  leads to such evidence. An input inside a row's free text (`reason`, `text`)
  is masked as before.
- A token equal to a reason word masks it in every map that holds it; the CLI
  then drops those maps and keeps the rest of each row. A token equal to
  `operationId` masks that name, so every row reads back with id 0 and each
  evidence row is its own summary entry. A token equal to `line` or `steps`
  makes `ledger.json` unreadable and publication stops with its "is unreadable"
  error; a token equal to `ledger` leaves a receipt without its summary when
  read back. Masking matches inside longer words: a token equal to `line` also
  changes `deadline`.
- The check and the publication are separate processes with their own inputs:
  a reason word that is an input of the publishing process is masked in the
  comment and other counts stay; one that is an input of the checking process
  only is shown.
- An input equal to another member the ledger needs, such as a row's
  `attempt`, still makes the ledger unreadable, as before.

Limits: Android records nothing, so the note never appears there and its
absence says nothing. A tap on a keyboard key returns before the live check.
Native type focus and the strict path are unchanged. The trace and `qaren watch`
events do not carry the word.

The ledger's `speed` summary groups timed action/check rows by operation, keeping
login-replay steps separate from plan steps that share a line and kind. Every retry,
passing and failing attempt of one operation sums into one logical-step duration,
even when a capture refusal changes the block name. `stepMedianMs`
and nearest-rank `stepP95Ms` cover all those logical steps; `steps`, `passed`
and `failed` count them, with the last attempt determining whether a step
passed. Declarations are excluded from the step counts and percentiles. Their time
still contributes to `walkMs`, which sums all timed row windows, not app preparation
or teardown. The waits `--pace` added are left out of all these durations. `report.md` prints these summary values under Run details; inspect the ledger
for individual timing breakdowns.

Without timed rows, `speed` is omitted. With timed rows but no timed actions
or checks, counts are zero and percentiles are omitted (shown as `n/a` in the
report). An interrupted child without a final result retains row evidence
but omits `speed`. A core walk ending without a result attributes `failure.step` to
the in-flight step, falling back to the last row's line or `0` when no row exists.
Timing is passive: it does not alter verdicts, actions or
budgets, and the CLI drops malformed timing rather than rejecting the ledger.
The [row timing implementation](../qaren-core/src/qa/row-timing.ts) owns
aggregation; [CLI decoding](src/core.rs) and [report rendering](src/report.rs)
own consumption.

<a id="development-target-admission"></a>

Launch admission requires a development JS bundle with `__DEV__ === true`.
Registered-target connection, setup, React readiness and origin proof share
`min(remaining walk budget, deadlines.attach_seconds)` (120 seconds by default).
This window starts when the first target registers after an initial no-target wait;
patient recovery retains its separate post-relaunch deadline.
Retries do not renew this deadline. Each candidate's handshake, responsive-JS
probe and development-state probe are capped at 1500 ms and clipped to the
active deadline, so an unresponsive candidate leaves time to inspect the next
scoped candidate. Other CDP clients retain their existing fallback behavior.

If the latest complete scan finds only explicitly false targets,
QaReN refuses `DEV_TARGET_MISSING` (exit 4) before any plan step, with
`next_action: use_development_bundle`. Check the launch URL and build variant;
a dev-client native build alone does not prove the JS bundle uses development
mode. An unchanged retry cannot repair bundle mode. Restart only the owned app
and Metro after proving stale Metro served the wrong bundle and obtaining
approval for volatile state loss. Device restart, unchanged native rebuild and
cleanup/fresh prepare cannot correct bundle mode; a corrected build requires
separate authorization.

The last complete scan survives transient failures and deadline-interrupted
rediscovery or connection attempts. A newer complete scan replaces it; a completed
read with no matching targets clears it immediately, even while readiness keeps
polling. A proven `__DEV__ === true` probe invalidates earlier non-dev certainty immediately, even
if setup subsequently stalls. Target/context replacement also clears that certainty.
An empty scan, undefined or unknown development state, or a failed or pending
scan without retained all-false evidence cannot establish production mode.
After a registered candidate failed to prove development mode, those cases
refuse with receipt
`CORE_REFUSED`, inner `CDP_NOT_CONNECTED/no_dev_target_unknown` (or
`dev_runtime_unproven` when every page still answers undefined, below) and
`inspect_development_target`. A proven dev bundle that does not start React
refuses with inner `CDP_NOT_CONNECTED/react_readiness_timeout` and
`inspect_bundle_readiness`. A late dev target may admit only if setup, readiness
and proof all finish before the same deadline. Cancellation wins over admission.

A complete connect scan in which every page on the pinned device answers
`__DEV__` undefined puts admission in an idle state; an incomplete, unknown or
mixed scan, or a changed candidate set, restarts it.
After max(readiness window, 60 s) of continuous idle, admission re-reads
liveness and Metro's bundle counters. A bundle completion since the latest
launch, or a bundle request inside that window, extends the wait once by the
same window. Otherwise iOS relaunches the app once, through the same manifest
warm-up as patient recovery and under its relaunch cap, clipped to the attach
deadline and the walk budget; an empty list after that relaunch still qualifies
for patient recovery. While the [iOS bundle hold](#ios-bundle-hold) applies, that
relaunch also gets a new attach budget, because its bundle has to load again.
A second full idle window after the relaunch, or the
attach deadline while still idle, refuses `CORE_REFUSED` with inner
`CDP_NOT_CONNECTED/dev_runtime_unproven` and `inspect_development_target`.
Without a possible relaunch (Android, an already-opened session, the shared
relaunch cap reached, or too little budget) an idle page refuses only at the
attach deadline. Nothing attaches to a page whose development mode is
unproven. The facts add `bundleBuilt` (`completed`, `failed`, `none` or
`unknown`) beside `bundleRequest`. The Metro drain counts the Expo CLI's
`Bundled` and `Bundling failed` lines after stripping ANSI codes and matching
the trailing module count; HTTP status is not used because bundle responses
are multipart. Counting continues while log text is withheld. Request and
outcome counts are baselined before launch and rebased on relaunch.
`completed` takes precedence if both outcomes were observed since that launch;
`none` means readable counts showed neither, and `unknown` means the outcome
signal or launch baseline is unavailable or invalid. Both observations cover
every device on that Metro port, so neither proves this app's bundle outcome.
The facts also add `foreignPages`, the number of distinct other device names with pages
on the port, and `sameNameDevices`, the number of Metro device connections
advertising the app under the run's simulator name; each is absent when unknown
(no simulator pin, or the latest target-list read failed). Several same-name
devices still refuse as ambiguous at selection. A positive `foreignPages` adds
"give each lane its own `metroPort` and its own simulator name" to the refusal;
zero does not prove the port private, because a device whose inspector socket
has no page is invisible to the target list.

`failure.recovery` carries the typed cause, instruction, stage/count/budget facts
and five ordered rungs with applicability, state-loss and approval fields.
Inspect terminal evidence first; a changed new run gets a new budget. Resource
restarts require evidence of stale owned resources, device restarts require a
proven device fault, native rebuilds require a proven native mismatch, and owned
cleanup/fresh prepare is the last resource reset. State-losing actions require
approval and ownership proof. Total walk expiry before admission uses
`inspect_admission_budget`; elapsed time alone does not establish bundle mode.
A live app with no registered target and a received or unknown bundle-request
signal keeps waiting within the walk budget; once a target registers, setup uses
the registered-target deadline. On iOS, before any target registers, a no-target
wait can refuse after the attach limit when the app is proven dead or Metro has
received no bundle request since the latest launch. Liveness and bundle-request
evidence are re-read at that boundary; each relaunch rebases the request count.
Android's early refusal is described below.
Patient no-target manifest recovery below keeps
its distinct warming, relaunch and post-relaunch attach deadlines, all clipped
to the remaining walk budget.
On Android, target discovery and every debugger call wait for the app's first
React views. The [first-views reader](../qaren-core/src/handlers/device-session.ts)
reads `adb shell dumpsys activity top` on the selected serial, bounded to 5 s,
and parses only the app's activity sections whose header carries a process ID,
wherever it stands in the header: a `com.facebook.react.views.*` class means
loaded, none means loading (also when the dump timed out while the app starts),
and no such section, an empty output or a failed read means unknown. First views
can precede visible pixels. One gate per admission reads at most every 2 s
across readiness windows; loading keeps holding and loaded releases. Any other
answer asks again until 15 s pass with no read showing the app's process,
counted from the last loading answer or, before one, from the first read; then
attachment is allowed as before until this launch ends or a restart re-arms the
gate. While it asks again, each readiness window ends as in a hold, so the wait
spends no attach
budget. The walk budget bounds the hold, and the attach budget starts at the
first target registration after it; a start still loading at the walk budget
refuses `CDP_NOT_CONNECTED/target_readiness_timeout`. Admission-built attach
refusals end with a value-free note on the hold state. `core.log` records
value-free `android start:` lines for holding, first views seen, the first
unanswered check, check unavailable (holding, unanswered and unavailable carry
their run time), target listed, debugger connect, the driver check allowing the
opening (a decision, not proof of a readable driver table), proof start and
admission return; the post-admission overlay phase is budgeted separately. iOS
waits for the app's bundle instead, as described next.

<a id="ios-bundle-hold"></a>

On an iOS simulator, QaReN does not connect the debugger while the app's bundle
loads. Opening or closing a debugger session while vulnerable code runs can
crash the app: Hermes before 250829098.0.17 frees memory that the running code
still uses. Once Metro lists the app's page, QaReN therefore holds the
connection until the app has registered on Metro, which it does after its bundle
has run. The [hold implementation](../qaren-core/src/qa/ios-bundle-hold.ts) owns
the rules:

| The hold | When |
| --- | --- |
| ends, `loaded` | an app has registered on this Metro since the launch or the latest restart |
| ends, `build failed` | Metro reported a failed build and no completed one since the launch or the latest restart |
| ends, `signal missing` | 30 s after the last progress (page listed, bundle requested or build completed), or when Metro's count can no longer be read; while a build runs, only at the attach budget |
| does not apply | a kept app (`--continue-from`), an installed app, a Metro that QaReN did not start, a missing or unreadable count, React Native before 0.83.0, a Metro before 0.83.2 anywhere in the app's own, Expo's or React Native's dependencies, or versions that cannot be read |

After any end QaReN connects as it does without the hold. The attach budget starts
after the hold, the walk budget bounds it, and `core.log` records value-free
`ios start:` lines for its start, its end with the outcome, and each debugger
connection.

The hold narrows the risk; it does not repair the engine. After it, QaReN can
still open a session while the app runs vulnerable code, and an affected engine
can still crash. Metro's count covers the whole port, so another app on that
Metro can end the hold early. A reload during the attach keeps the old
registration, so its second load is not held. A bundle that throws while it loads
never registers, so such a run connects up to 30 s later.

<a id="ios-app-ends-while-attaching"></a>

QaReN also watches the app's process on an iOS simulator from the start of the
attach until admission. It checks the process twice a second and confirms a
missing one with a second read. No process, or another process ID than the last one
read, means the app ended; a failed read concludes nothing. When the app ends, the current wait stops
and admission starts the app again once, without waiting for the next readiness
window. It uses the relaunch described [below](#ios-attach-relaunch): it checks for a foreign
driver before and after the manifest wait, needs 30 s of walk time, and gives the
new start a full attach budget. It sends no launch command when a
process of the app is running again by then. The session open starts an ended app
by itself; that counts as the one restart, also when the new process ends before
the next look, and QaReN connects again before it proves the bundle. A second end,
an end after the open, a kept app, too little walk time or no relaunch left refuses
at once; a kept app refuses as
[continuing an earlier check](#continue-a-check-on-the-kept-app) describes. The
[watch](../qaren-core/src/qa/ios-app-watch.ts) and the
[admission loop](../qaren-core/src/qa/admission.ts) own these rules. A Metro that
QaReN did not start is watched too, but not held. A physical iPhone is neither
watched nor held.

After a restart, the receipt carries the note `app_restarted_at_attach` with the
time of the end, what started the app again (QaReN, the session open or something
else) and what the app's crash report says, and the report and the pull request
comment say "The app's process ended once while QaReN was attaching, and the app
was started again." That sentence is left out when the app ended a second time,
because the refusal then names both ends. A refusal for an ended app has the inner
class `app_process_ended`, liveness `dead`, and one of these causes:

| End state | Cause | `next_action` |
| --- | --- | --- |
| the app ended again after the one restart | `app_process_dead_after_restart` | `inspect_app_crash` |
| another automation driver blocked the restart | `app_restart_blocked_by_driver` | `wait_for_other_driver` |
| QaReN's restart did not complete | `app_restart_failed` | `check_device_connection` |
| QaReN did not start the app again | `app_process_dead` | `inspect_app_crash` |

Such a refusal reads the app's crash report after teardown. It waits up to 15 s for
the report, stops at the first match or on cancellation, and takes only a crash of
this app on this simulator from the end it reports. A run that recovered reads
once and does not wait. The refusal and the note carry only the
crash time and fixed tokens, never the report; without one they say "no crash
report had arrived yet" and name the folder.

On Android, when QaReN installs and launches the app itself and at least 15 s of
the manifest warm-up are left, it runs Metro's request probe with a 5 s limit
before the manifest request, so Metro's bundle request count is armed before
launch. Just before the launch it reads Metro's bundle request and outcome counts
and passes them to the core when both count files are readable; otherwise the
receipt notes `bundle_request_count=unavailable`. The `expo run:android` route,
or a Metro that QaReN did not start, passes no counts: the request reads
`unknown` and the count never refuses. While no readiness wait has returned a
target, each wait that fails with a readiness timeout of the attach step, and
that the admission would retry with walk time left, is judged twice. First the
count, from the attach budget on (unlike the registered-target deadline above,
this clock includes the first-views hold), unless the wait was an unanswered
target list: a count file that is readable and equal to its value at launch
means no bundle request. Otherwise, unless the first-views gate's last decision
was to hold, and only with at least 41.5 s of walk left, one process probe
(below), cut at 11 s: two empty reads mean the app is dead, on every route.
Either is refused at that wait, unless QaReN launched the app itself with its
dev-client link and the walk budget can still hold the restarted start's own
budget (below) after the restart's command allowances, 94 s in all: then QaReN
restarts it, once per admission. If the reads before the stop take so long that
the force-stop, its proof and the start (81 s of command allowances) could no
longer return in time for that budget, nothing is stopped and the start is
refused as without a restart. After a proven stop the start is always sent once;
on a slow host the restarted start can then get less than its own budget, and
the walk's end refuses it with its next step. Before the restart it reads the
device's process table and refuses at once, without a restart, when a row
matches another automation driver (UIAutomator, Maestro, agent-device or an
instrumentation) or the table cannot be read; it then reads the reason again,
and a start that has moved on, or whose count cannot be read again, is left
alone. The restart is `am force-stop`, a `pidof` that proves the process gone,
and the same `am start` as the launch, sent once and never repeated, even when
it times out. The restarted start then has its own budget: the attach budget,
but at least 60 s, counted from when the start command returned. The early death
and zero-count rules begin at the end of that budget, with Metro's count rebased
to the restart. An eligible held turn can check Metro's count. The death probe
waits for gate release and sufficient walk time. If no probe fits, the walk can
end with `not_probed`. Other admission failures retain their existing timing. A
restart that fails after the force-stop is refused at once, and the app may be
left stopped. `core.log` records an `android start: restart:` line once the app
is proven stopped and one when the start command returns, without the link; a
failed force-stop or proof writes neither. The walk deadline cancels
pending waits and process probes; delayed timer delivery and writing the
refusal's diagnostics can delay its publication. The CLI's own `adb-am-start`
attempt notes are unchanged.

Every refusal the Android admission builds itself names the app's process: the
probe that decided it, or else one probe while time is left in the walk budget:
an `adb shell pidof` read that prints a process ID is `alive`; an empty read is
followed one second later by a second read, and two
empty reads are `dead`; a failed or unexpected read is `probe_failed`. The probe
is cut at the walk deadline, and with no time left liveness stays `not_probed`.
For other refusals, when a refusal carries Metro's counts, they are the count it
was decided on, or else the counts read at the refusal while no wait has returned a
target, or those of the idle `dev_runtime_unproven` refusal whose message prints
them; they are what Metro's log recorded on the port at the count check, for every
device on that port. After a wait has returned a target the counts are left out,
except for the idle `dev_runtime_unproven` refusal. When recovery fails, including
at the walk deadline, the refusal keeps the request count observed on the
deciding turn. If that turn read no count, it reports `unknown`. A count-only
`received` names the recorded request without claiming a build outcome.
`elapsedMs` is measured when the refusal is built, after the process read. The
"likely cause" sentence about the dev client's manifest timeout is iOS-only. On
Android, the note before the first-views note names the process (`the app's
process was running`, `was not running` or `could not be checked`), Metro's counts
(`at the count check Metro had recorded no bundle request on this port since the
launch`, or a recorded request with a failed, a completed or no completed build,
or with build outcomes that could not be read, or a recorded request alone
(`a bundle request was recorded on this Metro port since the launch`) when only
the count was read) and, for a deadline after the debugger was attached and
React was ready, the step it ended in. Each Android
refusal the admission builds itself gets a cause, a `next_action` and the five
rungs in `failure.recovery`, from the first matching end state:

| End state | Cause | `next_action` |
| --- | --- | --- |
| every scoped target answered `__DEV__` false (`DEV_TARGET_MISSING`) | `non_dev_bundle` | `use_development_bundle` |
| QaReN did not restart: a process-table row matched another automation driver | `app_restart_blocked_by_driver` | `wait_for_other_driver` |
| QaReN did not restart: the device did not answer | `app_restart_blocked_unreadable` | `check_device_connection` |
| the restart did not complete | `app_restart_failed` | `check_device_connection` |
| the app's process not running after a restart | `app_process_dead_after_restart` | `inspect_app_crash` |
| the app's process not running | `app_process_dead` | `inspect_app_crash` |
| development mode unproven, React not ready | as on iOS | as on iOS |
| attached; a deadline ended in the driver check, opening or proof | `attach_budget_after_connect` | `retry_attach_once` |
| a target wait timed out with no bundle request recorded after a restart | `bundle_not_requested_after_restart` | `check_metro_reachable` |
| a target wait timed out with no bundle request recorded | `bundle_not_requested` | `retry_launch_once` |
| a target wait timed out with a request and a failed or no completed build | `bundle_not_built` | `inspect_metro_bundle` |
| any other target wait timeout, including unreadable build outcomes | `no_attachable_target` | `inspect_app_screen` |
| Metro's target list refused the core's connection and the CLI found its Metro gone (`BUNDLE_LOAD_FAILED`, both platforms) | `metro_exited` | `inspect_metro_exit` |
| any other class | `attach_unexplained` | `inspect_admission_evidence` |

`DEV_TARGET_MISSING` keeps its code, message and next step; on Android its facts
and note carry the process. Refusals that pass the admission by keep their codes
and next steps, and the CLI's own walk-expiry refusal is unchanged. With a strict
input the refusal's text is withheld as before, and the facts and the recovery
carry the state; for a restart, `relaunches`, `relaunchFailed` and
`relaunchBlocked` carry it, and no screen or input text is read; with a TEST-PII
input the text is kept and matching words are redacted. An older `qaren` cannot
decode these causes and actions in a run folder
written by this version.
Target readiness and attachment accept only a runtime Metro reports with the
requested `appId` bundle identity (and on iOS, under the run's simulator name on
that same target), so another app on the selected device or another booted
simulator running the same app on the same port does not satisfy readiness or
get attached. Missing, malformed or conflicting bundle identity does not satisfy
readiness. A readiness match is not connection authority: exact selection still
enforces platform and ambiguity checks, and post-open origin proof remains
required. Metro identifies a simulator only by name: give each
booted simulator a distinct name, because a same-named one is refused as
ambiguous only once both have registered.
Transient target-list, WebSocket-handshake and runtime-probe timeouts, along with
inspector page closure or replacement, retry within that same deadline regardless
of host load, with bounded polling and exact-port rediscovery between attachment
attempts. A platform-filtered selection retries when the candidates matching the
requested device and bundle all have defaulted platforms and a package or device
inventory probe needed to prove their platform failed. Unrelated Metro targets
and successful readers do not block this retry. Retries back off from 1 s to
15 s within the same deadline and probe again instead of reusing a cached
failure. Matching candidates proven on another platform, or a selection with
no matching candidate or no relevant failed probe, stay terminal. If a bounded discovery wait ends with only other-bundle targets (or
targets with missing, malformed or conflicting bundle identity) on the selected
device, admission refuses `CDP_NOT_CONNECTED` without relaunch or
another attachment attempt. Exhausted readiness also refuses `CDP_NOT_CONNECTED`;
malformed target-list responses and deterministic attachment rejections refuse
immediately. Host load is diagnostic and does not decide whether the app is ready.

<a id="ios-attach-relaunch"></a>

After a target-readiness wait that saw no target on the selected device, or
persistent runtime-probe or WebSocket-handshake timeouts lasting a full readiness
window from the first such timeout (never before the original readiness window
ends), an iOS dev
client can normally be relaunched once if the remaining deadline still covers a full
readiness wait. Individual target-list timeouts and inspector page closures do
not trigger relaunch. An app whose process ended does not wait for that window; see
[the app's process ends while attaching](#ios-app-ends-while-attaching).
Before a relaunch for a missing target, admission uses the
[iOS app-job liveness rule](#check-a-plan). A live app skips that no-target
relaunch and keeps waiting within the same deadline, unless Metro has seen no
bundle request since the CLI launched the app: then it permits the one relaunch.
This uses process and request evidence, without inspecting a launcher layout.
The skipped decision is rechecked once per readiness window, so an app that later
exits or an unknown request signal that becomes readable can still recover.
The CLI enables Metro's `Metro:Server` and `Metro:HMR`
debug logs and probes the request log once before launch; its Metro log drain counts
bundle requests on receipt, before any dependency-graph wait, value-free and
also when that log is withheld. In the same way it counts the apps that registered
after running their bundle, for the [iOS bundle hold](#ios-bundle-hold). Without a logged request (a failed request probe, a
Metro without that log, or Metro owned by an `expo run:*` build) the signal
stays unknown and a live app keeps the skip. The count covers the whole
Metro server, so another simulator's bundle request also keeps the skip.
A received request proves neither that the bundle finished nor that it is still
loading, so a live app with one keeps waiting within the walk deadline.
`core.log` records the observed request signal. An absent job permits
recovery as before, and so does a failed probe unless the app has asked for its
bundle. Skipping
does not consume the one relaunch for persistent runtime-probe or
WebSocket-handshake timeouts, and a target that registers late gets the same
readiness window before a stalled handshake triggers the one relaunch. For retained admission facts,
see [runtime-input diagnostics](#runtime-inputs). Before probing liveness for
relaunch or relaunching, admission checks for a foreign driver;
a conflict refuses `BUSY_FOREIGN_FLOW`
without relaunching. The relaunch uses the same
[manifest readiness margin as iOS preparation](#ios-simulator-lifecycle).
It retries slow answers until the attach limit (or one readiness window,
if that limit has passed); a manifest error, an unreachable Metro or no answer in
time fails the relaunch. Metro can answer slowly because it is building the bundle
the app has just asked for. So after that wait, before a relaunch for a missing
target, admission reads the foreign driver, the app and the bundle count again,
the count last. An app that has asked since launch is kept, also when its process
check fails: no relaunch is sent or counted, a failed warm-up does not refuse, and
the page it registers gets a full attach budget. A live app whose count cannot be
read is kept too. A foreign driver found then refuses only when a relaunch would
follow. On a Metro shared with another simulator, that simulator's bundle request
during the wait also keeps a silent app from its relaunch.
A relaunch runs on the exact simulator with the CLI's
original `initialUrl` using `simctl launch --terminate-running-process` within
the CLI launch's 60 s bound, then waits again within the original deadline, or
with a new attach budget after the hold while the [iOS bundle hold](#ios-bundle-hold)
applies; the relaunched app is preserved unless the patient manifest recovery below applies.
A failed relaunch refuses without another wait.

Patient manifest recovery requires no CDP target, a live iOS app, no bundle request
since launch, and a QaReN manifest probe exceeding or timing out at the client's
10 s limit. This is a probe proxy, not a measurement of the client's own request.
After the first slow probe, warming backs off from 1 s to 5 s for at most 90 s,
clipped to the remaining walk budget. Two consecutive answers inside the 5 s
margin permit relaunch; the same stalled launch can then receive up to two
additional relaunches, each followed by a readiness window within the original
walk deadline. Further warming uses the longer of the remaining patient window
and one readiness window, clipped to the remaining walk budget. The checks after
the wait described above apply to each of these relaunches.
Each QaReN probe and actual relaunch retains its duration
in the run's private `logs/core-diagnostics.jsonl`, with or without runtime inputs.
Persistent failure with no bundle request remains
`CORE_REFUSED` / `CDP_NOT_CONNECTED`, with probe and relaunch timings and
“host contention is the likely cause”. Other attach failures keep their existing
recovery behavior.
If the CLI's walk deadline expires before the core reports admission, the CLI
also returns `CDP_NOT_CONNECTED` with measured host load (or an explicit
unavailable measurement), regardless of load. After admission, deadline
expiry remains `WALK_DEADLINE_EXCEEDED`; when a run with
[`--pace`](#pace-a-run-for-a-person) used up the whole-walk limit, its next action names
`QAREN_WALK_SECONDS`.
The refusal names the observed boundary, typed failure, app liveness and request
observation; on iOS it probes liveness within the remaining deadline if this launch
had not yet done so, and reads an unprobed request signal unless the app is proven
dead (Android's reads are described above). When available, `warmMs` records the final answer's milliseconds and
`warmAttempts` the total request count from the latest successful manifest warm-up,
initially the CLI's. A successful admission warm-up replaces them even if the
subsequent relaunch fails or is skipped; a failed warm-up retains the previous
measurements. With no bundle request, the iOS likely-cause message follows the
patient recovery distinction above; Android's refusal reads are described above.
The deadline preserves the latest retry's failure class instead of
replacing it with a generic probe timeout. Empty target lists, targets on another
device, another bundle and unanswered list requests have distinct classes.
The refusal also carries the measured load; the
[admission implementation](../qaren-core/src/qa/admission.ts) owns attachment
retry policy; the [CLI core boundary](src/core.rs) owns deadline classification.

When the core's connection to Metro's target list on the run's port is refused before any answer, the core's refusal carries the inner class `target_list_unreachable`; any other failed read, including a refusal after a redirect to another address or port, keeps its class. For such a refusal before admission, with the app's process not read dead and no restart blocked or failed, the CLI then looks at the Metro it started, up to three times a second apart within 4 seconds: it asks the system whether its Metro launcher process has exited (without collecting it) and connects once to the run's Metro port. If, in one look, the launcher has exited and the connection is refused, the run refuses `BUNDLE_LOAD_FAILED` (exit 4), phase `attach`, with `failure.recovery.cause: metro_exited`, `failure.log` naming the Metro log the run recorded (no line of it is quoted) and the core's facts in `failure.recovery.admission`; `next_action` is `inspect_metro_exit`. As for every failure, an unresolved cleanup makes the next action the cleanup command, and an iOS runner-cleanup recovery replaces the recovery and the next action with the cleanup's. Otherwise the core's refusal stands and the receipt's `metro_exit_check` outcome says, in fixed words, what the looks found. QaReN does not watch Metro while the core runs: an exit during a stage in which the core makes no Metro request (the runner session opening, Android's first-screen gate, proof) can first be named on a later refused read, and the attach budget, the walk budget or another finding can decide first; a refusal that already carried a development-mode finding keeps it. A Metro that is alive but not answering waits as before. QaReN restarts neither Metro nor the app in response, and Metro's exit status is not reported. A declared runtime input equal to one of the cause or action words masks that word, as for every admission cause; `failure.code` is never masked.

### Candidate provenance

The shared [candidate comparison](src/candidate.rs) rechecks the commit,
lockfile hash and worktree fingerprint. The fingerprint hashes normalized
NUL-delimited Git status records plus affected file contents, symlink targets,
absence and executable permission bits, so editing an already-dirty file is
still detected. A changed or untracked file over 256 MiB is compared by its size
and modification time instead of its content, so a disk image or recording left
in the checkout does not hold up the start; a rewrite that keeps both is not
detected. QaReN names the largest such file on stderr before it borrows the device.
Move it out of the checkout, or ignore it in Git
when it is untracked, unless the app uses it. A file of that size among the
[native inputs](#native-fingerprint-build-selection), such as under `assets/`, is
still read in full for the build decision of a run without `--installed-app`,
which is slow; the line at the start says so. Repository-root `.qaren/` state is excluded, as are the selected
app root's `.qaren/actions` entry itself, such as an untracked main-copy link,
direct `.yaml` and `.yml` action files under it, direct `.md` files under its
`.qaren/plans` and `.qaren/playbooks`, and its project profile `.qaren/QA.md`.
Untracked watchman sync cookies (`.watchman-cookie-*`) anywhere in the repository
are excluded because watchman creates and removes them in the watch root during
synced queries; tracked or modified files and directory entries of that name
remain changes. This also excludes an untracked file or symlink deliberately
named like a cookie, without any Git ignore configuration.
Gradle's output is excluded too, tracked or not: everything inside a `build` or
`.cxx` folder that lies beside a `build.gradle` or `build.gradle.kts`, and inside a
`.gradle` or `.kotlin` folder that lies beside one of those or beside a
`settings.gradle` or `settings.gradle.kts`. An Android build writes there for every
local Expo module, and for the Gradle plugin a module brings. Of all this, the
`.gitignore` Expo creates covers only `.kotlin/` and the app's own `/android`. A
source package or a JavaScript build named `build` has no build script beside it, so
its files still count. The cost is that QaReN does not notice an edit to a file of
your own inside one of these excluded folders, whether you committed it or not.
Git lists a repository inside the checkout, such as a submodule or a local Expo
module kept as its own repository, as one folder. QaReN reads that repository's own
Git status and commit too, so each changed or untracked file in it is compared,
excluded and named by the rules above, and moving it to another commit is a change.
For a submodule, files that its Git `ignore` setting leaves out, such as with
`submodule.<name>.ignore = untracked`, are left out here too.
Changes outside these exclusions, including a nested app's `.qaren/config.yaml`,
other files or folders under its `.qaren/playbooks`, or source files, and
renames crossing the excluded boundary remain candidate changes.

Preparation rechecks provenance before emitting `ready`; `check` and `pr`
recheck it before and after the walk. Detected drift fails with
`CANDIDATE_DRIFTED` and cannot return PASS. The detail names the files that
changed, up to five and then how many more, and repeats the advice about very
large files only when one of them changed; a moved commit is named instead. When
the native inputs changed but no file of the candidate did, such as an
environment value the app config reads, the detail names the part that changed on
Android and gives the planned and current native fingerprints on iOS.
The run record keeps the one fingerprint, not the files behind it, so
`qaren complete` names files only when the checkout was clean at the handoff.
A candidate that cannot be read at
all (its repository or project root is missing, a Git read fails or times out,
or an integration-tolerant comparison or the lockfile cannot be read) refuses
`CANDIDATE_UNAVAILABLE` (exit 4) instead: nothing is known to have changed, so
check that its volume or path is available again and re-run. After the walk this refusal replaces the
walk's verdict, keeps the ledger rows and records the final verification's
`classification` (`drifted` or `unreadable`). An already-cancelled walk retains
`RUN_CANCELLED`. Cancellation before the final handoff check keeps the verified
ledger verdict and withholds new publication and recipe handoffs. Passing blocks
already saved remain available. If the final report cannot be installed or its
record cannot be saved, the receipt does not link an older report. See the
[publication refusal contract](#test-a-pull-request) before publishing; re-run
against an unchanged candidate to obtain attributable evidence.

Expo's native setup rewrites the `android` and `ios` scripts in the app's
`package.json` from `expo start` to `expo run` when it creates `android/` or
`ios/`. When QaReN's own `expo run:ios` or `expo prebuild` step leaves exactly
that edit and nothing else, QaReN puts the earlier file back and says so in
`outcomes.expo_setup`. Any other change to `package.json`, even one beside
Expo's edit, stays in place and is drift. Scenario-based Android `prepare` builds
through `expo run:android`, which is not covered: when that command creates
`android/`, Expo's edit stays and `prepare` ends with `CANDIDATE_DRIFTED`.

## Test a pull request

```sh
qaren pr <number|url> --plan-file plan.md --device <simulator-UUID> --json
qaren pr <number|url> --platform android --plan-file plan.md --device emulator-5554 --json
qaren publish <run-id> --json
```

Both commands require the GitHub CLI (`gh`). GitHub commands use `GH_TOKEN` or
`GITHUB_TOKEN` when set, or the authentication stored by `gh auth login`. When
`gh pr view` fails, QaReN checks `gh auth status`; if that also fails, it refuses
`GITHUB_AUTH_UNAVAILABLE` (exit 4) before device admission, retaining both
diagnostics and advising token setup, stored login or a network check. This
refusal can also indicate a network outage. If authentication verification
succeeds but the lookup fails, `PR_UNAVAILABLE` names the failure and advises
checking pull request access and write permissions. See the
[child environment contract](#plan-checks-and-screen-evidence) for token scope,
dependency registry exceptions and redaction.

`qaren pr` reuses installed dependencies by default when the app root holds
`package.json` and `pnpm-lock.yaml`, pnpm's effective `nodeLinker` is `isolated`
(the default) or `hoisted`, and all installed modules live at the repository
root or the app root. A repository-root `package.json` is optional, so an app in
a subdirectory of a repository without one is reused too. It restores
filesystem clones into the new checkout, then still runs
`pnpm install --frozen-lockfile` to validate the lockfile and manifests.
Other layouts use the normal cold install: `pnp`, a global virtual store,
workspace packages other than the app, an explicitly configured `storeDir` that
is relative or inside the checkout, and modules linked from outside
`node_modules`. For reuse, a configured store must use an absolute path outside
the checkout so restored modules keep the same store identity. pnpm 11 reads
`nodeLinker` from `pnpm-workspace.yaml`, not `.npmrc`.
See [pnpm's layout settings](https://pnpm.io/settings#nodeLinker).
Every `pnpm exec` that QaReN starts, a direct Gradle build and an explicit `ios.build`
workspace run with `verifyDepsBeforeRun` off. The
preflight process-group probe therefore never installs dependencies before restore,
and no later step, nor a pnpm command that a build starts, installs again without the frozen lockfile, which could rewrite
`pnpm-lock.yaml` during the run.

The cache key binds the lockfile bytes, repository and app path,
full root, app, and lockfile workspace package manifests, whether a root `package.json` exists,
`.npmrc`, `pnpm-workspace.yaml`, effective pnpm install settings (including
`storeDir`), package `patches/` contents, files referenced by pnpm
`patchedDependencies`, and the
PATH-resolved pnpm and Node versions, architecture and platform. The installer
identity is kept in `run.json`. The candidate commit is not part of the key, so
a new head with the same keyed inputs reuses the entry. A dependency lifecycle
script that reads other project source outside these keyed inputs during its
first installation can carry stale output to later heads with the same key.
Set `depsCache: false` in `.qaren/config.yaml` for a cold run;
`qaren check` and `qaren prepare` do not use this cache or change prewarm policy.

Installed modules are staged before native preparation can modify them and
published only after the pre-walk candidate verification passes. Entries under
`$QAREN_HOME/runs/deps-cache/<repository>/<key>/` are immutable apart from reader
markers. Only clone copies are admitted; unsupported cloning or insufficient
space disables caching for that run, with no full-copy fallback. Restore and
staging each require 1 GiB plus the tree's apparent size in free space.

Receipts report `deps_cache=hit|miss:cold|miss:inputs-changed:<classes>|disabled|clone-unsupported|layout-unsupported`.
`miss:inputs-changed` names, comma-separated, each input class whose digest
differs from the newest entry for the same repository: `app`, `config`,
`installer`, `lockfile`, `manifest`, `patches` or `storeDir`. `miss:cold` means
no such entry exists, including entries written before these digests.
Every PR receipt includes `deps_cache_restore`, `deps_cache_install`,
`deps_cache_stage` and `deps_cache_publish` in `outcomes`: `attempted` operations
have measured durations in `timings_ms`; skipped operations have no duration and
report `skipped:<reason>`. Reasons include `cache-hit`, `disabled`, `missing-input`,
`probe-failed`, `unsupported-layout`, `clone-unsupported` and `not-reached` when
the run stopped before the operation. The dependency stage stream also reports
cache decisions. Retention keeps the two newest entries per repository
and retains any older entry with a live or unproven reader, regardless of age.
`qaren doctor` reports entry count, staging count and apparent bytes.
`qaren cleanup <run-id>` removes that run's markers and staging;
`qaren cleanup --deps-cache` removes entries without live or unproven readers
and staging whose recorded owner is proven dead. A new publication also reclaims
abandoned staging. Reader admission, publication and pruning share one lock.

Company plans, reports and recordings must remain private and must never be
published to public product surfaces. Publication's value and machine-identity
redaction does not establish that company material is safe to publish.

`qaren publish` admits only a persisted `run.json` terminal result: no
cancellation, matching final candidate verification, and proven teardown
ownership, including the recorder and runner host as well as build, core and
Metro producers. The final verification is captured before teardown removes
the candidate worktree; the terminal result is persisted after teardown
and video finalization. Immediately before writing the `pr.json` publication
handoff, the CLI rechecks cancellation; a late cancel marks that terminal result
cancelled, persists it and withholds the handoff. A missing terminal result
refuses `RUN_RECORD_INVALID`.
Cancellation refuses `RUN_CANCELLED` (exit 4), candidate mismatch fails
`CANDIDATE_DRIFTED` (exit 1), a final verification that could not read the
candidate refuses `CANDIDATE_UNAVAILABLE` (exit 4), and unproven ownership refuses
`OWNERSHIP_UNPROVEN` (exit 4), before uploads, comments, label changes or block
write-back. A plain QA FAIL can still be published as a report when these
conditions hold. Later recovery does not upgrade the original terminal result;
re-run `qaren pr` to obtain publishable evidence. Saved actions already on disk
remain untouched.

`qaren pr` runs the same pipeline as `check`, from the app's directory with the
same `.qaren/config.yaml` and plan, but walks a detached worktree at the pull
request head in `wt/` under the [run directory](#ios-admission-and-cleanup). It refuses unless origin's
`pull/<n>/head` is the head GitHub reports and the worktree is clean at that
commit, both before the lease and again before the walk. Fetch verification uses
a per-run local ref rather than shared `FETCH_HEAD`, so concurrent PR runs
verify their own fetched commits.

A fetch and a worktree add, remove or prune fail when another Git command adds or removes a
worktree of the same repository at that moment: Git reports
`failed to read .git/worktrees/<name>/commondir`, `Invalid path`, or another path in
`.git/worktrees` with `No such file or directory`. QaReN asks these commands for English messages,
whatever language your shell uses, so that it knows this error. `qaren pr` and `qaren publish`
then run the same Git command again, at most seven times with growing pauses of about six seconds
in total. `Permission denied` and a failed `post-checkout` hook are never tried again. If the error
stays in the fetch or the worktree add, `qaren pr` ends in `PR_WORKTREE_FAILED`, and the next action
says how to clear an entry that a stopped command left unfinished. If it stays in the removal, the
run keeps its own result and reports `cleanup.pr_worktree` as unresolved with Git's error.

On iOS the simulator screen is recorded from just before the walk to just after
it. On Android, `pr` follows the [Android run contract](#check-a-plan).
API 34 or newer records one continuous MP4 with `screenrecord --time-limit 0`,
including walks longer than 180 seconds. API 33 and older still run the walk,
but skip recording with the explicit video-unavailable reason that Android
API <34 stops screen recording at 180 seconds.

Both platforms encode the capture to `media/video.mp4` (H.264, 30 fps), using
`ffmpeg` and checking playable duration with `ffprobe`. Each frame keeps the
capture's presentation time; the capture's decode timestamps are ignored, so
the published trim lands on the recorded moment. The last captured frame is
always kept, however short its stored display time. If these tools are
unavailable, capture cannot start, or finalization fails, the walk can still
complete and the receipt's `video` outcome says why, after the published copy is
prepared, so a failed trim is reported rather than `available`. An unavailable
video also carries a closed `videoReason` code (`not-recorded`,
`recorder-failed`, `copy-failed`, `ffmpeg-missing`, `encode-failed`, `no-playable-duration`,
`cancelled`, `runtime-input-withheld`, `request-fixture-withheld`, `private-history-withheld`, `interrupted`, `walk-refused`, `no-admitted-frame`,
`no-window`, `no-frame-after-login`, `trim-failed`, `android-unsupported`, `published-copy-missing`,
`other`) in the receipt and `pr.json`, keeping the detail text unchanged; a
too-large recording is its own outcome, and unrecognized detail text in older
`pr.json` files loads as `other`. `qaren publish` stores the reason it published
in `publication.json` and the receipt's `publicationVideoReason`. For withheld video, QaReN reports the selected policy's withholding reason, except when an
interruption, the refusal of a recorded walk after the app was admitted, or a cancellation left no video to withhold: then
the receipt, the report and the comment all give that reason. An interrupted run that made no recording, because of its runtime inputs, request
fixtures or inherited private history, gives that cause instead. For
unavailable video, the local report and run receipt can include recorder detail.
Newly rendered public text and the publish receipt use fixed wording for the
closed reason, with structured continuity information when available. A kept video can also have
a `video_summary` explaining recorded runner recovery. The local recording stays
complete; `qaren publish` uploads only
`media/video-published.mp4`, trimmed under the [video publication contract](#video-publication).

Blocks the walk saved are copied to `blocks/` before the
worktree is removed. If the pull
request moved during the run, the receipt names the tested commit in
`tested_older_commit`.

`--commit <sha>` names the only commit the run may test, by its full id. When GitHub
already names another head, `qaren pr` refuses with `PR_HEAD_MOVED` and exit 4 before it fetches
anything. A push right after that lookup can still be fetched, but ends in `PR_WORKTREE_FAILED`
before it is checked out. Without the option it tests the current head.

Normal teardown and dead-owner recovery remove the PR worktree only after
cleanup proves the recorded build, core, Metro, recorder and runner-host
outcomes removed or absent.
Any retained, refused or unresolved producer outcome keeps the worktree recorded
for `qaren cleanup <run-id>`. Metro cleanup requires proven process-group absence
after reaping owned children; a free port or dead launcher alone is insufficient.
Present or unknown group evidence retains Metro ownership and any applicable lease.
Successful PR worktree removal reports measured reclaimed bytes, or explicitly
reports that the byte count is unknown, including dead-owner recovery. Once a
playable local video replaces the raw capture (`media/raw.mov` on iOS or
`media/raw.mp4` on Android), the raw capture is retired and its reclaimed size
is reported; failed finalization retains it.

An unproven recorder shutdown retains recorder ownership and the device lease,
including when recording startup fails. Teardown retries an unresolved stop;
the receipt's `cleanup.recorder` reports that final outcome. If shutdown remains
unresolved, recover with `qaren cleanup <run-id>`; iOS follows the
[iOS admission and cleanup contract](#ios-admission-and-cleanup).

Android recorder cleanup requires the run's device lease, its recorded device
endpoint and a compatible borrowed adb server. It signals only the device
recorder matching the per-run output path, first with INT, then with KILL if
needed; a KILL fallback is recorded as abnormal media finalization. Cleanup
must prove device-recorder absence and host adb process-group shutdown before
pulling the media. Unknown device state retains the resource and lease.

The Android capture stays at `/data/local/tmp/qaren-<run-id>.mp4` until a
successful pull to the run's `media/raw.mp4` has durable SHA-256 evidence.
A failed pull preserves the device file and recorder resource for
`qaren cleanup <run-id>` to retry. Only when the device's own shell reports that
there is no such file, as after a recorder that never ran, does cleanup retire
the recorder without a pull. Recovery reuses a completed pull only when
the local bytes match its persisted digest, then retries device-file removal
and recorder retirement. Cleanup recovers the raw media; it does not encode a
video or upgrade the original publication verdict.

`qaren publish` posts one comment: the structured PASS/FAIL/REFUSED verdict and refusal code, the
tested commit with [what it was tested on](#name-the-machine-in-the-report), an eligible available video, the plan's title and its walked lines
with ✓/✗, or `?` for an [unproven plain Scroll](#occluded-taps-and-focus), an available failing screenshot and collapsed run details. The failing-step
detail uses a fixed summary or an omission notice. Plan lines come only
from the walk's own rows, never from the raw plan file, so typed values stay out.
The title is the plan's first `# ` heading, read when `qaren pr` runs. It is cleaned
like the other text, but QaReN cannot tell a typed value in it: keep private values out
of the title. A plan without that heading shows no title.
The hostname, home directory, user name, absolute paths, device UUIDs, the run's
device ids, serials and ports (recorded privately in `pr.json` as
`identityValues`) and private network addresses are removed from the comment.
Known identity values shorter than three UTF-8 bytes are not masked. Matching
ignores ASCII case and rejects matches next to ASCII letters, digits or hyphens;
a recorded port number also masks the same number elsewhere in the text. It then
removes the `needs-qa` label only if the current head is the tested head; otherwise
`publication.json` and the receipt record `retained-head-changed`.

With `proofInDescription: true` in the app config when `qaren pr` runs (the choice is
persisted in `pr.json`; publish never re-reads the config), `qaren publish` also writes one
section between `<!-- qaren-proof:start -->` and `<!-- qaren-proof:end -->` lines into the
pull request description: the verdict, the tested commit, a link to the comment, and the
video. The video is the asset the comment upload already produced, used only when the comment
attached it under the [video publication rules](#video-publication); a withheld or missing
video shows the comment's own video sentence and no URL. A proof section without a video URL uses the current public wording. Publishing a new `qaren pr` run
replaces an existing section instead of adding one; re-publishing a run whose section was
already written leaves it unchanged. Text outside the markers is kept byte for byte relative to the body
publish last read; publish makes up to three reads and writes only after two consecutive
reads agree. GitHub offers no conditional edit, so a human edit landing between that read and the write
can still be lost. The comment is always posted first, and a skipped description leaves the
receipt `Published` with `outcomes.description` naming why. Head-drift skips are final when
the head is neither the tested commit nor this run's verified saved-block writeback commit.
If the description kept changing, GitHub refused an edit or read, or the comment could not
be read back, re-run `qaren publish` to retry the description. The ambiguous-marker
skip is final for that run: fix the marker pair so one QaReN start line precedes one end line,
then publish from a new `qaren pr` run; this run's comment already holds the proof and video. Upgrade every
CLI/CI runtime before adding the key; older versions refuse it.

A saved block is published only verbatim, and only when the walk met the strict
[video publication rules](#video-publication) and the
machine redaction would leave the block unchanged. Any other block stays in the
run's `blocks/` directory and is never rewritten; `publication.json` and the
receipt record `withheld <slug>: <reason>`. Published blocks are committed to the
pull request branch with a `Qaren-Run: <run-id>` trailer, using your own git
identity and a push lease on the tested commit. Every effective origin push URL
reported by Git must match the pull request's repository. Mixed, unknown or
unproved destinations prevent a push. When the branch moved, the pull request
comes from a fork, or destination verification fails, a second comment carries
the admitted blocks' YAML instead. Writeback refuses an ambiguous slug or a
destination with the other extension rather than creating a second sibling.

With `keepBlocksLocal: true` in the app config when `qaren pr` runs (persisted in
`pr.json`), `qaren publish` never writes saved blocks to the pull request: it
makes no commit, no push and no blocks comment. The blocks stay in the run's
`blocks/` directory and `publication.json` records `kept in the run folder`. The
QA comment and the label are unchanged.

Before retrying an unpushed block commit, publication verifies that its sole
parent is the tested commit, its changes affect only currently admitted block
paths, and those files contain the admitted verbatim bytes without ambiguous
`.yaml`/`.yml` siblings. A matching cached commit is reused; otherwise a new
commit is built from the tested head using only currently admitted blocks.
The replacement does not descend from the rejected cached commit. Every newly
created commit, including a replacement, passes the same parent, path and exact
Git-blob byte checks before it can be pushed. Git filters or line-ending conversion
that change the saved bytes cause fallback to the verbatim blocks comment; QaReN
does not normalize the bytes or change `.gitattributes`. The same push lease
still applies; a failed commit or push falls back to the blocks comment.
When all blocks are withheld or privacy admission fails, no block commit is
pushed. A cached commit already at the remote branch head is reconciled as
published only when Git's effective origin fetch URL also matches the pull
request's repository and readback succeeds. A mirror, unknown destination or
failed lookup cannot prove publication; the verified push or fallback path
remains available. Reconciliation neither rewrites history nor claims earlier
content passed the current privacy gate.

Each step is recorded in `publication.json`. On retry, QaReN regenerates each body. It can adopt the authenticated publisher's
QA comment using the current marker or the validated marker from the previous
`comment.md`. A saved-block comment must match the body generated from the currently
admitted blocks. If no marker matches, QaReN posts the regenerated body. An
already-posted comment retains its original wording.
Cached bodies are not reused. Already-posted comments are neither edited nor deleted.

Publication holds an exclusive file-descriptor lock on `publish.lock`; a
concurrent publisher fails until the holder exits. While a comment is posted, the
publisher and its `gh pr comment` process both hold `upload.lock`. `gh` runs in its
own process group, so stopping `qaren publish` with Ctrl+C or a kill can leave its
upload running. Before a retry reads or posts a comment, it waits up to 10 minutes
for such an upload to end, then adopts the comment that upload posted instead of
posting a second one. If the upload is still running after that, the retry fails
and asks you to stop that `gh pr comment` process. Both files remain after
release; their existence does not mean publication is active. Do not delete
either to bypass contention.

### Name the machine in the report

The comment's tested line says what the run read about its device, for example
``Tested: commit `abc1234` on iOS, iPhone 17 Pro, iOS 27.1`` or
``Tested: commit `abc1234` on Android, API 35 emulator``. The model comes from the simulator's
device type, not from its name. A fact the run could not read, or that does not have its usual
form, is left out.

When several machines run your checks, set `QAREN_MACHINE_NAME` to a name you choose for each,
such as `mac-1`. The line then ends with `by mac-1`; the local report, the receipt, `run.json`
and `pr.json` carry the name as `machine`. The name has 1 to 32 lowercase letters, digits or
hyphens and starts with a letter or digit. `qaren check` and `qaren pr` refuse any other value,
and this computer's own host name (with or without its domain) or user name, with
`MACHINE_NAME_INVALID` (exit 4) before a device or GitHub is touched. Unset or empty, no machine
is named. The name is public in the comment, so choose one that says nothing private.
Reports of runs from an earlier version still publish, with the platform alone.

### Video publication

Declare the video policy in the selected app config (`--config <path>` selects another file); screenshots use the same setting; without the key the run uses dev mode (non-strict rules):

```yaml
video: non-strict
```

- `strict`: privacy mode; today's privacy checks apply; clean walks can publish. It does not check ordinary on-screen text, such as a greeting with a name, unless it is listed under [`privateOnScreen`](#private-texts-on-screen), so a publishable video can still show it. A person must watch the clip before sharing it.
- `non-strict`: use only when the app shows test data. Non-SECRET observations, literal fills and TEST-PII inputs can publish video and screenshots. Detected SECRET causes still withhold them: secure fields (including empty fields), SECRET or literal fills into unreadable fields, concealed fills of protected values, code rows and echoes attributable to protected values. A TEST-PII Fill that cannot be read back is not protected unless its field is secure or its value collides with a SECRET value. A readable, non-secure field whose native label may contain its value does not alone veto a PUBLIC or TEST-PII fill. A run holding SECRET runtime inputs also withholds video and screenshots, even if they are unused.
- Absent: dev mode, the default: non-strict rules apply, recorded as default-non-strict in the receipt, ledger.json and pr.json; doctor warns so the choice is visible. Runs recorded by earlier versions without a declaration keep their recorded undeclared policy and strict rules when published later. Any other value, including null, refuses SCENARIO_INVALID.

The run receipt and local report name the selected config using the existing local redaction: its app-relative path for files inside the invoking project, or its filename for external configs, with private values redacted. The PR comment names the policy and refers to the selected app config. The optional proof section uses the same fixed reference when it gives legacy policy guidance. Both public bodies omit the config path. Policy and eligibility are persisted with the run; `qaren publish` never re-reads the current app config. A missing or unknown eligibility verdict still withholds video. Saved-block publication retains strict rules; temporary tap-comparison screenshots follow the selected mode.

Feature artwork withheld solely for an ordinary accessibility value without a typed safe path (ANT-664) is eligible in non-strict mode and remains withheld in strict mode and in runs recorded as undeclared by earlier versions. The [screenshot publication regression](tests/publish_flow.rs) covers this policy decision with synthetic artwork; it does not establish live device acceptance.

The selected config can declare the video mode. `qaren check --installed-app` forces
strict mode. `--record` turns on recording for a standard check and uses the
configured video mode.

Both policies mask SECRET runtime inputs in text output and apply the same readback restrictions to those inputs. When a capture contains a secure field, QaReN leaves its screen element's value unset, uses the private values it has learned to mask matching text in output, skips the row screenshot and withholds video publication for that window. Strict rules withhold subsequent row screenshots for the rest of the run. Under non-strict rules, a successful login replay before the first passing plan row restarts the screenshot window from the latest capture. A local recording can contain the screen, including content shown between captures. A runtime input displayed in a non-secure field can be marked `(test-pii)` only if it is test data; that annotation cannot exempt secure fields or code rows. Non-strict rules apply by default or by explicit declaration. Neither establishes that the app contains only test data: an undeclared secret prefilled into a non-secure field, real personal data, or a value visible only between captures can appear in published media. QaReN does not mask media regions or identify the backend. Use a matching CLI and runtime. CLIs that predate the video key reject configs containing it. Removing the key returns to dev mode (non-strict); declare video: strict for privacy mode.

For non-strict privacy withholding, the report of a recorded run and the PR comment name
the protected cause. They offer the `(test-pii)` hint when a SECRET input is observed in
a readable, non-secure field and no disqualifying protected cause occurs in the publication
window. Secure fields, code rows, protected concealed fills and handler-detected
private fills suppress that hint, even when runtime-input classification came first.
An unused SECRET input still withholds video without the hint.

The following eligibility rules describe strict runs and runs recorded as undeclared by earlier versions. Both modes keep the same admission/login window, continuity, media validity and size limits.

Video publication eligibility and a value-free withholding reason are persisted
in `pr.json`. A plan containing any fill/type step keeps the recording local,
even if that step never executes. Otherwise, the uploaded copy starts at the
first plan step's start, or admission after [overlay clearance](#check-a-plan)
if the step start is earlier or unavailable.
The first step's start and last-row end use the existing ledger bounds as
recording offsets, accepting up to the recorder-start delay of lead-in rather
than moving the end cut into teardown. Admission and login recording offsets
remain lower bounds. Nothing before the login boundary is published: after a login
replay the copy starts no earlier than the first frame recorded after that boundary,
as the receipt's [`video_late_start`](#record-a-check) says. Without such a frame the copy
is one second of the first plan line's screenshot taken after that boundary, as
[`video_frame_not_held`](#record-a-check) says, and without such a screenshot there is no
copy. A copy after a login replay lasts at least one second. Nothing before admission is published either, with one exception:
when the recording ended before the copy starts, the copy shows the last recorded
frame, which can be from before admission. That exception ends when a
[listed text](#private-texts-on-screen) showed before the plan: the rules for a login
replay then apply, with admission as the boundary.
Sensitive observations from admission onwards withhold it. The uploaded copy
ends at the conservative last-row offset, which can precede that row's recorded
frame by the recorder-start delay, so device session closing after the walk never
reaches it; the local recording stays complete. A missing or non-positive window
withholds the copy, except that after a login replay a window that holds no recorded
frame, or is not positive, uses the screenshot above. The receipt's `video_window` outcome records `start=<ms>; end=<ms>`,
both measured from admission, for a successfully prepared copy of the recording when both offsets
can be calculated without overflow or underflow. When the recording ended before
that window, the whole copy shows the last recorded frame and the receipt says so
in [`video_held_frame`](#record-a-check), which also marks a copy held to one second;
`video_window` does not count the added time. When the recording ended inside the
window, because the screen no longer changed, the copy holds its last frame until
the last row. When an eligible iOS copy does not end on the last plan line's screen,
one second of that line's kept screenshot follows, as the receipt's
[`video_end_picture`](#record-a-check) says; `video_window` does not count that second.

After preparing an eligible published iOS copy, QaReN checks for frozen video intervals
of at least two seconds. If an interval contains two or more eligible plan rows whose saved
screenshots differ beyond the same pixel-noise tolerance as the video, the receipt adds
`video_continuity: suspected-stall <ms> over lines a–b` and the publication comment
notes that those screenshots carry the evidence. Frozen times are mapped through
the publication trim offset to the rows' wall times, excluding the recorder-start
uncertainty at interval edges. Screenshot pixels are compared at the published
video's size and pixel format; only passing or failing rows from the plan's recorded
blocks are compared. Each row must have timing that bounds screenshot acquisition
entirely inside the interval, from row completion minus total row duration through
row completion. Rows without that proof and recovery retry rows with reused
screenshots are omitted.
This is a suspected recorder discontinuity, not proof of its cause; the video is
kept and publication and privacy rules still apply. Withheld rows are skipped;
an interval touching a withheld row's time span or containing its line number is
not evaluated. A failed or gated detector produces no note. The receipt-only
`video_continuity: examined` marker records successful detector completion without
proving continuity, including when every interval was skipped; absence of a note
does not prove continuity. The detector reads only the prepared publication copy
and kept screenshots, before any closing screenshot is added; it writes no media and
uploads nothing new. Strict run-wide screenshot withholding can leave no kept plan
screenshots to compare after login.

After a successful saved login replay before any plan step passes, the uploaded
copy starts no earlier than the first frame recorded after that replay ended.
Without such a frame it is one second of the first plan line's screenshot taken
after that replay, and without such a screenshot there is no copy. The
replay's fills alone do not withhold the video. Under strict rules the last observed login
screen must be clean: a typed or private value still visible there, or observed
at any later capture, withholds the video for the rest of that window. Complete
values of three or more characters also withhold capture when echoed with
changed capitalization. Under non-strict rules only a detected protected cause
withholds it, so a typed test value still on screen can appear in the copy. A
fill without readable input content keeps a privacy guard active until a
matching field has been observed on screen and then disappears. If the field is
unknown, an input must be observed and then all inputs must disappear; a field
never observed keeps the window private. Login fills after any plan step passes
withhold the video, including a second login after an earlier publication window
opened. The comment's fill-related withholding reason covers both a plan fill or
type step, executed or not, and saved login replay input. The login exception
never resets strict run-wide screenshot withholding or masking history;
non-strict screenshots share the video's pre-plan login window.

Launcher, server-picker, relaunch and dev chrome frames before admission are cut
from the copy. The last recorded frame is the one exception: a screen that did not
change since that frame was recorded is shown by it. Without a start time or a successful trim, or when an app
process change, launcher/server-picker fallback, floating button or open dev menu
is observed after admission, no video is uploaded, even if recovery clears the
overlay and the retry passes. A pre-plan login does not reset these interruptions.

[Runner recovery](#check-a-plan) or a runner leak does not alone interrupt publication when a
snapshot proves the same app process is still in the foreground, either in that
observation or a later one. On Android the [process check](#android-process-check)
gives that proof. A missing process read can likewise resolve on later
same-process proof. If the walk ends without the required proof, the copy is
withheld and the report names QaReN as the owner rather than claiming an app
restart. Proven app-stop, process-change and launcher evidence still interrupt
publication.

The ledger's `continuityEvents` records retained continuity signals with their
epoch-millisecond observation-completion time `atMs`, optional plan `line`, and
whether they counted toward withholding. Signals before admission are marked
`beforeAdmission` and do not withhold the video. The list keeps at most 16 events,
preserving counted events ahead of uncounted ones; `continuityEventsDropped`
counts omitted entries.

For an interrupted video, `pr.json` records the selected counted signal in
`videoInterruption`, preferring later proven app-stop, process-change or launcher
evidence over an earlier unresolved runner or missing-process observation.
It includes the owner, epoch time, offset from admission, offset from the start
of the untrimmed recording and optional plan line. Its `videoWithholdingReason`
follows the effective media policy, so screenshot privacy is not reported as the
cause when non-strict video is eligible. A kept video's report names the first
retained runner recovery inside its publication window; the runner frames remain
in the copy. Displayed offsets are measured after admission and mark observation
completion, rather than the start of runner frames or a position in the trimmed
video. Android's process events are the exception: their offset marks the first
capture or action after which the app's process was no longer proven.

For a video withheld as `withheld-privacy`, the pull request comment adds only the
closed cause code, for example `(generic-value)`; it omits line numbers, qualifiers
and counts. For `listed-private` and `listed-unread` it also names the plan line.

Missing, unknown or unreadable eligibility also withholds the video; the comment
explains why, without changing the run verdict.

After an interruption, or the refusal of a recorded walk after the app was admitted,
there is no video to withhold, so the comment gives that reason, or what kept an
interrupted run from recording, and neither a privacy code nor missing eligibility.

Local recordings contain raw pixels. Transient prefilled
values between captures remain a limitation for 2.1; there is no continuous privacy
monitoring or pixel redaction.

### Private texts on screen

An app that shows a real person's name can keep that name out of a pull request. List
the exact texts in the selected config, next to `video: strict`:

```yaml
video: strict
privateOnScreen:
  texts:
    - Robin
    - Müller
```

The list holds 1 to 50 different texts of at most 256 bytes each, without control
characters. A text of only spaces or invisible characters is not allowed. An invalid list, or
a list without `video: strict`, refuses with `SCENARIO_INVALID` before any device work and
never repeats an entry.
`check --installed-app` always uses strict rules, so a list works there without the key.
A QaReN core that does not confirm the list, such as one from an older version, refuses with
`CORE_REFUSED` before anything is sent to Jev or the device.

What a listed text does in a run:

- Seen on a screen QaReN reads during the clip, it keeps the clip out of the pull
  request (`listed-private`). A screen read that does not finish during the clip does
  the same (`listed-unread`). A snapshot that QaReN takes again, or takes while it hides the
  dev menu or closes a keyboard, counts when it shows a listed text. A snapshot from before
  the plan's first line counts at that line if QaReN took it after the app was admitted, or
  if it is the newest one: the clip can show that screen.
- Seen only earlier than that, on a screen or in a toast, it does not keep the clip back by
  itself, but the recording can still hold a frame of it. So the clip then shows only frames
  recorded after the app was admitted. If the recorder wrote none, the clip is one second of
  a plan line's own picture, or there is no clip. A toast QaReN could not read before the
  plan does the same.
- On Android, a text in a toast of the app counts like a text on the screen. With a list set,
  QaReN reads the app's toasts with every snapshot it takes, also while it hides the dev menu.
  A toast that waits behind another one counts too, and so do words that Android cuts off at
  the end of a long toast. A toast QaReN cannot read counts as a read that did not finish: a
  toast with a custom view, any toast on Android 10 or older or in an app that targets API 29
  or lower, a toast queue that could not be read, and a snapshot whose answer was lost or
  refused, also when QaReN takes it again.
- Android stops reporting a toast before it has faded out. So a toast from before the plan's
  first line, or from before a saved login ended, still counts when the clip starts within
  half a second after QaReN's first read without it.
- Seen anywhere in the run or before the plan, or with any unfinished read, it keeps the
  picture of the failing step out of the pull request too. The clip does not show that
  picture either.
- It is masked in the report, the comment, the plan's public title, QaReN's logs and
  the questions sent to Jev. When a word or value around it is also private because of a
  runtime input or a typed password, that word or value is masked whole.
- In QaReN's logs, the first words of a listed text at the end of a line are masked too,
  because the rest can follow on the next line. With `Robin Hood` listed, a line that ends in
  "Robin" loses that word.
- The verdict, the pictures of steps in the run folder, the proof of a Tap and what a
  check finds stay the same. `✓ "Welcome, Robin"` still passes on that screen.
- `ledger.json` keeps the number of listed texts, whether one or an unreadable toast came
  before the plan, and the plan lines where one was first seen or a read first failed,
  never a text. During a saved login that is the plan line the
  login interrupted.

A text matches in any letter case, and any run of spaces counts as one space. `Weiß`
matches "WEISS" and "WEIẞ", and `Elif` matches the Turkish capitals "ELİF". A text of up to
four letters matches only as a whole word, with an optional final `s`: `Tim` matches "Tim's"
but not "Time". A longer text matches anywhere, also inside another word. A short text in a
script without letter case, such as a two-character Chinese name, also matches anywhere.

An app can draw a character differently from how you type it. These count as the same:

- straight and curly apostrophes and quotes, and an accent used as an apostrophe: `O'Brien`
  matches "O’Brien";
- hyphens, dashes and the minus sign: `Anne-Marie` matches it with a non-breaking hyphen;
- full-width, bold, script, circled, monospace and joined forms of a letter: `Robin` matches
  "Ｒｏｂｉｎ";
- a text with or without invisible characters in it, such as a soft hyphen, a zero-width
  space or a direction mark.

Leaving a sign out is still a difference: `O'Brien` does not match "OBrien", and `Anne-Marie`
does not match "Anne Marie".

A text counts as seen when any part of its view can be on the screen. That includes a text
inside the screen but outside the frame of its scroll view, because an app can draw it there.
Neither iOS nor Android tells QaReN whether the scroll view cuts such a text off, so a listed
name in a row that a list has scrolled out of its frame can keep the clip back although nobody
sees it. The same goes for a text that another view cuts off, such as a collapsed section. On
Android it also goes for a text that is fully transparent or inside a fully transparent parent.

What stays unprotected:

- A name that nobody listed.
- A name drawn with other letters that only look the same, such as a Cyrillic "о" for a
  Latin "o" or a zero for an "O", or spelled another way, such as "Jose" for `José`. Some
  capitals drop their accents too: `Νίκος` does not match "ΝΙΚΟΣ". List each spelling your
  app shows.
- A name in other decorated letters: in brackets, in black circles or squares, flag letters,
  small capitals, or letters struck through with a separate mark.
- A name that shows only between two screen reads, between the last read and the end of
  the clip, or between the failing read and its picture. In measured runs half of the gaps
  between reads were longer than 0.7 s on iOS and 0.6 s on Android, one in ten was longer
  than 3.4 s on iOS and 1.1 s on Android, and the longest were 7.5 s and 11.4 s. With
  `check --pace`, a listed text that shows and goes only while QaReN holds a screen can be
  in the clip unseen. That includes a toast, which QaReN reads once for each screen read: a
  short one stays for about 2 s.
- On iOS, a name that is drawn but missing from the phone's accessibility information: a Text
  with a different accessibility label, inside a parent with its own label, or hidden from
  accessibility. In check runs on Android 16, QaReN saw the name in each of these cases and
  kept the clip back.
- A name drawn on the screen by a parent view that itself lies outside the screen. On Android
  also by a parent view without width or height on the left, top or right edge of the screen.
- A name in the missing part of a snapshot that came back unfinished and was taken again.
- A name inside a picture.
- A name split over several views, such as one view per letter.
- System banners, other apps and their toasts, keyboard suggestions, and web pages whose text
  the phone does not report. On Android also a text that shows dimmed behind the app's own
  open modal. On iOS and Android, a text that shows dimmed behind a system dialog, such as a
  permission prompt.
- Recordings and pictures in the run folder on your computer: the list stops publishing,
  not recording.
- The config file, the plan file and the app's own logs.
- QaReN's own paths and commands: a listed text in a folder's name stays in the next step, which
  would not run without it.
- The name of a [mock scenario](#launch-in-a-named-mock-scenario): a listed text used as that
  name shows in receipts and reports, and is passed to the app at launch.

What the list costs:

- It can hold back too much. `Robin` also matches "Robinson".
- A text on a screen that stays mounted under another one can count as seen, even when the
  clip never shows it.
- A listed word that only a screen reader speaks, such as the name of a tab bar, also keeps
  the clip back.
- One screen read that does not finish keeps the clip back, even when no listed text was
  on screen. On Android, so does one toast that QaReN cannot read, whatever it says.
- On Android, QaReN reads the toasts while it reads the screen, and the list makes no step wait
  for them. Android's toast queue often takes longer to read than a small screen, and then a
  later screen read can bring the toast. When one is still missing after the last step, QaReN
  looks once more, for 2 s at most. It leaves that look out when `QAREN_WALK_SECONDS` or
  `QAREN_STEP_SECONDS` leaves the run less than 32 s, and the clip then stays back. A toast
  that no read brings counts as unread, and so does a queue that comes more than 1.5 s after
  that screen read began.
- A Wait or a block's start that runs out its time mostly ends in a screen read that QaReN
  cuts off. With a list set, the clip, the saved blocks and the picture of the failing step
  of such a run mostly stay out of the pull request, even when no listed text was shown. The
  verdict and the steps stay the same, and what the run recorded stays in the run folder.
- When the clip is kept back, the blocks saved in that run also stay out of the pull
  request. They stay in the run folder.
- A plan or block that contains a listed text is not saved for replay.

## Preparation verbs

These scenario-based verbs retain the preparation receipt contract below;
`check` adds `pass` / `fail` results (exit 0 / 1), with typed refusals exiting 4.

### Usage

```sh
qaren prepare <scenario.yaml> [--new | --device <udid> [--boot-device]] [--json] [--dry-run]
qaren prewarm <scenario.yaml> [--json]
qaren status  <run-id> [--json]
qaren complete <run-id> <build-log> [--json]   # cooperative handoff only
qaren cleanup <run-id> [--json]
qaren cleanup <run-id> [--json] --remove-app --confirm-remove-app <run-id>/<remote-serial>/<app-id>
qaren cleanup --remove-runner --device <android-serial> [--json]
```

Every syntactically valid preparation invocation writes exactly one `qaren/1` JSON
receipt to stdout; argument/usage errors are the sole exception — they exit
`2` with help on stderr and an empty stdout. All human-readable narration
goes to stderr. Exit codes: `0` ready / cleaned / planned / working /
prewarmed, `1` failed, `2` usage, `3` unknown, `4` refused (contended
device or build lock, an unavailable device, missing prewarm authorization,
unprovable ownership, unconfirmed app removal, or rejected cooperative-handoff
evidence).

`--remove-app` and `--confirm-remove-app` must be supplied together and only
on `cleanup`; a missing flag or confirmation value, or use on another verb,
is a usage error (exit `2`, no receipt). `--remove-runner` needs `--device` and
takes no run id, `--deps-cache` or app removal; see
[Android runner provisioning](#android-runner-provisioning).

`status`, `cleanup` and `complete` load the host-level run record described
under [iOS admission and cleanup](#ios-admission-and-cleanup). `--dry-run` on `prepare`
validates the scenario + candidate and emits the planned command sequence
(listener/readiness poll probes elided) without allocating anything.

For a run that borrowed an iOS simulator and is not cleaned up, `status` always has the outcome
`device_lease_held`: `pass` while the run holds the lease of the simulator in
`device.ios_udid`, otherwise `fail`. While the run is still being prepared, or after it failed, a
`fail` does not change the `result`.

```
prepare ──► validate (scenario schema, candidate git sha, lockfile sha256)
        ──► prereqs  (tools present, metro port free)
        ──► plan     native fingerprint + machine store + cache state ──► reuse | incremental | clean
                     (decision + evidence recorded; Android non-reuse takes the
                      host-level build serialization lock here, iOS after
                      allocation and only around build and publication)
        ──► allocate  iOS:  reuse, create or fall back to a temporary simulator
                            (see iOS simulator pool); with
                            --new, create + boot a temporary qaren-<run-id>;
                            with --device, borrow the exact simulator (see
                            Existing iOS simulator)
                      NUC:  ssh <host> ~/bin/android-farm start <slot> qaren-<run-id>
                            ssh -N -L 127.0.0.1:<p>:127.0.0.1:<p>  (owned pid)
                            run-scoped adb server on adb_server_port with the
                            farm host's vendor key (fetched over ssh, 0600,
                            deleted at cleanup); adb connect 127.0.0.1:<p>
                            through it — never the Mac's global adb server
                      USB:  exclusive claim lock usb-<serial> (refuse if held)
                            run-scoped --one-device <serial> adb server on
                            adb_server_port; device must probe `device`
        ──► build+launch   iOS: CLI-owned iOS preparation (see build routes below)
                          Android: pnpm exec expo run:android --port <port>
                             (npm: node node_modules/expo/bin/cli)
                             (serial pinned via ANDROID_SERIAL + the
                             one-device server; CI=1)
        ──► verify   port owner pgid == spawned pgid, /status responds,
                     app installed + running on the recorded device
        ──► ready    receipt + durable host-level run.json

(With `build.owner: qaren` the chain branches after `allocate`: no
build+launch — prepare re-verifies the candidate, issues `handoff.json`, and
finishes at phase `handed_off`; see the cooperative handoff section below.)
```

### iOS simulator pool

For a `build.owner: cli` iOS scenario without `--device` or `--new`, `prepare`
reuses a QaReN-created simulator from this QaReN home's pool. A member is a
simulator QaReN created as `qaren-pool-<run-id>`, recorded in
`pool/ios/<UUID>.json` under the [QaReN home](#release-and-source-builds-side-by-side)
(mode 0600). A simulator without a record is
never scanned, claimed, reset, powered or deleted, whatever its name; to use
one, pass it with `--device`.

- **Matching.** One strict `simctl list devices -j` read must show the
  record's exact UUID, available, with the record's name and with device type
  and runtime equal to both the record and the scenario. The pool matches
  full CoreSimulator identifiers
  (`com.apple.CoreSimulator.SimDeviceType.<type>`,
  `com.apple.CoreSimulator.SimRuntime.iOS-<version>`); a short form such as
  `iOS26.4` is first resolved to the one installed identifier it names through
  `simctl list devicetypes --json` or `simctl list runtimes --json`. A short
  form that names no installed identifier, or more than one, keeps that run on
  the temporary `qaren-<run-id>` simulator, and `device_pool` reports `fresh:`
  with the reason. A record whose UUID the
  inventory proves absent is deleted. A malformed record refuses with
  `RUN_RECORD_INVALID`.
- **Claim.** Candidates are tried in UUID order under the same device lease
  as `check` and `--device`. A live holder, or a dead holder whose run reached
  `ready`, `walking` or `handed_off`, is occupied: that run still owns the
  session until `qaren cleanup <run-id>`. Any other dead holder is reclaimed
  only through that run's own cleanup. Under the lease the member must be
  Shutdown; a Booted member with no QaReN holder is released and skipped. When
  the pool is at its cap, each skip reason, including the
  `xcrun simctl shutdown <UUID>` hint, appears in the `device_pool` `fresh:`
  note.
- **Reset.** Under the lease, while the member is still proven Shutdown, the
  claim removes its system log store before any boot. A member whose store
  cannot be removed (no `dataPath`, a path that fails the check, or a failed
  removal) is skipped for that run: its lease is released and the run goes on
  with the next member, a new member or a temporary simulator, and the
  `device_pool_log_skipped` note names the member and why. The next claim
  tries it again. A claimed member is booted after dependencies, strict
  foreign-driver admission and a durable pending stop, and is then reset:
  the app is uninstalled and proven absent, which clears its container and
  privacy grants, then `simctl keychain <UUID> reset` runs. An uninstall or
  reset command that fails refuses `APP_RESET_FAILED`. The reset does
  not erase: trusted root certificates, device-level defaults, other apps,
  Safari and WebKit data, the pasteboard, photos, location and other
  device-wide settings survive. Use `--new` when a run needs factory state.
- **Cap and creation.** The scenario's `ios.max_devices` (default `1`, at least
  `1`) caps the number of present members of any device type or runtime. It limits creation
  only, never reuse. With no free member and the pool at the cap, including a
  recount under the creation lock that finds a parallel prepare's new member,
  the run keeps the temporary `qaren-<run-id>` path, and `device_pool` reports
  `fresh:` with the occupied members or, when none matches the scenario, the
  present ones. Below the cap, `prepare` takes the per-home creation lock
  `pool/create-ios` under the same QaReN home, recounts, creates
  `qaren-pool-<run-id>`, takes its device lease, writes its record, arms its stop and releases the lock
  before booting. A held creation lock refuses with `DEVICE_BUSY` naming the
  holding run and `qaren cleanup <run-id>` as the recovery; a creator that
  failed or crashed keeps the lock, and pool creation stays blocked until that
  cleanup. prepare never waits for a device.
- **Return.** `qaren cleanup <run-id>` stops the run's processes, shuts the
  member down after strict admission with an exact readback, keeps it and
  releases the lease last. After the proven shutdown and before the lease is
  released, it reads the inventory again and removes the member's system log
  store (`simulator_log`). If that read does not prove Shutdown or name the
  data path, or the removal fails, the stop stays pending and the lease stays
  held until a later `qaren cleanup <run-id>` succeeds. QaReN never deletes a pool member; delete one with
  `xcrun simctl delete <UUID>` when no run holds it, and the next scan drops
  its record. A creation that crashed before the stop was armed is an owned
  temporary: cleanup deletes it by UUID and name and releases the lock.
- **`--new`** keeps the previous behaviour: a temporary `qaren-<run-id>`,
  with no lease and no record, deleted at cleanup and not counted. `--new`
  with `--device` or `--boot-device`, or on another verb, is a usage error
  (exit `2`, no receipt); with an Android scenario it refuses
  `PLATFORM_UNSUPPORTED`. `build.owner: qaren` handoff always uses a temporary
  simulator.
- **`--dry-run`** names the member it would claim and the reset commands, the
  `simctl create qaren-pool-<run-id>` it would run, or, at the cap, the
  temporary `simctl create qaren-<run-id>` with the `fresh:` reason, and
  claims, writes and prunes nothing. Reuse is conditional on clearing the
  member's log store during the real claim. A member whose dead holder's run never reached `ready` is
  reported as reused after reclaiming that run; a Booted one counts only if
  that run armed its stop, since cleanup shuts down nothing else.
- **Unproven process identity.** When `ps` cannot prove this prepare's own
  birth identity, it cannot hold a device lease, so the run keeps the
  temporary `qaren-<run-id>` path and `device_pool` reports `fresh:` with the
  reason.

The pool records and the cap are per QaReN home: runs using a different
QaReN home never scan these records. Device leases follow the
[lock-root contract](#ios-admission-and-cleanup) and are machine-wide by
default, so a run using another QaReN home that borrows a pool member with
`--device` contends on the same lease.

### Existing iOS simulator

`prepare --device <UUID>` borrows that exact existing simulator instead of
using the pool, for a `build.owner: cli` iOS scenario. The UUID must
name one available simulator whose device type and runtime equal the
scenario's `ios.device_type` and `ios.runtime`. Names, `booted` and partial
UUIDs are usage errors (exit `2`, no receipt); unavailable, ambiguous or
mismatched targets refuse with `DEVICE_UNAVAILABLE` before anything is
claimed. Inventory retries and proof failures follow the
[iOS simulator lifecycle contract](#ios-simulator-lifecycle).
A Booted target is used as is. A Shutdown target refuses unless
`--boot-device` authorizes booting it, with the same meaning as on `check`
(see [iOS simulator lifecycle](#ios-simulator-lifecycle)). `--boot-device`
without `--device`, or either `--restart-device` or `--shutdown-device-on-exit`
on `prepare`, is a usage error (exit `2`, no receipt). `--device` with an
Android scenario refuses with `PLATFORM_UNSUPPORTED`, and with
`build.owner: qaren` it fails validation with `SCENARIO_INVALID`, because the
cooperative handoff carries no device-lease custody.

The run takes the same device lease as `check`, reclaiming a dead holder only
through that run's own cleanup, and records the borrowed simulator before
dependencies, strict foreign-driver admission, boot, build, install or launch.
It re-proves the lease and the exact target under custody before booting,
before each install attempt, before launch and before publishing `ready`, and
refuses rather than reboots a target that changed. Only a target found
`Shutdown` before an install attempt is re-booted, and only with
`--boot-device` (see [iOS simulator lifecycle](#ios-simulator-lifecycle)).
Builds stay generic; only install, the [warm lane](#warm-lane) settings, launch
and probes address the UUID.
`ready` keeps the lease, Metro and app for attached agents, and `status`
reports ready only while the run still holds that lease and the target is
Booted with unchanged device type and runtime, alongside the other readiness
probes. `qaren cleanup <run-id> --json`, once the prepare process has exited,
stops the run's own processes, keeps the simulator (never shut down, erased or
deleted) and then releases the lease. `--dry-run` shows the exact UUID and no
create command, and claims nothing. `--device` on a pool member keeps these
borrowed semantics: no reset and no shutdown.

## Scenarios

Scenarios are versioned (`schema: qaren/1`), narrow, and strictly validated
(unknown fields rejected). Five checked-in examples:

- [`scenarios/ios-simulator.yaml`](scenarios/ios-simulator.yaml) — Mac iOS
  simulator (device type + runtime pinned, Metro on 8791).
- [`scenarios/nuc-android.yaml`](scenarios/nuc-android.yaml) — NUC Android
  emulator slot 1 via the `~/bin/android-farm` lease contract (Metro on 8792).
- [`scenarios/usb-android.yaml`](scenarios/usb-android.yaml) — a physical
  USB Android phone by explicit serial (Metro on 8794).
- [`scenarios/cooperative-ios.yaml`](scenarios/cooperative-ios.yaml) /
  [`scenarios/cooperative-usb-android.yaml`](scenarios/cooperative-usb-android.yaml)
  — `build.owner: qaren` handoff mode (see below).

### CLI-owned iOS build routes

The default route requires the app-local Expo CLI to advertise generic build-only mode, `--no-bundler` and `--output`. For older Expo CLIs, explicitly select an existing native workspace and its Xcode scheme in the app's `.qaren/config.yaml` (or an external `check --config` file):

```yaml
appId: com.example.app
devClientScheme: exp+example
ios:
  build:
    workspace: ios/Example.xcworkspace
    scheme: Example
```

For `prepare`, the same pair belongs under `build.ios_workspace` in the scenario, alongside `build.owner: cli`. Workspace paths are relative to the app root, remain under `ios/`, and must resolve through plain directories to an existing `.xcworkspace` with a plain `contents.xcworkspacedata` file. No scheme discovery, Expo upgrade or automatic fallback after a failed build occurs. An iOS section in shared `check` config does not select this route for Android.

Both CLI-owned iOS routes finish the protected build before starting a separate owned Metro process group; see [build serialization](#native-fingerprint-build-selection) for the lock boundary. They then follow the cached-app reuse path, which starts Metro before installation without spawning it again. Installation still requires a verified simulator bundle; launch waits for proven Metro ownership, `/status` readiness and dev-client manifest warmup. Failed iOS `prepare` attempts clean up any started Metro and report the outcome in `cleanup.metro`; unresolved ownership remains recorded for [cleanup](#ios-admission-and-cleanup). The iOS non-reuse dry-run list still places Metro before compilation; use the lifecycle described here for execution ordering.

The workspace route runs `xcrun xcodebuild` in Debug against the generic iOS Simulator destination, with certificate-free ad-hoc simulator signing (`CODE_SIGN_IDENTITY=-`, no team or provisioning profile) so entitlements such as keychain access survive, and the React Native packager launch disabled. Products and DerivedData are isolated under the run directory. The existing finite-build process group and lock remain authoritative; only a clean exit with proven group shutdown can proceed to app selection, bundle verification, exact-device installation and launch. Xcode puts every app the scheme builds in one products directory, such as an App Clip beside its parent app; QaReN takes the one whose bundle identifier is the configured `appId`. When none or more than one has it, the run fails before installation with `BUILD_FAILED`, and the detail names each built app and its identifier. A wrong platform/scheme or unsupported dev-client launcher still fails before installation. Workspace and scheme selection, and the build-settings revision, participate in the native cache fingerprint, so an earlier unsigned workspace build is not reused; see [Native-fingerprint build selection](#native-fingerprint-build-selection) for the shared store and toolchain binding used by both routes.

**Native preparation remains explicit.** Supply a workspace whose native dependencies and generated inputs are ready for Xcode. QaReN retains its existing clean/incremental policy: an unproven generated native directory is regenerated through owned `expo prebuild --clean`, then the workspace is revalidated before compilation; a git-visible native tree is not regenerated, and a clean build keeps its `ios/build`, where `pod install` prepares files the Pods project compiles, such as React Native's generated code. If those files are missing, run `pod install` in `ios/` before the check. The workspace route adds no CocoaPods synchronization or codegen command of its own, and workspace existence is not proof that those inputs are current after a dependency update. A build failure is reported, not retried through another backend.

After verified cache publication and proven build-group shutdown, successful workspace builds retire their run-local products and DerivedData. The Expo route retires its run-local source app. Retirement requires the cached artifact reference to be saved and the build lock to be released with that release persisted first. Failed builds, failed publication or unresolved release or persistence retain outputs; symlinked retirement roots are not followed. Unknown build-group cleanup continues to retain the build lock and device lease for `qaren cleanup`.

### Cooperative handoff mode (`build.owner: qaren`)

With `build.owner: qaren` (workspace issue #34), `prepare` stops after
allocation: validate → deps → native fingerprint → allocate (run-scoped
simulator, or exclusive USB claim lock with **no adb server and no device
contact**) → re-verify the candidate → issue a typed
`handoff.json` (`qaren-handoff/1`) and finish at phase `handed_off` with
result `ready` — **meaning allocated and handed off; nothing is built,
installed, or launched by qaren**. The qaren session then performs the
one authoritative managed build/install against the exact allocated device,
and `qaren complete <run-id> <build-log>` binds the session's signed build
receipt to the run identity, refusing missing, stale, ambiguous, mismatched,
foreign, replayed, or late evidence (exit 4). In handoff mode,
`deadlines.build_seconds` is one wall-clock validity window starting at the
typed handoff's `issued_at`; retries never reset it. Handoff scenarios carry no `metro:`,
no `android_usb.adb_server_port`, and no `dev_client_scheme` — the session
owns those lifecycles — and the farm adapter is refused (the leased emulator
is unreachable from the session's global adb server). Cleanup is unchanged:
qaren removes exactly the allocation it recorded and never touches the
session's Metro or build. The full chain, ownership table, trust boundary,
and temporary policy live in
[`docs/qa/cooperative-qa.md`](https://github.com/Lykhoyda/qaren-workspace/blob/main/docs/qa/cooperative-qa.md).

### Project-scoped real apps

`candidate.worktree` (optional, absolute path) points qaren at an external
project instead of the workspace containing the scenario. The path must BE a
git toplevel — a subdirectory of some larger repo is refused
(`CANDIDATE_PATH_INVALID`) so a run can never bind to files outside the
project it named. Project cache state lives under `<worktree>/.qaren/`; see
[Native-fingerprint build selection](#native-fingerprint-build-selection) for
verified build storage and reuse. The fingerprint enumerates only that worktree.
Run records remain host-level; `status`/`cleanup` load them by run id without
requiring the app directory.
qaren never discovers, enumerates, or couples other projects.
`candidate.project_root: .` selects a project living at the worktree root.
Because `.qaren/` is qaren's own state, it is excluded from the candidate
cleanliness and drift comparison — an external project does not need to
gitignore it, and a clean worktree stays provably clean while qaren writes
its project caches there.

`candidate.dev_client_scheme` names the app's registered dev-client URL scheme (e.g. `exp+example`), not its Xcode scheme; it is required for CLI-owned iOS builds and cached dev-client reuse. `check` calls this field `devClientScheme`. Bundle verification checks both the registered scheme and the built dev-client launcher before installation.

### Physical USB Android

`android_usb: { serial, adb_server_port }` is a separate, exclusive
allocation path (exactly one of `android:` / `android_usb:` per scenario).
The serial must be a plain physical-device serial — `emulator-*`, loopback
forms and [wireless adb names](#android-device-rows) are rejected at validation, so the farm path's
structural guarantees never weaken. At allocate time the device is claimed
by an atomic host-level `usb-<serial>` lock in the
[configured lock root](#ios-admission-and-cleanup); any
existing claim — even one whose holder is provably dead — is a structured
refusal (`DEVICE_CLAIM_CONTENDED`, exit 4), never an adoption; only an
[orphaned lock](#ios-admission-and-cleanup) whose run record is gone is released.
A run-scoped `--one-device <serial>` adb server (host adb key
pinned explicitly) is the only path to the phone; `expo run:android` routes
through it via `ADB_SERVER_SOCKET` + `ANDROID_SERIAL`. An `unauthorized` or
`offline` device is a structured `DEVICE_UNAVAILABLE` refusal (exit 4). Cleanup
releases the claim only after every resource that can still address the
device (reverse mapping, adb server, and the build/Metro process group that
drives adb through that socket and serial) is proven removed or absent.

Every device, Metro port, bundle id, candidate revision, project root, and
artifact directory is explicit — in the scenario, the run record, or the
receipt. The scenario-based preparation verbs never select `booted`, a default device,
or "first available". `candidate.revision: HEAD` records the exact sha; a pinned
40-char sha refuses to run against any other checkout state.

## Native-fingerprint build selection

`prepare` chooses the fastest semantically valid build path and records the
decision — `reuse`, `incremental`, or `clean` — with its reason and evidence
in the run record, the prepare/status receipts (`build` field), and dry-run
plans. Speed never overrides provability: anything unprovable falls back to
a clean build, and a stale or unverifiable binary is never claimed.

**Fingerprint (`rnfp1:<sha256>`).** A sorted manifest of `(path, sha256)`
over the native inputs git considers part of the candidate (tracked plus
untracked-not-ignored — generated CNG `ios/`/`android/` dirs are build
outputs, not inputs): `package.json`, `pnpm-lock.yaml` (for an npm app,
also its `package-lock.json` bytes even when Git ignores it, and its manager),
`app.json`,
`app.config.*`, `eas.json`, `react-native.config.*`, `plugins/**`,
`assets/**`, `patches/**`, tracked platform dirs (minus build outputs),
files referenced by relative path from a static `app.json` (icons, splash,
service files, local config plugins), the traced transitive relative-import
closure of those local plugins and supported `react-native.config.js`/`.ts`
entry points, and the native
surfaces (`package.json`, `*.podspec`, `expo-module.config.json`, `ios/`,
`android/`) of `file:`/`link:` local dependencies inside the worktree, enumerated
from `dependencies`, `devDependencies` and `optionalDependencies`.
That list leaves out Gradle's output, as
[candidate provenance](#candidate-provenance) describes it, also for a module kept
under `plugins/`.
Registry package plugins named in `app.json` and bare imports in traced modules are
bound by the lockfile plus the `version` of the package Node resolution finds
in `node_modules` from the project root up to the worktree root (pnpm symlinks
included); pure Node built-ins are ignored, and a package that does not resolve to a
versioned `package.json` makes the fingerprint incomplete.
Other Node built-ins, including unknown `node:` names, make it incomplete because
they may read unbound inputs. Their refusal names the first file traced importing
the specifier, for example: `Node built-in "node:fs" imported by plugins/withX.js
may read unbound inputs; the input set is unprovably complete`. A specifier that
is not a resolvable package name also names its importing file. This attribution
is diagnostic only and is not hashed.
Local package plugins and bare imports declared through `link:`, `file:` or
`workspace:`, or resolved into worktree source outside `node_modules`, are not
traced and always make the fingerprint incomplete; relative plugin files in
the app retain their existing scan.
When a traced module contains a bare import, any nested `node_modules` directory
on the path from its directory up to, but excluding, the app root also makes the
fingerprint incomplete. Root-based package binding cannot prove that import's
resolution in this case.
Static plain-string `import` and `require` forms, including whitespace around
`require` arguments, are traced. Each module dependency must name an existing
regular file directly, with no symlink in its path, and be recursively scanned
as `.js`, `.ts`, `.mjs`, `.cjs` or parsed as `.json`. Extension inference,
directory indexes, package `main`/`exports` resolution, extensionless modules,
dynamic or template-literal arguments, escaped literals and other unsupported
syntax make the fingerprint **incomplete**, forbidding cached reuse (visible
in decision evidence). Unresolvable local refs and `workspace:` dependencies
in any of those sections also make it incomplete.

**Expo modules that `package.json` does not name.** Expo links more than an app's
dependencies: every package in its `modules/` folder and in the folders that
`searchPaths` names. When the app declares `expo`, the fingerprint therefore hashes
those packages too, on both platforms. Expo's own fingerprint is no substitute: for
such a module on iOS it reads the podspec's folder, usually `ios/`, and misses C++
shared beside it.

QaReN reads both settings as Expo does, from `expo.autolinking` in `package.json`,
where the block of the platform being built (`android`, or `apple`, or `ios` when
there is no `apple`) replaces each shared setting it names:

- `nativeModulesDir` is the folder of local modules. When it is not set or the folder
  is missing, that is `modules/`.
- `searchPaths` is one folder or a list. A folder with its own `package.json` is itself
  the package; missing folders are ignored. Of a folder in `node_modules`, only links to
  packages of the same worktree count, because the lockfile pins the rest.

Either may lie beside the app in the same worktree. A folder there counts as a module
when it holds `expo-module.config.json`, `unimodule.json`, `react-native.config.js` or
`react-native.config.ts`, or `android/` for an Android build, or a podspec for an iOS
build, so plain JavaScript feature folders change nothing. Every file of a module
counts, except:

- build outputs, dot folders, `node_modules` and `Pods`;
- the other platform's files: for Android, Swift, Objective-C and podspec files outside
  `android/`; for iOS, `android/` and Kotlin, Java and Gradle files;
- JavaScript and TypeScript outside the platform's own folder, which Metro serves.
  Codegen specs (`Native*`, `*NativeComponent*`) and `react-native.config.*` still count.

The same rules hold behind a link, in a submodule or nested repository and in a
modules folder that Git ignores; there, files that Git ignores count too. A module
or modules folder outside the worktree makes the fingerprint incomplete. QaReN does not
see search paths that a Podfile or `settings.gradle` passes to Expo itself.

**Native files in app folders (Expo SDK 56 and later).** Expo also compiles native
files that lie among the app's own source, in the folders
`experiments.inlineModules.watchedDirectories` names. Expo's own fingerprint reads none
of them, so QaReN hashes them, Git-ignored files included:

- for Android, the Kotlin files;
- for iOS, every file except scripts, style sheets, Markdown, Kotlin, Java and dot
  files, because Xcode copies files such as JSON and images from these folders into the
  app. Editing one of those rebuilds the iOS app.

`node_modules` never counts. The folders come from a static `app.json`, from the config
that Expo evaluates for a dynamic one, and from the `android/gradle.properties` or
`ios/Podfile.properties.json` of a native folder that Git keeps. A watched folder that
holds the app or lies outside the worktree makes the fingerprint incomplete. So does one
that a static `app.json` writes with a leading `./` or `../`, like any other local
reference there that names no file. Files known only from an evaluated config are bound
as their own part, `expo-watched`.

The import and ambient `process` scans ignore comments, quoted-string content
and template text when the scanner can identify them confidently; expressions
inside `${…}` remain code. Strings and template text inside bracket expressions
remain scanned to preserve computed-key detection, as does string content or a
template-text segment exactly equal to `require`, `import` or `process`.
Text later executed through `eval` or `new Function` is not scanned as code.
If the scanner encounters a non-comment `/` (including division), `<` (including
JSX), `#!`, `-->`, a raw line break in a quoted string or an unterminated
comment, string, template or placeholder, the whole file uses the previous
unmasked scan. U+2028/U+2029 or a carriage return without a following line feed
anywhere in the file also trigger that fallback. Code-site line numbers are
preserved.

On iOS the value also binds the selected Xcode (`xcodebuild -version`), so a
build is never reused across Xcode versions, and an unavailable Xcode makes the
fingerprint incomplete.

`DEVELOPER_DIR` and `TOOLCHAINS` select the inherited toolchain. The inherited
`EXPO_USE_PRECOMPILED_MODULES=0` and `RCT_USE_PREBUILT_RNCORE=0` switches select
source builds when the app's Podfile honors them; they take effect at pod
installation, not by changing existing Pods.

An Expo interface build failure retains `BUILD_FAILED`. Only a proven newer host
compiler adds `cause=toolchain-newer-than-prebuilt`; unproven versions receive
conditional interface guidance. The observed cause and recovery advice remain
available when build-group cleanup is incomplete; complete the requested
`qaren cleanup <run-id> --json` before attempting recovery.
Follow `next_action`: ask the app owner before
regenerating generated native files, reinstall Pods with the selected environment
for tracked native source, update compatible Expo patch versions, or select a
compatible already-installed Xcode with `DEVELOPER_DIR`. Preserve tracked source
and manual native changes. A successful recovery `qaren prepare` is Ready and
still owns resources: complete `qaren cleanup <recovery-run-id> --json` before
retrying the original command with the same environment. Stop on incomplete
cleanup. Blind retries, device restarts and cache deletion do not fix a compiler mismatch.

If installed Pods already prove Expo module source linkage and the failing
interface is `expo-modules-jsi`, repeating the source rebuild is not the next
step: update compatible `expo-modules-jsi` and `expo-modules-core` patch versions
or select a compatible installed Xcode with `DEVELOPER_DIR`.

Receipts report normalized `toolchain` information: selected Xcode, Swift version,
and observed Expo module linkage. Unknown evidence remains unknown.

**Fingerprint timings.** Successful build-decision and pre-walk re-check
computations report durations in receipt `timings_ms` and the `end` event's
`timingsMs`, with prefixes `plan_fp_` and `verify_fp_`, respectively. A fresh
build for a borrowed Android device is re-checked once more before it is stored,
with prefix `store_fp_`. Each prefix
has `total` (the whole fingerprint call), `list` (candidate input listing),
`toolchain` (compiler identity collection) and `hash` (input reading, tracing and
hashing). The `expo` suffix measures Expo resolution and evaluation and appears
only when attempted (on iOS for Expo or dynamic configs, and on Android for
dynamic configs); it is absent otherwise, including on static Android configs.
For each prefix, the four parts sum to no more than `total`; these are
subdivisions, not extra time to add to the enclosing stage. Only durations are
exposed: private fingerprint subprocesses emit no `cmd` events.

**Expo native identity (iOS).** When the app's `package.json` declares `expo` in
`dependencies`, `devDependencies`, `optionalDependencies` or `peerDependencies`,
qaren runs the app's own `@expo/fingerprint` (resolved through the app's `expo`
install, never downloaded) as `pnpm exec node <cli> fingerprint:generate
--platform ios` (for an npm app, `node <cli> fingerprint:generate
--platform ios`) from the project root, with the iOS build's environment
transforms (`CI` removed, `EXPO_NO_TELEMETRY=1`). Expo evaluates the config,
loads `.env` files, and hashes the evaluated config, the modules it loaded,
autolinked native modules and config-plugin inputs. QaReN accepts the output only
when it contains a nonempty hexadecimal `hash` and a `sources` entry with
`type: contents`, `id: expoConfig` and `contents` that hold the config as JSON.
Resolution failure, a failed command, a 120 s command timeout or missing required
output makes the evaluation unavailable, even if Expo exits successfully with a hash.
The command output can contain evaluated config values and is never logged or stored.
A successful evaluation binds the native-input manifest hash, Expo hash and Xcode identity in the
`qaren-expo-native/2` composite. Receipt notes record `fingerprint_parts` (hashes
only), `fingerprint_complete` and `expo_fingerprint_ms`. An unavailable evaluation
records `expo_fingerprint_unavailable`; on a static config it falls back to the
native-input manifest plus Xcode identity without adding incompleteness.

**Dynamic `app.config.*` (iOS).** qaren cannot trace a dynamic config itself,
so it still attempts Expo evaluation even without a declared `expo` dependency.
A successful evaluation clears only the dynamic-config incompleteness; every
other reason still forbids reuse. If evaluation is unavailable under the rules
above, the dynamic config stays incomplete and the decision is a rebuild as
before, with the unavailability named in the evidence. A config whose evaluated
value changes between runs (an environment read, a time or random value) changes
the hash and rebuilds.
Limits: environment read only by native build scripts (a Podfile reading `ENV`,
for example) and the CocoaPods version are not bound.

**Dynamic `app.config.*` (Android).** QaReN resolves the app's own
`@expo/fingerprint` once and evaluates `fingerprint:generate --platform android`
twice. The `expo` view removes `CI` to match prebuild, and the `expo-ci` view sets
`CI=1` to match Gradle and `expo run:android`. Both commands use
`EXPO_NO_TELEMETRY=1`, private capture and the same output requirements described
above. Resolution and each evaluation have a 120 s command timeout. Both must
succeed to bind `rnfp`, `expo` and `expo-ci` in the `qaren-expo-native-android/1`
composite and clear the dynamic-config incompleteness; `expo-watched` joins them when
a folder the evaluated config watches holds native files. Other incompleteness still
forbids reuse. If either evaluation is unavailable, neither Expo part is bound. Before
device-specific binding, the value stays the native-input manifest hash, with both the
dynamic-config and unavailable-evaluation incompleteness reasons. Rebuild evidence
records `Expo fingerprint unavailable: <cause>` with the closed cause. Static
Android configs run no Expo evaluation; device-specific fingerprint binding
follows the [Android run contract](#check-a-plan).
Android does not bind JDK, SDK or NDK identity.

A previously recorded Android build with a dynamic config and no Expo parts
rebuilds once both evaluations become available. Later checks with unchanged
complete native inputs reuse the verified APK, skip prebuild and Gradle, and
install it. A changed evaluated config rebuilds with evidence naming `expo` or
`expo-ci`, and a changed native file in a folder it names, `expo-watched`.

For dynamic configs, Android rechecks both evaluations after preparation. When
plan-time evaluation was unavailable, only the native-input manifest is compared
for drift, and a successful build is recorded under the incomplete **plan-time**
fingerprint.
An evaluation first seen after the build never becomes that build's identity;
the next check with available evaluations rebuilds. When both Expo parts were
available at plan time, an unavailable recheck gets one more evaluation attempt.
If still unavailable, the run fails with `BUILD_FAILED` and a closed detail saying
the app config could not be evaluated again after the build, including the cause.
Changed parts fail as `CANDIDATE_DRIFTED`, which names the changed file, or the
part when no file of the [candidate](#candidate-provenance) changed. Expo's
fingerprint does not leave out the build output of a module's own Gradle plugin when
the plugin's folder has a name that does not end in `-gradle-plugin`, nor any file
that Kotlin leaves in a module's `.kotlin` folder. Either can still end the run this
way, even when Git ignores the files. Kotlin normally leaves no file there. Receipt notes
include `expo_fingerprint_ms` for the plan-time evaluations.

An incomplete fingerprint over an existing generated native directory requires a
clean prebuild, which deletes that directory with its installed native
dependencies and build outputs; a git-visible native directory can still build
incrementally under the decision rules below. When the fingerprint matches but
is incomplete, the decision reason names the first incompleteness cause, such as
the dynamic config.
Other native-input symlinks hash link text plus in-worktree target content;
out-of-worktree targets make the fingerprint incomplete. The scanner is
conservative, not a full JS parser.
The lockfile digest is the selected [package manager](#package-managers)'s lockfile.

**Decision.** Verified iOS dev-client builds on macOS live under
`/private/var/tmp/qaren-native-cache-<effective-uid>/ios/<app_id>/<fingerprint>/`,
with `:` replaced by `-` in the fingerprint directory name. Isolated HOME values,
clones and `qaren pr` worktrees under the same OS user share this store. Set
`QAREN_NATIVE_CACHE_ROOT` to an exact private absolute directory to select another
store, including a private SSD location; no UID suffix is appended to the override.
The override is read as an OS string and rejects empty, relative, root-only, NUL
and explicit dot/dot-dot components. Cache roots and derived artifact paths must
be valid UTF-8 for the unchanged JSON schemas; non-UTF-8 roots fail with a
value-free `PREREQ_MISSING` before cache reads or publication. The override does
not expand `~` or environment variables, and invalid values never fall back to
the default.
Other platforms retain their HOME-derived default and validate explicit overrides;
Android storage is unchanged.

The cache is a same-UID trust boundary: its root and subdirectories must be owned
by the effective UID with mode 0700, metadata is 0600, and copied bundle files
retain owner execution permission while removing group/other permissions.
`artifact.json` is read through the held entry directory as an owned private
regular file, bounded to 64 KiB, with artifact paths relative to that entry. Access
walks root-owned or current-UID ancestry without following symlinks and rejects
foreign writes, permissive roots, unsafe objects and uninspectable ACLs. A
root-owned sticky parent is allowed only before a private current-UID directory;
for example, use `/private/var/tmp/<private-directory>` on macOS rather than the
symlinked `/var/tmp` path. macOS accepts only absent, empty or deny-only ACLs;
allow/unknown ACLs are rejected. Linux rejects present POSIX access/default ACL
attributes and accepts only `ENODATA` as proof of absence; this supports guarded
filesystem fixtures, not a Linux iOS backend. An unsafe root stops an iOS
`check`, `pr` or `prepare`, including `prepare --dry-run`, with `PREREQ_MISSING`
(failed receipt, exit 1) before it installs packages or takes a device. The
receipt names the broken rule, with the current and the required mode when the
mode is wrong, but never the path; the `native-cache` row of
[`qaren doctor`](#doctor) names the folder and its fix. Installed-app
checks build nothing and do not read the root. Unsafe entries are
ignored for reuse and left unchanged. Publication checks the boundary again and
skips optional caching on failure, retaining run-owned outputs. Root/setuid cache
mutations are unsupported. Private app binaries are never shared across UIDs;
content hashes do not authenticate a foreign-writable manifest. Owner/admin
replacement during consumption is outside this boundary.

Reads and `--dry-run` never create cache directories. The first run at the new
default is cold; QaReN never scans, imports, repairs or deletes old HOME stores.
An explicit override may select an existing store only if it passes the same
private checks. Different overrides partition storage. Temporary storage may be
purged between runs, causing a cold build; no retention guarantee or automatic
pruning is added. Remove cache entries only when no active run consumes them.
Run records keep recorded paths, and rollback can select a retained trusted old
store. Cache configuration does not configure device or build locks: concurrent
runs still need the same correctly configured `QAREN_LOCK_ROOT` independently.

Per-worktree cache state lives at
`<worktree>/.qaren/native-cache/<platform>-<app_id>.json`
(`qaren-native-cache/2`; a state with an older schema is invalid), bound to the
exact worktree, platform, app id, fingerprint, and building candidate sha.
Incremental compilation in a generated native directory requires a passing
build to have recorded its provenance and the record to remain valid when the
build lock is held. When QaReN must generate or regenerate `android/` and can
neither update nor remove the build record that names it, it stops before
generation and explains how to restore write access.
QaReN creates the cache folder's own `.gitignore` with `*` once, without
replacing an existing file. With that rule, untracked cache contents stay out
of `git status` and survive `git clean -fd`. If the ignore file cannot be
written, the run continues and reports `native_cache_ignore`. Dry runs never
write it. Under `.qaren/native-cache/artifacts/`, QaReN keeps a recovery copy
called `native-cache-state.json` beside the Android APK. This copy carries no
generated-directory provenance.

1. **Reuse** — on iOS, the machine store holds a build of this complete
   fingerprint whose content hash verifies against its record, its kind matches
   the platform, and `dev_client_scheme` is configured. Missing, invalid or
   other-worktree state does not block reuse and appears in the evidence, as
   does `artifact from machine store <path>`. On Android, QaReN uses the state
   for this worktree and app, or, when the state file is missing, the newest
   record beside an APK of this exact fingerprint, app and worktree. Recovery
   is in memory only and never restores generated-directory provenance. Android
   reuse still requires equal, complete fingerprints, a verified APK hash and
   `dev_client_scheme`. The verified dev client is installed and deep-linked
   onto candidate-bound Metro. iOS startup ordering follows
   [CLI-owned iOS build routes](#cli-owned-ios-build-routes).
   Android installs with `adb install -r -d` unless the borrowed-device reuse
   check proves the installed APK is identical and the app has stopped. It then
   starts Metro with `expo start --port`, the listen pin and IPv4-first Node options, and launches with package-constrained `am start`,
   with Expo's `EXDevMenuDisableAutoLaunch` extra so the dev menu
   does not open at launch, after trying to turn the dev client's floating button off in its saved preferences. Fresh candidate JS always comes from Metro; the evidence
   records which candidate built the binary and which serves JS — native
   compatibility is proven by the fingerprint, never inferred from the sha.
2. **Incremental** — reuse is invalid (committed native inputs changed, stored
   artifact stale/missing/unverified, no scheme, incomplete fingerprint or
   different Android target ABI) but the worktree-keyed caches are provably this
   project's. The state binds this
   exact worktree/app and any generated native dir was created by a
   recorded QaReN build with unchanged, completely fingerprinted inputs.
   Committed native directories keep incremental builds for changed or
   incomplete fingerprints. iOS follows the
   [CLI-owned build routes](#cli-owned-ios-build-routes); borrowed Android
   devices follow [Check a plan](#check-a-plan), while scenario-based Android
   `prepare` recompiles with `expo run:android` over the existing Gradle caches.
3. **Clean** — `build.strategy: clean` always bypasses reuse. Otherwise, mandatory
   whenever compatibility is unprovable and no verified
   stored build exists: state is missing and no record beside a retained APK
   proves it, state is invalid or from another worktree, generated-directory
   provenance is unproven, or an existing generated native directory has
   changed inputs or an incomplete fingerprint.
   A generated (git-ignored) native dir is regenerated
   using only `expo prebuild --platform <platform> --clean`, which deletes the
   directory with its installed native dependencies and build outputs; build
   caches outside it are kept. A git-visible native dir
   is candidate input and is never deleted — clean
   there means dropping the derived build outputs `android/build`,
   `android/app/build` and `android/.gradle`. A git-visible `ios/` is left whole:
   Xcode's output goes outside the project, and `ios/build` holds files that
   `pod install` prepared for the Pods project.

Android receipts report `native_cache_state_source`: `recorded`, `invalid`,
`reconstructed`, or `missing (<reason>)`. A present but invalid file never
triggers reconstruction. If a rebuilt state's APK fails its hash, the usual
mismatch rule applies: incremental with a committed or absent `android/`,
or clean with regeneration for a generated `android/`.

For a clean decision requiring generated-directory regeneration, `--dry-run`
includes the same `expo prebuild --platform <platform> --clean` command before
compilation on both platforms.

After a successful build the dev client (single `.app` bundle / debug apk)
is copied and content-hashed in a staging directory inside its fingerprint's
store entry (iOS) or under `.qaren/native-cache/artifacts/android/<app_id>-<fingerprint-key>/`
(Android). Android writes the recovery record in staging without
generated-directory provenance and publishes it with the APK in the same
rename. If the record write fails, the APK can still be cached and the receipt
reports `artifact_cache_record`. Copying checks cancellation between entries
and file chunks. A final cancellation check precedes moving the staged bundle
into an exclusively created run-specific generation and atomically saving cache
state with a fingerprint re-checked after the build. Android retains the plan-time
fingerprint when plan-time Expo evaluation was unavailable. Native-input drift
during the build fails the run as `CANDIDATE_DRIFTED`.

iOS builds and builds for a borrowed Android device are stored before the first
install, and the run installs the stored copy. A failed install, `adb reverse`,
Metro start or launch therefore does not cost the build. On Android the build lock
stays held until the run is ready or torn down, and native inputs are checked again
then: a change made in between still fails as `CANDIDATE_DRIFTED`, while the stored
APK keeps the fingerprint it was built from. If the Expo config cannot be evaluated
right after a borrowed Android build, the install goes on and the build is stored
after that later check. `expo run:android` installs while it builds, so
scenario-based `prepare` stores after readiness.
Cancellation before publication removes staging without changing cache state or
installation ownership. A failed state save removes the new generation and its
recovery record, leaving cache state as it stood after any earlier provenance
withdrawal.
On iOS a complete fingerprint then
publishes `artifact.json` (`path` relative to the entry, `sha256`, `kind`, `built_at`, `candidate_sha`)
create-new: the first build of a fingerprint wins, a concurrent or later build of
the same fingerprint keeps its own generation and never rewrites the record, and
an incomplete fingerprint is never published. A stored build that fails
verification is refused and left in place, so that fingerprint rebuilds until
its owner removes the entry while it has no active consumers. Nothing in the store is pruned; every
fingerprint keeps one generation per build until the store is cleaned by hand.
Android prunes the same app's directories for older fingerprints after a saved
state. An ambiguous artifact (zero or several bundles) skips caching with a recorded
reason, never a guess. Only a saved state permits ownership rebinding.

**Build serialization.** Native builds (incremental and clean) take a
host-level `native-build-<platform>` lock, subject to
[memory admission](#waiting-for-memory-before-a-native-build), followed by one shared
`native-build-slot` immediately before each build command. This queues iOS
and Android builds on the same machine. Finite builds release the slot only
after their process group is proven gone. `expo run:android` releases it on
a complete Gradle `BUILD SUCCESSFUL in …` or `BUILD FAILED in …` line in this
run's build log, or after its entire Metro process group is proven absent.
A dead group leader and a free Metro port do not prove group absence. App readiness,
cancellation and timeout alone do not release it. A qaren killed before it saved that
group had started no build, so `qaren cleanup <run-id>` frees its slot. A qaren of 2.6.0
or older started `expo run:android` before it saved the group: a run of such a version
killed at that moment keeps the slot, because its build may still run. The slot uses a private claim
token saved before acquisition and reused through group recording and cleanup,
so matching run ids in separate homes cannot release each other's slot. Public
queue output shows only the run id.

The slot wait polls every second and has one `deadlines.build_seconds` budget
from its own start. On iOS the wait also consumes the shared build window
described below. `qaren watch` shows a **Build queue**
row with the holder, lock, held time and time waited. Plain output records
each observed holder change and each completed wait. Queue events contain
only the lock name, a validated run id and durations.

**Build priority and worker cap.** By default, native app builds run under `nice -n 10`:
finite builds (`expo prebuild`, `expo run:ios`, the workspace `xcodebuild`,
direct Gradle) through the build gate's `exec`, so the recorded process and
group stay the build's own, and `expo run:android` through its own command,
so its Metro runs niced too. Builds whose command line QaReN controls get one
worker cap, `max(2, min(cores × 3 / 4, (total GiB − 8) / 2))` from the
machine's core count and memory (integer division, with memory below 8 GiB
treated as zero before the two-worker minimum): `-Dorg.gradle.workers.max` in `GRADLE_OPTS`
on both Android paths, and `-jobs` on the workspace `xcodebuild` line.
`expo run:android` also gets `-Dorg.gradle.daemon=false`; direct Gradle
already passes `--no-daemon`. The default `expo run:ios` path gets the same
cap through a wrapper: Expo starts `xcodebuild` by name with a fixed argument
list, so QaReN writes a short `sh` script named `xcodebuild` into
`ios-build/.qaren-xcodebuild/` in the run directory and puts that directory
first on that one command's `PATH`. For a build invocation (one with
`-destination` and no `-show…`, `-list…`, `-version…`, `-json…` or `-jobs…`
argument) it appends a marker line beside itself and execs the real
`xcodebuild` (the absolute path the unchanged `PATH` resolved to) with
`-jobs <n>`; anything else is passed through unchanged. The receipt claims the
cap only when that marker exists, and says `uncapped` otherwise. QaReN removes
the directory when the build command ends, recording any removal failure.
`build.jobs` overrides the machine's number and works even when the core count
or memory cannot be read; without it, an unreadable machine size leaves builds
uncapped. The Expo iOS route is also uncapped if `xcodebuild` does not resolve
or the wrapper cannot be written. Lower priority still applies. QaReN sets
`org.gradle.workers.max` for its own builds: it appends the cap after the
user's `GRADLE_OPTS`, so a value for that property in the user's own
`GRADLE_OPTS` is overridden for QaReN builds only, and the user's other options
are kept verbatim. A user who set a lower worker number there gets QaReN's
number in QaReN builds, possibly more workers, until they set `build.jobs`.
`build.jobs` is the way to choose the number; the receipt
says the cap was set over any value in the user's `GRADLE_OPTS`.
`build.priority: normal` drops `nice`. These settings belong under `build`
in `.qaren/config.yaml` for `check` and `pr`, or under `build` in the scenario
for CLI-owned `prepare` builds; they do not control cooperative handoff builds.

On an Apple-silicon Mac (the machine's `sysctl -n hw.optional.arm64` is `1`)
both iOS build routes get `EXCLUDED_ARCHS=x86_64` in their environment to
request an arm64-only simulator build. An environment value is the weakest
source, so a project's own architecture settings still win. It is left out
when any of `EXCLUDED_ARCHS`, `ARCHS` or `ONLY_ACTIVE_ARCH` is present in the
user's environment, to any value (including empty), and when
`.qaren/config.yaml` has `build.arch: all`, which
an app with an x86_64-only simulator dependency needs.

The receipt's `outcomes` record what each build got as
`build_policy:<command label>`, for example
`priority nice 10; jobs 8 (machine: 18 cores, 24 GiB); arch arm64` or
`priority nice 10; jobs uncapped (the xcodebuild wrapper did not run); arch all (build.arch: all)`.
Whenever QaReN runs `expo prebuild`, whether to regenerate a native
directory or to generate an absent Android directory, it holds the machine
build slot and records the build process group for cancellation and
cleanup. The `build_policy:expo-prebuild` outcome shows
`priority nice 10; jobs none`, or `priority normal; jobs none` when
`build.priority: normal` is set.
The dry-run command list shows the bare build commands. Nothing new is
refused: a busy machine still builds, slower. `nice` does not bound memory,
and `-jobs` bounds build operations rather than compiler processes one for one.
`org.gradle.workers.max` does not reach the NDK compile: Gradle runs two CMake
builds at once, and each `ninja` starts cores + 2 compilers.

**Native compile cap (Android).** On the direct Gradle route (a borrowed
emulator or phone) QaReN caps the NDK compile at the same job number. It writes
a Groovy init script into `.qaren-gradle/` in the run directory and adds
`--init-script <script>` and `-Dqaren.nativeCap.marker=<marker>` to the Gradle
command. The script:

- registers one Gradle shared build service that admits one task at a time, and
  binds every per-ABI `configureCMake…[…]` and `buildCMake…[…]` task to it, so
  one CMake configure or build runs at a time (configure tasks are bound because
  CMake's compiler checks start NDK `clang` too);
- gives every CMake module a ninja job pool of N for compiling and linking,
  through `-DCMAKE_JOB_POOLS=qaren_native=<N>`, `-DCMAKE_JOB_POOL_COMPILE` and
  `-DCMAKE_JOB_POOL_LINK` appended to the variant's `externalNativeBuild`
  arguments;
- writes one marker line per decision, and catches every error in its own hooks,
  so a script error leaves the build uncapped rather than failing it.

Only both levers together give N: the slot alone still lets one ninja run
cores + 2 jobs, and the pool alone multiplies N by the CMake builds running at
once. `build.jobs` is the one number for Gradle workers and the native compile.
Measured on the public Test App: an 18-core, 24 GiB Mac ran at most 8 compilers
instead of 40, with about 2.0 GiB of compiler memory instead of 5.1 to 5.8 GiB;
a 10-core, 16 GiB Mac ran 4 instead of 24, and its cold Gradle build took 176 s
instead of 130 s.

The receipt claims the cap only from the marker: `build_policy:gradle-assemble`
ends with `; native compile ` and, for example,
`at most 8 CMake jobs at once (6 modules)` when every native task was bound and
every CMake module pooled, `none (no CMake build)` for an app without native
code, or `uncapped (<reason>)`: no machine size, a script that could not be
written or did not run, an unreadable marker, or an `unbound <task>` or
`error <where> <exception>` line. ndk-build modules are left untouched (GNU Make
rejects `-D` arguments) and counted apart:
`; ndk-build modules uncapped: <count>`. `expo run:android` takes no init
script, so that route says
`native compile uncapped (expo run:android takes no init script)`.

A capped build that fails gets one retry, within the same build budget, only
when the cap broke it, never after a cancel, the deadline or the no-progress
limit, and never for the app's own build errors. When Gradle names the
script as the failure's location, the retry runs without it
(`uncapped (the cap script failed the build; retried once without it)`). When
ninja reports `unknown pool name 'qaren_native'`, as it does for an app whose
CMake declares its own `JOB_POOLS` or a module pinned to CMake older than 3.11,
the retry keeps the one-task slot without the pool
(`one CMake module at a time, jobs uncapped (ninja did not accept QaReN's job pool; retried once without the pool)`).
Such an app pays one failed attempt on every QaReN build that compiles native
code. The retry gets what the failed attempt left of the same build limit. The
receipt keeps the failed attempt's notes as `gradle-assemble (first attempt)` and
`build_host_peak:gradle-assemble (first attempt)` beside the retry's, and
`gradle_native_cap_retry` names the cause. QaReN removes `.qaren-gradle` after
every attempt and records a removal failure as `gradle_native_cap`.

The pool arguments are part of the hash AGP gives each native build folder, so
QaReN's capped builds keep their own `.cxx/Debug/<hash>` and
`build/intermediates/cxx/Debug/<hash>` folders beside yours. A fresh clone, a
pull request worktree or CI holds one set, as before. In a checkout you also
build yourself, the first capped build per job number compiles native code
once and adds one more set, and so does the first one after an upgrade that
changes the native configuration. For the Test App a set is about 1.2 GiB with
the Gradle home on the checkout's disk (0.9 GiB on Linux) and 2.3 GiB with it
on another disk (both measured on a Mac), and more for apps with more native
modules. Old sets stay until deleted.

Under 5 GiB free on the checkout's volume, a module that has a native folder of
your own (a `.cxx/Debug/<hash>/hash_key.txt` without `qaren_native`) keeps it:
QaReN adds no pool argument and writes no capped set there, modules still build
one at a time, and the module compiles with uncapped jobs when your folder is
stale. The receipt says
`one CMake module at a time, jobs uncapped (under 5 GiB free: <count> modules keep this checkout's own native build folders)`,
or names both counts when some modules are capped. A module that moves its
`.cxx` folder (`buildStagingDirectory`), sets its own `CMAKE_BUILD_TYPE`, or
was built by an AGP that writes no `hash_key.txt` counts as having none and is
capped as usual.

To delete QaReN's sets: each `.cxx/Debug/<hash>/hash_key.txt` that contains
`qaren_native=` names a hash whose folders under `.cxx/Debug/` and
`build/intermediates/cxx/Debug/` are QaReN's. From the app's folder (the one
holding `android/` and `node_modules/`; in a monorepo with hoisted packages,
also from the workspace root that holds the hoisted `node_modules/`):

```bash
find android node_modules -path '*/.cxx/*' -name hash_key.txt -exec grep -l 'qaren_native=' {} + |
while read -r key; do
  set=$(dirname "$key"); rm -rf "$set" "${set%/.cxx/*}/build/intermediates/cxx/Debug/$(basename "$set")"
done
```

Your own folders stay, so your next build stays warm. Limits: the marker lines
are written while Gradle configures, so a later plugin that replaces the
`arguments` list drops the pool while the receipt still claims it; a nested
build inside one ninja job (CMake `ExternalProject`, or Exec tasks that run
their own CMake, as when an app builds React Native or Hermes from source) is
one pool job and is not bounded by N. The script path and marker differ per
run, so an app with the Gradle configuration cache on reconfigures on every
QaReN Android build and stores one cache entry per run under its
`android/.gradle`, which Gradle removes on its own schedule.

On iOS the platform lock covers only the
build: `prepare`, `check` and `pr` claim it after the device is allocated and
release it once the artifact is verified, the pre-publication candidate and
fingerprint checks pass and cache publication is persisted, before
[run-owned output retirement](#cli-owned-ios-build-routes); Metro, install,
launch and readiness run afterwards, and the final drift checks still run
after readiness. A contended iOS claim waits, polling every second, for at most
`deadlines.build_seconds`; waiting for the lock is not build time. The build
window starts when the lock is claimed and lasts three times the effective
compile limit (learned as described below), at most 7200 s; prebuild, the
build-slot wait (bounded by `build_seconds` from
its own start), the build, verification and publication share it. Prebuild keeps
`build_seconds` as its own bound. The compile step (the iOS build, and the
Android Gradle build on a borrowed emulator, whose ceiling of three times the
limit counts from the command's start) changes nothing up to the limit; past it
the build goes on while its log drain counts new output lines (a value-free
count kept beside the log, also when the output is withheld) within the idle
window, a quarter of the limit, at least 300 s and at most 600 s. It ends by
`no_progress` (no new line for the idle window), by `window` (the window ran
out), or, for prebuild, by `command_limit`. A build that produces no output is
cut at the limit when the limit is 300 s or more; below that it is cut at the
earlier of 300 s or three times the limit. The remaining iOS build window can
stop compilation earlier. Such a cut stays `BUILD_FAILED` and carries a
`limit` block (`phase`, `setting`, `limit_s`, `window_s`, `idle_s`,
`elapsed_s`, `ended_by`, `last_progress_age_s`, `next_limit_s`, and `learned`
when the limit was raised) and the
`build_time_limit` recovery: after this run's own `qaren cleanup` has
succeeded, run again; after a `window` end first set `deadlines.build_seconds`
to `next_limit_s`, or, when the window was already 7200 s and `next_limit_s`
is absent, build the app with the project's own tools. A passing compile
records `native_build` in `timings_ms` and the `build_next_limit` outcome, and
`build_limit` when it went past its limit. Each passing compile's time is kept
per machine, platform and app in `<runs root>/build-timings/<platform>/<app id>.json`
(the last five, replaced whole); the next run's compile limit is the larger of
`build_seconds` and 1.5 times the longest of them, at most 7200 s, noted as
`build_limit_learned` and as `limit.learned` on a cut. The lock wait, the slot
wait and prebuild keep `build_seconds`. A missing or unreadable record means
`build_seconds`; `build_next_limit` is a forecast, since another run may replace
the record first. See the
[deadline defaults and validation](src/scenario.rs).
Build subprocess timeouts are capped to the remaining window, and no new
build command starts after expiry. Teardown commands and their process-identity
reads keep their own timeouts so they can stop the build and prove its group gone
after expiry; unresolved cleanup retains ownership for `qaren cleanup`.
A synchronous cache copy already in progress is not interrupted; its completion is checked against the window
before publication. Output retirement
and readiness run outside this window. Running that budget out while waiting is a refusal (`BUILD_CONTENDED`,
exit 4) whose next action names the holder run, whether it is alive, whether
its recorded build group still runs, and how long this run waited, for example
`BUILD_CONTENDED: native-build-ios is held by run <id> (alive: yes; no build process for 9 min); waited 600 s of the budget. Next: wait for that run or re-run once later; if the holder is dead, run its qaren cleanup from its home (its resources only).`
After 120 s of a live holder with no build group running the wait notes
`holder_idle_after_build`; a live or unproven holder is never taken. Running
the window out at verification or publication is `BUILD_FAILED` with the
`build_budget_exhausted` recovery. The receipt's `build_lock`
keeps the last contended wait, or the latest claim observation if none contended;
`build_lock_waits` keeps both platform and slot
observations in order. Each reports `lock`, `holder`, `waited_s`, `holder_alive`, `holder_build_process`,
`hold_s`, `no_build_observed_s` and `observation` (`none`, `observed` or
`unreadable`), never a home, lock path, token, PID or command, and failures on
these paths carry a `recovery` object with the ordered recovery ladder and
whether this run must clean up its own resources. `qaren doctor` reports the
platform lock and slot state as `native-build-lock` without claiming either. A run that
cannot observe its own process identity refuses `PREREQ_MISSING` before
claiming. An unresolved release stops the run (`RUN_RECORD_UPDATE_FAILED`)
and the lock stays recorded for `qaren cleanup`.
Android claims before allocation, refuses a live holder at once and can adopt
a provably dead holder's platform lock. The shared slot follows the stricter
[orphaned-lock proof rules](#ios-admission-and-cleanup).
Otherwise only that run's cleanup releases it after group retirement;
an unproven spawn keeps it recorded. Reused builds never claim the slot.
Private lock roots isolate their slots too; older versions, runner builds and
source builds do not participate. An Expo log without a Gradle end line keeps
the slot until the run's group is retired. iOS recovery follows the
[cleanup and orphaned-lock proof rules](#ios-admission-and-cleanup).
The lock is released after publication (iOS), after preparation (Android) or
by cleanup, only when owned build authority is retired.
On Android under `prepare`, the wait for `expo run:android` to build, install
and start the app follows the compile step's progress rule above from the
wait's own start: a time cut first becomes eligible at or after
`deadlines.build_seconds`; past it the wait goes on while it observes the count
of output lines increasing within the idle window. The window is three times
the limit, capped at 7200 s. Each turn checks admission after the slot poll and
cancellation check. A turn admitted by the end of the window finishes its
probes. A pending or refused turn also finishes its count read. Scheduling,
probe execution and file I/O can delay the return beyond the window. The limit
of this wait is not learned. When it ends by `no_progress` or `window` the
failure stays `READY_DEADLINE_EXCEEDED` and carries the `limit` block with
`phase` `expo_run_android` and the `build_time_limit` recovery; when the window
was already 7200 s, its remedy says no higher `deadlines.build_seconds` extends
the window and, after cleanup, to read the last lines of the build log (or run
`pnpm exec expo run:android`, or `node node_modules/expo/bin/cli run:android`
for an npm app, yourself when the log is withheld) for the step it
stood on, fix that and run again. At a time cut QaReN sends no signal. Run
this run's `qaren cleanup` and check its result.
Cleanup can report unresolved group ownership or retain the slot. A pass
records `expo_run_android` in `timings_ms`, and a pass after the limit also the
`build_limit` outcome.

**Credential-authorized dependency prewarming.** Under `deps.policy:
require-prewarm`, `qaren prewarm <scenario>` is the one deliberate network
moment (the default `install` policy keeps today's behavior: prepare's own
`pnpm install` may reach the network): it runs `pnpm fetch` + `pnpm install
--frozen-lockfile` (CI, stdin-null). The fetch step strips exported secret-named
variables, including registry tokens, so registry access that depends on those
variables fails there; the install step has the exact exceptions in the
[child-environment contract](#plan-checks-and-screen-evidence). Prewarm persists only
`{worktree, project, lockfile sha256, timestamp}`; failure summaries follow the
[diagnostic redaction contract](#preparation-ownership-and-safety-rules).
A scenario with `deps.policy: require-prewarm` then refuses to prepare without a matching record
(`DEPS_NOT_PREWARMED`) and installs with `--offline`, so no mid-run
credential prompt can ever occur.

**Booted simulator lanes (deferred).** Default iOS prepare can reuse a
shut-down QaReN-created simulator; see
[iOS simulator pool](#ios-simulator-pool). Keeping a pool member booted
between runs, to skip its boot as well, is deferred: cleanup shuts every
member down so no booted resource outlives its run. A caller-maintained
simulator can be borrowed instead; see
[Existing iOS simulator](#existing-ios-simulator).

## Preparation ownership and safety rules

- **On the farm path, physical USB phones are structurally unreachable.**
  Every device-addressing adb call carries `-s 127.0.0.1:<port>` (plus
  `ANDROID_SERIAL` on the expo build), and every adb call — including the
  expo build's own — routes through the run-scoped adb server via
  `ADB_SERVER_SOCKET`; the Mac's global adb server is never used. Serials are
  validated against the loopback-tunnel form before any adb call; farm output
  naming a non `emulator-*` serial is rejected at parse time. A physical
  phone in scenario-based `prepare` is reachable only through the separate
  `android_usb` adapter, which requires its exact serial in the scenario, an exclusive uncontended claim
  lock, and its own run-scoped `--one-device` server — the two adapters
  never blend (a scenario naming both is invalid).
  `adb connect`/`disconnect` name their endpoint positionally — `-s` is not
  applicable to them. The emulator guest only trusts the farm host's adb key,
  so the private server authenticates with that key (`ADB_VENDOR_KEYS`),
  fetched once over ssh into the run directory and deleted at cleanup.
- **Private key fetch output is withheld from diagnostics.** The farm key
  fetch uses private capture: failure details in `run.json` and the receipt
  report only exit status and timeout state with `[private output withheld]`,
  and neither captured stream is written to durable logs. Only a successful,
  nonempty fetch writes the cleanup-tracked, mode-0600 vendor key file.
  Parser input stays raw in memory. Persisted operational identities
  (paths, ids, pids, ports and lock directories) are written exactly;
  output-derived record fields use `OutputText`, masked on construction and
  load. Command summaries inspect both streams, and ledger and receipt
  evidence strings keep whole-string withholding when they contain
  `private key` (case-insensitive), using
  `[output withheld: contained private key material]`. Command logs keep
  per-byte whole-command withholding: a mention truncates that command's
  output and drops subsequent bytes. API-key redaction still applies to
  retained diagnostics and logs. Key bodies with no private-key mention,
  or copied before the mention arrives, cannot be withheld by this rule.
- **Local listeners are never adopted.** The farm-advertised adb port is
  preflighted free on this host *before* the lease is claimed (a local
  emulator commonly owns 5555), and a listener on the tunnel or private adb
  server port only counts once its pgid equals the group qaren just spawned —
  a foreign listener is a structured failure before any `adb connect`, so a
  `ready` receipt can never name a NUC lease while a local emulator answers.
- **Cleanup is ownership-gated.** A pool member or a borrowed simulator is
  never deleted; a pool member is shut down and kept. A simulator is deleted
  only when UDID *and* run-scoped name (`qaren-<run-id>`, or
  `qaren-pool-<run-id>` for a creation that crashed before it joined the pool)
  both match (a pending allocation whose
  create crashed before the UDID was learned is recovered by its unique
  run-scoped name, refusing on ambiguity). A process group is signalled only
  when the recorded leader's birth time (`ps lstart`) still matches immediately
  before each signal, including escalation after the grace wait. A matching
  port and group alone never authorize signalling after the leader's birth
  identity is lost or its PID is reused. An unreaped zombie with the recorded
  birth still pins the leader PID and can authorize group escalation. A recorded Metro is the one exception to giving up at once. When cleanup found its leader alive with its recorded birth and its TERM or KILL step then finds the leader gone (no process row; a held run's launcher is reaped by another parent) and the group still present, cleanup sends no signal and lists the group every 250 ms within a 20 s polling budget. A group found absent then, or already absent, must also pass the leader, free-or-foreign port and final absent-listing checks before `removed` is claimed. A group not proven gone stays `unresolved` and keeps the lease. A present
  group without proven leader identity remains `unresolved`; proven group
  absence can retire it without a signal. After a
  kill the port must be positively free or foreign before `removed` is
  claimed. The farm slot is stopped only when the live lease holder equals
  this run's holder *and* the forward is proven gone — either the tunnel
  resource cleaned, or its recorded local port probing positively free.
  A foreign, shared, or indeterminate port retains the lease so the
  forwarded port cannot expose the next lease. A `cleaned`
  verdict that cannot be persisted downgrades to `failed` with a retry.
  Anything unprovable is a structured refusal (`OWNERSHIP_UNPROVEN`, exit 4)
  — never a guess. For owner-liveness checks and the stricter recorded iOS
  runner recovery requirements, see the [iOS cleanup contract](#ios-admission-and-cleanup).
- **Storage accounting preserves ownership.** Successful owned simulator
  deletion reports its measured data-directory bytes, or an unknown byte count
  if measurement was unavailable, including pending-allocation recovery.
  Borrowed simulators are kept. `check`/`pr` refuse `DISK_BUDGET_EXCEEDED` before
  installation when the run storage or the app's volume has less than 1 GiB
  free, and before a clean iOS build when either has less than about 10 GiB. Worktree and
  recording retirement follow the [PR teardown contract](#test-a-pull-request).
- **App removal is opt-in, confirmed, and bound to the run record.** Plain
  Android `cleanup` never touches the installed app: stopping the farm AVD
  keeps its userdata, so the dev client this run installed survives the lease (and a
  `cleaned` receipt says nothing about it). `--remove-app` adds one
  `app_install` leg, executed before Android resource teardown while the
  lease, tunnel and private adb server are still alive, and only on the
  leased Android emulator route
  (USB, iOS, borrowed Android devices and records without a farm lease are refused before any cleanup
  command runs; CLI git-root discovery precedes record loading). It requires
  `--confirm-remove-app <run-id>/<remote-serial>/<app-id>`
  naming exactly the loaded record's run id, recorded `emulator-*` serial
  and candidate app id — a mismatch is `APP_REMOVAL_NOT_CONFIRMED` (exit 4)
  with nothing touched, so a typo costs a re-run, not the lease. The
  removal deletes the app *and its data* (`adb uninstall`, no `-k`) through
  the run's own `-s <loopback serial>` + `ADB_SERVER_SOCKET` path; the
  target is never a supplied serial, app id or ambient `adb devices`.
  Immediately before the uninstall the leg re-proves, in order: durable
  install provenance in `run.json` (`resources.app_install`, written by
  `prepare` after a `Success` cached `adb install` or a ready build through
  the run's server when the built APK was hashed, bound to the run's app id,
  serial, server port and APK artifact sha256 — legacy records without it
  are refused), the recorded serial matching the farm port's tunnel endpoint,
  the live farm tuple (holder, AVD, serial, adb port, `state=device`), tunnel
  and adb server birth identities, `get-state` = `device`, a successful `pm path`
  read with empty stderr and exactly one user `/data/app/**/base.apk` result
  (split/multiple APKs, system paths, traversal and shell metacharacters are
  refused), and `sha256sum` of that base.apk equal to the recorded artifact
  hash — a matching hash alone is not ownership,
  the successful-install binding is required too. Any miss refuses or leaves
  the leg `unresolved` with **no uninstall issued**. After the uninstall,
  absence is proven on the same live connection by two reads: `pm path`
  completing with an exit code, no `package:` line and empty stderr
  (silent exit `1` is accepted for an unknown package), and `pm list
  packages -u <app-id>` exiting `0` with empty stderr and without the exact
  `package:<app-id>` line; substring siblings such as `<app-id>.dev` do not
  count. With `-u` Android also lists an app that was removed or archived
  while it kept the app's data. A timeout, failed read or any stderr from
  either probe leaves absence unknown. `removed` requires both uninstall
  `Success` and proven absence; a still-present package, kept data or unproven
  absence is `unresolved`. If both probes prove absence before uninstall, the leg is
  `absent` and records uninstall as `not issued`. If `pm path` names no APK but
  the list still names the app, there is no base.apk to match to this run: the
  leg is refused, issues no uninstall, and names the `adb uninstall` command
  that deletes the data.
  The attempt (timestamp, observed installed sha256, and command evidence
  for uninstall / `pm path` / package list) is persisted to `run.json` at
  `resources.app_install.removal` before any lease release; command evidence
  follows the diagnostic redaction contract above. A save failure makes the
  leg `unresolved` and retains the farm lease while independent owned local
  cleanup continues.
  The receipt echoes it in `outcomes.app_removal_*`, with the observed hash
  in `outcomes.app_installed_sha256`. The leg folds into the existing verdict:
  a refused or unresolved removal keeps the receipt off `cleaned` and the
  phase off `cleaned` while the other
  resources still clean up in their normal order (reverse mapping,
  connection, server, key, tunnel-before-lease). A repeat after a proven
  removal reports `absent` from the record without re-addressing a device
  that may belong to another lease. A persisted unresolved attempt refuses
  another removal even if the lease is still owned; its evidence is retained
  without new package probes or upgrading historical unknown. Refusals before
  the removal boundary never overwrite a persisted attempt. Installing with
  `adb install -r` over an existing package does not prove fresh app data.
- **Claims are durable before they exist.** The run directory is claimed with
  an exclusive `mkdir`, so two same-second `prepare`s can never share a run id
  (`RUN_ALREADY_EXISTS`), and every external allocation is persisted to
  `run.json` *before* the command that creates it runs — the farm lease before
  `android-farm start`, the simulator (run-scoped name, empty udid) before
  `simctl create`. A crash mid-allocation leaves the claim discoverable by
  `cleanup` instead of orphaned.
- **`status` never repairs and never lies.** It derives ready / working /
  failed / cleaned / unknown from the durable `run.json` plus bounded live
  probes, and gates dependent probes on proven ownership (a foreign-named
  simulator or dead tunnel makes dependent probes `inconclusive`, not a
  false `fail`). The farm lease probe requires the full recorded slot
  identity — holder, AVD, serial, adb port, and a ready state — before any
  device probe runs, and a `failed` run's receipt carries the originally
  recorded `next_action` instead of a blanket cleanup hint.
- **All waits are bounded** (scenario `deadlines`, validated to 30..=7200s).
  In-process waits use a monotonic clock and timed-out commands are killed by
  process group. The cross-process cooperative handoff uses its persisted
  UTC `issued_at` plus `build_seconds` as one wall-clock validity window;
  retries never reset it, and an unprovable backwards clock refuses.
- **Provenance is rechecked at readiness.** See the shared
  [candidate provenance contract](#candidate-provenance) for fingerprint
  inputs, output exclusions and drift failures.
- `cleanup` is idempotent: a second run re-probes, finds everything absent,
  and returns `cleaned` again without signalling any of the run's processes
  after successful cleanup ([emulator helper recovery](#emulator-helper-processes)
  still applies); app-removal retries follow the persisted-evidence rules above.

## What a worker does

```sh
packages/qaren-cli/target/debug/qaren prepare packages/qaren-cli/scenarios/ios-simulator.yaml --json
# → parse .result == "ready", read .metro.endpoint + .device, attach agents
packages/qaren-cli/target/debug/qaren status  <run-id> --json   # truthful current state
packages/qaren-cli/target/debug/qaren cleanup <run-id> --json   # ownership-safe teardown
# opt-in: also remove the app this run installed (and its data) from the leased emulator
packages/qaren-cli/target/debug/qaren cleanup <run-id> --json --remove-app \
  --confirm-remove-app <run-id>/<remote-serial>/<app-id>   # e.g. <run-id>/emulator-5554/com.rndevagent.testapp
```

Use the top-level `next_action` when it is present. Some newly recorded build and allocation failures also carry `failure.log.file`, whose displayed value passes through receipt redaction.

## Measured results (2026-08-12, M-series Mac + NUC11TNKi5 over Tailscale)

Both real happy paths first ran end-to-end on an earlier revision (see the
re-proof below for the pinned proof head), from a cold worktree (no
`node_modules`, no `ios/`/`android/` dirs, no prior simulator or lease). The
worker typed exactly one command per phase.

| journey | verb | wall clock | subprocesses | outcome |
| --- | --- | --- | --- | --- |
| iOS sim (Mac) | prepare | 5m 13s | 129 | `ready` (validate 0.8s, deps 8s, sim create+boot 36s, build+launch+verify 268s) |
| | status | 1.4s | 7 | `ready`, 5/5 probes pass |
| | cleanup | 6.0s | 11 | `cleaned` (metro + simulator removed) |
| | cleanup again | 0.4s | 4 | `cleaned` (all absent; nothing signalled) |
| Android (NUC slot 1) | prepare | 2m 34s | 111 | `ready` (allocate incl. emulator boot 35s, build+launch+verify 118s) |
| | status | 1.0s | 12 | `ready`, 8/8 probes pass |
| | cleanup | 9.6s | 27 | `cleaned` (connection, server, vendor key, metro, tunnel, lease removed) |
| | cleanup again | 0.7s | 5 | `cleaned` (all absent) |

Independent post-cleanup verification: Metro/adb-server/tunnel ports free,
zero `qaren-*` simulators, a foreign booted simulator untouched, both farm
slots `lease=free state=down`.

After the tunnel-port ownership corrections (adb-port preflight, listener
pgid gating, port-proven tunnel cleanup, vendor key tracked as its own
resource), both journeys were re-proven end-to-end on the same hosts with
warm caches: iOS (local Mac) prepare 1m 57s / 72 subprocesses → `ready`,
status 5/5, cleanup `cleaned`, idempotent re-cleanup `cleaned`; NUC Android
prepare 37s / 48 subprocesses → `ready`, status 8/8, cleanup removed all six
resources, idempotent re-cleanup `cleaned`. The same independent
post-cleanup verification passed again. Receipts, device screenshots, and
the rendered proof card live in
[`docs/proof/2026-08-12-rn-qa-exact-head/`](https://github.com/Lykhoyda/qaren-workspace/blob/main/docs/proof/2026-08-12-rn-qa-exact-head/PROOF.md);
every receipt there is pinned to the head that produced it (`f3e1e43`), which
predates the later corrections documented above — lease release keyed on the
tunnel port, worktree-fingerprint drift, monotonic deadlines, the atomic
run-id claim, and persist-before-allocate.

### Build-selection timing evidence (2026-08-17, local Mac)

Clean and incremental iOS simulator journeys were measured at candidate
`75a8e76` (`git_dirty: false`) once the internal Data volume recovered to
~26 GiB free. Receipts, screenshots, and short videos:
[`docs/proof/2026-08-17-rn-qa-issue-24/`](https://github.com/Lykhoyda/qaren-workspace/blob/main/docs/proof/2026-08-17-rn-qa-issue-24/PROOF.md).

| journey | prepare total | deps | allocate | build_and_ready | decision |
| --- | --- | --- | --- | --- | --- |
| clean (`build.strategy: clean`) | 11m 27s | 19s | 5m 25s | 5m 42s | `clean` |
| incremental (warm ios/ + DerivedData, no verified cached `.app`) | 2m 35s | 0.3s | 1m 31s | 1m 03s | `incremental` |

Both prepares reached `ready` with 5/5 status probes; cleanup removed
Metro + the run-scoped simulator and was idempotent. The USB phone was
not used. An unedited placeholder serial is a validate-time
`SCENARIO_INVALID` (0 commands, no device contact). Scenario bytes used
for the iOS timings are archived next to the receipts so the pinned
`packages/qaren-cli/scenarios/ios-simulator.yaml` file was not mutated.

Fingerprint-matched **reuse** did not run: Expo SDK 56 `expo run:ios`
does not pass `-derivedDataPath`, so the `.app` lands in
`~/Library/Developer/Xcode/DerivedData/…/Debug-iphonesimulator/` while
`locate_built_artifact` looks at `ios/build/Build/Products/Debug-iphonesimulator`.
Each ready receipt records `artifact_cache` skipped for that missing
path; a post-cleanup auto `--dry-run` at the same SHA still planned
`incremental`. Hermetic tests still cover reuse including
stale/missing/mismatched artifacts. Do not treat an emulator or a
planted binary as a substitute.

`/Volumes/DNA` (~1.8 TiB free) was authorized for task-scoped
DerivedData but was not writable from the worker (`Operation not
permitted`); the timings above used the default Xcode location on the
internal volume after space recovered. Simulator device data still
cannot be redirected without mutating the shared CoreSimulator store.

### Build-selection timing evidence (2026-08-13) — recorded proof gap

Representative before/after timings for the reuse / incremental / clean
paths could not be produced on the exact candidate that day: the host ran
out of disk during the attempts (an iOS clean journey needs ~8-10 GiB for
pods, DerivedData, and a booted simulator; ~5-8 GiB were available). Two
real attempts on the dedicated simulator lane produced the intended
*failure* evidence instead, each a bounded structured receipt with the
decision recorded and ownership-safe recovery:

| attempt | decision recorded | outcome |
| --- | --- | --- |
| clean #1 | `clean` (no cache state; `ios/` regenerated via prebuild) | `BUILD_FAILED` at `pod install` with ENOSPC log-tail evidence after validate 0.8s / deps 0.6s / plan 0.08s / allocate 119s |
| clean #2 | `clean` | `SIMULATOR_BOOT_FAILED` (bootstatus timed out under disk pressure) after validate 0.8s / deps 0.3s / plan 0.09s |

Both runs were then cleaned with `qaren cleanup`: simulator and build
serialization lock removed, Metro port verified free, zero `qaren-*`
simulators left, and a second cleanup returned `cleaned` idempotently —
partial-failure recovery held on real hardware (abrupt-interruption
recovery is covered by the hermetic cleanup tests, not by these runs). The `plan`
timing (fingerprint + decision) is ~85ms and the decision/evidence
appeared in every receipt. Clean and incremental timings at a later head
are in the 2026-08-17 section above; live reuse remains blocked on the
Expo 56 DerivedData path mismatch recorded there.

Real failure categories observed while iterating (each a bounded structured
receipt, never a hang or a half-configured host):

- `ADB_CONNECT_FAILED` — emulator adbd refused the Mac's adb key (led to the
  vendor-key private-server design).
- `FARM_UNREACHABLE` — transient Tailscale MagicDNS resolution blip (22s,
  retry succeeded).
- `TUNNEL_FAILED` — adb server `-L` rejects explicit hostnames (fixed).
- `FARM_SLOT_LEASED` — the lease gate refused a slot held by a concurrent
  run's holder in 1.6s (exactly the protection it exists for).
- `BUILD_FAILED` — expo matches `--device` by name, not serial (led to the
  `--one-device` server design); a separate zombie-liveness bug (dead build
  child of a live prepare read as alive) was found by this failure and fixed
  with a `ps stat=` probe.

The verdict on the experiment question — *does one reproducible contract
reduce setup rediscovery?* — is yes on both journeys: after `ready`, an agent
receives the exact device identity, Metro endpoint, and candidate provenance
without ever choosing a device, picking a port, or knowing that pnpm, expo,
adb vendor keys, ssh tunnels, or farm leases exist. All platform knowledge
that previously had to be rediscovered per session (this session alone spent
five Android iterations discovering adb auth/scan/expo-matching behavior) is
now encoded once and replayed deterministically.

## Limitations (recorded, not papered over)

- **Farm stop is check-then-stop, not compare-and-stop.** The
  `~/bin/android-farm` contract takes only a slot for `stop`. qaren verifies
  the lease holder immediately before stopping; the race window is closed in
  practice because `android-farm start` refuses while any lease file exists,
  so no legitimate actor can re-lease between the check and the stop. A
  compare-and-stop verb would need a farm-side change, out of scope here.
- **Process-birth precision:** the [cleanup contract](#preparation-ownership-and-safety-rules)
  uses `ps lstart` for CLI process groups, allowing owned launcher exec
  transitions; same-second PID reuse on macOS remains a residual risk.
  The start time is also recorded in UTC, so every later command knows the process
  again from another time zone or system language. A record of 2.6.0
  or older holds only the local time, in the language of its run. When the process
  that now has the recorded number shows another text, QaReN compares only what
  every time zone and language shares: the seconds, and the minutes within the
  quarter hour. If those match, or if the text shows no clock such as `16:01:00`,
  it can be the same process or another program. QaReN then sends it no signal and
  keeps the locks that depend on it, and `qaren cleanup <run-id>` names it. If it
  belongs to the run, run cleanup in the time zone and system language the run
  started in. If it is another program, run cleanup once that program has ended or
  the computer has restarted.
  Explicit runner recovery additionally compares the complete historical command
  and current native argv, but same-second reuse with an identical command and the
  observation-to-signal race remain possible under the trusted-record model.
- **ANDROID_HOME is an environment prerequisite.** The resolved adb path is
  validated at prepare time and recorded in the run record; status/cleanup
  reuse the recorded path, never the ambient env.
- **`status` trusts a `cleaned` phase** without re-probing; cleanup only sets
  it after every resource verified removed/absent, and re-running cleanup
  re-verifies.
- **Extreme host load can hold the iOS lease.** Runner-host absence is read
  through `simctl spawn … launchctl list` within a fixed budget; when the host is
  too loaded for it to finish, cleanup keeps the lease and the next `check`
  refuses `DEVICE_BUSY` until `qaren cleanup <run-id>` proves absence once load
  allows.
- **App removal limitations:** see the opt-in contract under
  [Ownership and safety rules](#preparation-ownership-and-safety-rules).
- **Crash-durability**: `run.json` writes are atomic (temp + rename) but not
  fsync'd; power loss during a write can lose the newest phase transition.
  Acceptable for a dev-machine tool.
- Android preparation uses `expo run:android`: its spawned process owns
  Metro and stays alive after `ready`. iOS uses the finite-build contract under
  [Check a plan](#check-a-plan).
- app_id validation is one shared grammar (dot-separated `[A-Za-z0-9_-]`
  segments), not per-platform store rules; invalid-but-well-formed ids fail
  later as visible `BUILD_FAILED`.
- For the limits of overlay detection in literal checks, quoted waits and
  scroll-until, see the [screen evidence contract](#plan-checks-and-screen-evidence).
- The historical Expo SDK 56 artifact-discovery gap in the timing evidence
  predates the current finite iOS build path. Those measurements do not validate
  this implementation; exact-head device acceptance remains separate.

## Comparing against the manual approach

The baseline is what agents do today before any live test: discover a
simulator/emulator, pick a Metro port, remember `pnpm install`, build with the
right flags, wait an unknown time, and verify readiness ad hoc — typically
8-15 exploratory tool calls with high variance, rediscovered every session
(see `docs/proof/pr680-android-lane/` for how much setup archaeology a single
Android lane took). To reproduce the comparison:

1. Time a fresh manual setup of the same scenario (count every command).
2. Run `qaren prepare … --json` on a clean host and read `timings_ms` +
   `commands_executed` from the receipt.
3. Compare failure handling: force a failure (occupy the Metro port, lease the
   farm slot) and compare "structured receipt with one next_action" against
   manual diagnosis time.
