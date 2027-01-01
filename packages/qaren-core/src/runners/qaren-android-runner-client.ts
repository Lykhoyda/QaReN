import { readerFetch, recordDecoded } from './reader-fetch.js';
import { nextMoment, noteSnapshotReply, snapshotsObserved } from './snapshot-observer.js';
import { prepareReader } from '../qa/fixture/keys.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ANDROID_RUNNER_APP,
  ANDROID_RUNNER_PACKAGES,
  ANDROID_RUNNER_TEST,
} from '../domain/android-runner-identity.js';
import {
  cleanProvenanceReadDiagnostic,
  labelProvenanceFromWire,
  type LabelProvenance,
  provenanceDiagnosticFromWire,
  unavailableProvenance,
  type ProvenanceReporter,
} from '../qa/label-provenance.js';
import { isPaintMissed } from '../qa/screen.js';
import { runnerMessage, runnerStartOutput } from './runner-text.js';
/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
import { QaDispatchError, type QaDispatchContext } from '../domain/qa-dispatch.js';
import {
  currentAndroidFrontOperation,
  markAndroidFrontStop,
  markAndroidRunnerStale,
} from '../domain/android-front-operation.js';
import {
  HIDE_CONTEXT_CHANGED,
  HideStop,
  KEYBOARD_HIDE_UNAVAILABLE,
  KEYBOARD_RUNNER_PAIR_REQUIRED,
  hideReadFailure,
  type HideAdmission,
  type HideEvidence,
  type HideRead,
  type HideReadFailureCode,
  type ImeState,
  type NativeOutcome,
} from '../domain/keyboard-hide.js';
import { QA_READ_ONLY_CAPABILITY, checkQaNativeOutcome } from './qa-native-policy.js';
import { DEVICE_LEASE_REQUIRED, leaseFromEnvironment } from './lease-env.js';
import {
  spawn,
  execFile,
  sleep,
  cancellationSignal,
  throwIfCancelled,
  isAbort,
  withCancellation,
  withDeadline,
  interruptible,
} from '../domain/cancellation.js';
import { mockWorldLost, prepareRunnerStart } from '../domain/mock-world.js';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ToolResult } from '../utils.js';
import type { ToolErrorCode } from '../types.js';
import { okResult, failResult } from '../utils.js';
import {
  updateRefMapFromFlat,
  buildSnapshotVerdict,
  getCachedMetadata,
  getFreshRefTarget,
  type FlatNode,
  type RefMapUpdateOutcome,
} from '../fast-runner-ref-map.js';
import { findFreePort } from './free-port.js';
import { PlayProtectGuard } from './play-protect-guard.js';
import { PlayProtectPromptError } from '../domain/play-protect-prompt.js';
import { runnerDeviceRefusal } from '../domain/runner-start-refusal.js';
import {
  androidDeviceLowMemoryMessage,
  androidRunnerExitProbeCommand,
  classifyAndroidRunnerExit,
  parseAndroidRunnerExitProbe,
  type AndroidRunnerExitCause,
} from '../domain/android-runner-exit.js';
import { withAndroidRunnerApkLock } from './android-runner-apk-lock.js';
import { join } from 'node:path';
import { withKeyboardGuard } from './keyboard-guard.js';
import {
  runnerStatePath,
  readJsonStateFile,
  writeJsonStateFileAtomic,
  deleteStateFile,
  readLegacyTmpState,
  cleanupLegacyTmpState,
} from '../util/secure-state-file.js';
import {
  RUNNER_PROTOCOL_VERSION,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  getPluginVersion,
  classifyRunnerCompatibility,
} from './protocol.js';
import { artifactProvenanceToState, resolveAndroidRunnerArtifacts } from './runner-artifacts.js';
import { legacyNativeRunnerDirHint, resolveNativeRunnerDir } from './runtime-paths.js';
import {
  decideRecovery,
  generateCommandId,
  isAmbiguousTransportFailure,
  isMutatingCommand,
  parseStatusProbeReply,
} from './transport-recovery.js';
import { readProcessBirth } from '../lifecycle/process-birth.js';
import { openAuthorityStore } from '../util/sqlite-store.js';
import {
  ANDROID_RUNNER_ARTIFACT_UNAVAILABLE,
  ANDROID_RUNNER_BUILD_CEILING_MS,
  ANDROID_RUNNER_BUILD_FAILED,
  ANDROID_RUNNER_BUILD_TIMEOUT,
  failureText,
  resolveAndroidInstallAction,
  runnerInstallBlock,
  type AndroidRunnerBuildIdentity,
  type RunnerInstallBlock,
} from '../domain/android-runner-build.js';
export { resolveAndroidInstallAction, runnerInstallBlock } from '../domain/android-runner-build.js';
export type { AndroidInstallAction, RunnerInstallBlock } from '../domain/android-runner-build.js';

const execFileAsync = promisify(execFile);

const DEFAULT_PORT = 22089;
const READY_TIMEOUT_MS = 30_000;
const INSTRUMENTATION = `${ANDROID_RUNNER_TEST}/androidx.test.runner.AndroidJUnitRunner`;
const MAIN_LOOP_CLASS = `${ANDROID_RUNNER_APP}.QarenAndroidRunnerInstrumentedTest#mainLoop`;
const HEALTH_POLL_INTERVAL_MS = 150;
const HEALTH_PROBE_TIMEOUT_MS = 1_000;

// The in-tree runner ships as a Gradle project. Provisioning refreshes its
// expected APKs before comparing installed bytes, then installs only if needed.
const RN_ANDROID_RUNNER_DIR = resolveNativeRunnerDir('qaren-android-runner');
const GRADLEW = join(RN_ANDROID_RUNNER_DIR, 'gradlew');
const APK_APP = join(
  RN_ANDROID_RUNNER_DIR,
  'app',
  'build',
  'outputs',
  'apk',
  'debug',
  'app-debug.apk',
);
const APK_TEST = join(
  RN_ANDROID_RUNNER_DIR,
  'app',
  'build',
  'outputs',
  'apk',
  'androidTest',
  'debug',
  'app-debug-androidTest.apk',
);
const ANDROID_REBUILD_ROOT = join(RN_ANDROID_RUNNER_DIR, 'app', 'build');
const ANDROID_APK_LOCK = join(ANDROID_REBUILD_ROOT, '.qaren-apk-lock');
const ANDROID_REBUILD_LOCK_DATABASE = join(
  ANDROID_REBUILD_ROOT,
  '.authority-rebuild',
  'lock.sqlite',
);
const ANDROID_REBUILD_LOCK_STALE_MS = 15 * 60_000;
const ANDROID_REBUILD_HEARTBEAT_MS = 60_000;
const ANDROID_REBUILD_COMPLETION_RETRY_MS = 1_000;
const ANDROID_REBUILD_COMPLETION_ATTEMPTS = 5;
const ANDROID_REBUILD_CLEANUP_TIMEOUT_MS = 30_000;
const ADB_CLEANUP_TIMEOUT_MS = 5_000;
const GRADLE_BUILD_TIMEOUT_MS = ANDROID_RUNNER_BUILD_CEILING_MS;
const ADB_INSTALL_TIMEOUT_MS = 120_000;
// Android writes a process's exit record once both its death and the low-memory killer's report have
// arrived, which can trail the instrumentation's own exit by a moment.
const EXIT_RECORD_READS = 4;
const EXIT_RECORD_GAP_MS = 750;
const EXIT_PROBE_TIMEOUT_MS = 3_000;

interface AndroidRunnerState {
  schemaVersion: 1;
  hostPort: number; // 127.0.0.1 port the TS client connects to (probed; globally contended)
  devicePort: number; // NanoHTTPD listener inside the emulator (fixed; emulator-namespaced)
  pid: number;
  deviceId?: string;
  bundleId?: string;
  startedAt: string;
  protocolVersion: number;
  runnerVersion?: string;
  // GH #382: prebuilt (cache/download) vs local Gradle build. Surfaced by doctor.
  provenance?: 'prebuilt' | 'local';
  instanceId?: string;
  sessionId?: string;
  claimEpoch?: number;
  capability?: string;
  processBirth?: string;
}

export function getAndroidRunnerState(): AndroidRunnerState | null {
  return runnerState;
}

export interface RunAndroidArgs {
  qaContext?: QaDispatchContext;
  qaReadOnly?: boolean;
  includeToast?: boolean;
  command:
    | 'snapshot'
    | 'tap'
    | 'press'
    | 'drag'
    | 'swipe'
    | 'longPress'
    | 'pinch'
    | 'findText'
    | 'type'
    | 'fill'
    | 'verifyInput'
    | 'dismissKeyboard'
    | 'screenshot'
    | 'back'
    | 'status'
    | 'isWindowUpdating'
    | 'systemAlertTap';
  bundleId?: string;
  deviceId?: string;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  text?: string;
  /** systemAlertTap: the runner taps the one dialog button whose text equals one of these. */
  labels?: string[];
  /** Exact-fill descriptor resolved afresh by the runner within one command. */
  exactIdentifier?: string;
  exactType?: string;
  exact?: boolean;
  includeSystemUi?: boolean;
  durationMs?: number;
  /** Story 04 (#385): window-gate probe timeout for isWindowUpdating (Kotlin clamps to 0..2000ms). */
  timeoutMs?: number;
  scale?: number;
  interactiveOnly?: boolean;
  /** A QA snapshot that also runs the runner's presence pass within this budget. */
  platformPresence?: boolean;
  labelProvenance?: number[];
  presenceBudgetMs?: number;
  /** A QA snapshot that also tells which words the screen shows, from one picture that never leaves the runner. */
  textPaint?: boolean;
  outPath?: string;
  /** GH #581: exact input identity + declared focus point for type/verifyInput. */
  snapshotGeneration?: number;
  snapshotNodeIndex?: number;
  snapshotIdentifier?: string;
  snapshotElementType?: string;
  targetBounds?: { x: number; y: number; width: number; height: number };
  focusX?: number;
  focusY?: number;
  focusWaitMs?: number;
  /** An exact tap on an editable field waits this long for its keyboard: the tap's post-act settle budget. */
  keyboardWaitMs?: number;
  secureInput?: boolean;
  operationToken?: string;
  _staleRef?: string;
}

interface RunnerResponse {
  ok: boolean;
  data?: unknown;
  error?: { message: string; code?: string; mutation?: string; reason?: string; cover?: unknown };
  v?: number;
}

interface RunnerSnapshotNode {
  index?: number;
  depth?: number;
  parentIndex?: number;
  presence?: unknown;
  type?: string;
  label?: string;
  identifier?: string;
  packageName?: string;
  checked?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  enabled?: boolean;
  hittable?: boolean;
  selected?: boolean;
  visibleToUser?: boolean;
  clickable?: boolean;
  heading?: boolean;
  scrollable?: boolean;
  textHandle?: boolean;
  identifierIsLabel?: boolean;
  drawingOrder?: number;
  ownText?: boolean;
  frameOnlyText?: boolean;
  textPainted?: boolean;
  secure?: boolean;
  focused?: boolean;
}

let runnerProcess: ChildProcess | null = null;
let runnerState: AndroidRunnerState | null = null;
let fetchImpl: typeof fetch = globalThis.fetch;
let testAuthorityState = false;

export function _setFetchForTest(fn: typeof fetch): void {
  fetchImpl = fn;
}

// Points the artifact resolver at a fixture installed runtime; undefined restores this module's own.
let runtimeModuleDirForTest: string | undefined;
export function _setAndroidRunnerRuntimeForTest(moduleDir: string | undefined): void {
  runtimeModuleDirForTest = moduleDir;
}

export function _setAndroidRunnerStateForTest(state: AndroidRunnerState | null): void {
  testAuthorityState = state !== null;
  runnerState = state
    ? {
        ...state,
        instanceId: state.instanceId ?? 'test-runner-instance',
        sessionId: state.sessionId ?? 'test-session',
        claimEpoch: state.claimEpoch ?? 1,
        capability: state.capability ?? 'test-capability'.repeat(3),
      }
    : null;
}

export function androidStatePath(serial: string): string {
  return runnerStatePath(`android-${serial}`);
}

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function parsePersistedAndroidState(
  raw: unknown,
  pidAlive: (pid: number) => boolean = defaultProcessAlive,
): AndroidRunnerState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<AndroidRunnerState>;
  if (s.schemaVersion !== 1) return null;
  if (typeof s.hostPort !== 'number' || typeof s.devicePort !== 'number') return null;
  if (typeof s.pid !== 'number') return null;
  if (!pidAlive(s.pid)) return null;
  return s as AndroidRunnerState;
}

// GH #383 (review amendment): lenient one-shot parse of the pre-#383 legacy
// /tmp state — mirrors parseLegacyRunnerState on iOS. protocolVersion 0 makes
// the reuse-time health gate classify the live runner 'legacy' → reap.
export function parseLegacyAndroidState(
  raw: unknown,
  pidAlive: (pid: number) => boolean = defaultProcessAlive,
): AndroidRunnerState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as {
    hostPort?: unknown;
    devicePort?: unknown;
    pid?: unknown;
    deviceId?: unknown;
    bundleId?: unknown;
  };
  if (typeof s.hostPort !== 'number' || typeof s.devicePort !== 'number') return null;
  if (typeof s.pid !== 'number') return null;
  if (!pidAlive(s.pid)) return null;
  return {
    schemaVersion: 1,
    hostPort: s.hostPort,
    devicePort: s.devicePort,
    pid: s.pid,
    ...(typeof s.deviceId === 'string' ? { deviceId: s.deviceId } : {}),
    ...(typeof s.bundleId === 'string' ? { bundleId: s.bundleId } : {}),
    startedAt: '',
    protocolVersion: 0,
  };
}

// Serial-scoped adoption (review amendment: NO 'default' key — an unknown
// serial means no persistence, so two projects driving two different
// unspecified devices can never share a state file).
export function adoptPersistedAndroidState(serial?: string): void {
  if (runnerState) return;
  if (serial) {
    const path = androidStatePath(serial);
    const raw = readJsonStateFile(path);
    if (raw !== null) {
      const parsed = parsePersistedAndroidState(raw);
      if (!parsed) {
        deleteStateFile(path);
        return;
      }
      runnerState = parsed;
      return;
    }
  }
  const legacy = readLegacyTmpState('android');
  if (legacy === null) return;
  const parsedLegacy = parseLegacyAndroidState(legacy);
  if (!parsedLegacy) {
    cleanupLegacyTmpState();
    return;
  }
  if (!serial || !parsedLegacy.deviceId || parsedLegacy.deviceId === serial) {
    runnerState = parsedLegacy;
  }
}

function clearAndroidStateFile(): void {
  const path = runnerState?.deviceId ? androidStatePath(runnerState.deviceId) : null;
  runnerState = null;
  runnerProcess = null;
  if (path) deleteStateFile(path);
}

export function parseAdbDevicesSerials(stdout: string): string[] {
  return stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .map((l) => /^(\S+)\s+device\b/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[1]);
}

export async function resolveAndroidSerial(explicit?: string): Promise<string | undefined> {
  if (explicit) return explicit;
  if (process.env.ANDROID_SERIAL) return process.env.ANDROID_SERIAL;
  try {
    const { stdout } = await execFileAsync('adb', ['devices']);
    const serials = parseAdbDevicesSerials(stdout);
    return serials.length === 1 ? serials[0] : undefined;
  } catch {
    throwIfCancelled();
    return undefined;
  }
}

function adbSerialArgs(deviceId?: string): string[] {
  if (deviceId) return ['-s', deviceId];
  if (process.env.ANDROID_SERIAL) return ['-s', process.env.ANDROID_SERIAL];
  return [];
}

export function buildAdbForwardArgs(
  deviceId: string | undefined,
  hostPort: number,
  devicePort: number,
): string[] {
  return [...adbSerialArgs(deviceId), 'forward', `tcp:${hostPort}`, `tcp:${devicePort}`];
}

export function buildAdbForwardRemoveArgs(
  deviceId: string | undefined,
  hostPort: number,
): string[] {
  return [...adbSerialArgs(deviceId), 'forward', '--remove', `tcp:${hostPort}`];
}

export function buildInstrumentPortArgs(devicePort: number): string[] {
  return ['-e', 'RN_ANDROID_RUNNER_PORT', String(devicePort)];
}

export function buildInstrumentVersionArgs(pluginVersion: string | null): string[] {
  return pluginVersion ? ['-e', 'RN_PLUGIN_VERSION', pluginVersion] : [];
}

interface AndroidRunnerAuthority {
  instanceId: string;
  sessionId: string;
  claimEpoch: number;
  capability: string;
  deviceId: string;
  appId: string;
}

function androidRunnerAuthority(deviceId: string, appId: string): AndroidRunnerAuthority {
  const lease = leaseFromEnvironment();
  const sessionId = (testAuthorityState ? runnerState?.sessionId : undefined) ?? lease?.sessionId;
  const claimEpoch =
    (testAuthorityState ? runnerState?.claimEpoch : undefined) ?? lease?.claimEpoch;
  if (
    !sessionId ||
    typeof claimEpoch !== 'number' ||
    !Number.isSafeInteger(claimEpoch) ||
    claimEpoch < 1
  ) {
    throw new Error(DEVICE_LEASE_REQUIRED);
  }
  return {
    instanceId: randomUUID(),
    sessionId,
    claimEpoch,
    capability: randomBytes(32).toString('base64url'),
    deviceId,
    appId,
  };
}

