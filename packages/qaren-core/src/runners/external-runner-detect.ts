import { ANDROID_RUNNER_PACKAGES } from '../domain/android-runner-identity.js';
import { execFile, spawn } from '../domain/cancellation.js';
import { promisify } from 'node:util';

export interface AndroidExternalRunnerWarning {
  platform: 'android';
  code: 'ANDROID_UIAUTOMATOR_COMPETITOR';
  message: string;
  processLines: string[];
}

const ANDROID_ADVISORY_DRIVER = /uiautomator|agent-device|AgentDevice/i;
// A destructive reset also refuses Maestro's driver app and any other instrumentation.
const ANDROID_STRICT_DRIVER = /uiautomator|agent-device|AgentDevice|maestro|instrument/i;
const ANDROID_PS_OPTIONS = { timeout: 2_000, encoding: 'utf8' as const };
const ANDROID_OWN_RUNNER: ReadonlySet<string> = new Set(ANDROID_RUNNER_PACKAGES);

// The wait of one strict admission process-table read. The caller that owns the admission
// allowance may lengthen it for a repeated scan; nothing here repeats a read.
export const ADMISSION_SCAN_TIMEOUT_MS = { default: 2_000, max: 16_000 } as const;

function scanTimedOut(error: unknown): boolean {
  const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
  return failure?.killed === true || failure?.code === 'ETIMEDOUT';
}

// `ps -A` rows naming a UI driver, never QaReN's own runner package.
function androidDriverLines(stdout: string, driver: RegExp): string[] {
  return stdout
    .split('\n')
    .filter((line) => driver.test(line))
    .filter((line) => !ANDROID_OWN_RUNNER.has(line.trim().split(/\s+/).at(-1) ?? ''));
}

export async function detectAndroidExternalRunner(
  execFileImpl: typeof execFile = execFile,
  serialArgs: string[] = [],
): Promise<AndroidExternalRunnerWarning | null> {
  try {
    // Accept either a callback-style execFile (production default) or an
    // async shim (unit tests). promisify on an async function returns a
    // never-resolving Promise (Node DEP0174), so when the caller passes a
    // function that already returns a Promise, use it directly.
    const bin = 'adb';
    const argv = [...serialArgs, 'shell', 'ps', '-A'];
    const opts = ANDROID_PS_OPTIONS;
    const run =
      execFileImpl === execFile
        ? promisify(execFileImpl)
        : (execFileImpl as unknown as (
            b: string,
            a: string[],
            o: typeof opts,
          ) => Promise<{ stdout: string }>);
    const { stdout } = await run(bin, argv, opts);
    const lines = androidDriverLines(stdout, ANDROID_ADVISORY_DRIVER);

    if (lines.length === 0) return null;

    return {
      platform: 'android',
      code: 'ANDROID_UIAUTOMATOR_COMPETITOR',
      message:
        'A competing Android UIAutomator or UI driver process is running. Stop it to avoid focus and input contention.',
      processLines: lines,
    };
  } catch {
    return null;
  }
}

/** Admission probe for one emulator: the detector's message when another driver holds it. */
export async function androidForeignDriverMessage(
  serial: string,
  execFileImpl: typeof execFile = execFile,
): Promise<string | undefined> {
  return (await detectAndroidExternalRunner(execFileImpl, ['-s', serial]))?.message;
}

export type AndroidStrictRunnerStatus = 'clear' | 'busy' | 'unknown';

export function isAndroidEmulatorSerial(value: string): boolean {
  return /^emulator-\d{1,5}$/.test(value);
}