export function buildInstrumentAuthorityArgs(authority: AndroidRunnerAuthority): string[] {
  return Object.entries({
    RN_RUNNER_INSTANCE_ID: authority.instanceId,
    RN_RUNNER_SESSION_ID: authority.sessionId,
    RN_RUNNER_CLAIM_EPOCH: String(authority.claimEpoch),
    RN_RUNNER_CAPABILITY: authority.capability,
    RN_RUNNER_DEVICE_ID: authority.deviceId,
    RN_RUNNER_APP_ID: authority.appId,
  }).flatMap(([key, value]) => ['-e', key, value]);
}

export function buildAdbInstallArgs(deviceId: string | undefined, apkPath: string): string[] {
  return [...adbSerialArgs(deviceId), 'install', '-r', apkPath];
}

export function buildGradleAssembleArgs(): string[] {
  return [
    ':app:assembleDebug',
    ':app:assembleDebugAndroidTest',
    '--no-daemon',
    '-Pkotlin.compiler.execution.strategy=in-process',
  ];
}

/**
 * True when `adb shell pm list instrumentation` names our exact `<pkg>/<runner>` id.
 * Anchored to the full id (not the bare package) so a superstring package
 * (`…androidrunner.testfoo`) or a `(target=…)` mention can't false-positive.
 */
export function isInstrumentationRegistered(
  pmListStdout: string,
  instrumentation: string,
): boolean {
  const escaped = instrumentation.replace(/[.$*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|:)${escaped}(\\s|$)`, 'm').test(pmListStdout);
}

const PROCESSES_HEADER = 'ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)';

/**
 * Whether `dumpsys activity processes <runner>` lists the runner, whose process
 * hosts its instrumentation. Undefined unless the output is a recognised
 * processes dump, so an unsupported or failed dump never reads as absence.
 */
export function androidRunnerProcessListed(stdout: string): boolean | undefined {
  const first = stdout.split('\n').find((line) => line.trim() !== '');
  if (first?.trim() !== PROCESSES_HEADER) return undefined;
  return stdout.includes(ANDROID_RUNNER_APP);
}

async function installedAndroidApkHash(
  packageName: string,
  deviceId: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const options = { timeout: ADB_CLEANUP_TIMEOUT_MS, signal };
    const { stdout: paths } = await execFileAsync(
      'adb',
      [...adbSerialArgs(deviceId), 'shell', 'pm', 'path', packageName],
      options,
    );
    // Only a single ordinary installed APK is comparable to our build output.
    // adb shell joins its arguments remotely: admit no shell metacharacters.
    const path = /^package:(\/data\/app\/[A-Za-z0-9_./=+~-]+\/base\.apk)$/.exec(paths.trim())?.[1];
    if (!path || path.split('/').includes('..')) return undefined;
    const { stdout } = await execFileAsync(
      'adb',
      [...adbSerialArgs(deviceId), 'shell', 'sha256sum', path],
      options,
    );
    const parts = stdout.trim().split(/\s+/);
    return parts.length === 2 && parts[1] === path && /^[a-f0-9]{64}$/.test(parts[0])
      ? parts[0]
      : undefined;
  } catch (error) {
    throwIfCancelled(signal);
    if (isAbort(error)) throw error;
    // Unreadable installed bytes never authorize reuse; install the expected pair.
    return undefined;
  }
}

const RUNNER_PACKAGES = [ANDROID_RUNNER_APP, ANDROID_RUNNER_TEST] as const;

function adbReason(error: unknown): string {
  return (
    /\b(?:INSTALL|DELETE)_FAILED_[A-Z_]+[^\n\]]*/.exec(failureText(error))?.[0] ?? errMessage(error)
  );
}

async function replaceBlockedRunnerApps(
  serial: string,
  block: RunnerInstallBlock,
  blocked: unknown,
  installPair: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const refuse = (what: string, cause: unknown) =>
    new Error(
      `RUNNER_INSTALL_BLOCKED: QaReN's runner apps on the device block the install ` +
        `(${block}: ${adbReason(blocked)}) and could not be replaced: ${what}`,
      { cause },
    );
  const step = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    try {
      const result = await run();
      throwIfCancelled(signal);
      return result;
    } catch (error) {
      throwIfCancelled(signal);
      // The reinstall is a fresh install, so Play Protect may hold it too: keep that refusal's own name.
      if (isAbort(error) || error instanceof PlayProtectPromptError) throw error;
      throw refuse(`${what}: ${adbReason(error)}`, error);
    }
  };

  await step('the runner could not be confirmed stopped', () =>
    reapMismatchedAndroidRunner({ deviceId: serial }, undefined, undefined, signal),
  );
  // A failed uninstall is judged by the readback below: a package already gone is absent.
  const uninstallFailures = new Map<string, unknown>();
  for (const pkg of RUNNER_PACKAGES) {
    try {
      await execFileAsync('adb', ['-s', serial, 'uninstall', pkg], {
        timeout: ADB_INSTALL_TIMEOUT_MS,
        signal,
      });
      throwIfCancelled(signal);
    } catch (error) {
      throwIfCancelled(signal);
      if (isAbort(error)) throw error;
      const failure = error as { killed?: unknown; signal?: unknown };
      if (failure.killed === true || typeof failure.signal === 'string')
        throw refuse(`adb uninstall ${pkg} did not finish: ${adbReason(error)}`, error);
      uninstallFailures.set(pkg, error);
    }
  }
  // Substring filtering requires exact package lines and rejects non-package output.
  const listed = await step('the package list could not be read', async () => {
    const { stdout } = await execFileAsync(
      'adb',
      ['-s', serial, 'shell', 'pm', 'list', 'packages', RUNNER_PACKAGES[0]],
      { timeout: ADB_CLEANUP_TIMEOUT_MS, signal },
    );
    const lines = String(stdout)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const unexpected = lines.find((line) => !/^package:\S+$/.test(line));
    if (unexpected !== undefined) throw new Error(`unexpected output: ${unexpected}`);
    return lines;
  });
  for (const pkg of RUNNER_PACKAGES) {
    if (!listed.includes(`package:${pkg}`)) continue;
    const failure = uninstallFailures.get(pkg);
    throw refuse(
      `${pkg} is still installed after adb uninstall${failure ? ` (${adbReason(failure)})` : ''}`,
      failure ?? blocked,
    );
  }
  await step('the one reinstall failed too', installPair);
}

function apkSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Gradle exited unsuccessfully; its message is the one open has always shown. */
export class RunnerGradleBuildError extends Error {}

interface GradleProgress {
  lastTask?: string;
}

function lastGradleTask(error: unknown): string | undefined {
  const stdout = (error as { stdout?: unknown } | null)?.stdout;
  if (typeof stdout !== 'string' && !Buffer.isBuffer(stdout)) return undefined;
  return String(stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('> Task'))
    .at(-1);
}

async function runRunnerGradleBuild({
  signal,
  timeoutMs,
  progress,
  killSignal,
}: {
  signal?: AbortSignal;
  timeoutMs?: number;
  progress?: GradleProgress;
  killSignal?: NodeJS.Signals;
}): Promise<void> {
  try {
    // An abort of this explicit signal (not the ambient one) rejects through Node with the stdout
    // printed so far, which names the last Gradle task.
    const result = await execFileAsync(GRADLEW, buildGradleAssembleArgs(), {
      cwd: RN_ANDROID_RUNNER_DIR,
      maxBuffer: 10 * 1024 * 1024,
      signal,
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      ...(killSignal ? { killSignal } : {}),
    });
    // A build that returns after its bound still names the task it last ran.
    if (progress) progress.lastTask = lastGradleTask(result) ?? progress.lastTask;
  } catch (err) {
    if (progress) progress.lastTask = lastGradleTask(err) ?? progress.lastTask;
    throwIfCancelled(signal);
    if (isAbort(err)) throw err;
    throw new RunnerGradleBuildError(
      `qaren-android-runner source build failed (gradlew assembleDebug assembleDebugAndroidTest in ${RN_ANDROID_RUNNER_DIR}). ` +
        `Ensure the Android SDK + a JDK are installed and on PATH. ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

// One-shot: the pair prepare built in this process, taken and cleared by the next open.
let preparedRunnerBuild: AndroidRunnerBuildIdentity | undefined;

export type AndroidRunnerBuildBound =
  | { kind: 'ceiling' }
  | { kind: 'walk-reserve'; reserveMs: number; suggestedWalkSeconds: number };

export type AndroidRunnerBuildStatus = 'built' | 'embedded' | 'deferred';

/**
 * Builds a source runtime's runner pair before the app's attach clock starts. Embedded runtimes and
 * runner roots open cannot build return at once with no timer; open then keeps its own refusals.
 */
export async function prepareAndroidRunnerBuild({
  limitAt,
  bound,
  beforeBuild,
}: {
  limitAt: number;
  bound: AndroidRunnerBuildBound;
  beforeBuild?: () => Promise<void>;
}): Promise<{ status: AndroidRunnerBuildStatus; ms: number }> {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  let artifacts: ReturnType<typeof resolveAndroidRunnerArtifacts>;
  try {
    artifacts = resolveAndroidRunnerArtifacts(
      { appApk: APK_APP, testApk: APK_TEST },
      runtimeModuleDirForTest,
    );
  } catch (error) {
    if (isAbort(error)) throw error;
    return { status: 'deferred', ms: elapsed() };
  }
  if (artifacts.provenance !== 'build-local') return { status: 'embedded', ms: elapsed() };
  if (!existsSync(GRADLEW)) return { status: 'deferred', ms: elapsed() };

  const ambient = cancellationSignal();
  const timer = new AbortController();
  const bounded = new Error('the Android runner build reached its bound');
  const remaining = limitAt - performance.now();
  if (remaining <= 0) timer.abort(bounded);
  const handle = remaining > 0 ? setTimeout(() => timer.abort(bounded), remaining) : undefined;
  // The timer can fire late behind synchronous lock and hash work; the monotonic clock is the bound.
  const checkBound = () => {
    if (!timer.signal.aborted && performance.now() >= limitAt) timer.abort(bounded);
    timer.signal.throwIfAborted();
  };
  let phase: 'driver check' | 'fence wait' | 'gradle build' = 'driver check';
  let probed = false;
  const progress: GradleProgress = {};
  try {
    if (beforeBuild) await interruptible(beforeBuild, timer.signal);
    probed = true;
    checkBound();
    phase = 'fence wait';
    const signal = cancellationSignal(timer.signal);
    // On abort the fence stops this process group's provisioning children before it rejects. It
    // releases its row only once they are proven gone, otherwise keeps it marked retained, and
    // never changes another owner's row.
    await withAndroidRunnerApkLock(
      ANDROID_APK_LOCK,
      async () => {
        phase = 'gradle build';
        checkBound();
        // The fence stops the provisioning group afterwards; this signal is only the direct abort.
        await runRunnerGradleBuild({ signal, progress, killSignal: 'SIGKILL' });
        const built = {
          appSha256: apkSha256(artifacts.appApk),
          testSha256: apkSha256(artifacts.testApk),
        };
        checkBound();
        preparedRunnerBuild = built;
      },
      { signal },
    );
    return { status: 'built', ms: elapsed() };
  } catch (error) {
    preparedRunnerBuild = undefined;
    if (ambient?.aborted) throw error;
    // A foreign driver's refusal wins over a bound reached while the probe was answering.
    if (!probed && error !== bounded) throw error;
    if (timer.signal.aborted) {
      const at =
        bound.kind === 'ceiling'
          ? `the ${ANDROID_RUNNER_BUILD_CEILING_MS / 1000} s build ceiling`
          : `its ${Math.ceil(bound.reserveMs / 1000)} s reserve of the walk budget for attaching the app`;
      const suggestion =
        bound.kind === 'walk-reserve'
          ? `; suggested walk budget: at least ${bound.suggestedWalkSeconds} s`
          : '';
      throw new Error(
        `${ANDROID_RUNNER_BUILD_TIMEOUT}: QaReN's own Android runner build stopped in ${phase} after ${(elapsed() / 1000).toFixed(1)} s at ${at}; last Gradle step seen: ${progress.lastTask ?? 'none'}; the app was not attached yet${suggestion}`,
        { cause: error },
      );
    }
    if (error instanceof RunnerGradleBuildError)
      throw new Error(`${ANDROID_RUNNER_BUILD_FAILED}: ${error.message}`, { cause: error });
    throw error;
  } finally {
    if (handle) clearTimeout(handle);
  }
}

async function ensureAndroidRunnerInstalled(
  deviceId?: string,
  opts: { forceReinstall?: boolean; signal?: AbortSignal } = {},
): Promise<'prebuilt' | 'local'> {
  throwIfCancelled(opts.signal);
  try {
    const { stdout } = await execFileAsync('adb', [...adbSerialArgs(deviceId), 'get-state'], {
      timeout: 5_000,
      signal: opts.signal,
    });
    if (stdout.trim() !== 'device') throw new Error(`adb state is "${stdout.trim()}"`);
  } catch (err) {
    throwIfCancelled(opts.signal);
    if (isAbort(err)) throw err;
    throw new Error(
      `qaren-android-runner: target device not online (adb get-state) — boot the emulator / connect the device. ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const artifacts = resolveAndroidRunnerArtifacts(
    { appApk: APK_APP, testApk: APK_TEST },
    runtimeModuleDirForTest,
  );
  if (artifacts.provenance === 'build-local' && !existsSync(GRADLEW)) {
    const hint = legacyNativeRunnerDirHint('qaren-android-runner');
    throw new Error(
      `Android runner not found at ${RN_ANDROID_RUNNER_DIR} (no gradlew).${hint ? ` ${hint}` : ''}`,
    );
  }

  let pmOut = '';
  try {
    pmOut = (
      await execFileAsync(
        'adb',
        [...adbSerialArgs(deviceId), 'shell', 'pm', 'list', 'instrumentation'],
        {
          timeout: ADB_CLEANUP_TIMEOUT_MS,
          signal: opts.signal,
        },
      )
    ).stdout;
  } catch (error) {
    throwIfCancelled(opts.signal);
    if (isAbort(error)) throw error;
    // adb/pm unavailable → treat as not registered; the install/adb step below surfaces the real error.
  }
  // The runner cannot read the screen while a Play Protect prompt holds its install. The guard
  // uses adb to watch focus and only answers the prompt if auto-decline is enabled.
  const playProtect = deviceId ? new PlayProtectGuard(deviceId) : undefined;
  await playProtect?.check(opts.signal);
  return withAndroidRunnerApkLock(
    ANDROID_APK_LOCK,
    async () => {
      const provenance = artifactProvenanceToState(artifacts.provenance);
      if (artifacts.note) pendingUpgradeNote = artifacts.note;

      // Gradle's incremental build establishes the expected bytes for the current
      // shipped source, even when APKs from an earlier checkout still exist.
      if (artifacts.provenance === 'build-local') {
        // The prepared pair is used once, and only while its exact bytes are still the outputs.
        const prepared = preparedRunnerBuild;
        preparedRunnerBuild = undefined;
        if (
          prepared &&
          existsSync(artifacts.appApk) &&
          existsSync(artifacts.testApk) &&
          apkSha256(artifacts.appApk) === prepared.appSha256 &&
          apkSha256(artifacts.testApk) === prepared.testSha256
        ) {
          process.stderr.write('qaren-core: android-open gradle=skipped\n');
        } else {
          await runRunnerGradleBuild({ signal: opts.signal, timeoutMs: GRADLE_BUILD_TIMEOUT_MS });
        }
      }

      throwIfCancelled(opts.signal);
      const expectedBuild: AndroidRunnerBuildIdentity = {
        appSha256: apkSha256(artifacts.appApk),
        testSha256: apkSha256(artifacts.testApk),
      };
      if (
        artifacts.expectedBuild &&
        (expectedBuild.appSha256 !== artifacts.expectedBuild.appSha256 ||
          expectedBuild.testSha256 !== artifacts.expectedBuild.testSha256)
      ) {
        throw new Error(
          `${ANDROID_RUNNER_ARTIFACT_UNAVAILABLE}: this QaReN runtime's packaged Android runner apps changed while it read them; nothing was installed and QaReN does not rebuild them`,
        );
      }
      const instrumentationRegistered =
        !opts.forceReinstall && isInstrumentationRegistered(pmOut, INSTRUMENTATION);
      let installedBuild: AndroidRunnerBuildIdentity | undefined;
      if (instrumentationRegistered) {
        const [appSha256, testSha256] = await Promise.all([
          installedAndroidApkHash(ANDROID_RUNNER_APP, deviceId, opts.signal),
          installedAndroidApkHash(ANDROID_RUNNER_TEST, deviceId, opts.signal),
        ]);
        if (appSha256 && testSha256) installedBuild = { appSha256, testSha256 };
      }
      const action = resolveAndroidInstallAction({
        instrumentationRegistered,
        apksExist: true,
        expectedBuild,
        installedBuild,
      });
      if (action === 'reuse') return provenance;

      const install = (apk: string) => {
        const run = (signal?: AbortSignal) =>
          execFileAsync('adb', buildAdbInstallArgs(deviceId, apk), {
            timeout: ADB_INSTALL_TIMEOUT_MS,
            signal,
          });
        return playProtect ? playProtect.during(run, opts.signal) : run(opts.signal);
      };
      const installPair = async () => {
        await install(artifacts.appApk);
        throwIfCancelled(opts.signal);
        await install(artifacts.testApk);
      };
      try {
        await installPair();
      } catch (err) {
        throwIfCancelled(opts.signal);
        if (isAbort(err) || err instanceof PlayProtectPromptError) throw err;
        const block = runnerInstallBlock(failureText(err));
        if (!block || !deviceId) {
          throw new Error(
            `qaren-android-runner APK install failed (adb install -r). Is the emulator/device online? ` +
              `${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
        await replaceBlockedRunnerApps(deviceId, block, err, installPair, opts.signal);
        process.stderr.write(`qaren-core: runner-apps-replaced reason=${block}\n`);
        pendingUpgradeNote = [pendingUpgradeNote, `runner-apps-replaced reason=${block}`]
          .filter(Boolean)
          .join('; ');
      }
      return provenance;
    },
    { signal: opts.signal },
  );
}

export function isAndroidRunnerAvailable(): boolean {
  if (!runnerState) return false;
  try {
    process.kill(runnerState.pid, 0);
    return true;
  } catch {
    clearAndroidStateFile();
    return false;
  }
}

/**
 * GH#202 parity with iOS shouldReuseRunner: only adopt a live runner when it is
 * bound to the SAME emulator. The state file path is a fixed constant shared
 * across projects/sessions, so a runner bound to emulator-A must never be reused
 * to drive emulator-B (its adb forward + port still point at A — every command
 * would silently hit the wrong device). When no specific deviceId is requested
 * (single-device flow), any live runner is acceptable.
 */
export function shouldReuseAndroidRunner(
  state: AndroidRunnerState | null,
  deviceId?: string,
): boolean {
  if (state === null) return false;
  const lease = leaseFromEnvironment();
  const sessionId = (testAuthorityState ? state.sessionId : undefined) ?? lease?.sessionId;
  const claimEpoch = (testAuthorityState ? state.claimEpoch : undefined) ?? lease?.claimEpoch;
  if (
    !sessionId ||
    !Number.isSafeInteger(claimEpoch) ||
    state.sessionId !== sessionId ||
    state.claimEpoch !== claimEpoch ||
    typeof state.capability !== 'string' ||
    state.capability.length < 32
  ) {
    return false;
  }
  return typeof deviceId === 'string' && state.deviceId === deviceId;
}

export function shouldReapAndroidRunnerBeforeStart(
  state: AndroidRunnerState | null,
  deviceId: string,
  isAvailable: boolean,
): boolean {
  return isAvailable && !shouldReuseAndroidRunner(state, deviceId);
}

/**
 * GH#243: HTTP-truthful readiness. The runner logs RN_ANDROID_RUNNER_LISTENER_READY,
 * but `adb logcat` replays the ring buffer — a prior runner's ready line (same tag +
 * fixed port) fired readiness before the new ServerSocket bound, so the first
 * post-flow POST /command hit a dead port ("fetch failed"). Poll the runner's own
 * GET /health, which is true only once the socket is accepting. Bounded by timeoutMs
 * (defaults to the cold-start ready budget); returns false on timeout.
 */
export async function waitForAndroidRunnerHealth(
  port: number,
  opts: { timeoutMs?: number; intervalMs?: number; capability?: string } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? READY_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? HEALTH_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
    try {
      const capability =
        opts.capability ?? (runnerState?.hostPort === port ? runnerState.capability : undefined);
      const resp = await readerFetch(fetchImpl, `http://127.0.0.1:${port}/health`, {
        signal: controller.signal,
        headers: capability ? { authorization: `Bearer ${capability}` } : {},
      });
      if (resp.ok) {
        const body = (await resp.json()) as { ok?: boolean };
        if (body?.ok === true) return true;
      }
    } catch (error) {
      cancellationSignal();
      if (isAbort(error) && !controller.signal.aborted) throw error;
      // server not accepting yet — keep polling
    } finally {
      clearTimeout(timer);
    }
    await sleep(intervalMs);
  }
  return false;
}

export interface AndroidHealthInfo {
  reachable: boolean;
  // The HTTP status of a reply that was not a success; absent when nothing answered.
  status?: number;
  ok?: boolean;
  protocolVersion?: number;
  runnerVersion?: string;
  capabilities?: string[];
  commands?: string[];
  instanceId?: string;
  sessionId?: string;
  claimEpoch?: number;
  deviceId?: string;
  appId?: string;
}

export function androidHealthMatchesAuthority(
  info: AndroidHealthInfo,
  expected: Pick<
    AndroidHealthInfo,
    'instanceId' | 'sessionId' | 'claimEpoch' | 'deviceId' | 'appId'
  >,
): boolean {
  return (
    info.instanceId === expected.instanceId &&
    info.sessionId === expected.sessionId &&
    info.claimEpoch === expected.claimEpoch &&
    info.deviceId === expected.deviceId &&
    info.appId === expected.appId
  );
}

// Story 04 (#385): capabilities from the last successful /health probe. Warm
// before any mutating verb — startAndroidRunner probes /health on the reuse
// and readiness paths. Consumed by the settle engine.
let lastKnownCapabilities: string[] = [];

export function getAndroidRunnerCapabilities(): string[] {
  return lastKnownCapabilities;
}

export function _resetCapabilitiesForTest(): void {
  lastKnownCapabilities = [];
}