/** USB serials exclude emulator, host:port, simulator UUID and wireless mDNS forms. */
export function isAndroidUsbSerial(value: string): boolean {
  return (
    /^[A-Za-z0-9._-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.startsWith('emulator-') &&
    !value.includes('._adb-tls-connect._tcp') &&
    !value.includes('._adb._tcp') &&
    !isIosSimulatorUdid(value)
  );
}

// The tool classes the driver check may name. A class is a fixed word chosen by a fixed rule from
// kernel identity (iOS) or an exact process name (Android): no process name, path, argument or
// package identifier ever leaves the scanner with it.
export type ForeignDriverClass =
  | 'maestro_ios_runner'
  | 'webdriveragent'
  | 'xctest_runner'
  | 'xcodebuild_test'
  | 'maestro_cli'
  | 'xcodebuild_build'
  | 'maestro_android'
  | 'uiautomator';

// The process names of the Android UI drivers the check before dependencies knows exactly.
const ANDROID_KNOWN_DRIVERS: ReadonlyMap<string, ForeignDriverClass> = new Map([
  ['uiautomator', 'uiautomator'],
  ['io.appium.uiautomator2.server', 'uiautomator'],
  ['io.appium.uiautomator2.server.test', 'uiautomator'],
  ['dev.mobile.maestro', 'maestro_android'],
  ['dev.mobile.maestro.test', 'maestro_android'],
]);

export interface AndroidDriverCheckResult {
  status: AndroidStrictRunnerStatus;
  reason?: 'scan_timeout' | 'scan_incomplete' | 'driver_identity_unproven';
  driver?: ForeignDriverClass;
}

/**
 * The check before dependencies: busy only for a process whose name is exactly a known UI driver.
 * A name that merely resembles one, or a table that cannot be read as one, proves nothing.
 */
export async function probeAndroidForeignDriver(
  serial: string,
  execFileImpl: typeof execFile = execFile,
  scanTimeoutMs: number = ADMISSION_SCAN_TIMEOUT_MS.default,
): Promise<AndroidDriverCheckResult> {
  try {
    const run =
      execFileImpl === execFile
        ? promisify(execFileImpl)
        : (execFileImpl as unknown as (
            b: string,
            a: string[],
            o: typeof ANDROID_PS_OPTIONS,
          ) => Promise<{ stdout: string }>);
    const { stdout } = await run('adb', ['-s', serial, 'shell', 'ps', '-A'], {
      ...ANDROID_PS_OPTIONS,
      timeout: scanTimeoutMs,
    });
    if (typeof stdout !== 'string') return { status: 'unknown' };
    // A table cut short has no final newline; its last name may be cut too.
    if (!stdout.endsWith('\n')) return { status: 'unknown', reason: 'scan_incomplete' };
    const rows = stdout
      .split('\n')
      .map((row) => row.trim().split(/\s+/))
      .filter((columns) => columns[0] !== '');
    const [header, ...processes] = rows;
    // A process table has its header and at least one process, and every row has the header's columns.
    // NAME is the last column and may itself contain spaces, so it is everything from that column on.
    if (
      header === undefined ||
      header.length < 2 ||
      header[0] !== 'USER' ||
      header.at(-1) !== 'NAME' ||
      processes.length === 0 ||
      processes.some((columns) => columns.length < header.length)
    )
      return { status: 'unknown', reason: 'scan_incomplete' };
    const names = processes.map((columns) => columns.slice(header.length - 1).join(' '));
    for (const name of names) {
      const driver = ANDROID_KNOWN_DRIVERS.get(name);
      if (driver) return { status: 'busy', driver };
    }
    // A name the strict pattern would match, but that is not a known driver's exact name.
    if (names.some((name) => !ANDROID_OWN_RUNNER.has(name) && ANDROID_STRICT_DRIVER.test(name)))
      return { status: 'unknown', reason: 'driver_identity_unproven' };
    return { status: 'clear' };
  } catch (error) {
    return scanTimedOut(error)
      ? { status: 'unknown', reason: 'scan_timeout' }
      : { status: 'unknown' };
  }
}

/** Strict admission for a destructive reset: only a readable process table without a driver is clear. */
export async function probeAndroidExternalRunnerAdmission(
  serial: string,
  execFileImpl: typeof execFile = execFile,
  scanTimeoutMs: number = ADMISSION_SCAN_TIMEOUT_MS.default,
): Promise<{ status: AndroidStrictRunnerStatus; matched?: string; reason?: 'scan_timeout' }> {
  try {
    const run =
      execFileImpl === execFile
        ? promisify(execFileImpl)
        : (execFileImpl as unknown as (
            b: string,
            a: string[],
            o: typeof ANDROID_PS_OPTIONS,
          ) => Promise<{ stdout: string }>);
    const { stdout } = await run('adb', ['-s', serial, 'shell', 'ps', '-A'], {
      ...ANDROID_PS_OPTIONS,
      timeout: scanTimeoutMs,
    });
    if (typeof stdout !== 'string' || stdout.trim() === '') return { status: 'unknown' };
    const [first] = androidDriverLines(stdout, ANDROID_STRICT_DRIVER);
    if (first === undefined) return { status: 'clear' };
    return { status: 'busy', matched: first.trim().split(/\s+/).at(-1) };
  } catch (error) {
    // Only a read killed for time is named: the allowance owner may scan again with a longer wait.
    return scanTimedOut(error)
      ? { status: 'unknown', reason: 'scan_timeout' }
      : { status: 'unknown' };
  }
}

export interface IosExternalRunnerWarning {
  platform: 'ios';
  code: 'IOS_XCUITEST_COMPETITOR';
  message: string;
  processLines: string[];
}

// Validated against live `ps` (2026-06-04): identify the executable/process
// structure, not arbitrary prompt text elsewhere in argv. Long-running coding
// agents commonly carry words such as Maestro/WebDriverAgent and a simulator
// UDID in their prompt; token-scanning their complete command line self-matches.
// XCTRunner remains intentionally too generic.
function executableBasename(command: string): string {
  const executable = command.trimStart().split(/\s+/, 1)[0] ?? '';
  return executable.slice(executable.lastIndexOf('/') + 1);
}

const SHELL_WRAPPERS = /^(?:sh|bash|zsh|dash|ksh|env)$/i;
const MAESTRO_JAVA_ENTRYPOINT_RE = /(?:^|\s)maestro\.cli\.[\w.$]+(?:\s|$)/i;

// `/bin/sh /usr/local/bin/maestro test flow.yaml` — the installed CLI is
// routinely a shell wrapper, so the basename of argv[0] is the shell.
function shellWrappedMaestro(command: string): boolean {
  const tokens = command.trimStart().split(/\s+/);
  if (!SHELL_WRAPPERS.test(executableBasename(tokens[0] ?? ''))) return false;
  return tokens
    .slice(1)
    .some(
      (token) => token.startsWith('/') && /^maestro(?:\.\w+)?$/i.test(executableBasename(token)),
    );
}

export function isIosExternalRunnerProcessLine(line: string): boolean {
  const match = line.match(/^\s*\d+\s+(.+)$/);
  if (!match) return false;
  const command = match[1];
  const executable = executableBasename(command);

  if (/^maestro(?:-driver-iosUITests-Runner)?$/i.test(executable)) return true;
  if (shellWrappedMaestro(command)) return true;
  if (/^WebDriverAgent(?:Runner)?(?:-Runner)?$/i.test(executable)) return true;
  if (/^java$/i.test(executable) && MAESTRO_JAVA_ENTRYPOINT_RE.test(command)) {
    return true;
  }
  if (
    /^xcodebuild$/i.test(executable) &&
    /(?:maestro[^\s]*|WebDriverAgent[^\s]*)\.xctestrun(?:\s|$)/i.test(command)
  ) {
    return true;
  }
  return false;
}

const RN_FAST_RUNNER_RE = /QarenIosRunner|QaReN-Runner/i;

const IOS_PS_OPTIONS = { timeout: 2_000, encoding: 'utf8' as const };
const MAX_ADMISSION_CANDIDATES = 64;
// The driver check: once a runner app is kept, the rest of the table gets at most this long, and never past
// HOST_SESSION_READ_MS from the scan's start. Naming a host session beside a runner app is worth a short wait,
// never the CLI's time for the whole scan.
const KEPT_DRIVER_EXTRA_MS = 1_500;
// The driver check reads on for a second driver only until this long after the scan began; a driver found later is
// answered at once. With one row of at most 1 s in progress, the answer comes within 7 s, inside the CLI's 10 s for
// a first scan.
const HOST_SESSION_READ_MS = 6_000;

async function readIosProcesses(
  execFileImpl: typeof execFile,
  readLine: (line: string) => void,
  timeoutMs: number = IOS_PS_OPTIONS.timeout,
): Promise<{ complete: boolean; stderr?: string }> {
  let pending = '';
  let hasOutput = false;
  const consume = (chunk: string) => {
    hasOutput ||= chunk.length > 0;
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    for (const line of lines) readLine(line);
  };
  // Unlimited column width keeps simulator identities in long executable paths intact.
  const argv = ['axww', '-o', 'pid=,command='];
  let stderr: string | undefined;
  if (execFileImpl !== execFile) {
    const run = execFileImpl as unknown as (
      b: string,
      a: string[],
      o: typeof IOS_PS_OPTIONS,
    ) => Promise<{ stdout: string; stderr?: string }>;
    const result = await run('ps', argv, { ...IOS_PS_OPTIONS, timeout: timeoutMs });
    if (typeof result.stdout !== 'string') throw new Error('Invalid iOS process scan');
    consume(result.stdout);
    stderr = result.stderr;
  } else {
    const child = spawn('ps', argv, {
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.on('data', () => {
      stderr = 'Process scan emitted diagnostics';
    });
    const completion = new Promise<Error | undefined>((resolve) => {
      child.once('error', resolve);
      child.once('close', (code, signal) =>
        resolve(
          code === 0 && signal === null
            ? undefined
            : Object.assign(new Error('iOS process scan failed'), { killed: child.killed }),
        ),
      );
    });
    try {
      for await (const chunk of child.stdout) consume(chunk);
      const failure = await completion;
      if (failure) throw failure;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await completion;
    }
  }
  if (pending) readLine(pending);
  return { complete: hasOutput && pending === '', stderr };
}

export type IosStrictRunnerStatus = 'clear' | 'busy' | 'unknown';

export function isIosSimulatorUdid(value: string): boolean {
  return (
    value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

function isIosStrictRunnerProcessLine(line: string): boolean {
  const command = line.replace(/^\s*\d+\s+/, '');
  const executable = executableBasename(command);
  // Legacy shell detection scans argv; strict admission cannot attribute those path mentions.
  if (SHELL_WRAPPERS.test(executable)) return false;
  if (isIosExternalRunnerProcessLine(line)) return true;
  if (/^(?:QarenIosRunner[^/]*|QaReN-Runner|XCTRunner|.*UITests-Runner)$/i.test(executable))
    return true;
  return (
    /^xcodebuild$/i.test(executable) &&
    /(?:^|\s)(?:test|test-without-building)(?:\s|$)/.test(command)
  );
}

const SIMULATOR_CONTAINER = /\/CoreSimulator\/Devices\/([^/]+)\//;

// The simulators a driver targets, read only from the kernel's executable path and exact argv;
// process-table text flattens argument boundaries and can never scope a driver.
function observedDriverDevices(
  value: unknown,
  line: string,
  listedBy: number,
): string[] | undefined {
  const executable = observedExecutable(value, line, listedBy);
  if (!executable) return undefined;
  const inside = SIMULATOR_CONTAINER.exec(executable);
  if (inside) return isIosSimulatorUdid(inside[1]) ? [inside[1]] : undefined;
  const argv = (value as { argv?: unknown }).argv;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((arg) => typeof arg === 'string'))
    return undefined;
  const name = executable.slice(executable.lastIndexOf('/') + 1);
  let devices: Array<string | undefined>;
  if (name === 'xcodebuild') {
    devices = argv.flatMap((arg, i) =>
      arg === '-destination'
        ? [
            (argv[i + 1] as string | undefined)
              ?.split(',')
              .find((part) => part.startsWith('id='))
              ?.slice(3),
          ]
        : [],
    );
  } else if (
    name === 'maestro' ||
    (name === 'java' && argv.some((arg) => /^maestro\.cli\.[\w.$]+$/i.test(arg)))
  ) {
    devices = argv.flatMap((arg, i) =>
      arg === '--device'
        ? String(argv[i + 1] ?? '').split(',')
        : arg.startsWith('--device=')
          ? arg.slice('--device='.length).split(',')
          : [],
    );
  } else return undefined;
  return devices.length > 0 && devices.every((d) => d !== undefined && isIosSimulatorUdid(d))
    ? (devices as string[])
    : undefined;
}

function isUnscopedMcpControl(line: string): boolean {
  const command = line.replace(/^\s*\d+\s+/, '').trimEnd();
  return (
    /^java$/i.test(executableBasename(command)) &&
    /^\S+ -classpath \S+ maestro\.cli\.[\w.$]+ mcp$/i.test(command)
  );
}

// The kernel inspector embeds this same specification; neither predicate establishes device scope.
export const IOS_PATH_PATTERN_SPEC = String.raw`{
  "exact": ["maestro", "maestro-driver-iosuitests-runner", "webdriveragent", "webdriveragentrunner", "webdriveragent-runner", "webdriveragentrunner-runner", "xctrunner", "xcodebuild", "qaren-runner"],
  "prefix": "qareniosrunner",
  "wordExtension": "maestro.",
  "suffixes": ["uitestsrunner", "uitests-runner"],
  "containers": ["uitestsrunner.app", "uitests-runner.app", "xctrunner.app", "qaren-runner.app"],
  "java": "java",
  "javaEntrypoint": "maestro.cli."
}`;
const iosPathPatterns: {
  exact: string[];
  prefix: string;
  wordExtension: string;
  suffixes: string[];
  containers: string[];
  java: string;
  javaEntrypoint: string;
} = JSON.parse(IOS_PATH_PATTERN_SPEC);

export function hasUnresolvedIosPathPattern(command: string): boolean {
  command = command.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const components = command.split('/').slice(1);
  const hasMaestroJavaEntrypoint = command
    .split(/\s/)
    .some(
      (word) =>
        word.startsWith(iosPathPatterns.javaEntrypoint) &&
        /^[\w.$]+$/.test(word.slice(iosPathPatterns.javaEntrypoint.length)),
    );
  for (const [index, component] of components.entries()) {
    if (
      component.startsWith(iosPathPatterns.prefix) ||
      (index < components.length - 1 &&
        iosPathPatterns.containers.some((part) => component.includes(part)))
    )
      return true;
    const extensionLength = component.startsWith(iosPathPatterns.wordExtension)
      ? (component.slice(iosPathPatterns.wordExtension.length).match(/^\w+/)?.[0].length ?? 0)
      : 0;
    for (let end = 0; end <= component.length; end++) {
      if (end !== component.length && !/[\s"']/.test(component[end])) continue;
      if (
        iosPathPatterns.exact.some((name) => end === name.length && component.startsWith(name)) ||
        (extensionLength > 0 && end === iosPathPatterns.wordExtension.length + extensionLength) ||
        iosPathPatterns.suffixes.some((suffix) => component.endsWith(suffix, end)) ||
        (hasMaestroJavaEntrypoint &&
          end === iosPathPatterns.java.length &&
          component.startsWith(iosPathPatterns.java))
      )
        return true;
      if (/\s/.test(component[end] ?? '')) break;
    }
  }
  return false;
}

function leadingShellWord(command: string): { word: string; rest: string } | null {
  const match = /^(?:"([^"]*)"|'([^']*)'|(\S+))(?:\s+|$)/.exec(command);
  return match
    ? { word: match[1] ?? match[2] ?? match[3], rest: command.slice(match[0].length) }
    : null;
}

// Where a shell's words put the script it runs: a command string or stdin (`-c`, `-s`), the operand at
// word `at`, no operand, or a word this grammar cannot place. `word(0)` is argv[0]; `word` answers
// undefined past the last word and null for text it cannot read as a word.
type ShellScriptPlace = { kind: 'command' | 'none' | 'unknown' } | { kind: 'operand'; at: number };

function shellScriptPlace(
  shellName: string,
  word: (index: number) => string | null | undefined,
): ShellScriptPlace {
  let at = 1;
  for (let options = 0; options < 16; options++) {
    const current = word(at);
    if (current === undefined) return { kind: 'none' };
    if (current === null) return { kind: 'unknown' };
    if (current === '--') return { kind: 'operand', at: at + 1 };
    if (shellName === 'env' && /^(?:-|\w+=)/.test(current)) return { kind: 'unknown' };
    if (!/^[+-]/.test(current)) return { kind: 'operand', at };
    // Command strings and stdin are not script operands; never scan their contents.
    if (/^-[a-zA-Z]*[cs][a-zA-Z]*$/.test(current) || /^--command(?:=|$)/.test(current))
      return { kind: 'command' };
    at++;
    if (/^[+-][oO]$/.test(current)) {
      const option = word(at);
      if (!option || !/^[a-zA-Z][\w-]*$/.test(option)) return { kind: 'unknown' };
      at++;
    } else if (
      !/^(?:[+-][aefhiklmnpruvxBCEHPT]+|--(?:noprofile|norc|posix|restricted|verbose|login))$/.test(
        current,
      )
    ) {
      return { kind: 'unknown' };
    }
  }
  return { kind: 'unknown' };
}

// Process-table text cannot bound an operand whose path holds a space, so the text form scans the operand
// together with everything after it.
function hasUnresolvedIosShellScript(command: string): boolean {
  const shell = leadingShellWord(command);
  if (!shell || !SHELL_WRAPPERS.test(executableBasename(shell.word))) return false;
  // from[i] is the text that starts at word i.
  const words: Array<string | null> = [shell.word];
  const from = [command, shell.rest];
  const place = shellScriptPlace(executableBasename(shell.word), (index) => {
    while (words.length <= index) {
      const text = from[words.length];
      if (text === undefined) return null;
      if (!text) return undefined;
      const next = leadingShellWord(text);
      words.push(next?.word ?? null);
      if (next) from.push(next.rest);
    }
    return words[index];
  });
  if (place.kind !== 'operand') return place.kind === 'unknown';
  return hasUnresolvedIosPathPattern(from[place.at] ?? '');
}

function hasUnresolvedIosExecutablePath(line: string): boolean {
  const command = line.replace(/^\s*\d+\s+/, '');
  return hasUnresolvedIosPathPattern(command) || hasUnresolvedIosShellScript(command);
}

export type ProcessIdentityObserver = (
  pid: number,
  timeoutMs: number,
  withArgv?: boolean,
  inspection?: 'ios-paths',
) => Promise<unknown>;

function observedExecutable(value: unknown, line: string, listedBy: number): string | null {
  if (!value || typeof value !== 'object') return null;
  const observation = value as Record<string, unknown>;
  const match = /^\s*(\d+)\s+(.+)$/.exec(line);
  if (!match || observation.v !== 1 || observation.pid !== Number(match[1])) return null;
  if (!observation.birth || typeof observation.birth !== 'object') return null;
  const { seconds, micros } = observation.birth as Record<string, unknown>;
  if (
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds <= 0 ||
    typeof micros !== 'number' ||
    !Number.isInteger(micros) ||
    micros < 0 ||
    micros >= 1_000_000 ||
    seconds * 1_000 + Math.ceil(micros / 1_000) > listedBy
  )
    return null;
  const executable = observation.executable;
  if (
    typeof executable !== 'string' ||
    !executable.startsWith('/') ||
    executable.endsWith('/') ||
    Buffer.byteLength(executable) >= 4096 ||
    // eslint-disable-next-line no-control-regex -- Kernel paths must remain an unambiguous single field.
    /[\x00-\x1f\x7f\ufffd]/.test(executable)
  )
    return null;
  return executable;
}

// A kernel-proven shell whose argv[0] names that same shell, outside any runner path. It drives nothing
// itself: a child it had started by the table read is its own row, and a later one falls outside the
// snapshot like any later process.
function provenShell(value: unknown, line: string, listedBy: number): boolean {
  const executable = observedExecutable(value, line, listedBy);
  if (!executable) return false;
  const name = executable.slice(executable.lastIndexOf('/') + 1);
  if (!/^(?:sh|bash|zsh|dash|ksh)$/i.test(name)) return false;
  const argv0 = leadingShellWord(line.replace(/^\s*\d+\s+/, ''))?.word;
  return (
    argv0 !== undefined &&
    (executableBasename(argv0) === name ||
      // macOS reports the system sh process as /bin/bash.
      (executable === '/bin/bash' && (argv0 === '/bin/sh' || argv0 === 'sh'))) &&
    !hasUnresolvedIosPathPattern(executable)
  );
}

// A proven shell running a script operand that the process-table text alone cannot classify.
function shellScriptNeedsArgv(value: unknown, line: string, listedBy: number): boolean {
  return (
    provenShell(value, line, listedBy) &&
    hasUnresolvedIosShellScript(line.replace(/^\s*\d+\s+/, ''))
  );
}

// A shell running a script operand is classified by that operand alone, read from exact argv: the words
// after it are the script's own arguments. `first` is the observation that proved the shell.
function exactShellScriptRulesOutDriver(
  first: unknown,
  exact: unknown,
  line: string,
  listedBy: number,
): boolean {
  if (
    !provenShell(exact, line, listedBy) ||
    observedExecutable(exact, line, listedBy) !== observedExecutable(first, line, listedBy)
  )
    return false;
  const birth = (first as { birth: Record<string, unknown> }).birth;
  const exactBirth = (exact as { birth: Record<string, unknown> }).birth;
  if (birth.seconds !== exactBirth.seconds || birth.micros !== exactBirth.micros) return false;
  const argv = attestedArgv(exact, line);
  if (!argv) return false;
  const place = shellScriptPlace(
    argv[0].slice(argv[0].lastIndexOf('/') + 1),
    (index) => argv[index],
  );
  if (place.kind !== 'operand') return place.kind !== 'unknown';
  const operand = argv[place.at];
  if (operand === undefined) return true;
  // A bare or relative operand is still judged by its file name.
  return !hasUnresolvedIosPathPattern(operand.startsWith('/') ? operand : `/${operand}`);
}

function identityRulesOutDriver(value: unknown, line: string, listedBy: number): boolean {
  const executable = observedExecutable(value, line, listedBy);
  if (!executable) return false;
  const name = executable.slice(executable.lastIndexOf('/') + 1);
  // A shell running a -c string is not a driver; one running a script operand needs exact argv first.
  if (/^(?:sh|bash|zsh|dash|ksh)$/i.test(name))
    return (
      provenShell(value, line, listedBy) &&
      !hasUnresolvedIosShellScript(line.replace(/^\s*\d+\s+/, ''))
    );
  // Kernel identity rules out interpreter prompts; argv[0] may be a versioned CLI symlink.
  return !(
    SHELL_WRAPPERS.test(name) ||
    /^(?:java|osascript)$/i.test(name) ||
    /UITests-?Runner$/i.test(name) ||
    hasUnresolvedIosPathPattern(executable)
  );
}

const XCODE_TEST_ACTIONS = new Set(['test', 'test-without-building']);

function attestedArgv(value: unknown, line: string): string[] | undefined {
  const argv = (value as { argv?: unknown }).argv;
  if (
    !Array.isArray(argv) ||
    !argv.every(
      (arg) =>
        typeof arg === 'string' &&
        arg.length > 0 &&
        // eslint-disable-next-line no-control-regex -- Attested arguments must be complete text fields.
        !/[\x00-\x1f\x7f\ufffd]/.test(arg),
    ) ||
    Buffer.byteLength(argv.join('\0')) + 1 > 8_192 ||
    line.replace(/^\s*\d+\s+/, '') !== argv.join(' ')
  )
    return undefined;
  return argv as string[];
}

function isDirectXcodeTest(argv: string[], executable: string): boolean {
  if (
    argv.length < 4 ||
    argv.length % 2 !== 0 ||
    argv[0] !== executable ||
    !XCODE_TEST_ACTIONS.has(argv[1])
  )
    return false;
  for (let i = 2; i < argv.length; i += 2) {
    if (argv[i] !== '-destination' || !argv[i + 1].startsWith('id=')) return false;
    if (!isIosSimulatorUdid(argv[i + 1].slice(3))) return false;
  }
  return true;
}

function identityProvesMcpControl(value: unknown, line: string, listedBy: number): boolean {
  const executable = observedExecutable(value, line, listedBy);
  if (!executable || executable.slice(executable.lastIndexOf('/') + 1) !== 'java') return false;
  const argv = (value as { argv?: unknown }).argv;
  return (
    !hasUnresolvedIosPathPattern(executable) &&
    Array.isArray(argv) &&
    argv.length === 5 &&
    argv.every(
      (arg) =>
        typeof arg === 'string' &&
        arg.length > 0 &&
        // eslint-disable-next-line no-control-regex -- Attested arguments must be complete text fields.
        !/[\x00-\x1f\x7f\ufffd]/.test(arg),
    ) &&
    Buffer.byteLength(argv.join(' ')) <= 16_384 &&
    argv[1] === '-classpath' &&
    argv[3] === 'maestro.cli.AppKt' &&
    argv[4] === 'mcp' &&
    // Kernel identity binds the real executable; argv preserves the launcher's symlink spelling.
    line.replace(/^\s*\d+\s+/, '').trimEnd() === argv.join(' ')
  );
}

// Known-pattern observation only: a clear scan is not an external coordination lease.
export async function probeIosExternalRunnerStrict(
  execFileImpl: typeof execFile = execFile,
  udid?: string,
  observeIdentity?: ProcessIdentityObserver,
): Promise<IosStrictRunnerStatus> {
  return (await probeIosExternalRunnerAdmission(execFileImpl, udid, observeIdentity)).status;
}

export type IosAdmissionProbeReason =
  | 'invalid_device'
  | 'scan_failed'
  | 'scan_timeout'
  | 'scan_output_oversize'
  | 'scan_unavailable'
  | 'scan_incomplete'
  | 'scan_stderr'
  | 'scan_oversize'
  | 'scan_corrupt'
  | 'scan_row_invalid'
  | 'scan_pid_invalid'
  | 'candidate_budget_exceeded'
  | 'deadline_exceeded'
  | 'driver_on_selected_device'
  | 'observer_unavailable'
  | 'observer_failed'
  | 'observer_timeout'
  | 'observer_stderr'
  | 'observer_output_oversize'
  | 'observer_invalid_json'
  | 'driver_identity_unproven'
  | 'executable_identity_unproven';

export interface IosAdmissionProbeEvidence {
  reason: IosAdmissionProbeReason;
  pid?: number;
  candidates?: number;
  // Only from the check before dependencies: the class of the process `pid` names.
  driver?: ForeignDriverClass;
  // Only from the driver check, for a runner app inside the simulator: the kernel birth of `pid`, and the
  // first host session (a test or Maestro command) whose kernel arguments target the same simulator.
  birth?: { seconds: number; micros: number };
  host?: { pid: number; driver: IosHostSessionClass };
}

// The driver classes that are a host process targeting the simulator, not an app inside it.
export type IosHostSessionClass = 'xcodebuild_test' | 'maestro_cli';

// The scheme and test of QaReN's own iOS runner (qaren-ios-runner-client.ts).
// QaReN's runner launcher passes these; renaming them changes which runners the driver check
// recognises as QaReN's own.
export const QAREN_IOS_RUNNER_SCHEME = 'QarenIosRunner';
export const QAREN_IOS_RUNNER_ONLY_TESTING =
  'QarenIosRunnerUITests/QarenIosRunnerTests/testCommand';

// The class of a process that kernel identity places on the selected simulator, for the check
// before dependencies. `own` is QaReN's runner app, which that check never refuses; undefined is a
// process whose kernel executable or arguments do not prove a UI driver.
function provenIosDriverClass(
  value: unknown,
  line: string,
  listedBy: number,
): ForeignDriverClass | 'own' | undefined {
  const executable = observedExecutable(value, line, listedBy);
  if (!executable) return undefined;
  const name = executable.slice(executable.lastIndexOf('/') + 1);
  if (SIMULATOR_CONTAINER.test(executable)) {
    if (/^(?:QarenIosRunner|QaReN-Runner)/i.test(name)) return 'own';
    if (/^maestro-driver-iosUITests-Runner$/i.test(name)) return 'maestro_ios_runner';
    if (/^WebDriverAgent/i.test(name)) return 'webdriveragent';
    if (/^(?:XCTRunner|.*UITests-Runner)$/i.test(name)) return 'xctest_runner';
    return undefined;
  }
  const argv = (value as { argv?: unknown }).argv;
  if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === 'string')) return undefined;
  // Only the action-first form proves a test session; a later `test` word may be an option's value.
  if (name === 'xcodebuild') {
    // The host of QaReN's own runner: its fixed scheme and its fixed test, both as exact arguments.
    if (
      argv.some((arg, i) => arg === '-scheme' && argv[i + 1] === QAREN_IOS_RUNNER_SCHEME) &&
      argv.includes(`-only-testing:${QAREN_IOS_RUNNER_ONLY_TESTING}`)
    )
      return 'own';
    return XCODE_TEST_ACTIONS.has(argv[1]) ? 'xcodebuild_test' : undefined;
  }
  if (
    name === 'maestro' ||
    (name === 'java' && argv.some((arg) => /^maestro\.cli\.[\w.$]+$/i.test(arg)))
  )
    return 'maestro_cli';
  return undefined;
}

export interface IosAdmissionProbeResult {
  status: IosStrictRunnerStatus;
  evidence?: IosAdmissionProbeEvidence;
}

export async function probeIosExternalRunnerAdmission(
  execFileImpl: typeof execFile = execFile,
  udid?: string,
  observeIdentity?: ProcessIdentityObserver,
  scanTimeoutMs: number = ADMISSION_SCAN_TIMEOUT_MS.default,
  // The check before dependencies: a busy answer needs kernel identity, names a class, and a build
  // that names the simulator is reported only when no driver and no unresolved process remains.
  driverCheck = false,
): Promise<IosAdmissionProbeResult> {
  const unknown = (
    reason: IosAdmissionProbeReason,
    pid?: number,
    candidates?: number,
  ): IosAdmissionProbeResult => ({
    status: 'unknown',
    evidence: {
      reason,
      ...(pid === undefined ? {} : { pid }),
      ...(candidates === undefined ? {} : { candidates }),
    },
  });
  const busy = (pid: number, driver?: ForeignDriverClass): IosAdmissionProbeResult => ({
    status: 'busy',
    evidence: { reason: 'driver_on_selected_device', pid, ...(driver ? { driver } : {}) },
  });
  // The driver check reads on after the first driver it finds (within the read windows below): a runner app it
  // finds is named before a host session that targets it, and carries that session.
  let runnerApp:
    | { pid: number; driver: ForeignDriverClass; birth: { seconds: number; micros: number } }
    | undefined;
  let hostSession: { pid: number; driver: IosHostSessionClass } | undefined;
  const proven = (): IosAdmissionProbeResult | undefined => {
    if (runnerApp) {
      const { pid, driver, birth } = runnerApp;
      return {
        status: 'busy',
        evidence: {
          reason: 'driver_on_selected_device',
          pid,
          driver,
          birth,
          ...(hostSession ? { host: hostSession } : {}),
        },
      };
    }
    return hostSession ? busy(hostSession.pid, hostSession.driver) : undefined;
  };
  // Set when the first runner app is kept.
  let keptUntil: number | undefined;
  let hostReadUntil = Number.POSITIVE_INFINITY;
  const keep = () => {
    // Never past the scan's own read-on bound: a runner app found after it is answered at once.
    keptUntil ??= Math.min(performance.now() + KEPT_DRIVER_EXTRA_MS, hostReadUntil);
  };
  // A kept runner app is answered once a host session is also kept or its extra time is over; a host session
  // alone once the scan has read for HOST_SESSION_READ_MS.
  const enough = (): IosAdmissionProbeResult | undefined => {
    if (keptUntil !== undefined)
      return hostSession || performance.now() >= keptUntil ? proven() : undefined;
    return hostSession && performance.now() >= hostReadUntil ? proven() : undefined;
  };
  const observationFailure = (value: unknown): IosAdmissionProbeReason | undefined => {
    const reason = (value as { observationFailure?: unknown } | null)?.observationFailure;
    return [
      'observer_failed',
      'observer_timeout',
      'observer_stderr',
      'observer_output_oversize',
      'observer_invalid_json',
    ].includes(reason as string)
      ? (reason as IosAdmissionProbeReason)
      : undefined;
  };
  // A candidate whose process the kernel shows ended after the table read drives nothing: a child it had
  // started by the table read is its own row, and a later one falls outside the snapshot like any later
  // process. Any other failed read stays unknown.
  const exited = (value: unknown, pid: number): boolean => {
    if (!value || typeof value !== 'object') return false;
    const answer = value as Record<string, unknown>;
    return (
      Object.keys(answer).length === 3 &&
      answer.v === 1 &&
      answer.pid === pid &&
      answer.status === 'exited'
    );
  };
  const observe = async (
    pid: number,
    timeout: number,
    withArgv?: boolean,
    inspection?: 'ios-paths',
  ) => {
    try {
      return await observeIdentity!(pid, timeout, withArgv, inspection);
    } catch {
      return { observationFailure: 'observer_failed' };
    }
  };
  if (!udid || !isIosSimulatorUdid(udid)) return unknown('invalid_device');
  const deadline = performance.now() + 20_000;
  hostReadUntil = performance.now() + HOST_SESSION_READ_MS;
  try {
    let rowFailure: IosAdmissionProbeReason | undefined;
    let corrupt = false;
    const pids = new Set<number>();
    const drivers: string[] = [];
    const unresolved: string[] = [];
    let candidates = 0;
    const readLine = (line: string) => {
      // eslint-disable-next-line no-control-regex -- Corrupt process-table bytes must fail closed.
      corrupt ||= /[\x00-\x08\x0b-\x1f\x7f\ufffd]/.test(line);
      const match = /^\s*([1-9]\d*)[ \t]+(\S[^\n]*)$/.exec(line);
      if (!match) {
        rowFailure ??= 'scan_row_invalid';
        return;
      }
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pids.has(pid)) rowFailure ??= 'scan_pid_invalid';
      pids.add(pid);
      const controller = isUnscopedMcpControl(line);
      if (!controller && isIosStrictRunnerProcessLine(line)) {
        if (++candidates <= MAX_ADMISSION_CANDIDATES) drivers.push(line);
      } else if (controller || hasUnresolvedIosExecutablePath(line)) {
        if (++candidates <= MAX_ADMISSION_CANDIDATES) unresolved.push(line);
      }
    };
    const { complete, stderr } = await readIosProcesses(execFileImpl, readLine, scanTimeoutMs);
    // Taken after the read, not before it: a build starts processes while the table is being read, and a
    // row may be one born after the read began. A process born after the read ended cannot be the row
    // it lists, so a later birth still leaves the identity unproven.
    const listedBy = Date.now();
    if (!complete) return unknown('scan_incomplete');
    if (stderr !== undefined && stderr !== '') return unknown('scan_stderr');
    if (corrupt) return unknown('scan_corrupt');
    if (rowFailure) return unknown(rowFailure);
    if (candidates > MAX_ADMISSION_CANDIDATES)
      return unknown('candidate_budget_exceeded', undefined, candidates);
    if (performance.now() >= deadline) return unknown('deadline_exceeded');
    const target = new RegExp(`(?:^|[^a-z0-9-])${udid}(?=$|[^a-z0-9-])`, 'i');
    // Process-table text is enough to refuse a destructive step; the check before dependencies
    // reads kernel identity for every driver row instead.
    const selectedDriver = driverCheck ? undefined : drivers.find((line) => target.test(line));
    if (selectedDriver) return busy(Number(/^\s*(\d+)/.exec(selectedDriver)![1]));
    if (drivers.length > 0 && !observeIdentity)
      return unknown('observer_unavailable', undefined, drivers.length);
    // In the driver check one process it cannot judge does not end the scan: a later one may still be a
    // proven driver. The first such answer is kept and given at the end unless a driver is proven.
    // Strict admission stops at the first one, as before.
    let firstUnproven: IosAdmissionProbeResult | undefined;
    const defer = (verdict: IosAdmissionProbeResult): boolean => {
      if (
        !driverCheck ||
        verdict.status !== 'unknown' ||
        verdict.evidence?.reason === 'deadline_exceeded'
      )
        return false;
      firstUnproven ??= verdict;
      return true;
    };
    for (const line of drivers) {
      const settled = enough();
      if (settled) return settled;
      const verdict = await (async (): Promise<IosAdmissionProbeResult | undefined> => {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return unknown('deadline_exceeded');
        const pid = Number(/^\s*(\d+)/.exec(line)![1]);
        const observation = await observe(pid, Math.min(1_000, remaining), true);
        if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
        if (exited(observation, pid)) return undefined;
        const failed = observationFailure(observation);
        if (failed) return unknown(failed, pid);
        if (identityProvesMcpControl(observation, line, listedBy)) return undefined;
        const devices = observedDriverDevices(observation, line, listedBy);
        if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
        if (!devices) return unknown('driver_identity_unproven', pid);
        if (devices.some((device) => device.toLowerCase() === udid.toLowerCase())) {
          if (!driverCheck) return busy(pid);
          const driver = provenIosDriverClass(observation, line, listedBy);
          if (driver === 'own') return undefined;
          if (!driver) return unknown('driver_identity_unproven', pid);
          if (driver === 'xcodebuild_test' || driver === 'maestro_cli')
            hostSession ??= { pid, driver };
          else {
            const { seconds, micros } = (
              observation as { birth: { seconds: number; micros: number } }
            ).birth;
            runnerApp ??= { pid, driver, birth: { seconds, micros } };
            keep();
          }
          return undefined;
        }
        return undefined;
      })();
      if (verdict === undefined || defer(verdict)) continue;
      return proven() ?? verdict;
    }
    if (performance.now() >= deadline) return proven() ?? unknown('deadline_exceeded');
    if (!unresolved.length) return proven() ?? firstUnproven ?? { status: 'clear' };
    let build: number | undefined;
    if (!observeIdentity)
      return (
        proven() ?? firstUnproven ?? unknown('observer_unavailable', undefined, unresolved.length)
      );
    for (const line of unresolved) {
      const settled = enough();
      if (settled) return settled;
      const verdict = await (async (): Promise<IosAdmissionProbeResult | undefined> => {
        const candidateStartedAt = performance.now();
        const candidateDeadline = Math.min(deadline, candidateStartedAt + 1_000);
        const remaining = Math.floor(deadline - candidateStartedAt);
        if (remaining <= 0) return unknown('deadline_exceeded');
        const pid = Number(/^\s*(\d+)/.exec(line)![1]);
        const controller = isUnscopedMcpControl(line);
        let observation = await observe(pid, Math.min(1_000, remaining), controller || undefined);
        if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
        if (exited(observation, pid)) return undefined;
        let failed = observationFailure(observation);
        if (failed) return unknown(failed, pid);
        const executable = observedExecutable(observation, line, listedBy);
        // Only a kernel-proven JVM needs exact argv; a long prompt naming the entrypoint would exceed its cap.
        if (
          !controller &&
          MAESTRO_JAVA_ENTRYPOINT_RE.test(line) &&
          executable?.slice(executable.lastIndexOf('/') + 1) === 'java'
        ) {
          const argvRemaining = Math.floor(candidateDeadline - performance.now());
          if (argvRemaining <= 0) return unknown('observer_timeout', pid);
          observation = await observe(pid, argvRemaining, true);
          if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
          if (exited(observation, pid)) return undefined;
          failed = observationFailure(observation);
          if (failed) return unknown(failed, pid);
          if (performance.now() >= candidateDeadline) return unknown('observer_timeout', pid);
          if (observedExecutable(observation, line, listedBy) !== executable)
            return unknown('executable_identity_unproven', pid);
        }
        if (executable?.slice(executable.lastIndexOf('/') + 1) === 'xcodebuild') {
          if (SIMULATOR_CONTAINER.test(executable))
            return unknown('executable_identity_unproven', pid);
          const argvRemaining = Math.floor(candidateDeadline - performance.now());
          if (argvRemaining <= 0) return unknown('observer_timeout', pid);
          const exact = await observe(pid, argvRemaining, true);
          if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
          if (exited(exact, pid)) return undefined;
          const exactFailure = observationFailure(exact);
          if (exactFailure) return unknown(exactFailure, pid);
          if (performance.now() >= candidateDeadline) return unknown('observer_timeout', pid);
          if (observedExecutable(exact, line, listedBy) !== executable)
            return unknown('executable_identity_unproven', pid);
          const birth = (observation as { birth: Record<string, unknown> }).birth;
          const exactBirth = (exact as { birth: Record<string, unknown> }).birth;
          const argv = attestedArgv(exact, line);
          // Without a test action xcodebuild cannot drive a simulator; argv[0] may be an alias.
          const buildOnly = argv?.every((arg) => !XCODE_TEST_ACTIONS.has(arg));
          if (
            birth.seconds !== exactBirth.seconds ||
            birth.micros !== exactBirth.micros ||
            !argv ||
            (!buildOnly && !isDirectXcodeTest(argv, executable))
          )
            return unknown('executable_identity_unproven', pid);
          if (buildOnly) {
            if (target.test(line)) {
              if (!driverCheck) return busy(pid);
              build ??= pid;
            }
            return undefined;
          }
          const devices = observedDriverDevices(exact, line, listedBy);
          if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
          if (!devices) return unknown('executable_identity_unproven', pid);
          if (devices.some((device) => device.toLowerCase() === udid.toLowerCase())) {
            if (!driverCheck) return busy(pid);
            hostSession ??= { pid, driver: 'xcodebuild_test' };
          }
          return undefined;
        }
        // A runner inside a simulator whose path has a space reaches this list: the process table cuts the
        // path at the space. Its kernel executable proves its device and class as in the driver loop.
        if (driverCheck && !controller && executable && SIMULATOR_CONTAINER.test(executable)) {
          const devices = observedDriverDevices(observation, line, listedBy);
          if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
          if (!devices) return unknown('driver_identity_unproven', pid);
          if (!devices.some((device) => device.toLowerCase() === udid.toLowerCase()))
            return undefined;
          const driver = provenIosDriverClass(observation, line, listedBy);
          if (driver === 'own') return undefined;
          if (!driver) return unknown('driver_identity_unproven', pid);
          const { seconds, micros } = (
            observation as { birth: { seconds: number; micros: number } }
          ).birth;
          runnerApp ??= { pid, driver, birth: { seconds, micros } };
          keep();
          return undefined;
        }
        if (!controller && shellScriptNeedsArgv(observation, line, listedBy)) {
          const argvRemaining = Math.floor(candidateDeadline - performance.now());
          if (argvRemaining <= 0) return unknown('observer_timeout', pid);
          const exact = await observe(pid, argvRemaining, true);
          if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
          if (exited(exact, pid)) return undefined;
          const exactFailure = observationFailure(exact);
          if (exactFailure) return unknown(exactFailure, pid);
          if (performance.now() >= candidateDeadline) return unknown('observer_timeout', pid);
          return exactShellScriptRulesOutDriver(observation, exact, line, listedBy)
            ? undefined
            : unknown('executable_identity_unproven', pid);
        }
        if (
          !(
            identityProvesMcpControl(observation, line, listedBy) ||
            (!controller && identityRulesOutDriver(observation, line, listedBy))
          )
        )
          return unknown('executable_identity_unproven', pid);
        if (performance.now() >= deadline) return unknown('deadline_exceeded', pid);
        return undefined;
      })();
      if (verdict === undefined || defer(verdict)) continue;
      return proven() ?? verdict;
    }
    // Every candidate was resolved: a proven driver, else the first process it could not judge, else a
    // build is all that names the simulator.
    return (
      proven() ??
      firstUnproven ??
      (build === undefined ? { status: 'clear' } : busy(build, 'xcodebuild_build'))
    );
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    if (failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      return unknown('scan_output_oversize');
    if (scanTimedOut(error)) return unknown('scan_timeout');
    if (['ENOENT', 'EACCES', 'EPERM'].includes(failure?.code ?? ''))
      return unknown('scan_unavailable');
    return unknown('scan_failed');
  }
}

export async function detectIosExternalRunner(
  execFileImpl: typeof execFile = execFile,
  udid?: string,
): Promise<IosExternalRunnerWarning | null> {
  try {
    const lines: string[] = [];
    await readIosProcesses(execFileImpl, (line) => {
      if (
        isIosExternalRunnerProcessLine(line) &&
        !RN_FAST_RUNNER_RE.test(line) &&
        (!udid || line.includes(udid))
      )
        lines.push(line.trim());
    });

    if (lines.length === 0) return null;

    return {
      platform: 'ios',
      code: 'IOS_XCUITEST_COMPETITOR',
      message:
        'A foreign maestro/WebDriverAgent automation session is driving this simulator. ' +
        'Interleaving device_* with it may trigger a re-foreground of your app; CDP reads are unaffected. ' +
        '(If this is your own maestro flow, it is expected.)',
      processLines: lines,
    };
  } catch {
    return null;
  }
}

export interface ForeignRunnerNotice {
  meta: { foreignRunner: { code: string; message: string; processLines: string[] } };
  warning: string;
}

/**
 * GH#202 Phase 3: decide whether to surface a proactive foreign-runner heads-up
 * on an iOS device-session open. Returns null when there's nothing to say:
 *   - we currently hold the arbiter flow lease (the detected maestro driver is
 *     then our OWN L3 run, not a foreign session), OR
 *   - no foreign process was detected.
 * Informational only — the caller never blocks the open on this.
 */
export function foreignRunnerNotice(
  detection: IosExternalRunnerWarning | null,
  flowLeaseHeld: boolean,
): ForeignRunnerNotice | null {
  if (flowLeaseHeld) return null;
  if (!detection) return null;
  return {
    meta: {
      foreignRunner: {
        code: detection.code,
        message: detection.message,
        processLines: detection.processLines,
      },
    },
    warning: `FOREIGN_RUNNER_ACTIVE: ${detection.message}`,
  };
}