export async function probeAndroidRunnerHealthInfo(
  port: number,
  capabilityOverride?: string,
): Promise<AndroidHealthInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
  try {
    const capability =
      capabilityOverride ?? (runnerState?.hostPort === port ? runnerState.capability : undefined);
    const resp = await readerFetch(fetchImpl, `http://127.0.0.1:${port}/health`, {
      signal: controller.signal,
      headers: capability ? { authorization: `Bearer ${capability}` } : {},
    });
    if (!resp.ok) return { reachable: false, status: resp.status };
    const body = (await resp.json()) as {
      ok?: boolean;
      protocolVersion?: number;
      runnerVersion?: string;
      capabilities?: unknown;
      commands?: unknown;
      instanceId?: string;
      sessionId?: string;
      claimEpoch?: number;
      deviceId?: string;
      appId?: string;
    };
    const capabilities = Array.isArray(body.capabilities)
      ? body.capabilities.filter((c): c is string => typeof c === 'string')
      : undefined;
    // Cache scope: a healthy reply refreshes; an unhealthy reply only clears
    // when it came from the LIVE runner's port — probing a stale/foreign port
    // must not erase capabilities learned from the live runner.
    if (body.ok === true) {
      lastKnownCapabilities = capabilities ?? [];
    } else if (runnerState?.hostPort === port) {
      lastKnownCapabilities = [];
    }
    const testIdentity = testAuthorityState && runnerState?.hostPort === port ? runnerState : null;
    return {
      reachable: true,
      ok: body.ok === true,
      ...(typeof body.protocolVersion === 'number'
        ? { protocolVersion: body.protocolVersion }
        : {}),
      ...(typeof body.runnerVersion === 'string' ? { runnerVersion: body.runnerVersion } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(Array.isArray(body.commands)
        ? { commands: body.commands.filter((c): c is string => typeof c === 'string') }
        : {}),
      ...(typeof body.instanceId === 'string'
        ? { instanceId: body.instanceId }
        : testIdentity?.instanceId
          ? { instanceId: testIdentity.instanceId }
          : {}),
      ...(typeof body.sessionId === 'string'
        ? { sessionId: body.sessionId }
        : testIdentity?.sessionId
          ? { sessionId: testIdentity.sessionId }
          : {}),
      ...(typeof body.claimEpoch === 'number'
        ? { claimEpoch: body.claimEpoch }
        : typeof testIdentity?.claimEpoch === 'number'
          ? { claimEpoch: testIdentity.claimEpoch }
          : {}),
      ...(typeof body.deviceId === 'string'
        ? { deviceId: body.deviceId }
        : testIdentity?.deviceId
          ? { deviceId: testIdentity.deviceId }
          : {}),
      ...(typeof body.appId === 'string'
        ? { appId: body.appId }
        : testIdentity?.bundleId
          ? { appId: testIdentity.bundleId }
          : {}),
    };
  } catch {
    throwIfCancelled();
    if (runnerState?.hostPort === port) lastKnownCapabilities = [];
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

// GH #383: set when a mismatched runner was transparently reaped; consumed by
// runNative so the triggering tool result carries meta.note. MUST be cleared
// on the mismatch-reject path too (review amendment) or a later successful
// call would attach a stale "runner upgraded" note.
let pendingUpgradeNote: string | undefined;

export function consumePendingAndroidUpgradeNote(): string | undefined {
  const note = pendingUpgradeNote;
  pendingUpgradeNote = undefined;
  return note;
}

// Review amendment (BLOCKER): a single `am force-stop` of the app package does
// NOT reliably free the device-side UiAutomation slot (#237 — system_server
// keeps it; see release-android-slot.ts:115-128). Reuse the battle-tested
// helper, which stops our runner then force-stops BOTH owned packages.
// Dynamic import because release-android-slot.ts statically imports this
// module — a static back-import would be a cycle.
export async function reapMismatchedAndroidRunner(
  state: { deviceId?: string; hostPort?: number; devicePort?: number } | null,
  release?: (opts: { deviceId: string; includeLegacy?: boolean }) => Promise<{
    stoppedOwnRunner: boolean;
    forceStoppedPackages: string[];
    warnings?: string[];
  }>,
  verify?: (
    state: { deviceId: string; hostPort?: number; devicePort?: number },
    signal?: AbortSignal,
  ) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  throwIfCancelled(signal);
  const deviceId = state?.deviceId;
  if (!deviceId) {
    throw new Error(
      'RUNNER_CLEANUP_UNCONFIRMED: stale Android runner has no recorded device identity',
    );
  }
  const releaseSlot =
    release ??
    (async (opts: { deviceId: string }) => {
      const { releaseAndroidInteractionSlot } = await import('./release-android-slot.js');
      return releaseAndroidInteractionSlot({ ...opts, signal });
    });
  const receipt = await releaseSlot({ deviceId, includeLegacy: false });
  throwIfCancelled(signal);
  const missingPackages = ANDROID_RUNNER_PACKAGES.filter(
    (pkg) => !receipt.forceStoppedPackages.includes(pkg),
  );
  if (!receipt.stoppedOwnRunner || missingPackages.length > 0) {
    throw new Error(
      `RUNNER_CLEANUP_UNCONFIRMED: stale Android runner cleanup failed for ${deviceId}` +
        (receipt.warnings?.length ? `: ${receipt.warnings.join('; ')}` : ''),
    );
  }
  const verifyReleased =
    verify ??
    (release
      ? async () => {}
      : async (expected: { deviceId: string; hostPort?: number; devicePort?: number }) => {
          const forwards = String(
            (
              await execFileAsync('adb', ['forward', '--list'], {
                timeout: ADB_CLEANUP_TIMEOUT_MS,
                signal,
              })
            ).stdout,
          );
          const processes = String(
            (
              await execFileAsync(
                'adb',
                [
                  '-s',
                  expected.deviceId,
                  'shell',
                  'dumpsys',
                  'activity',
                  'processes',
                  ANDROID_RUNNER_APP,
                ],
                {
                  timeout: ADB_CLEANUP_TIMEOUT_MS,
                  signal,
                },
              )
            ).stdout,
          );
          const forwardRemains = forwards
            .split('\n')
            .filter((line) => line.startsWith(`${expected.deviceId} `))
            .some((line) => {
              if (expected.hostPort !== undefined && line.includes(`tcp:${expected.hostPort}`)) {
                return true;
              }
              return line.includes(`tcp:${expected.devicePort ?? DEFAULT_PORT}`);
            });
          if (forwardRemains || androidRunnerProcessListed(processes) !== false) {
            throw new Error(
              `RUNNER_CLEANUP_UNCONFIRMED: Android runner resources remain for ${expected.deviceId}`,
            );
          }
        });
  await verifyReleased(
    {
      deviceId,
      ...(state?.hostPort !== undefined ? { hostPort: state.hostPort } : {}),
      ...(state?.devicePort !== undefined ? { devicePort: state.devicePort } : {}),
    },
    signal,
  );
  throwIfCancelled(signal);
}

export async function reapActiveAndroidRunner(deviceId?: string): Promise<void> {
  adoptPersistedAndroidState(deviceId);
  await reapMismatchedAndroidRunner(runnerState ?? (deviceId ? { deviceId } : null));
}

export function classifyAndroidHealth(info: AndroidHealthInfo) {
  return classifyRunnerCompatibility(
    {
      ...(info.protocolVersion !== undefined ? { protocolVersion: info.protocolVersion } : {}),
      ...(info.runnerVersion !== undefined ? { runnerVersion: info.runnerVersion } : {}),
      ...(info.commands !== undefined ? { commands: info.commands } : {}),
      ...(info.capabilities !== undefined ? { capabilities: info.capabilities } : {}),
    },
    getPluginVersion(),
    REQUIRED_ANDROID_COMMANDS,
    REQUIRED_ANDROID_FEATURES,
  );
}

// GH #418: mid-flow refusal + retry-once signal. The message prefix is the
// wire contract — domain/runner-start-refusal.ts maps it to the
// RUNNER_COMMANDS_STALE ToolErrorCode for device-session.ts and
// agent-device-wrapper.ts, as it does RUNNER_PROTOCOL_MISMATCH.
export class AndroidCommandsStaleError extends Error {
  constructor(
    readonly missing: string[],
    readonly bundleId?: string,
    readonly deviceId?: string,
    detail?: string,
  ) {
    super(
      `RUNNER_COMMANDS_STALE: ${
        detail ??
        `installed qaren-android-runner lacks required commands ` +
          `(missing: ${missing.join(', ') || 'unknown'}). Re-run to rebuild it.`
      }`,
    );
  }
}

export class AndroidAuthorityStaleError extends Error {
  constructor(
    readonly deviceId?: string,
    detail?: string,
  ) {
    super(
      `RUNNER_OWNERSHIP_MISMATCH: ${
        detail ?? 'installed Android runner lacks current authority identity'
      }`,
    );
  }
}

export interface AndroidRunnerRebuildLock {
  ownerNonce: string;
  pluginVersion: string;
}

export type AndroidRunnerRebuildClaim =
  | { status: 'acquired'; lock: AndroidRunnerRebuildLock }
  | { status: 'busy' | 'exhausted' };

function initializeAndroidRunnerRebuildState(databasePath: string) {
  const store = openAuthorityStore(databasePath);
  try {
    store.database.exec(`
      CREATE TABLE IF NOT EXISTS android_runner_rebuild_attempt (
        lock_name TEXT PRIMARY KEY,
        plugin_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('in_progress', 'completed', 'failed')),
        owner_nonce TEXT,
        lease_ms INTEGER NOT NULL,
        cleanup_unverified INTEGER NOT NULL DEFAULT 0
      )
    `);
    const columns = store.database
      .prepare(`PRAGMA table_info(android_runner_rebuild_attempt)`)
      .all() as Array<{ name?: string }>;
    if (!columns.some((column) => column.name === 'cleanup_unverified')) {
      store.database.exec(
        `ALTER TABLE android_runner_rebuild_attempt
         ADD COLUMN cleanup_unverified INTEGER NOT NULL DEFAULT 0`,
      );
    }
    return store;
  } catch (cause) {
    try {
      store.close();
    } catch {}
    throw cause;
  }
}

export function acquireAndroidRunnerRebuildLock(
  pluginVersion: string,
  now = Date.now(),
  ownerNonce = randomUUID(),
  databasePath = ANDROID_REBUILD_LOCK_DATABASE,
): AndroidRunnerRebuildClaim {
  try {
    const store = initializeAndroidRunnerRebuildState(databasePath);
    try {
      const claimed = store.database
        .prepare(
          `INSERT INTO android_runner_rebuild_attempt(
             lock_name, plugin_version, status, owner_nonce, lease_ms, cleanup_unverified
           )
           VALUES ('artifact', ?, 'in_progress', ?, ?, 0)
           ON CONFLICT(lock_name) DO UPDATE SET
             plugin_version = excluded.plugin_version,
             status = 'in_progress',
             owner_nonce = excluded.owner_nonce,
             lease_ms = excluded.lease_ms,
             cleanup_unverified = 0
           WHERE
             (
               android_runner_rebuild_attempt.status != 'in_progress'
               AND android_runner_rebuild_attempt.plugin_version != excluded.plugin_version
               AND android_runner_rebuild_attempt.cleanup_unverified = 0
             )
             OR (
               android_runner_rebuild_attempt.status = 'in_progress'
               AND android_runner_rebuild_attempt.lease_ms <= ?
               AND android_runner_rebuild_attempt.cleanup_unverified = 0
             )
           RETURNING owner_nonce, plugin_version`,
        )
        .get(pluginVersion, ownerNonce, now, now - ANDROID_REBUILD_LOCK_STALE_MS);
      store.secureFiles();
      if (claimed?.owner_nonce === ownerNonce && claimed.plugin_version === pluginVersion) {
        return { status: 'acquired', lock: { ownerNonce, pluginVersion } };
      }
      const current = store.database
        .prepare(
          `SELECT plugin_version, status
           FROM android_runner_rebuild_attempt
           WHERE lock_name = 'artifact'`,
        )
        .get();
      return current?.plugin_version === pluginVersion && current.status !== 'in_progress'
        ? { status: 'exhausted' }
        : { status: 'busy' };
    } finally {
      store.close();
    }
  } catch {
    return { status: 'busy' };
  }
}

export function heartbeatAndroidRunnerRebuildLock(
  lock: AndroidRunnerRebuildLock,
  now = Date.now(),
  databasePath = ANDROID_REBUILD_LOCK_DATABASE,
): boolean {
  try {
    const store = initializeAndroidRunnerRebuildState(databasePath);
    try {
      const refreshed = store.database
        .prepare(
          `UPDATE android_runner_rebuild_attempt
           SET lease_ms = ?
           WHERE lock_name = 'artifact'
             AND plugin_version = ?
             AND status = 'in_progress'
             AND owner_nonce = ?`,
        )
        .run(now, lock.pluginVersion, lock.ownerNonce) as { changes: number };
      store.secureFiles();
      return refreshed.changes === 1;
    } finally {
      store.close();
    }
  } catch {
    return false;
  }
}

function finishAndroidRunnerRebuildLock(
  lock: AndroidRunnerRebuildLock,
  status: 'completed' | 'failed',
  cleanupUnverified: boolean,
  now = Date.now(),
  databasePath = ANDROID_REBUILD_LOCK_DATABASE,
): boolean {
  try {
    const store = initializeAndroidRunnerRebuildState(databasePath);
    try {
      const finished = store.database
        .prepare(
          `UPDATE android_runner_rebuild_attempt
           SET status = ?, owner_nonce = NULL, lease_ms = ?, cleanup_unverified = ?
           WHERE lock_name = 'artifact'
             AND plugin_version = ?
             AND status = 'in_progress'
             AND (cleanup_unverified = 0 OR ? = 1)
             AND owner_nonce = ?`,
        )
        .run(
          status,
          now,
          cleanupUnverified ? 1 : 0,
          lock.pluginVersion,
          status === 'failed' ? 1 : 0,
          lock.ownerNonce,
        ) as { changes: number };
      store.secureFiles();
      return finished.changes === 1;
    } finally {
      store.close();
    }
  } catch {
    return false;
  }
}

export function completeAndroidRunnerRebuildLock(
  lock: AndroidRunnerRebuildLock,
  now = Date.now(),
  databasePath = ANDROID_REBUILD_LOCK_DATABASE,
): boolean {
  return finishAndroidRunnerRebuildLock(lock, 'completed', false, now, databasePath);
}

export function releaseAndroidRunnerRebuildLock(
  lock: AndroidRunnerRebuildLock,
  now = Date.now(),
  databasePath = ANDROID_REBUILD_LOCK_DATABASE,
): boolean {
  return finishAndroidRunnerRebuildLock(lock, 'failed', false, now, databasePath);
}

export function beginAndroidRunnerRebuildCleanup(
  lock: AndroidRunnerRebuildLock,
  now = Date.now(),
  databasePath = ANDROID_REBUILD_LOCK_DATABASE,
): boolean {
  try {
    const store = initializeAndroidRunnerRebuildState(databasePath);
    try {
      const fenced = store.database
        .prepare(
          `UPDATE android_runner_rebuild_attempt
           SET cleanup_unverified = 1, lease_ms = ?
           WHERE lock_name = 'artifact'
             AND plugin_version = ?
             AND status = 'in_progress'
             AND cleanup_unverified = 0
             AND owner_nonce = ?`,
        )
        .run(now, lock.pluginVersion, lock.ownerNonce) as { changes: number };
      store.secureFiles();
      return fenced.changes === 1;
    } finally {
      store.close();
    }
  } catch {
    return false;
  }
}

export function markAndroidRunnerRebuildCleanupUnverified(
  lock: AndroidRunnerRebuildLock,
  now = Date.now(),
  databasePath = ANDROID_REBUILD_LOCK_DATABASE,
): boolean {
  return finishAndroidRunnerRebuildLock(lock, 'failed', true, now, databasePath);
}

interface AndroidRunnerRebuildDependencies {
  acquire?: (pluginVersion: string) => AndroidRunnerRebuildClaim;
  heartbeat?: (lock: AndroidRunnerRebuildLock) => boolean;
  complete?: (lock: AndroidRunnerRebuildLock) => boolean;
  beginCleanup?: (lock: AndroidRunnerRebuildLock) => boolean;
  release?: (lock: AndroidRunnerRebuildLock) => boolean;
  markCleanupUnverified?: (lock: AndroidRunnerRebuildLock) => boolean;
  heartbeatIntervalMs?: number;
  completionRetryIntervalMs?: number;
  completionAttempts?: number;
  cleanupTimeoutMs?: number;
}

function androidRebuildRefusal(
  error: AndroidAuthorityStaleError | AndroidCommandsStaleError,
  detail: string,
): AndroidAuthorityStaleError | AndroidCommandsStaleError {
  return error instanceof AndroidAuthorityStaleError
    ? new AndroidAuthorityStaleError(error.deviceId, detail)
    : new AndroidCommandsStaleError(error.missing, error.bundleId, error.deviceId, detail);
}

export async function runBoundedAndroidRunnerRebuild<T>(
  error: AndroidAuthorityStaleError | AndroidCommandsStaleError,
  rebuild: (signal: AbortSignal) => Promise<T>,
  cleanup: (signal: AbortSignal) => Promise<void>,
  dependencies: AndroidRunnerRebuildDependencies = {},
): Promise<T> {
  throwIfCancelled();
  const pluginVersion = getPluginVersion() ?? 'unknown';
  const acquire = dependencies.acquire ?? acquireAndroidRunnerRebuildLock;
  const claim = acquire(pluginVersion);
  if (claim.status !== 'acquired') {
    throw androidRebuildRefusal(
      error,
      claim.status === 'exhausted'
        ? `runner artifact was already rebuilt once for plugin v${pluginVersion}`
        : 'another session is rebuilding the shared runner artifact',
    );
  }
  const { lock } = claim;
  const heartbeat = dependencies.heartbeat ?? heartbeatAndroidRunnerRebuildLock;
  const complete = dependencies.complete ?? completeAndroidRunnerRebuildLock;
  const beginCleanup = dependencies.beginCleanup ?? beginAndroidRunnerRebuildCleanup;
  const release = dependencies.release ?? releaseAndroidRunnerRebuildLock;
  const markCleanupUnverified =
    dependencies.markCleanupUnverified ?? markAndroidRunnerRebuildCleanupUnverified;
  const controller = new AbortController();
  let cleanupController: AbortController | undefined;
  let leaseAuthorityLost = false;
  const authorityLost = () => {
    if (leaseAuthorityLost) return;
    leaseAuthorityLost = true;
    const refusal = androidRebuildRefusal(error, 'runner artifact rebuild authority was lost');
    if (!controller.signal.aborted) controller.abort(refusal);
    if (cleanupController && !cleanupController.signal.aborted) cleanupController.abort(refusal);
  };
  const refreshAuthority = () => {
    try {
      if (heartbeat(lock)) return true;
    } catch {}
    authorityLost();
    return false;
  };
  const heartbeatTimer = setInterval(() => {
    try {
      if (!heartbeat(lock)) authorityLost();
    } catch {
      authorityLost();
    }
  }, dependencies.heartbeatIntervalMs ?? ANDROID_REBUILD_HEARTBEAT_MS);
  const transitionAttempts = Math.max(
    1,
    dependencies.completionAttempts ?? ANDROID_REBUILD_COMPLETION_ATTEMPTS,
  );
  const persistTransition = async (transition: (lock: AndroidRunnerRebuildLock) => boolean) => {
    for (let attempt = 0; attempt < transitionAttempts; attempt += 1) {
      if (leaseAuthorityLost) return false;
      try {
        if (transition(lock)) return true;
      } catch {}
      if (!refreshAuthority()) return false;
      if (attempt + 1 < transitionAttempts) {
        await new Promise<void>((resolve) => {
          setTimeout(
            resolve,
            dependencies.completionRetryIntervalMs ?? ANDROID_REBUILD_COMPLETION_RETRY_MS,
          );
        });
      }
    }
    return false;
  };
  try {
    const result = await rebuild(controller.signal);
    throwIfCancelled(controller.signal);
    for (let attempt = 0; attempt < transitionAttempts; attempt += 1) {
      throwIfCancelled(controller.signal);
      try {
        if (complete(lock)) {
          throwIfCancelled(controller.signal);
          clearInterval(heartbeatTimer);
          return result;
        }
      } catch {
        throwIfCancelled(controller.signal);
      }
      if (attempt + 1 < transitionAttempts) {
        await sleep(
          dependencies.completionRetryIntervalMs ?? ANDROID_REBUILD_COMPLETION_RETRY_MS,
          controller.signal,
        );
      }
    }
    if (!controller.signal.aborted) {
      controller.abort(
        androidRebuildRefusal(error, 'runner artifact rebuild completion was not durable'),
      );
    }
    throwIfCancelled(controller.signal);
    throw androidRebuildRefusal(error, 'runner artifact rebuild completion was not durable');
  } catch (cause) {
    if (leaseAuthorityLost) {
      clearInterval(heartbeatTimer);
      throw controller.signal.reason;
    }
    if (!(await persistTransition(beginCleanup))) {
      clearInterval(heartbeatTimer);
      throw leaseAuthorityLost
        ? controller.signal.reason
        : androidRebuildRefusal(error, 'runner artifact cleanup fence was not durable');
    }
    cleanupController = new AbortController();
    const cleanupTimer = setTimeout(
      () =>
        cleanupController?.abort(
          androidRebuildRefusal(error, 'runner artifact cleanup exceeded its time limit'),
        ),
      dependencies.cleanupTimeoutMs ?? ANDROID_REBUILD_CLEANUP_TIMEOUT_MS,
    );
    let cleanupVerified = false;
    try {
      await withCancellation(undefined, () => cleanup(cleanupController!.signal));
      cleanupController.signal.throwIfAborted();
      cleanupVerified = true;
    } catch {}
    clearTimeout(cleanupTimer);
    cleanupController = undefined;
    const terminalPersisted = await persistTransition(
      cleanupVerified ? release : markCleanupUnverified,
    );
    clearInterval(heartbeatTimer);
    if (!terminalPersisted) {
      throw leaseAuthorityLost
        ? controller.signal.reason
        : androidRebuildRefusal(error, 'runner artifact failure state was not durable');
    }
    if (!cleanupVerified) {
      throw androidRebuildRefusal(error, 'runner artifact cleanup could not be verified');
    }
    throw controller.signal.aborted ? controller.signal.reason : cause;
  }
}

export function androidRetryCleanupContext(
  state: { deviceId?: string } | null,
  error: AndroidAuthorityStaleError | AndroidCommandsStaleError,
): { deviceId?: string } | null {
  return state ?? (error.deviceId ? { deviceId: error.deviceId } : null);
}

// GH #418: deleting the APKs invalidates Gradle's outputs. Provisioning refreshes
// these same files before installed-byte selection, so the retry cannot choose
// the invalidated build.
const RUNNER_APK_PATHS = [APK_APP, APK_TEST] as const;

export function androidRunnerApksExist(): boolean {
  return RUNNER_APK_PATHS.every((p) => existsSync(p));
}

export function _androidRunnerApkPathsForTest(): readonly string[] {
  return RUNNER_APK_PATHS;
}

export async function invalidateAndroidRunnerApks(
  rm: (path: string) => void = (p) => rmSync(p, { force: true }),
  signal?: AbortSignal,
): Promise<void> {
  preparedRunnerBuild = undefined;
  await withAndroidRunnerApkLock(
    ANDROID_APK_LOCK,
    async () => {
      for (const apk of RUNNER_APK_PATHS) {
        throwIfCancelled(signal);
        try {
          rm(apk);
        } catch {
          /* best-effort; the install action check re-reads existsSync */
        }
      }
    },
    { signal },
  );
}

export interface StartAndroidRunnerOpts {
  /** GH #418: open-path only — permits APK invalidation + Gradle rebuild. */
  allowArtifactRebuild?: boolean;
  /** Internal: set by the rebuild retry so the install action can't 'reuse'. */
  _forceReinstall?: boolean;
  _rebuildSignal?: AbortSignal;
}

// GH #418: retry-once wrapper for the fresh-open case — the attempt spawns the
// stale installed APK, the post-install verify throws the typed error, and (at
// open only) we invalidate the APKs so the retry Gradle-rebuilds from source.
export async function startAndroidRunner(
  deviceId?: string,
  bundleId?: string,
  devicePort = DEFAULT_PORT,
  opts: StartAndroidRunnerOpts = {},
): Promise<AndroidRunnerState> {
  try {
    return await startAndroidRunnerAttempt(deviceId, bundleId, devicePort, opts);
  } catch (err) {
    throwIfCancelled(opts._rebuildSignal);
    if (isAbort(err)) throw err;
    if (opts.allowArtifactRebuild && err instanceof AndroidAuthorityStaleError) {
      const state = await runBoundedAndroidRunnerRebuild(
        err,
        async (signal) => {
          await reapMismatchedAndroidRunner(
            androidRetryCleanupContext(runnerState, err),
            undefined,
            undefined,
            signal,
          );
          signal.throwIfAborted();
          await invalidateAndroidRunnerApks(undefined, signal);
          return startAndroidRunnerAttempt(deviceId, bundleId, devicePort, {
            _forceReinstall: true,
            _rebuildSignal: signal,
          });
        },
        async (signal) => {
          await reapMismatchedAndroidRunner(
            androidRetryCleanupContext(runnerState, err),
            undefined,
            undefined,
            signal,
          );
        },
      );
      throwIfCancelled();
      pendingUpgradeNote = 'runner artifact rebuilt (authority identity mismatch)';
      return state;
    }
    if (opts.allowArtifactRebuild && err instanceof AndroidCommandsStaleError) {
      // Killing the local adb child does NOT free the device-side
      // UiAutomation slot (#237) — reap through the slot-release path so the
      // rebuilt instrumentation can bind.
      const state = await runBoundedAndroidRunnerRebuild(
        err,
        async (signal) => {
          await reapMismatchedAndroidRunner(
            androidRetryCleanupContext(runnerState, err),
            undefined,
            undefined,
            signal,
          );
          signal.throwIfAborted();
          await invalidateAndroidRunnerApks(undefined, signal);
          return startAndroidRunnerAttempt(deviceId, bundleId, devicePort, {
            _forceReinstall: true,
            _rebuildSignal: signal,
          });
        },
        async (signal) => {
          await reapMismatchedAndroidRunner(
            androidRetryCleanupContext(runnerState, err),
            undefined,
            undefined,
            signal,
          );
        },
      );
      throwIfCancelled();
      pendingUpgradeNote = `runner artifact rebuilt (missing commands: ${err.missing.join(', ') || 'unknown'})`;
      return state;
    }
    throw err;
  }
}

async function startAndroidRunnerAttempt(
  deviceId?: string,
  bundleId?: string,
  devicePort = DEFAULT_PORT,
  opts: StartAndroidRunnerOpts = {},
): Promise<AndroidRunnerState> {
  throwIfCancelled(opts._rebuildSignal);
  const serial =
    deviceId ??
    (testAuthorityState ? runnerState?.deviceId : undefined) ??
    (await resolveAndroidSerial());
  if (!serial) {
    throw new Error(
      'DEVICE_AUTHORITY_MISMATCH: Android native runner requires an exact claimed device',
    );
  }
  const authority = androidRunnerAuthority(serial, bundleId ?? '');
  adoptPersistedAndroidState(serial);
  let forceReinstall = opts._forceReinstall === true;
  if (shouldReapAndroidRunnerBeforeStart(runnerState, serial, isAndroidRunnerAvailable())) {
    await reapMismatchedAndroidRunner(runnerState);
    forceReinstall = true;
  }
  if (isAndroidRunnerAvailable() && shouldReuseAndroidRunner(runnerState, serial)) {
    const reusableState = runnerState!;
    const info = await probeAndroidRunnerHealthInfo(runnerState!.hostPort);
    if (info.reachable && info.ok) {
      if (
        !androidHealthMatchesAuthority(info, {
          instanceId: runnerState!.instanceId,
          sessionId: runnerState!.sessionId,
          claimEpoch: runnerState!.claimEpoch,
          deviceId: runnerState!.deviceId,
          appId: runnerState!.bundleId,
        })
      ) {
        await reapMismatchedAndroidRunner(reusableState);
        forceReinstall = true;
      } else {
        const compat = classifyAndroidHealth(info);
        if (compat.compatible) return runnerState!;
        if (compat.reason === 'missing-commands' || compat.reason === 'missing-features') {
          throw new AndroidCommandsStaleError(
            compat.missing ?? [],
            bundleId,
            reusableState.deviceId,
          );
        }
        // GH #383: a reachable-but-incompatible runner is reaped (force-stop +
        // state clear) and force-reinstalled so the fresh APK supersedes it.
        throwIfCancelled();
        pendingUpgradeNote = 'runner upgraded (protocol/version mismatch)';
        forceReinstall = true;
        await reapMismatchedAndroidRunner(reusableState);
      }
    } else {
      await reapMismatchedAndroidRunner(reusableState);
      forceReinstall = true;
    }
  }

  throwIfCancelled(opts._rebuildSignal);
  // Refresh the shipped-source build and select the installed pair by its bytes.
  // The resolved serial, so a runner-app replacement never targets an unnamed device.
  const provenance = await ensureAndroidRunnerInstalled(serial, {
    forceReinstall,
    signal: opts._rebuildSignal,
  });

  let hostPort = await withCancellation(cancellationSignal(opts._rebuildSignal), () =>
    findFreePort(devicePort),
  );
  throwIfCancelled(opts._rebuildSignal);
  try {
    await execFileAsync('adb', buildAdbForwardArgs(deviceId, hostPort, devicePort), {
      signal: opts._rebuildSignal,
    });
  } catch (error) {
    throwIfCancelled(opts._rebuildSignal);
    if (isAbort(error)) throw error;
    // host port raced between probe and forward → re-probe once with any free port
    hostPort = await withCancellation(cancellationSignal(opts._rebuildSignal), () =>
      findFreePort(0),
    );
    await execFileAsync('adb', buildAdbForwardArgs(deviceId, hostPort, devicePort), {
      signal: opts._rebuildSignal,
    });
  }

  const signal = cancellationSignal(opts._rebuildSignal);
  const preparation = prepareReader(authority.appId);
  const fixture = preparation ? await preparation : undefined;
  const takeStart = await prepareRunnerStart('qaren-android-runner');
  return new Promise((resolve, reject) => {
    let resolved = false;
    let forwardRemoved = false;
    const removeForward = () => {
      if (forwardRemoved) return;
      forwardRemoved = true;
      void withCancellation(undefined, () =>
        execFileAsync('adb', buildAdbForwardRemoveArgs(serial, hostPort)),
      ).catch(() => {});
    };

    if (preparation && signal?.aborted) {
      removeForward();
      return reject(signal.reason);
    }
    try {
      takeStart();
    } catch (error) {
      removeForward();
      return reject(error);
    }
    const spawnedAt = Date.now();
    const child = spawn(
      'adb',
      [
        ...adbSerialArgs(deviceId),
        'shell',
        'am',
        'instrument',
        '-w',
        '-r',
        ...buildInstrumentPortArgs(devicePort),
        ...buildInstrumentVersionArgs(getPluginVersion()),
        ...buildInstrumentAuthorityArgs(authority),
        ...(fixture?.android ?? []),
        '-e',
        'class',
        MAIN_LOOP_CLASS,
        INSTRUMENTATION,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: opts._rebuildSignal,
      },
    );

    runnerProcess = child;

    // GH#243: drain + tail the instrument's own output so a cold-start failure stays
    // debuggable now that logcat is gone, and so an unconsumed stdio:'pipe' can't fill
    // its ~64KB buffer and wedge the child.
    let diag = '';
    const capture = (chunk: Buffer) => {
      diag = runnerStartOutput(diag, chunk.toString('utf-8'));
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);

    const finishReady = () => {
      if (resolved) return;
      if (signal?.aborted) {
        resolved = true;
        reject(signal.reason);
        return;
      }
      resolved = true;
      const state: AndroidRunnerState = {
        schemaVersion: 1,
        hostPort,
        devicePort,
        pid: child.pid!,
        ...(serial ? { deviceId: serial } : {}),
        ...(bundleId ? { bundleId } : {}),
        startedAt: new Date().toISOString(),
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        ...(getPluginVersion() !== null ? { runnerVersion: getPluginVersion()! } : {}),
        provenance,
        ...authority,
      };
      const processBirth = readProcessBirth(child.pid!);
      if (!processBirth) {
        child.kill('SIGTERM');
        reject(
          new Error(
            'PROCESS_BIRTH_UNAVAILABLE: native runner process identity could not be proven',
          ),
        );
        return;
      }
      state.processBirth = processBirth.token;
      runnerState = state;
      if (serial) {
        try {
          writeJsonStateFileAtomic(androidStatePath(serial), state);
        } catch {
          /* non-fatal */
        }
      }
      cleanupLegacyTmpState();
      resolve(state);
    };

    child.on('error', (err) => {
      removeForward();
      if (resolved) return;
      resolved = true;
      reject(
        isAbort(err)
          ? err
          : new Error(`Failed to spawn Android runner instrumentation: ${err.message}`),
      );
    });

    child.on('exit', (code) => {
      if (runnerProcess === child) {
        clearAndroidStateFile();
      }
      removeForward();
      if (resolved) return;
      resolved = true;
      const exited = new Error(
        `Android runner instrumentation exited before readiness (code ${code})${diag ? `\n${diag.trim()}` : ''}`,
      );
      // `am instrument` exits 0 even when the device killed the runner, so only Android's own exit
      // record can tell a low-memory kill from any other early exit.
      readAndroidRunnerExitCause(serial, spawnedAt, signal).then(
        (cause) =>
          reject(
            cause.kind === 'low-memory'
              ? new Error(androidDeviceLowMemoryMessage(cause.memory))
              : exited,
          ),
        (error: unknown) => reject(isAbort(error) ? error : exited),
      );
    });

    // GH#243: readiness is the runner's own /health, not the (stale-prone) logcat
    // ring buffer. /health is true only once the ServerSocket is actually accepting.
    void withCancellation(signal, async () => {
      const healthy = await waitForAndroidRunnerHealth(hostPort, {
        capability: authority.capability,
      });
      if (resolved) return;
      throwIfCancelled(signal);
      if (healthy) {
        const info = await probeAndroidRunnerHealthInfo(hostPort, authority.capability);
        if (resolved) return;
        throwIfCancelled(signal);
        if (
          !androidHealthMatchesAuthority(info, {
            instanceId: authority.instanceId,
            sessionId: authority.sessionId,
            claimEpoch: authority.claimEpoch,
            deviceId: authority.deviceId,
            appId: authority.appId,
          })
        ) {
          resolved = true;
          child.kill('SIGTERM');
          reject(new AndroidAuthorityStaleError(serial));
          return;
        }
        const compat = classifyAndroidHealth(info);
        if (!compat.compatible) {
          resolved = true;
          pendingUpgradeNote = undefined; // review amendment: never report an upgrade that failed
          child.kill('SIGTERM');
          if (compat.reason === 'missing-commands' || compat.reason === 'missing-features') {
            reject(new AndroidCommandsStaleError(compat.missing ?? [], bundleId, serial));
            return;
          }
          reject(
            new Error(
              `RUNNER_PROTOCOL_MISMATCH: installed qaren-android-runner speaks protocol ` +
                `${info.protocolVersion ?? 'none'} (bridge expects ${RUNNER_PROTOCOL_VERSION}). ` +
                `Rebuild + reinstall the runner APKs: cd ${RN_ANDROID_RUNNER_DIR} && ` +
                `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest, then adb install -r both APKs.`,
            ),
          );
          return;
        }
        finishReady();
        return;
      }
      resolved = true;
      child.kill('SIGTERM');
      reject(
        new Error(
          `Android runner did not become ready within ${READY_TIMEOUT_MS / 1000}s (no /health on port ${hostPort})${diag ? `\n${diag.trim()}` : ''}`,
        ),
      );
    }).catch((error: unknown) => {
      removeForward();
      if (resolved) return;
      resolved = true;
      if (!signal?.aborted && !isAbort(error)) child.kill('SIGTERM');
      reject(error);
    });
  });
}

async function readAndroidRunnerExitCause(
  serial: string,
  spawnedAt: number,
  signal?: AbortSignal,
): Promise<AndroidRunnerExitCause> {
  const command = androidRunnerExitProbeCommand(ANDROID_RUNNER_APP);
  for (let read = 1; ; read++) {
    const { stdout } = await execFileAsync('adb', [...adbSerialArgs(serial), 'shell', command], {
      timeout: EXIT_PROBE_TIMEOUT_MS,
      signal,
    });
    const cause = classifyAndroidRunnerExit(
      parseAndroidRunnerExitProbe(String(stdout)),
      ANDROID_RUNNER_APP,
      Date.now() - spawnedAt,
    );
    if (cause.kind !== 'unrecorded' || read === EXIT_RECORD_READS) return cause;
    await sleep(EXIT_RECORD_GAP_MS, signal);
  }
}

// A QA step that sent nothing found the runner not answering. Probes it; with `relaunch`, the start
// path reaps what is left and starts it once. Mid-run it never rebuilds the runner's artifact.
export async function recoverDownAndroidRunner(
  serial: string,
  bundleId: string,
  relaunch: boolean,
  start: (serial: string, bundleId: string) => Promise<AndroidRunnerState> = startAndroidRunner,
  reap: (serial: string) => Promise<void> = reapActiveAndroidRunner,
): Promise<'alive' | 'relaunched' | 'down'> {
  const before = runnerState;
  const info = before ? await probeAndroidRunnerHealthInfo(before.hostPort) : null;
  if (before && runnerState === before && info?.reachable && info.ok) return 'alive';
  // Something answered and refused this run's credential: it is not QaReN's runner to restart.
  if (before && runnerState === before && (info?.status === 401 || info?.status === 403))
    return 'alive';
  if (!relaunch) return 'down';
  try {
    // The host's adb child can be gone while the device still holds the instrumentation and its one
    // UiAutomation slot; the start path reaps only a runner it still knows, so this one is reaped first.
    if (!runnerState)
      await reap(serial).catch((error: unknown) => {
        if (isAbort(error)) throw error;
      });
    const state = await start(serial, bundleId);
    return state === before ? 'alive' : 'relaunched';
  } catch (error) {
    if (isAbort(error)) throw error;
    return 'down';
  } finally {
    // No result of a QA walk carries the start's note; a stale one must not reach a later open.
    consumePendingAndroidUpgradeNote();
  }
}

export async function stopAndroidRunner(deviceId?: string, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  // GH #383 (review amendment): adopt first so a post-respawn stop finds the
  // persisted runner (empty in-memory state would otherwise leak the forward).
  adoptPersistedAndroidState(deviceId ?? undefined);
  const stoppedState = runnerState;
  runnerProcess?.kill('SIGTERM');
  clearAndroidStateFile();
  if (typeof stoppedState?.hostPort === 'number') {
    const resolvedDeviceId = deviceId ?? stoppedState.deviceId;
    try {
      await execFileAsync(
        'adb',
        buildAdbForwardRemoveArgs(resolvedDeviceId, stoppedState.hostPort),
        { timeout: ADB_CLEANUP_TIMEOUT_MS, signal },
      );
    } catch {
      /* non-fatal */
    }
  }
}

// type/snapshot/screenshot run long; everything else is fast. Hoisted out of the
// old inline postCommand so the recovery wrapper reuses the exact same budget for
// both the original send and the resend (mirrors the iOS commandTimeoutMs helper).
// A tap that may wait for its keyboard gets that wait on top, so the wait never reads as a timeout.
function commandTimeoutMs(body: { command?: unknown; keyboardWaitMs?: unknown }): number {
  const { command, keyboardWaitMs } = body;
  const base =
    command === 'type' || command === 'snapshot' || command === 'screenshot' ? 35_000 : 10_000;
  return command === 'tap' && typeof keyboardWaitMs === 'number' ? base + keyboardWaitMs : base;
}

// One /command round-trip with no recovery. Bounds the request so a wedged
// UIAutomator instrument can't hang the tool indefinitely. The AbortError→
// RUNNER_TIMEOUT map, the non-JSON-body error (AMBIGUOUS — a reply arrived but
// was garbled, so the command may have executed), and the /command v-stamp check
// all live here so postCommandWithRecovery's catch wraps them.
// Keyboard verbs keep their request deadline through the body and see the HTTP status; Hide marks
// its route at the invocation of the underlying POST fetcher, with nothing awaited in between.
interface KeyboardSend {
  beforeFetch?(): void;
  httpStatus?(ok: boolean): void;
}

async function sendCommandOnce(
  hostPort: number,
  body: { command?: unknown; commandId?: string; toastBeside?: unknown },
  timeoutMs: number,
  qaContext?: QaDispatchContext,
  keyboard?: KeyboardSend,
  resend = false,
): Promise<RunnerResponse> {
  const asked = body.toastBeside === true ? nextMoment() : undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp: Response;
  try {
    const capability = runnerState?.hostPort === hostPort ? runnerState.capability : undefined;
    if (!capability) {
      throw new Error('RUNNER_OWNERSHIP_MISMATCH: runner capability is unavailable');
    }
    const serialized = JSON.stringify(body);
    if (isMutatingCommand(body.command)) qaContext?.authorize();
    resp = await readerFetch(
      fetchImpl,
      `http://127.0.0.1:${hostPort}/command`,
      {
        method: 'POST',
        ...(body.command === 'playProtectDecline' ? { redirect: 'error' } : {}),
        headers: {
          'content-type': 'application/json; charset=UTF-8',
          authorization: `Bearer ${capability}`,
        },
        body: serialized,
        signal: controller.signal,
      },
      body,
      resend,
      keyboard?.beforeFetch,
    );
  } catch (err) {
    clearTimeout(timer);
    throwIfCancelled();
    if ((err as { name?: string } | undefined)?.name === 'AbortError') {
      throw new Error(
        `RUNNER_TIMEOUT: qaren-android-runner did not respond to "${String(body.command)}" within ${timeoutMs}ms`,
      );
    }
    throw err;
  } finally {
    if (!keyboard) clearTimeout(timer);
  }
  if (body.command === 'playProtectDecline' && resp.status === 401)
    throw new DeclineOwnershipError();
  let parsed: RunnerResponse;
  try {
    keyboard?.httpStatus?.(resp.ok);
    parsed = (
      body.command === 'playProtectDecline' ? await boundedRunnerJson(resp, 512) : await resp.json()
    ) as RunnerResponse;
  } catch {
    throwIfCancelled();
    if (keyboard && controller.signal.aborted)
      throw new Error(
        `RUNNER_TIMEOUT: qaren-android-runner did not finish "${String(body.command)}" within ${timeoutMs}ms`,
      );
    throw new Error('qaren-android-runner returned a non-JSON response body');
  } finally {
    clearTimeout(timer);
  }
  recordDecoded(body, parsed);
  noteSnapshotReply(parsed, asked, body.commandId);
  // GH #383: mirror the iOS /command v-stamp check — a runner hot-swapped to an
  // incompatible wire protocol mid-session is caught here (the reuse gate only
  // runs at start). runAndroid's catch maps this BEFORE isAndroidConnectionFailure.
  if (
    typeof parsed.v === 'number' &&
    (parsed.v < MIN_SUPPORTED_RUNNER_PROTOCOL || parsed.v > RUNNER_PROTOCOL_VERSION)
  ) {
    throw new Error(
      `RUNNER_PROTOCOL_MISMATCH: runner replied with wire protocol v${parsed.v}, bridge supports v${MIN_SUPPORTED_RUNNER_PROTOCOL}..${RUNNER_PROTOCOL_VERSION}`,
    );
  }
  return parsed;
}

export interface TransportRecovery {
  commandId: string;
  outcome: 'recovered' | 'recovered-error' | 'resent';
}

const STATUS_PROBE_TIMEOUT_MS = 2000;

async function probeCommandStatus(
  hostPort: number,
  commandId: string,
): Promise<ReturnType<typeof parseStatusProbeReply>> {
  try {
    const resp = await sendCommandOnce(
      hostPort,
      { command: 'status', commandId },
      STATUS_PROBE_TIMEOUT_MS,
    );
    return parseStatusProbeReply(resp, commandId);
  } catch {
    throwIfCancelled();
    return null;
  }
}

// Story 14 (#407): a response lost after send is ambiguous — "never executed"
// vs "executed, response lost". One short status probe against the runner's
// outcome journal resolves it; mutating verbs are NEVER resent, and an
// unresolvable probe falls through to the existing invalidation path (the error
// rethrows and runAndroid's catch maps it to RN_ANDROID_RUNNER_DOWN). Recovery
// info travels in the return value so callers that don't surface meta (the
// settle probes) discard it with the response.
const singleNativeRead = new AsyncLocalStorage<true>();

// A Hide read takes one native snapshot: a lost reply is never read again with a second snapshot.
export function withSingleNativeRead<T>(operation: () => Promise<T>): Promise<T> {
  return singleNativeRead.run(true, operation);
}

async function postCommandWithRecovery(
  requested: { command?: unknown; keyboardWaitMs?: unknown; labelProvenance?: unknown },
  qaContext?: QaDispatchContext,
  resend = false,
): Promise<{ resp: RunnerResponse; recovery?: TransportRecovery }> {
  const state = runnerState;
  if (!state) throw new Error('qaren-android-runner not started');
  // A run with a private list reads the toast with every snapshot, whoever takes it. Its caller gets a toast only when it
  // asked for one itself, and the snapshot waits for none that it did not ask for, so the list changes no check. Where a
  // caller asked, the reader reads no second one and only adds what it found late for older looks.
  const listed =
    requested.command === 'snapshot' && !requested.labelProvenance && snapshotsObserved();
  const body = listed ? { ...requested, toastBeside: true } : requested;
  const commandId = generateCommandId();
  const timeoutMs = commandTimeoutMs(body);
  try {
    return {
      resp: await sendCommandOnce(
        state.hostPort,
        { ...body, commandId },
        timeoutMs,
        qaContext,
        undefined,
        resend,
      ),
    };
  } catch (err) {
    throwIfCancelled();
    // The runner's journal keeps no snapshot, so the toast of a lost reply is gone.
    if (listed) noteSnapshotReply(undefined, nextMoment());
    if (err instanceof QaDispatchError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (!isAmbiguousTransportFailure(message)) throw err;
    const decision = decideRecovery(
      await probeCommandStatus(state.hostPort, commandId),
      body.command,
    );
    if (decision.action === 'return-recovered') {
      return {
        resp: noteSnapshotReply(decision.response as RunnerResponse),
        recovery: { commandId, outcome: decision.outcome },
      };
    }
    if (decision.action === 'resend-once' && singleNativeRead.getStore() !== true) {
      const resent = await sendCommandOnce(
        state.hostPort,
        { ...body, commandId: generateCommandId() },
        timeoutMs,
        qaContext,
        undefined,
        true,
      );
      return { resp: resent, recovery: { commandId, outcome: 'resent' } };
    }
    throw err;
  }
}

async function postCommand(body: { command?: unknown }): Promise<RunnerResponse> {
  return (await postCommandWithRecovery(body)).resp;
}

const PLAY_PROTECT_DECLINE_CAPABILITY = 'PLAY_PROTECT_DECLINE_V1';
const QA_BACK_GUARD_CAPABILITY = 'QA_BACK_GUARD_V1';
const BACK_GUARD_OWNERS = new Set(['app', 'foreign', 'unknown']);

// One line of fixed words and device-uptime numbers: never a package, window or screen text.
function logBackGuard(guard: unknown): void {
  const g = guard && typeof guard === 'object' ? (guard as Record<string, unknown>) : undefined;
  const ms = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) >= 0 ? String(value) : 'invalid';
  const owner = (value: unknown) =>
    typeof value === 'string' && BACK_GUARD_OWNERS.has(value) ? value : 'invalid';
  const line = !g
    ? 'guard=absent'
    : `scoped=${typeof g.scoped === 'boolean' ? g.scoped : 'invalid'} sampledAtMs=${ms(g.sampledAtMs)} accessibility=${owner(g.accessibility)} windowManager=${owner(g.windowManager)} key=${g.keyAtMs === undefined || g.keyAtMs === null ? 'none' : ms(g.keyAtMs)}`;
  process.stderr.write(`qaren-core: android-back-guard v=1 ${line}\n`);
}
const declineError = {
  RUNNER_OWNERSHIP_MISMATCH: 'authority-changed',
  PLAY_PROTECT_UNPROVEN: 'unproven',
  PLAY_PROTECT_MOVED: 'moved',
  PLAY_PROTECT_NOT_CLOSED: 'not-closed',
  PLAY_PROTECT_PRESS_REFUSED: 'press-refused',
  PLAY_PROTECT_REPEATED: 'repeated',
} as const;

async function boundedRunnerJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error('Invalid runner response');
  const reader = response.body.getReader();
  const buffer = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await interruptible(() => reader.read());
      if (done)
        return JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)),
        );
      if (length + value.byteLength > maxBytes) throw new Error('Runner response limit');
      buffer.set(value, length);
      length += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

class DeclineOwnershipError extends Error {}

async function probeDeclineHealth(
  port: number,
  capability: string,
): Promise<AndroidHealthInfo | undefined> {
  const response = await readerFetch(fetchImpl, `http://127.0.0.1:${port}/health`, {
    redirect: 'error',
    headers: { authorization: `Bearer ${capability}` },
  });
  if (response.status === 401) throw new DeclineOwnershipError();
  const body = await boundedRunnerJson(response, 8_192);
  if (!body || typeof body !== 'object') return;
  const {
    ok,
    v,
    protocolVersion,
    runnerVersion,
    capabilities,
    commands,
    instanceId,
    sessionId,
    claimEpoch,
    deviceId,
    appId,
  } = body as Record<string, unknown>;
  if (
    ok !== true ||
    v !== RUNNER_PROTOCOL_VERSION ||
    protocolVersion !== RUNNER_PROTOCOL_VERSION ||
    (runnerVersion !== undefined && typeof runnerVersion !== 'string') ||
    !stringList(capabilities) ||
    !stringList(commands)
  )
    return;
  // Do not fill missing identity from process state. The caller validates every field.
  return {
    reachable: true,
    ok,
    protocolVersion,
    runnerVersion,
    capabilities,
    commands,
    instanceId: typeof instanceId === 'string' ? instanceId : undefined,
    sessionId: typeof sessionId === 'string' ? sessionId : undefined,
    claimEpoch: typeof claimEpoch === 'number' ? claimEpoch : undefined,
    deviceId: typeof deviceId === 'string' ? deviceId : undefined,
    appId: typeof appId === 'string' ? appId : undefined,
  };
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((part) => typeof part === 'string');
}

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function decodePlayProtectDecline(value: unknown): PlayProtectDeclineReply {
  if (
    hasExactKeys(value, ['v', 'ok', 'data']) &&
    value.v === RUNNER_PROTOCOL_VERSION &&
    value.ok === true &&
    hasExactKeys(value.data, ['status']) &&
    value.data.status === 'closed'
  )
    return 'closed';

  if (
    hasExactKeys(value, ['v', 'ok', 'error']) &&
    value.v === RUNNER_PROTOCOL_VERSION &&
    value.ok === false &&
    hasExactKeys(value.error, ['code']) &&
    typeof value.error.code === 'string' &&
    Object.hasOwn(declineError, value.error.code)
  )
    return declineError[value.error.code as keyof typeof declineError];

  return 'press-refused';
}

type PlayProtectDeclineReply =
  | 'closed'
  | 'runner-stale'
  | (typeof declineError)[keyof typeof declineError];

/** Decline through the already-owned runner exactly once. No runner provisioning or retry. */
export async function sendActiveAndroidPlayProtectDecline(
  deviceId: string,
  appId: string,
  expected: AndroidRunnerState | null,
  token: string,
  timeoutMs: number,
): Promise<PlayProtectDeclineReply> {
  throwIfCancelled();
  const bearer = expected?.capability;
  const leaseMatches = () => {
    const lease = leaseFromEnvironment();
    return (
      testAuthorityState ||
      (lease?.sessionId === expected?.sessionId && lease?.claimEpoch === expected?.claimEpoch)
    );
  };
  if (
    !expected ||
    !bearer ||
    !expected.instanceId ||
    !expected.sessionId ||
    !Number.isSafeInteger(expected.claimEpoch) ||
    (expected.claimEpoch ?? 0) < 1 ||
    runnerState !== expected ||
    expected.deviceId !== deviceId ||
    expected.bundleId !== appId ||
    !leaseMatches()
  )
    return 'authority-changed';

  if (!/^[0-9a-f]{1,32}$/.test(token) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    return 'unproven';

  const deadline = performance.now() + Math.min(timeoutMs, 4_000);
  const timedOut = new Error('Decline deadline');
  try {
    return await withDeadline(deadline, timedOut, async () => {
      const info = await probeDeclineHealth(expected.hostPort, bearer);
      if (runnerState !== expected || !leaseMatches()) return 'authority-changed';
      if (!info) return 'press-refused';
      if (
        !androidHealthMatchesAuthority(info, {
          instanceId: expected.instanceId,
          sessionId: expected.sessionId,
          claimEpoch: expected.claimEpoch,
          deviceId,
          appId,
        })
      )
        return 'authority-changed';
      if (!classifyAndroidHealth(info).compatible) return 'press-refused';
      const capability = info.capabilities?.includes(PLAY_PROTECT_DECLINE_CAPABILITY);
      const command = info.commands?.includes('playProtectDecline');
      if (!capability && !command) return 'runner-stale';
      if (!capability || !command) return 'press-refused';
      throwIfCancelled();
      if (mockWorldLost()) throw new QaDispatchError('MOCK_SCENARIO_LOST');
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return 'press-refused';
      const request = {
        command: 'playProtectDecline',
        commandId: generateCommandId(),
        appBundleId: appId,
        token,
        budgetMs: remaining,
      };
      const response = await sendCommandOnce(expected.hostPort, request, remaining);
      if (runnerState !== expected || !leaseMatches()) return 'authority-changed';
      return performance.now() < deadline ? decodePlayProtectDecline(response) : 'press-refused';
    });
  } catch (error) {
    throwIfCancelled();
    if (isAbort(error)) throw error;
    if (error instanceof QaDispatchError && error.code === 'MOCK_SCENARIO_LOST') throw error;
    if (error instanceof DeclineOwnershipError || runnerState !== expected || !leaseMatches())
      return 'authority-changed';
    return 'press-refused';
  }
}

// --- Authored Hide the keyboard: feature admission, the two keyboard verbs and their strict replies.

export const QA_KEYBOARD_HIDE_CAPABILITY = 'QA_KEYBOARD_HIDE_V1';
const KEYBOARD_COMMANDS = ['qaKeyboardState', 'qaKeyboardHide'] as const;
const IME_STATES: readonly ImeState[] = ['absent', 'shown', 'unknown'];
// Server refusals the runner returns only before it acts; each states mutation none.
const HIDE_PRE_ACT_CODES = new Set([
  'RUNNER_OWNERSHIP_MISMATCH',
  'ACTION_CONTEXT_CHANGED',
  'KEYBOARD_HIDE_UNAVAILABLE',
  'INVALID_ARGUMENT',
]);
const CONTEXT_READ_CODES = new Set(['RUNNER_OWNERSHIP_MISMATCH', 'ACTION_CONTEXT_CHANGED']);
const KEYBOARD_COMMAND_TIMEOUT_MS = 10_000;

// The admitted runner claim itself: its identity is the authority a Hide line pins.
export type AndroidKeyboardAuthority = { readonly __androidKeyboardAuthority: unique symbol };

const asAuthority = (state: AndroidRunnerState): AndroidKeyboardAuthority =>
  state as unknown as AndroidKeyboardAuthority;
const stateOf = (authority: AndroidKeyboardAuthority): AndroidRunnerState =>
  authority as unknown as AndroidRunnerState;

class KeyboardDeadline extends Error {
  constructor() {
    super('the keyboard read deadline passed');
    this.name = 'KeyboardDeadline';
  }
}

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.getOwnPropertyDescriptor(record, key)?.value;
const keysWithin = (record: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(record).every((key) => allowed.includes(key));
const wireStampValid = (record: Record<string, unknown>): boolean => {
  if (!Object.hasOwn(record, 'v')) return true;
  const v = own(record, 'v');
  return (
    Number.isSafeInteger(v) &&
    (v as number) >= MIN_SUPPORTED_RUNNER_PROTOCOL &&
    (v as number) <= RUNNER_PROTOCOL_VERSION
  );
};

// One closed success: literal ok true, no error, and data with exactly one known imeState.
export function decodeKeyboardSuccess(body: unknown): ImeState | undefined {
  if (!plainRecord(body) || !keysWithin(body, ['ok', 'data', 'v']) || !wireStampValid(body))
    return undefined;
  if (own(body, 'ok') !== true || Object.hasOwn(body, 'error')) return undefined;
  const data = own(body, 'data');
  if (!plainRecord(data)) return undefined;
  const keys = Object.keys(data);
  if (keys.length !== 1 || keys[0] !== 'imeState') return undefined;
  const ime = own(data, 'imeState');
  return IME_STATES.find((state) => state === ime);
}

// One closed pre-act refusal: literal ok false, no data, and an error with a known code, a string
// message and mutation none. The message text is never read.
export function decodeKeyboardRefusal(body: unknown): string | undefined {
  if (!plainRecord(body) || !keysWithin(body, ['ok', 'error', 'v']) || !wireStampValid(body))
    return undefined;
  if (own(body, 'ok') !== false || Object.hasOwn(body, 'data')) return undefined;
  const error = own(body, 'error');
  if (!plainRecord(error) || !keysWithin(error, ['code', 'message', 'mutation'])) return undefined;
  const code = own(error, 'code');
  if (
    typeof code !== 'string' ||
    !HIDE_PRE_ACT_CODES.has(code) ||
    typeof own(error, 'message') !== 'string' ||
    own(error, 'mutation') !== 'none'
  )
    return undefined;
  return code;
}

// A read failure states mutation none; the code is read only to name ownership.
function readFailureOf(body: unknown): HideRead {
  const error = plainRecord(body) ? own(body, 'error') : undefined;
  const code = plainRecord(error) ? own(error, 'code') : undefined;
  return hideReadFailure(
    typeof code === 'string' && CONTEXT_READ_CODES.has(code)
      ? HIDE_CONTEXT_CHANGED
      : KEYBOARD_HIDE_UNAVAILABLE,
  );
}

function nativeRefusal(body: unknown): NativeOutcome {
  const read = readFailureOf(body);
  return { refusedBeforeAct: read.kind === 'failure' ? read.code : KEYBOARD_HIDE_UNAVAILABLE };
}

function decodeStateReply(body: unknown, httpOk: boolean): HideRead {
  const ime = httpOk ? decodeKeyboardSuccess(body) : undefined;
  if (ime) return { kind: 'state', ime };
  return readFailureOf(body);
}

interface KeyboardProbe {
  state: 'completed' | 'failed' | 'unknown';
  result: unknown;
}

// The one correlated status read of a keyboard command; the raw retained body is kept for the
// keyboard decoder, and nothing here ever schedules a resend.
async function probeKeyboardStatus(
  hostPort: number,
  commandId: string,
  timeoutMs: number,
): Promise<KeyboardProbe | undefined> {
  let httpOk = false;
  let reply: RunnerResponse;
  try {
    reply = await sendCommandOnce(
      hostPort,
      { command: 'status', commandId },
      timeoutMs,
      undefined,
      {
        httpStatus: (ok) => {
          httpOk = ok;
        },
      },
    );
  } catch {
    throwIfCancelled();
    return undefined;
  }
  if (
    !httpOk ||
    !plainRecord(reply) ||
    !keysWithin(reply, ['ok', 'data', 'v']) ||
    !wireStampValid(reply) ||
    own(reply, 'ok') !== true
  )
    return undefined;
  const data = own(reply, 'data');
  if (!plainRecord(data) || own(data, 'commandId') !== commandId) return undefined;
  const state = own(data, 'state');
  if (state !== 'completed' && state !== 'failed' && state !== 'unknown') return undefined;
  return { state, result: own(data, 'result') };
}

interface KeyboardHealthBody {
  ok?: unknown;
  protocolVersion?: unknown;
  runnerVersion?: unknown;
  capabilities?: unknown;
  commands?: unknown;
  instanceId?: unknown;
  sessionId?: unknown;
  claimEpoch?: unknown;
  deviceId?: unknown;
  appId?: unknown;
}

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? (value as string[])
    : undefined;

// Authenticated live health of the one admitted runner, read from the reply alone.
export async function admitAndroidKeyboard(
  appId: string,
  deviceId: string,
): Promise<HideAdmission<AndroidKeyboardAuthority>> {
  const refuse = (code: HideReadFailureCode): HideAdmission<AndroidKeyboardAuthority> => ({
    ok: false,
    code,
  });
  const before = runnerState;
  if (!before?.capability || before.deviceId !== deviceId || before.bundleId !== appId)
    return refuse(HIDE_CONTEXT_CHANGED);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
  let body: KeyboardHealthBody;
  try {
    const resp = await readerFetch(fetchImpl, `http://127.0.0.1:${before.hostPort}/health`, {
      signal: controller.signal,
      headers: { authorization: `Bearer ${before.capability}` },
    });
    if (resp.status === 401) return refuse(HIDE_CONTEXT_CHANGED);
    if (!resp.ok) return refuse(KEYBOARD_HIDE_UNAVAILABLE);
    body = (await resp.json()) as KeyboardHealthBody;
  } catch (error) {
    throwIfCancelled();
    if (isAbort(error) && !controller.signal.aborted) throw error;
    return refuse(KEYBOARD_HIDE_UNAVAILABLE);
  } finally {
    clearTimeout(timer);
  }
  if (runnerState !== before) return refuse(HIDE_CONTEXT_CHANGED);
  if (!plainRecord(body) || body.ok !== true) return refuse(KEYBOARD_HIDE_UNAVAILABLE);
  if (
    body.instanceId !== before.instanceId ||
    body.sessionId !== before.sessionId ||
    body.claimEpoch !== before.claimEpoch ||
    body.deviceId !== deviceId ||
    body.appId !== appId ||
    typeof body.instanceId !== 'string' ||
    typeof body.sessionId !== 'string' ||
    typeof body.claimEpoch !== 'number'
  )
    return refuse(HIDE_CONTEXT_CHANGED);
  const capabilities = strings(body.capabilities);
  const commands = strings(body.commands);
  const info: AndroidHealthInfo = {
    reachable: true,
    ok: true,
    ...(Number.isSafeInteger(body.protocolVersion)
      ? { protocolVersion: body.protocolVersion as number }
      : {}),
    ...(typeof body.runnerVersion === 'string' ? { runnerVersion: body.runnerVersion } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(commands ? { commands } : {}),
  };
  if (
    !classifyAndroidHealth(info).compatible ||
    !capabilities?.includes(QA_READ_ONLY_CAPABILITY) ||
    !capabilities.includes(QA_KEYBOARD_HIDE_CAPABILITY) ||
    !KEYBOARD_COMMANDS.every((command) => commands?.includes(command))
  )
    return refuse(KEYBOARD_RUNNER_PAIR_REQUIRED);
  return { ok: true, authority: asAuthority(before) };
}

export function androidKeyboardAuthorityCurrent(authority: AndroidKeyboardAuthority): boolean {
  return runnerState === stateOf(authority);
}

function keyboardBody(authority: AndroidKeyboardAuthority, command: string) {
  const state = stateOf(authority);
  return { command, appBundleId: state.bundleId, deviceId: state.deviceId };
}

function transportFailure(error: unknown): HideReadFailureCode {
  const message = errMessage(error);
  if (message.startsWith('RUNNER_PROTOCOL_MISMATCH')) return KEYBOARD_RUNNER_PAIR_REQUIRED;
  if (message.startsWith('RUNNER_OWNERSHIP_MISMATCH')) return HIDE_CONTEXT_CHANGED;
  return KEYBOARD_HIDE_UNAVAILABLE;
}

// The independent read-only focused keyboard state. Its own health, command, body, single status
// probe and decoding all run under one deadline; every failure is a typed read failure with mutation none.
export async function androidKeyboardState(
  authority: AndroidKeyboardAuthority,
  budgetMs: number,
  windowId: number,
): Promise<HideRead> {
  if (!(budgetMs > 0) || !Number.isSafeInteger(windowId))
    return hideReadFailure(KEYBOARD_HIDE_UNAVAILABLE);
  const deadline = performance.now() + budgetMs;
  const reason = new KeyboardDeadline();
  try {
    return await withDeadline(deadline, reason, async () => {
      const state = stateOf(authority);
      const admission = await admitAndroidKeyboard(state.bundleId ?? '', state.deviceId ?? '');
      if (!admission.ok) return hideReadFailure(admission.code);
      if (admission.authority !== authority || runnerState !== state)
        return hideReadFailure(HIDE_CONTEXT_CHANGED);
      const commandId = generateCommandId();
      const timeoutMs = () => Math.max(1, Math.floor(deadline - performance.now()));
      let httpOk = false;
      let reply: RunnerResponse;
      try {
        reply = await sendCommandOnce(
          state.hostPort,
          {
            ...keyboardBody(authority, 'qaKeyboardState'),
            qaReadOnly: true,
            windowId,
            commandId,
          } as {
            command: string;
            commandId: string;
          },
          Math.min(KEYBOARD_COMMAND_TIMEOUT_MS, timeoutMs()),
          undefined,
          {
            httpStatus: (ok) => {
              httpOk = ok;
            },
          },
        );
      } catch (error) {
        throwIfCancelled();
        if (runnerState !== state) return hideReadFailure(HIDE_CONTEXT_CHANGED);
        const code = transportFailure(error);
        if (code !== KEYBOARD_HIDE_UNAVAILABLE || !isAmbiguousTransportFailure(errMessage(error)))
          return hideReadFailure(code);
        const probe = await probeKeyboardStatus(
          state.hostPort,
          commandId,
          Math.min(STATUS_PROBE_TIMEOUT_MS, timeoutMs()),
        );
        if (runnerState !== state) return hideReadFailure(HIDE_CONTEXT_CHANGED);
        if (probe?.state === 'completed') {
          const ime = decodeKeyboardSuccess(probe.result);
          return ime ? { kind: 'state', ime } : hideReadFailure(KEYBOARD_HIDE_UNAVAILABLE);
        }
        return probe?.state === 'failed' && plainRecord(probe.result)
          ? readFailureOf(probe.result)
          : hideReadFailure(KEYBOARD_HIDE_UNAVAILABLE);
      }
      if (runnerState !== state) return hideReadFailure(HIDE_CONTEXT_CHANGED);
      return decodeStateReply(reply, httpOk);
    });
  } catch (error) {
    throwIfCancelled();
    return hideReadFailure(error === reason ? KEYBOARD_HIDE_UNAVAILABLE : transportFailure(error));
  }
}

export interface AndroidKeyboardHideRequest {
  authority: AndroidKeyboardAuthority;
  context: QaDispatchContext;
  evidence: HideEvidence;
  budgetMs: number;
  preSend(): Promise<void>;
}

// The one native Hide POST. Health, capability and the request are prepared first; then the line's
// final pair; then only synchronous checks before the fetch, which alone opens the route.
export async function androidKeyboardHide(
  request: AndroidKeyboardHideRequest,
): Promise<NativeOutcome> {
  const { authority, context, evidence } = request;
  const state = stateOf(authority);
  const deadline = performance.now() + request.budgetMs;
  const admission = await admitAndroidKeyboard(state.bundleId ?? '', state.deviceId ?? '');
  throwIfCancelled();
  if (!admission.ok) throw new HideStop(admission.code, 'admission');
  if (admission.authority !== authority || runnerState !== state)
    throw new HideStop(HIDE_CONTEXT_CHANGED, 'admission');
  const body = keyboardBody(authority, 'qaKeyboardHide');
  await request.preSend();
  if (runnerState !== state) throw new HideStop(HIDE_CONTEXT_CHANGED, 'admission');
  const remaining = Math.min(KEYBOARD_COMMAND_TIMEOUT_MS, Math.floor(deadline - performance.now()));
  if (!(remaining > 0)) throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'deadline');
  const commandId = generateCommandId();
  let posted = false;
  let httpOk = false;
  let reply: RunnerResponse;
  try {
    reply = await sendCommandOnce(
      state.hostPort,
      { ...body, budgetMs: remaining, commandId } as { command: string; commandId: string },
      remaining,
      context,
      {
        beforeFetch: () => {
          if (runnerState !== state) throw new HideStop(HIDE_CONTEXT_CHANGED, 'admission');
          if (performance.now() >= deadline)
            throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'deadline');
          context.check();
          evidence.nativeDispatched();
          posted = true;
        },
        httpStatus: (ok) => {
          httpOk = ok;
        },
      },
    );
  } catch (error) {
    throwIfCancelled();
    if (!posted) throw error;
    if (!isAmbiguousTransportFailure(errMessage(error)) || runnerState !== state)
      return 'unresolved';
    const probe = await probeKeyboardStatus(
      state.hostPort,
      commandId,
      Math.max(1, Math.min(STATUS_PROBE_TIMEOUT_MS, Math.floor(deadline - performance.now()))),
    );
    if (runnerState !== state || !probe) return 'unresolved';
    if (probe.state === 'completed' && decodeKeyboardSuccess(probe.result) === 'absent')
      return 'acknowledged';
    if (probe.state === 'failed' && decodeKeyboardRefusal(probe.result)) {
      evidence.nativeRetired();
      return nativeRefusal(probe.result);
    }
    return 'unresolved';
  }
  if (runnerState !== state) return 'unresolved';
  if (httpOk && decodeKeyboardSuccess(reply) === 'absent') return 'acknowledged';
  if (httpOk && decodeKeyboardRefusal(reply)) {
    evidence.nativeRetired();
    return nativeRefusal(reply);
  }
  return 'unresolved';
}

export function getAndroidRunnerHostPort(): number | null {
  return runnerState?.hostPort ?? null;
}

// Story 04 (#385): thin settle probes. They deliberately skip startAndroidRunner's
// ensure path (runAndroid runs it on EVERY dispatch — a 10-poll snapshot-eq tier
// must not pay 10 ensure round-trips) and pin the forwarded host port captured
// right after the mutating dispatch. If the live runner state has since changed
// (device switch, restart), the probe degrades to null instead of posting to the
// wrong port — the endpoint assumption is CHECKED, not hidden.
export async function androidIsWindowUpdatingProbe(
  timeoutMs: number,
  bundleId: string | undefined,
  pinnedHostPort: number | undefined,
): Promise<boolean | null> {
  if (pinnedHostPort !== undefined && runnerState?.hostPort !== pinnedHostPort) return null;
  try {
    const body: Record<string, unknown> = { command: 'isWindowUpdating', timeoutMs };
    if (bundleId) body.appBundleId = bundleId;
    const resp = await postCommand(body);
    const updating = (resp.data as { updating?: unknown } | undefined)?.updating;
    return resp.ok && typeof updating === 'boolean' ? updating : null;
  } catch {
    throwIfCancelled();
    return null;
  }
}

export async function androidSnapshotNodesViaProbe(
  bundleId: string | undefined,
  pinnedHostPort: number | undefined,
): Promise<FlatNode[] | null> {
  if (pinnedHostPort !== undefined && runnerState?.hostPort !== pinnedHostPort) return null;
  try {
    const body: Record<string, unknown> = { command: 'snapshot', interactiveOnly: true };
    if (bundleId) body.appBundleId = bundleId;
    const resp = await postCommand(body);
    if (!resp.ok || !resp.data || typeof resp.data !== 'object') return null;
    const data = resp.data as { nodes?: RunnerSnapshotNode[] };
    if (!Array.isArray(data.nodes)) return null;
    const flat = mapRunnerNodesToFlat(data.nodes);
    updateRefMapFromFlat(flat);
    return flat;
  } catch {
    throwIfCancelled();
    return null;
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// QA reads carry the live-traversal hierarchy. A node whose index, depth or parent
// cannot be trusted is dropped (and so counted) rather than stripped of ancestry.
function qaHierarchy(
  n: RunnerSnapshotNode,
  depths: Map<number, number>,
): Pick<FlatNode, 'index' | 'depth' | 'parentIndex'> | undefined {
  if (
    !isNonNegativeSafeInteger(n.index) ||
    depths.has(n.index) ||
    !isNonNegativeSafeInteger(n.depth)
  )
    return undefined;
  if (n.parentIndex === undefined)
    return n.depth === 0 ? { index: n.index, depth: n.depth } : undefined;
  if (
    !isNonNegativeSafeInteger(n.parentIndex) ||
    n.parentIndex >= n.index ||
    depths.get(n.parentIndex) !== n.depth - 1
  )
    return undefined;
  return { index: n.index, depth: n.depth, parentIndex: n.parentIndex };
}

function mapRunnerNodesToFlat(nodes: RunnerSnapshotNode[], qa = false): FlatNode[] {
  const out: FlatNode[] = [];
  const depths = new Map<number, number>();
  let synthCounter = 0;
  for (const n of nodes) {
    if (
      !n ||
      !n.rect ||
      ![n.rect.x, n.rect.y, n.rect.width, n.rect.height].every(Number.isFinite) ||
      n.rect.width < 0 ||
      n.rect.height < 0
    )
      continue;
    const hierarchy = qa ? qaHierarchy(n, depths) : undefined;
    if (qa && !hierarchy) continue;
    const ref = `@e${n.index ?? synthCounter++}`;
    const flat: FlatNode = { ref, type: n.type ?? '', rect: n.rect, ...hierarchy };
    if (hierarchy) depths.set(hierarchy.index!, hierarchy.depth!);
    if (qa && Object.hasOwn(n, 'presence')) flat.presence = n.presence;
    if (qa && n.selected === true) flat.selected = true;
    if (qa && typeof n.visibleToUser === 'boolean') flat.visibleToUser = n.visibleToUser;
    if (qa && typeof n.clickable === 'boolean') flat.clickable = n.clickable;
    if (qa && n.heading === true) flat.heading = true;
    if (qa && n.focused === true) flat.focused = true;
    if (qa && typeof n.scrollable === 'boolean') flat.scrollable = n.scrollable;
    if (qa && n.textHandle === true) flat.textHandle = true;
    if (qa && n.identifierIsLabel === true) flat.identifierIsLabel = true;
    if (qa && isNonNegativeSafeInteger(n.drawingOrder)) flat.drawingOrder = n.drawingOrder;
    if (qa && n.ownText === true) flat.ownText = true;
    if (qa && n.frameOnlyText === true) flat.frameOnlyText = true;
    if (qa && typeof n.textPainted === 'boolean') flat.textPainted = n.textPainted;
    if (n.label !== undefined) flat.label = n.label;
    if (n.identifier !== undefined) flat.identifier = n.identifier;
    if (n.packageName !== undefined) flat.packageName = n.packageName;
    if (n.checked !== undefined) flat.checked = n.checked;
    if (n.enabled !== undefined) flat.enabled = n.enabled;
    if (n.hittable !== undefined) flat.hittable = n.hittable;
    if (n.secure !== undefined) flat.secure = n.secure;
    out.push(flat);
  }
  return out;
}

const ANDROID_PRESENCE_CAPABILITY = 'A11Y_PRESENCE_V2';

function presenceCaptureUnavailable(reason: string, code: ToolErrorCode): ToolResult {
  return failResult(
    `Platform presence capture unavailable: ${reason}; no recovery attempted.`,
    code,
    { capture: 'unknown', mutation: 'none', dispatched: false },
  );
}

// The greatest QA snapshot generation received from each admitted runner, complete or not.
const qaGenerationHighWater = new WeakMap<AndroidRunnerState, number>();

// A reply that arrives after its runner was replaced, or after a newer generation, must not rebind refs.
function admitQaSnapshotReply(
  admitted: AndroidRunnerState | null,
  generation: unknown,
  qaContext: QaDispatchContext | undefined,
): void {
  const highWater = admitted ? qaGenerationHighWater.get(admitted) : undefined;
  if (
    !admitted ||
    runnerState !== admitted ||
    (isNonNegativeSafeInteger(generation) && highWater !== undefined && generation < highWater)
  ) {
    qaContext?.invalidate();
    throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
  }
  if (isNonNegativeSafeInteger(generation) && (highWater === undefined || generation > highWater))
    qaGenerationHighWater.set(admitted, generation);
}

export function shouldRecoverAndroidAccessibility(
  command: string,
  response: Pick<RunnerResponse, 'ok' | 'error'>,
): boolean {
  return (
    command === 'snapshot' && !response.ok && response.error?.code === 'ACCESSIBILITY_UNAVAILABLE'
  );
}

export async function runAndroid(args: RunAndroidArgs): Promise<ToolResult> {
  if (KEYBOARD_COMMANDS.some((command) => command === (args.command as string))) {
    args.qaContext?.invalidate();
    return failResult(
      'INVALID_ARGUMENT: the keyboard verbs run only through their scoped Hide adapters.',
      'INVALID_ARGUMENT',
      { dispatched: false, mutation: 'none' },
    );
  }
  const qaReadOnly =
    (args.qaContext !== undefined || args.qaReadOnly === true) && !isMutatingCommand(args.command);
  if (args.qaReadOnly && isMutatingCommand(args.command)) {
    if (args.qaContext) args.qaContext.invalidate();
    throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
  }
  const authorityBefore = runnerState;
  // A 2b Android walk call: checked at the runner's input edge, or held when the runner cannot check.
  const edgeScoped =
    currentAndroidFrontOperation() !== undefined &&
    (args.qaContext !== undefined || args.qaReadOnly === true) &&
    args.command !== 'systemAlertTap';
  let edgeCapable = false;
  let backGuarded = false;
  let admitted: AndroidRunnerState | null = null;
  if (args.qaContext || args.qaReadOnly) {
    args.qaContext?.assertComplete();
    const before = runnerState;
    const info = before ? await probeAndroidRunnerHealthInfo(before.hostPort) : null;
    if (
      !before ||
      runnerState !== before ||
      !info?.reachable ||
      !info.ok ||
      !classifyAndroidHealth(info).compatible ||
      (qaReadOnly && !info.capabilities?.includes(QA_READ_ONLY_CAPABILITY)) ||
      (args.deviceId !== undefined && before.deviceId !== args.deviceId) ||
      (args.bundleId !== undefined && before.bundleId !== args.bundleId) ||
      !androidHealthMatchesAuthority(info, {
        instanceId: before.instanceId,
        sessionId: before.sessionId,
        claimEpoch: before.claimEpoch,
        deviceId: before.deviceId,
        appId: before.bundleId,
      })
    ) {
      if (args.qaContext) args.qaContext.invalidate();
      throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
    }
    edgeCapable =
      info.capabilities?.includes(PLAY_PROTECT_DECLINE_CAPABILITY) === true &&
      info.commands?.includes('playProtectDecline') === true;
    backGuarded = info.capabilities?.includes(QA_BACK_GUARD_CAPABILITY) === true;
    admitted = before;
  }
  // A QA Back leaves only for the bound app under the runner's input-edge check.
  const qaBack = args.command === 'back' && args.qaContext !== undefined;
  if (qaBack && (!edgeScoped || !args.bundleId))
    return failResult(
      'QA_BACK_UNSCOPED: a QA Back on Android needs the bound app and the input-edge check; nothing was sent',
      'QA_BACK_UNSCOPED',
      { dispatched: false, mutation: 'none' },
    );
  if (qaBack && edgeCapable && !backGuarded) {
    markAndroidRunnerStale();
    return failResult(
      'RUNNER_COMMANDS_STALE: the active Android runner cannot check both focus reads before a Back; re-run, and if it repeats, update or reinstall the plugin.',
      'RUNNER_COMMANDS_STALE',
      { missingFeatures: [QA_BACK_GUARD_CAPABILITY], dispatched: false, mutation: 'none' },
    );
  }
  if (edgeScoped && !edgeCapable && isMutatingCommand(args.command)) {
    markAndroidRunnerStale();
    return failResult(
      'RUNNER_COMMANDS_STALE: the active Android runner cannot check that the app is in front at its input; re-run, and if it repeats, update or reinstall the plugin.',
      'RUNNER_COMMANDS_STALE',
      { missingFeatures: [PLAY_PROTECT_DECLINE_CAPABILITY], dispatched: false, mutation: 'none' },
    );
  }
  if (args._staleRef) {
    args.qaContext?.invalidate();
    return failResult(
      `Element at ref ${args._staleRef} no longer hittable - UI re-rendered since snapshot`,
      'STALE_REF',
      {
        cachedMetadata: getCachedMetadata(args._staleRef),
        reResolution: 'self-heal-disabled',
        candidates: [],
        mutation: 'none',
        hint: 'Read the screen again to refresh refs, then retry the action with the new ref.',
      },
    );
  }

  // An older runner has no proven system dialog tap.
  if (args.command === 'systemAlertTap' && !lastKnownCapabilities.includes('SYSTEM_ALERT_TAP_V1')) {
    return failResult(
      'RUNNER_COMMANDS_STALE: the active Android runner cannot tap a system dialog button by its label; re-run, and if it repeats, update or reinstall the plugin.',
      'RUNNER_COMMANDS_STALE',
      { missingFeatures: ['SYSTEM_ALERT_TAP_V1'], dispatched: false, mutation: 'none' },
    );
  }

  const presenceRequested = args.command === 'snapshot' && args.platformPresence === true;
  if (presenceRequested) {
    if (!Number.isSafeInteger(args.presenceBudgetMs) || (args.presenceBudgetMs ?? 0) <= 0)
      return presenceCaptureUnavailable(
        'presenceBudgetMs must be an explicit positive integer',
        'INVALID_ARGUMENT',
      );
    // A runner without its presence pass cannot vouch for a phrase target.
    if (!lastKnownCapabilities.includes(ANDROID_PRESENCE_CAPABILITY))
      return presenceCaptureUnavailable(
        `the runner lacks ${ANDROID_PRESENCE_CAPABILITY}`,
        'RUNNER_COMMANDS_STALE',
      );
  }

  const body: Record<string, unknown> = { command: args.command };
  if (qaReadOnly) {
    body.qaReadOnly = true;
    if (args.includeToast === true) body.includeToast = true;
    if (args.command === 'snapshot' && args.textPaint) body.textPaint = true;
  }
  if (edgeScoped && edgeCapable) body.qaFrontEdge = true;
  if (presenceRequested) {
    body.platformPresence = true;
    body.presenceBudgetMs = args.presenceBudgetMs;
    if (args.labelProvenance) body.labelProvenance = args.labelProvenance;
  }
  if (args.bundleId) body.appBundleId = args.bundleId;
  if (args.x !== undefined) body.x = args.x;
  if (args.y !== undefined) body.y = args.y;
  if (args.x1 !== undefined) body.x1 = args.x1;
  if (args.y1 !== undefined) body.y1 = args.y1;
  if (args.x2 !== undefined) body.x2 = args.x2;
  if (args.y2 !== undefined) body.y2 = args.y2;
  if (args.text !== undefined) body.text = args.text;
  if (args.labels !== undefined) body.labels = args.labels;
  if (args.exactIdentifier !== undefined) body.exactIdentifier = args.exactIdentifier;
  if (args.exactType !== undefined) body.exactType = args.exactType;
  if (args.exact !== undefined) body.exact = args.exact;
  if (args.includeSystemUi !== undefined) body.includeSystemUi = args.includeSystemUi;
  if (args.durationMs !== undefined) body.durationMs = args.durationMs;
  if (args.timeoutMs !== undefined) body.timeoutMs = args.timeoutMs;
  if (args.scale !== undefined) body.scale = args.scale;
  if (args.interactiveOnly !== undefined) body.interactiveOnly = args.interactiveOnly;
  if (args.snapshotGeneration !== undefined) body.snapshotGeneration = args.snapshotGeneration;
  if (args.snapshotNodeIndex !== undefined) body.snapshotNodeIndex = args.snapshotNodeIndex;
  if (args.snapshotIdentifier !== undefined) body.snapshotIdentifier = args.snapshotIdentifier;
  if (args.snapshotElementType !== undefined) body.snapshotElementType = args.snapshotElementType;
  if (args.targetBounds !== undefined) body.targetBounds = args.targetBounds;
  if (args.focusX !== undefined) body.focusX = args.focusX;
  if (args.focusY !== undefined) body.focusY = args.focusY;
  if (args.focusWaitMs !== undefined) body.focusWaitMs = args.focusWaitMs;
  if (args.keyboardWaitMs !== undefined) body.keyboardWaitMs = args.keyboardWaitMs;
  if (args.secureInput !== undefined) body.secureInput = args.secureInput;
  if (args.operationToken !== undefined) body.operationToken = args.operationToken;
  if (args.qaContext?.coverScreenshotAllowed) body.coverScreenshot = true;

  let resp: RunnerResponse;
  let recovery: TransportRecovery | undefined;
  try {
    if (!args.qaContext && !args.qaReadOnly) await startAndroidRunner(args.deviceId, args.bundleId);
    ({ resp, recovery } = await postCommandWithRecovery(
      withKeyboardGuard(body, args.command, process.env) as Record<string, unknown>,
      args.qaContext,
    ));
  } catch (err) {
    throwIfCancelled();
    if (args.qaContext) args.qaContext.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    const m = errMessage(err);
    // GH #383: a protocol mismatch (reuse-gate reject, post-start verify, or the
    // /command v-stamp) is a distinct, actionable failure — surface it before the
    // generic connection-failure mapping so it is never mislabeled RN_ANDROID_RUNNER_DOWN.
    if (m.startsWith('RUNNER_PROTOCOL_MISMATCH')) {
      return failResult(m, 'RUNNER_PROTOCOL_MISMATCH', {
        hint: 'The installed runner APK predates this plugin version. Rebuild + reinstall (command in the error), then retry.',
      });
    }
    const deviceRefusal = runnerDeviceRefusal(m);
    if (deviceRefusal) return failResult(deviceRefusal.text, deviceRefusal.code);
    // GH#243: a connection failure (runner just restarted after a flow, or can't bind
    // its port) must surface as a structured, retryable error — never a bare
    // "fetch failed". RUNNER_TIMEOUT (a wedged-but-bound instrument) is NOT a connection
    // failure and is rethrown unchanged.
    if (isAndroidConnectionFailure(m)) {
      return failResult(`qaren-android-runner is not reachable: ${m}`, 'RN_ANDROID_RUNNER_DOWN', {
        hint: 'The runner could not start or bind its port (e.g. just restarted after a Maestro flow). Retry the command; if it persists, ensure the emulator is booted and the app is installed.',
      });
    }
    throw err;
  }
  // A foreground app can survive an inline stop/relaunch while UiAutomation's
  // accessibility connection does not. One instrumentation restart is the
  // smallest recovery: it preserves app state, rebinds accessibility, and
  // retries the read exactly once. A second failure remains explicit.
  let accessibilityRecovery: 'runner-restarted' | undefined;
  if (shouldRecoverAndroidAccessibility(args.command, resp)) {
    if (args.qaContext) args.qaContext.invalidate();
    if (args.qaReadOnly) throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
    await stopAndroidRunner(args.deviceId);
    try {
      await startAndroidRunner(args.deviceId, args.bundleId);
    } catch (err) {
      throwIfCancelled();
      if (isAbort(err)) throw err;
      const m = errMessage(err);
      const deviceRefusal = runnerDeviceRefusal(m);
      if (deviceRefusal) return failResult(deviceRefusal.text, deviceRefusal.code);
      throw err;
    }
    ({ resp, recovery } = await postCommandWithRecovery(
      withKeyboardGuard(body, args.command, process.env) as Record<string, unknown>,
      undefined,
      true,
    ));
    if (resp.ok) accessibilityRecovery = 'runner-restarted';
  }

  // Story 14 (#407): recovery happened INSIDE postCommandWithRecovery (before the
  // catch above), so an unrecovered ambiguous failure still maps to
  // RN_ANDROID_RUNNER_DOWN — only a resolved recovery reaches here, folded into
  // every result the tool builds.
  const recoveryMeta = {
    ...(recovery ? { transportRecovery: recovery } : {}),
    ...(accessibilityRecovery ? { accessibilityRecovery } : {}),
  };
  if (qaBack && body.qaFrontEdge === true)
    logBackGuard(
      resp.ok
        ? (resp.data as { backGuard?: unknown } | undefined)?.backGuard
        : (resp.error as { backGuard?: unknown } | undefined)?.backGuard,
    );
  const edgeCode = body.qaFrontEdge === true && !resp.ok ? resp.error?.code : undefined;
  if (
    edgeCode === 'QA_FRONT_BLOCKED' ||
    (edgeCode === 'ACTION_CONTEXT_CHANGED' && resp.error?.reason === 'foreign-front')
  )
    markAndroidFrontStop();
  if (args.qaContext && isMutatingCommand(args.command)) {
    const correlated = runnerState === authorityBefore && !recovery && !accessibilityRecovery;
    if (edgeCode === 'QA_FRONT_BLOCKED')
      args.qaContext.refuseFrontEdge(
        correlated && resp.error?.mutation === 'none' ? 'none' : 'possible',
      );
    else args.qaContext.settleSend(resp.ok ? 'completed' : 'possible');
  }
  checkQaNativeOutcome(
    args.qaContext,
    resp.error?.code,
    resp.data,
    resp.error?.reason,
    resp.error?.mutation,
  );
  if (!resp.ok) {
    const message = resp.error?.message ?? 'Android runner returned !ok with no error';
    const code = resp.error?.code;
    // UIAutomator can time out after appending text, so attempt evidence cannot prove field truth.
    if (
      args.command === 'type' &&
      args.exactIdentifier === undefined &&
      typeof message === 'string' &&
      (message.includes('Could not detect idle state') ||
        message.includes('window-content-idle') ||
        message.includes('Idle timeout exceeded'))
    ) {
      // GH #581: UIAutomator's idle-detection failure fires AFTER the text
      // landed (Task 10 live trials), but that is attempt evidence, not field
      // truth — fail with mutation:'possible' so only the arbiter's exact
      // read-back can promote it. Never echoes the requested text.
      return failResult(
        'qaren-android-runner type hit the window-idle timeout after dispatching the mutation; the field value is unverified',
        'TYPE_IDLE_TIMEOUT',
        { mutation: 'possible', runnerTimeoutShim: true, ...recoveryMeta },
      );
    }
    // GH #581: mutating-command failures always carry a valid disposition;
    // absent/invalid ones conservatively become 'possible'.
    const VALID_MUTATIONS = new Set(['none', 'observed', 'possible']);
    const rawMutation = resp.error?.mutation;
    const mutation =
      rawMutation !== undefined && VALID_MUTATIONS.has(rawMutation)
        ? rawMutation
        : args.command === 'type' || args.command === 'fill'
          ? 'possible'
          : undefined;
    const reason = resp.error?.reason;
    const failExtras = {
      ...(recovery ? { transportRecovery: recovery } : {}),
      ...(mutation !== undefined ? { mutation } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(code === 'FOCUS_TARGET_OCCLUDED' ? { cover: resp.error?.cover } : {}),
    };
    const shown = runnerMessage(message, code, args);
    if (code) {
      return failResult(
        shown,
        code as Parameters<typeof failResult>[1],
        Object.keys(failExtras).length > 0 ? failExtras : undefined,
      );
    }
    return Object.keys(failExtras).length > 0 ? failResult(shown, failExtras) : failResult(shown);
  }

  if (args.command === 'tap') {
    const data = resp.data as { tapped?: unknown; keyboardShown?: unknown } | undefined;
    // Meta, so an unverified-effect refusal built from this result still names the keyboard.
    if (data?.tapped === true && typeof data.keyboardShown === 'boolean')
      return okResult(data, { meta: { ...recoveryMeta, keyboardShown: data.keyboardShown } });
    if (data?.tapped !== true) {
      // NOTE: ACTION_CLICK is atomic, but a false coordinate click can mean the
      // touch-up failed after the app already received the touch-down.
      const exactTarget = args.exactIdentifier !== undefined && args.exactType !== undefined;
      if (exactTarget) {
        return failResult(
          'Android runner could not prove that the requested interaction was actuated.',
          'INTERACTION_NOT_ACTUATED',
          { mutation: 'none', reason: 'runner-rejected-tap', ...recoveryMeta },
        );
      }
      return failResult(
        'The Android coordinate tap did not complete, and part of the gesture may have reached the app.',
        'INTERACTION_EFFECT_UNVERIFIED',
        {
          mutation: 'possible',
          reason: 'coordinate-tap-incomplete',
          attempts: 1,
          ...recoveryMeta,
        },
      );
    }
  }

  if (args.command === 'snapshot' && resp.data && typeof resp.data === 'object') {
    if (args.labelProvenance) {
      const metadata = resp.data as {
        labelProvenance?: unknown;
        labelProvenanceDiagnostics?: unknown;
      };
      return okResult({
        labelProvenance: labelProvenanceFromWire(metadata.labelProvenance, args.labelProvenance),
        labelProvenanceDiagnostics:
          provenanceDiagnosticFromWire(metadata.labelProvenanceDiagnostics) ??
          unavailableProvenance(),
      });
    }
    const data = resp.data as {
      nodes?: RunnerSnapshotNode[];
      truncated?: unknown;
      normalizationDroppedNodes?: unknown;
      appAlertWindowIndex?: unknown;
      focusedWindowId?: unknown;
      snapshotGeneration?: unknown;
      keyboardVisible?: unknown;
      presenceCapture?: unknown;
      pointScale?: unknown;
      statusBarBottom?: unknown;
      paintMissed?: unknown;
      requiresFreshGeneration?: unknown;
      toast?: unknown;
    };
    if (Array.isArray(data.nodes)) {
      if (qaReadOnly) admitQaSnapshotReply(admitted, data.snapshotGeneration, args.qaContext);
      const flat = mapRunnerNodesToFlat(data.nodes, qaReadOnly);
      // A presence pass that could not certify its sampled leaves asks for a fresh generation instead.
      const staleGeneration = presenceRequested && data.requiresFreshGeneration === true;
      const freshness = {
        ...(isNonNegativeSafeInteger(data.snapshotGeneration)
          ? { snapshotGeneration: data.snapshotGeneration }
          : {}),
        ...(!staleGeneration && typeof data.keyboardVisible === 'boolean'
          ? { keyboardVisible: data.keyboardVisible }
          : {}),
      };
      const presence = data.presenceCapture;
      const presencePointScale =
        presence && typeof presence === 'object' && 'pointScale' in presence
          ? presence.pointScale
          : undefined;
      const statusBar =
        typeof data.statusBarBottom === 'number' &&
        Number.isFinite(data.statusBarBottom) &&
        data.statusBarBottom > 0
          ? { statusBarBottom: data.statusBarBottom }
          : {};
      const outcome: RefMapUpdateOutcome = staleGeneration
        ? { applied: false, reason: 'snapshot-ref-freshness-unknown' }
        : updateRefMapFromFlat(flat, {
            ...freshness,
            pointScale: data.pointScale ?? presencePointScale,
            ...statusBar,
          });
      const snapshotVerdict = buildSnapshotVerdict('qaren-android-runner', flat.length, outcome);
      const producerDropped = data.normalizationDroppedNodes;
      const dropped =
        typeof producerDropped === 'number' &&
        Number.isSafeInteger(producerDropped) &&
        producerDropped >= 0
          ? producerDropped + (data.nodes.length - flat.length)
          : undefined;
      return okResult(
        {
          nodes: flat,
          ...(typeof data.pointScale === 'number' &&
          Number.isFinite(data.pointScale) &&
          data.pointScale > 0
            ? { pointScale: data.pointScale }
            : {}),
          ...statusBar,
          ...(qaReadOnly && isPaintMissed(data.paintMissed)
            ? { paintMissed: data.paintMissed }
            : {}),
          ...(typeof data.truncated === 'boolean' ? { truncated: data.truncated } : {}),
          ...(Number.isSafeInteger(dropped) ? { normalizationDroppedNodes: dropped } : {}),
          ...freshness,
          ...(qaReadOnly && isNonNegativeSafeInteger(data.appAlertWindowIndex)
            ? { appAlertWindowIndex: data.appAlertWindowIndex }
            : {}),
          ...(qaReadOnly && Number.isSafeInteger(data.focusedWindowId)
            ? { focusedWindowId: data.focusedWindowId }
            : {}),
          ...(qaReadOnly && Object.hasOwn(data, 'presenceCapture')
            ? { presenceCapture: data.presenceCapture }
            : {}),
          ...(qaReadOnly && args.includeToast === true && Object.hasOwn(data, 'toast')
            ? { toast: data.toast }
            : {}),
        },
        { meta: { snapshotVerdict, ...recoveryMeta } },
      );
    }
  }

  if (args.command === 'screenshot') {
    const data = resp.data as { pngBase64?: string } | undefined;
    if (!data?.pngBase64)
      return failResult(
        'Android runner screenshot response did not include pngBase64',
        'SCREENSHOT_FAILED',
        recovery ? { transportRecovery: recovery } : undefined,
      );
    const outPath = args.outPath ?? join(tmpdir(), `rn-android-screenshot-${Date.now()}.png`);
    writeFileSync(outPath, Buffer.from(data.pngBase64, 'base64'));
    return okResult(
      { path: outPath },
      Object.keys(recoveryMeta).length ? { meta: recoveryMeta } : undefined,
    );
  }

  return okResult(
    resp.data ?? {},
    Object.keys(recoveryMeta).length ? { meta: recoveryMeta } : undefined,
  );
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isAndroidConnectionFailure(message: string): boolean {
  return /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|qaren-android-runner not started|did not become ready|Android runner instrumentation exited before readiness|Failed to spawn Android runner instrumentation/i.test(
    message,
  );
}

export async function readAndroidLabelProvenance(
  refs: string[],
  budgetMs: number,
  bundleId: string,
  deviceId: string,
  report?: ProvenanceReporter,
): Promise<LabelProvenance[] | undefined> {
  const targets = refs.map((ref) => getFreshRefTarget(ref));
  const generation = targets[0]?.snapshotGeneration;
  if (
    refs.length < 1 ||
    refs.length > 64 ||
    targets.some((target) => !target || target.snapshotGeneration !== generation)
  ) {
    report?.(unavailableProvenance('ref-unavailable'));
    return undefined;
  }
  const result = await runAndroid({
    command: 'snapshot',
    bundleId,
    deviceId,
    qaReadOnly: true,
    platformPresence: true,
    presenceBudgetMs: budgetMs,
    snapshotGeneration: generation,
    labelProvenance: targets.map((target) => target!.snapshotNodeIndex),
  });
  try {
    const envelope = JSON.parse(result.content[0]?.text ?? '');
    report?.(
      cleanProvenanceReadDiagnostic(envelope.data?.labelProvenanceDiagnostics) ??
        unavailableProvenance(envelope.ok === true ? 'unavailable' : 'read-failed'),
    );
    return envelope.ok === true ? envelope.data?.labelProvenance : undefined;
  } catch {
    report?.(unavailableProvenance('malformed'));
    return undefined;
  }
}
