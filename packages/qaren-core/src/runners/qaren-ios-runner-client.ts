import { readerFetch, recordDecoded } from './reader-fetch.js';
import { noteSnapshotReply } from './snapshot-observer.js';
import { prepareReader } from '../qa/fixture/keys.js';
import {
  HIT_PROBE_RESULTS,
  CLIENT_UNAVAILABLE,
  expiredHitProbeReason,
  hitProbeErrorReason,
  RUNNER_LIVE_CHECK_REASONS,
  type HitProbeResult,
  type HitProbeIdentity,
  type HitProbeRead,
} from '../qa/live-hit.js';
import {
  cleanProvenanceReadDiagnostic,
  labelProvenanceFromWire,
  type LabelProvenance,
  provenanceDiagnosticFromWire,
  unavailableProvenance,
  type ProvenanceReporter,
} from '../qa/label-provenance.js';
import { systemModalDiagnostic } from '../domain/system-modal-diagnostic.js';
import { prepareRunnerStart, repairRunner } from '../domain/mock-world.js';
import { SETTLE_DEFAULT_BUDGET_MS } from '../lifecycle/settle.js';
import { currentInputs } from '../qa/inputs.js';
import { runnerMessage } from './runner-text.js';
import {
  diagnosticField,
  diagnosticKind,
  normalizedSnapshotDiagnostics,
  snapshotInventory,
} from '../qa/snapshot-diagnostics.js';
import { DEVICE_LEASE_REQUIRED, leaseFromEnvironment } from './lease-env.js';
import { QaDispatchError, type QaDispatchContext } from '../domain/qa-dispatch.js';
import {
  CAPTURE_BUDGET_MS,
  measureTiming,
  observeTiming,
  RUNNER_MARKERS,
  RUNNER_SIGNALS,
  type HealthDetail,
  type NativeReadinessReason,
  type RunnerMarkerCounts,
  type TimingContext,
  type TimingEvent,
} from '../qa/timing.js';
import { QA_READ_ONLY_CAPABILITY, checkQaNativeOutcome } from './qa-native-policy.js';
import {
  execFile,
  spawn,
  sleep as cancellableSleep,
  interruptible,
  cancellationSignal,
  throwIfCancelled,
  isAbort,
} from '../domain/cancellation.js';
import { promisify } from 'node:util';
import {
  isIosSimulatorUdid,
  QAREN_IOS_RUNNER_ONLY_TESTING,
  QAREN_IOS_RUNNER_SCHEME,
} from './external-runner-detect.js';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  rmSync,
  statSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import type { ToolResult } from '../utils.js';
import { okResult, failResult } from '../utils.js';
import { dirtySnapshotPlatforms } from '../snapshot-invalidation.js';
import type { FastRunnerState, ToolErrorCode } from '../types.js';
import {
  updateRefMapFromFlat,
  clearRefMap,
  buildSnapshotVerdict,
  getCachedMetadata,
  getCachedSignature,
  refreshRef,
  getFreshRefTarget,
  type FlatNode,
  type RefMapUpdateOutcome,
} from '../fast-runner-ref-map.js';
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
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
  getPluginVersion,
  classifyRunnerCompatibility,
} from './protocol.js';
import type { RunnerIncompatibilityReason } from './protocol.js';
import type { QuiescenceStatus } from './quiescence.js';
import { buildRunnerQuiescenceEnv } from './quiescence.js';
import {
  artifactProvenanceToState,
  iosRunnerResultBundleDirs,
  markPrebuiltRunnerStale,
  resolveIosRunnerArtifacts,
} from './runner-artifacts.js';
import { legacyNativeRunnerDirHint, resolveNativeRunnerDir } from './runtime-paths.js';
import { RunnerArtifactMismatchError } from '../domain/runner-artifact-identity.js';
import {
  decideRecovery,
  generateCommandId,
  isAmbiguousTransportFailure,
  isMutatingCommand,
  parseStatusProbeReply,
  type ProbeState,
} from './transport-recovery.js';
import {
  probeProcessBirth,
  readProcessBirth,
  type ProcessBirthProbe,
} from '../lifecycle/process-birth.js';
import {
  parseIosPhysicalTarget,
  physicalRunnerTestBundleId,
  type IosPhysicalTarget,
} from '../domain/ios-physical-target.js';
import {
  IosRunnerSigningError,
  buildRunnerPhysicalEnv,
  ensurePhysicalRunnerBuilt,
  physicalDerivedDataPath,
  physicalRunnerLaunchArgs,
  physicalRunnerNotBuiltMessage,
  removePhysicalRunnerResults,
  runXcodebuildCapturing,
  runnerHttpHost,
  signingFailureCause,
  type PhysicalRunnerBuildStatus,
  type RunnerResultsRemoval,
} from './ios-physical-runner.js';

// Warm-launch ready gate. Overridable via RN_FAST_RUNNER_READY_TIMEOUT_MS
// because a cold/slow CI simulator can need well over 30s to install + launch
// + attach the XCUITest runner (device-proven on GitHub macos runners).
export function resolveReadyTimeoutMs(): number {
  const raw = Number(process.env.RN_FAST_RUNNER_READY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 30_000;
}
export const READY_TIMEOUT_MS = resolveReadyTimeoutMs();
// AI-523: a start has two stages, each with its own READY_TIMEOUT_MS window: XCTest starting
// the runner's test, then the runner's listener. XCTest's line comes first; the runner's own
// first line inside testCommand stands in when that format differs.
const RUNNER_TEST_START_MARKERS = [
  "-[QaReN.QarenIosRunnerTests testCommand]' started",
  'RN_FAST_RUNNER_DESIRED_PORT=',
] as const;
// The bound on waiting for an interrupted start's xcodebuild to exit, as stopFastRunner allows.
export const RUNNER_START_SETTLE_MS = 30_000;
// One restart needs that exit and both stage windows; with less time left the start keeps it.
const RESTART_RESERVE_MS = RUNNER_START_SETTLE_MS + 2 * READY_TIMEOUT_MS;

export type RunnerStartStage = 'xctest' | 'listener';
// What QaReN saw of one start that missed its window; times are ms from its launch.
export interface RunnerStartReport {
  stage: RunnerStartStage;
  testStartMs?: number;
  waitedMs: number;
  // A restart may follow: QaReN ended the start at a window, or its driver ended by itself.
  restart: boolean;
  // The driver exited by itself after a window had passed.
  ended?: true;
}

export const seconds = (ms: number): string => (ms / 1000).toFixed(1);

export function describeRunnerStart(report: RunnerStartReport): string {
  const seen =
    report.stage === 'xctest' || report.testStartMs === undefined
      ? `XCTest had not started the runner's test after ${seconds(report.waitedMs)} s`
      : `XCTest started the runner's test after ${seconds(report.testStartMs)} s and its listener was not ready ${seconds(report.waitedMs - report.testStartMs)} s later`;
  return report.ended ? `${seen}, when its xcodebuild ended` : seen;
}

export class RunnerStartTimeoutError extends Error {
  constructor(readonly report: RunnerStartReport) {
    super(`Fast runner did not become ready: ${describeRunnerStart(report)}`);
    this.name = 'RunnerStartTimeoutError';
  }
}
// A cold `xcodebuild test` compiles the runner project before launching it; on a
// fresh machine (no prebuilt .xctestrun) that can take several minutes, so the
// ready-signal timeout is widened for the build path.
const BUILD_READY_TIMEOUT_MS = 360_000;
const HTTP_TIMEOUT_MS = 10_000;
const STRICT_LIVE_HIT_CAPABILITY = 'STRICT_LIVE_HIT_V1';
const LIVE_HIT_PROBE_CAPABILITY = 'LIVE_HIT_PROBE_V1';
const DRAG_END_HOLD_CAPABILITY = 'DRAG_END_HOLD_V1';
const DOUBLE_TAP_CAPABILITY = 'DOUBLE_TAP_V1';
const SYSTEM_ALERT_TITLE_CAPABILITY = 'SYSTEM_ALERT_TITLE_V1';
const FAST_RUNNER_PROJECT = resolveNativeRunnerDir('qaren-ios-runner');

// xcodebuild chunks can split handshake lines, so the parser retains incomplete lines.

export type ReadySignalResult =
  | { ready: true; port: number; quiescence?: QuiescenceStatus }
  | { error: string };

export interface ReadySignalParser {
  /**
   * Feed the next stdout chunk. Returns a resolved/rejected result when
   * the two-line handshake (or a failure marker) is observed, otherwise
   * `null` if more input is needed.
   */
  feed(chunk: string): ReadySignalResult | null;
}

/**
 * Pure function variant: parse an entire stdout buffer in one shot.
 * Exists so unit tests can exercise the parser without juggling
 * stateful chunk feeds. Mirrors what `createReadySignalParser` would
 * produce after one synthetic feed of `buf`.
 */
export function parseReadySignal(buf: string): ReadySignalResult | null {
  const parser = createReadySignalParser();
  return parser.feed(buf);
}

export function createReadySignalParser(onTestStart?: () => void): ReadySignalParser {
  let pending = '';
  let seenReady = false;
  let seenTestStart = false;
  let quiescence: QuiescenceStatus | undefined;
  return {
    feed(chunk: string): ReadySignalResult | null {
      pending += chunk;
      // Process complete lines only; keep the trailing partial line buffered.
      let nl: number;
      while ((nl = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, nl).replace(/\r$/, '');
        pending = pending.slice(nl + 1);
        if (!seenTestStart && RUNNER_TEST_START_MARKERS.some((marker) => line.includes(marker))) {
          seenTestStart = true;
          onTestStart?.();
        }
        // Failure markers may appear anywhere — check first.
        if (line.includes('RN_FAST_RUNNER_LISTENER_FAILED')) {
          return { error: 'RN_FAST_RUNNER_LISTENER_FAILED' };
        }
        if (line.includes('RN_FAST_RUNNER_PORT_NOT_SET')) {
          return { error: 'RN_FAST_RUNNER_PORT_NOT_SET' };
        }
        // GH #384: quiescence startup marker precedes LISTENER_READY.
        if (line.includes('RN_FAST_RUNNER_QUIESCENCE_BYPASS_ACTIVE')) {
          quiescence = 'active';
        } else if (line.includes('RN_FAST_RUNNER_QUIESCENCE_BYPASS_DISABLED')) {
          quiescence = 'disabled';
        } else if (line.includes('RN_FAST_RUNNER_QUIESCENCE_UNAVAILABLE')) {
          quiescence = 'unavailable';
        }
        if (!seenReady) {
          if (line.includes('RN_FAST_RUNNER_LISTENER_READY')) {
            seenReady = true;
          }
          continue;
        }
        // After READY, scan for the port. NSLog wraps the marker in a
        // timestamp + process prefix, so match anywhere in the line.
        const portMatch = line.match(/RN_FAST_RUNNER_PORT=(\d+)/);
        if (portMatch) {
          return {
            ready: true,
            port: Number(portMatch[1]),
            ...(quiescence !== undefined ? { quiescence } : {}),
          };
        }
      }
      return null;
    },
  };
}

// --- Singleton state ---

let runnerProcess: ChildProcess | null = null;
let runnerProcessDeviceId: string | undefined;
let runnerDriverObserver: ((pid: number) => void) | undefined;

// QaReN records each spawned runner driver; the driver leads its own process group.
export function observeRunnerDrivers(observer: ((pid: number) => void) | undefined): void {
  runnerDriverObserver = observer;
}

function hasLiveRunnerProcess(): boolean {
  return (
    runnerProcess?.pid !== undefined &&
    runnerProcess.exitCode === null &&
    runnerProcess.signalCode === null
  );
}

function assertRunnerDriverExited(): void {
  if (hasLiveRunnerProcess()) {
    throw new Error('RUNNER_ADOPTION_REQUIRED: previous iOS runner driver has not exited');
  }
}

function cancelStartingRunner(child: ChildProcess): void {
  try {
    child.kill('SIGINT');
  } catch {
    // The driver has already exited.
  }
}
// GH #629: monotonic count of launch xcodebuild children actually spawned.
// ensureFastRunner swallows startFastRunner errors, so this is the only way a
// caller can tell a READY-timeout apart from a failure before the launch step.
let runnerLaunchCount = 0;
let runnerState: FastRunnerState | null = null;
// The newest command still without a reply, kept when a caller's deadline cuts it: the runner serves one request at
// a time and finishes that command first, so /health waits behind it. It is set at the send because the next probe
// can start before the cut call has unwound.
let unanswered: { runner: FastRunnerState | null; sentAt: number } | undefined;
let runnerPoisoned = false;
let poisonReap: Promise<RunnerPostMortem> | null = null;
let relaunchCapturePending = false;
// Keep mutators poisoned until every concurrent containment has finished.
let poisonHolders = 0;
interface ReaderRelaunch {
  outcome: 'attempted' | 'ready' | 'failed' | 'timeout';
  ms: number;
}
let readerRelaunch: ReaderRelaunch | undefined;
let readerRelaunchCompletedAt = -Infinity;
let readerRelaunchState: FastRunnerState | null = null;
// The runner whose snapshot fed the ref map, and the containment restart recovery already counted.
let refsRunnerState: FastRunnerState | null = null;
let adoptedRelaunchState: FastRunnerState | null = null;
let readerRelaunchTiming: TimingContext | undefined;

export function observeRunnerRelaunches(timing: TimingContext | undefined): void {
  readerRelaunchTiming = timing;
}

function currentReaderRelaunch(): ReaderRelaunch | undefined {
  return readerRelaunch &&
    (readerRelaunch.outcome === 'attempted' ||
      (runnerState === readerRelaunchState &&
        performance.now() - readerRelaunchCompletedAt <= SETTLE_DEFAULT_BUDGET_MS))
    ? { ...readerRelaunch }
    : undefined;
}

let runnerOutputTail = '';
const noRunnerMarkers = (): RunnerMarkerCounts => ({
  markerReady: 0,
  markerWaiting: 0,
  markerWaitResult: 0,
  markerListenerFailed: 0,
  markerSendFailed: 0,
  markerIssueContained: 0,
  markerTestIssue: 0,
  markerTestFailed: 0,
});
let runnerMarkers = noRunnerMarkers();
let runnerMarkerLines = { stdout: '', stderr: '' };
let appProcessProbe: (() => Promise<number | undefined>) | undefined;
let lastReadAppProcess: number | undefined;

export function observeAppProcess(probe: (() => Promise<number | undefined>) | undefined): void {
  appProcessProbe = probe;
  lastReadAppProcess = undefined;
}
let lastRunnerCommand: string | null = null;
export interface RunnerPostMortem {
  available: boolean;
  provenance: 'spawned' | 'adopted';
  lastCommand?: string | null;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  outputTail?: string;
}
let lastRunnerPostMortem: RunnerPostMortem | null = null;

function appendRunnerOutput(stream: 'stdout' | 'stderr', chunk: string): void {
  // Markers are counted before withholding so private runs keep value-free evidence.
  const lines = `${runnerMarkerLines[stream]}${chunk}`.split('\n');
  runnerMarkerLines[stream] = lines.pop()!.slice(0, 512);
  for (const line of lines)
    for (const [key, marker] of Object.entries(RUNNER_MARKERS) as [
      keyof RunnerMarkerCounts,
      string,
    ][])
      if (line.includes(marker)) runnerMarkers[key] += 1;
  const inputs = currentInputs();
  if (inputs?.hasInputs || inputs?.withholdsScreenText) {
    runnerOutputTail = '[private output withheld]';
    return;
  }
  runnerOutputTail = `${runnerOutputTail}${stream}: ${chunk}`.slice(-8_000);
}

export function getRunnerPostMortem(): RunnerPostMortem {
  const inputs = currentInputs();
  if (inputs?.hasInputs)
    return { available: false, provenance: runnerProcess ? 'spawned' : 'adopted' };
  return (
    lastRunnerPostMortem ?? {
      available: false,
      provenance: runnerProcess ? 'spawned' : 'adopted',
    }
  );
}

// Story 04 (#385): capabilities from the last successful /health probe. Warm
// before any mutating verb — ensureRunnerForCommand probes /health ahead of
// every non-screenshot iOS command. Consumed by the settle engine.
let lastKnownCapabilities: string[] = [];

export function getFastRunnerCapabilities(): string[] {
  return lastKnownCapabilities;
}

export function _resetCapabilitiesForTest(): void {
  lastKnownCapabilities = [];
}

export function _setCapabilitiesForTest(capabilities: string[]): void {
  lastKnownCapabilities = [...capabilities];
}

export function _setFastRunnerStateForTest(state: FastRunnerState | null): void {
  runnerState = state
    ? {
        ...state,
        capability: state.capability ?? 'test-capability'.repeat(3),
      }
    : null;
  runnerProcess = null;
  lastRunnerPostMortem = null;
  readerRelaunch = undefined;
  readerRelaunchState = null;
  refsRunnerState = null;
  adoptedRelaunchState = null;
  readerRelaunchCompletedAt = -Infinity;
  relaunchCapturePending = false;
}

// GH #384: announce the runner's quiescence-bypass status on the FIRST
// successful /command after a state acquisition (fresh spawn or adoption),
// so sessions are auditable without polling /health. Consumed by every
// success return in runIOS — currently the type-shim return, the snapshot
// return + its defensive fallback, and the final default return; a new
// success return site must also attach it. A shimmed `type` (resp.ok=false
// at the wire level) defers the announcement to the next command by design.
let quiescenceAnnouncementPending = false;

const QUIESCENCE_STATUSES = new Set(['active', 'disabled', 'unavailable']);

function takeQuiescenceAnnouncement(): Record<string, unknown> | null {
  if (!quiescenceAnnouncementPending) return null;
  quiescenceAnnouncementPending = false;
  // Persisted state is cast, not validated field-by-field — guard against a
  // tampered/corrupt local state file surfacing an arbitrary string.
  if (!runnerState?.quiescence || !QUIESCENCE_STATUSES.has(runnerState.quiescence)) return null;
  return { quiescenceBypass: runnerState.quiescence };
}

export function iosStatePath(deviceId: string): string {
  return runnerStatePath(`ios-${deviceId}`);
}

export function parsePersistedRunnerState(
  raw: unknown,
  pidAlive: (pid: number) => boolean = defaultProcessAlive,
): FastRunnerState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<FastRunnerState>;
  if (s.schemaVersion !== 1) return null;
  if (typeof s.pid !== 'number' || typeof s.port !== 'number') return null;
  if (typeof s.deviceId !== 'string' || typeof s.bundleId !== 'string') return null;
  // The phone target chooses the host every request goes to: only a valid one for this device is adopted.
  if (s.physical !== undefined && parseIosPhysicalTarget(s.physical)?.hardwareUdid !== s.deviceId)
    return null;
  if (!pidAlive(s.pid)) return null;
  return s as FastRunnerState;
}

// GH #383 (review amendment): lenient one-shot parse of the pre-#383 legacy
// /tmp state. protocolVersion is synthesized to 0 ("pre-protocol") — the
// health gate then classifies the live runner 'legacy' → reap → relaunch,
// which is exactly the transparent-upgrade path. Never trusted beyond
// pid/port/deviceId.
export function parseLegacyRunnerState(
  raw: unknown,
  pidAlive: (pid: number) => boolean = defaultProcessAlive,
): FastRunnerState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as { pid?: unknown; port?: unknown; deviceId?: unknown; bundleId?: unknown };
  if (typeof s.pid !== 'number' || typeof s.port !== 'number') return null;
  if (typeof s.deviceId !== 'string') return null;
  if (!pidAlive(s.pid)) return null;
  return {
    schemaVersion: 1,
    pid: s.pid,
    port: s.port,
    deviceId: s.deviceId,
    bundleId: typeof s.bundleId === 'string' ? s.bundleId : '',
    startedAt: '',
    protocolVersion: 0,
  };
}

// GH #383: lazy per-device adoption replaces the import-time /tmp load. A
// respawned bridge worker rediscovers a live runner the first time it knows
// which device it is talking to (ensureRunnerForCommand / session health /
// startFastRunner / stopFastRunner). Invalid or dead persisted state is
// deleted on sight. Falls back to the legacy /tmp file ONCE so a live
// pre-upgrade runner is discovered rather than orphaned (review amendment);
// a dead legacy file is garbage and is removed immediately.
export function adoptPersistedFastRunnerState(deviceId: string | undefined): void {
  if (runnerState || hasLiveRunnerProcess() || !deviceId) return;
  const path = iosStatePath(deviceId);
  const raw = readJsonStateFile(path);
  if (raw !== null) {
    const parsed = parsePersistedRunnerState(raw);
    if (!parsed) {
      deleteStateFile(path);
      return;
    }
    runnerState = parsed;
    quiescenceAnnouncementPending = true;
    return;
  }
  const legacy = readLegacyTmpState('ios');
  if (legacy === null) return;
  const parsedLegacy = parseLegacyRunnerState(legacy);
  if (!parsedLegacy) {
    cleanupLegacyTmpState();
    return;
  }
  if (parsedLegacy.deviceId === deviceId) {
    runnerState = parsedLegacy;
    quiescenceAnnouncementPending = true;
  }
}

export function getFastRunnerState(): FastRunnerState | null {
  return runnerState;
}

export interface FastRunnerCommandAuthority {
  pid: number;
  port: number;
  deviceId: string;
  statePath: string;
  provenance: 'spawned' | 'adopted';
}

export function captureFastRunnerCommandAuthority(): FastRunnerCommandAuthority | null {
  if (!runnerState) return null;
  return {
    pid: runnerState.pid,
    port: runnerState.port,
    deviceId: runnerState.deviceId,
    statePath: iosStatePath(runnerState.deviceId),
    provenance: runnerProcess?.pid === runnerState.pid ? 'spawned' : 'adopted',
  };
}

/**
 * Test-only seam: inject a fake runner state so callers (e.g. runIOS)
 * can be unit-tested without spawning xcodebuild. Production code must
 * never call this.
 */
export function _setRunnerStateForTest(state: FastRunnerState | null): void {
  _setFastRunnerStateForTest(state);
}

export function isFastRunnerAvailable(): boolean {
  if (!runnerState) return false;
  try {
    process.kill(runnerState.pid, 0);
    return true;
  } catch {
    /* process dead */
  }
  clearStateFile();
  return false;
}

// --- Build-vs-spawn decision (pure, testable without xcodebuild) ---

interface RunnerXcodebuildArgsOptions {
  projectPath: string;
  scheme: string;
  deviceId: string;
  derivedDataPath: string;
  onlyTesting: string;
  hasBuiltTestProduct: boolean;
}

export interface RunnerStartStep {
  action: 'build-for-testing' | 'test-without-building';
  args: string[];
}

/**
 * Decide the ordered xcodebuild invocations that start the runner.
 *
 * `test-without-building` is the fast steady-state launch, but it requires a
 * prior `build-for-testing` to have produced a .xctestrun. On a fresh machine
 * that artifact is absent (build/ is gitignored), so the cold path builds it
 * first and then launches warm — making the runner self-install on first use
 * (D1219 follow-up). GH #424: a bare `xcodebuild test` never writes a
 * .xctestrun, so the previous single-invocation cold path left the runner
 * permanently "not prebuilt" and every runner death cost another multi-minute
 * cold build. The build step carries no -only-testing so it produces the same
 * artifact as the documented manual prebuild.
 */
export function resolveRunnerStartPlan(opts: RunnerXcodebuildArgsOptions): RunnerStartStep[] {
  const common = [
    '-project',
    opts.projectPath,
    '-scheme',
    opts.scheme,
    '-destination',
    `platform=iOS Simulator,id=${opts.deviceId}`,
    '-derivedDataPath',
    opts.derivedDataPath,
  ];
  const launch: RunnerStartStep = {
    action: 'test-without-building',
    args: ['test-without-building', ...common, `-only-testing:${opts.onlyTesting}`],
  };
  if (opts.hasBuiltTestProduct) return [launch];
  return [{ action: 'build-for-testing', args: ['build-for-testing', ...common] }, launch];
}

/** True when a prior build-for-testing left a .xctestrun under DerivedData. */
export function hasBuiltTestProduct(derivedDataPath: string): boolean {
  try {
    const productsDir = join(derivedDataPath, 'Build', 'Products');
    if (!existsSync(productsDir)) return false;
    return readdirSync(productsDir).some((entry) => entry.endsWith('.xctestrun'));
  } catch {
    return false;
  }
}

/** #210: the DerivedData path the runner builds into — used to check hasBuiltTestProduct before auto-spawn. */
export function derivedDataPathForRunner(physical?: Pick<IosPhysicalTarget, 'teamId'>): string {
  return physical
    ? physicalDerivedDataPath(FAST_RUNNER_PROJECT, physical.teamId)
    : join(FAST_RUNNER_PROJECT, 'build', 'DerivedData');
}

function runnerResultBundleDirs(physical?: Pick<IosPhysicalTarget, 'teamId'>): string[] {
  const dirs = iosRunnerResultBundleDirs(getPluginVersion(), derivedDataPathForRunner());
  return physical ? [...dirs, join(derivedDataPathForRunner(physical), 'Logs', 'Test')] : dirs;
}

// XCTest's own session log records the text of fields it queries, typed values included.
export function removeRunnerResultBundles(dirs = runnerResultBundleDirs()): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

// GH #418 (review amendment): DerivedData is plugin-checkout-scoped while the
// device lock is UDID-scoped, so two projects sharing this checkout could race
// invalidate-vs-build. mkdir is atomic — it is the mutex. Fail-open on fs
// errors (never block a legit session); stale takeover after 15 min.
const REBUILD_LOCK_DIR = join(FAST_RUNNER_PROJECT, 'build', '.rebuild-lock');
const REBUILD_LOCK_STALE_MS = 15 * 60_000;

export function acquireRunnerRebuildLock(): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(REBUILD_LOCK_DIR, { recursive: false });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return true; // fail-open
      try {
        const age = Date.now() - statSync(REBUILD_LOCK_DIR).mtimeMs;
        if (age < REBUILD_LOCK_STALE_MS) return false;
        rmSync(REBUILD_LOCK_DIR, { recursive: true, force: true });
      } catch {
        return true; // fail-open
      }
    }
  }
  return false;
}

export function releaseRunnerRebuildLock(): void {
  try {
    rmSync(REBUILD_LOCK_DIR, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

// GH #418 (review amendment): at most ONE commands-triggered cold rebuild per
// plugin version — a genuinely-broken checkout must not loop multi-minute
// builds on every open. Lives in build/ (sibling of DerivedData) so the
// invalidation itself can't erase it.
const REBUILD_BUDGET_FILE = join(FAST_RUNNER_PROJECT, 'build', 'commands-rebuild.json');

export const runnerRebuildBudget = {
  alreadyRebuiltFor(pluginVersion: string): boolean {
    try {
      const parsed = JSON.parse(readFileSync(REBUILD_BUDGET_FILE, 'utf8')) as {
        pluginVersion?: string;
      };
      return parsed.pluginVersion === pluginVersion;
    } catch {
      return false;
    }
  },
  recordRebuild(pluginVersion: string): void {
    try {
      mkdirSync(join(FAST_RUNNER_PROJECT, 'build'), { recursive: true });
      writeFileSync(
        REBUILD_BUDGET_FILE,
        JSON.stringify({ pluginVersion, at: new Date().toISOString() }),
      );
    } catch {
      /* fail-open */
    }
  },
  reset(pluginVersion: string): void {
    try {
      const parsed = JSON.parse(readFileSync(REBUILD_BUDGET_FILE, 'utf8')) as {
        pluginVersion?: string;
      };
      if (parsed.pluginVersion === pluginVersion) {
        rmSync(REBUILD_BUDGET_FILE, { force: true });
      }
    } catch {
      /* already absent or unreadable */
    }
  },
};

export function markStalePrebuiltRunner(): void {
  const pluginVersion = getPluginVersion();
  if (runnerState?.provenance !== 'prebuilt' || pluginVersion === null) return;
  try {
    markPrebuiltRunnerStale(pluginVersion, 'ios');
  } catch {
    /* fail-open: the rebuild budget still bounds cold rebuilds */
  }
}

export function resetRunnerRebuildBudgetForCurrentPlugin(): void {
  const pluginVersion = getPluginVersion();
  if (pluginVersion !== null) runnerRebuildBudget.reset(pluginVersion);
}

// GH #382: a one-line note ("downloaded prebuilt runner (~4 MB)" / "prebuilt
// runner unavailable ...; building locally") set while startFastRunner resolves
// artifacts. Consumed by the open / mid-flow dispatch paths and attached as a
// meta.note. Mirrors the Android pendingUpgradeNote discipline: the consumer must
// discard it on a failed start so a stale note never leaks onto a later result.
let pendingFastRunnerArtifactNote: string | undefined;

export function consumePendingFastRunnerArtifactNote(): string | undefined {
  const note = pendingFastRunnerArtifactNote;
  pendingFastRunnerArtifactNote = undefined;
  return note;
}

// HONEST_HITTABLE is compiled into the artifact's /health capabilities — its
// absence on a healthy probe is the only artifact-truthful signal that the
// binary predates #395 (protocol/commands are unchanged and runnerVersion is
// env-passed at launch, so every other gate passes). A missing capabilities
// list means the artifact predates capability enumeration entirely and is
// stale for the same reason. Advisory only: a forced rebuild here would break
// the no-silent-multi-minute-xcodebuild contract.
let staleHittableWarned = false;

export function _resetStaleHittableWarnForTest(): void {
  staleHittableWarned = false;
}

function noteStaleHittableArtifact(capabilities: string[] | undefined): void {
  if (staleHittableWarned || (capabilities ?? []).includes('HONEST_HITTABLE')) return;
  if (pendingFastRunnerArtifactNote !== undefined) return;
  staleHittableWarned = true;
  pendingFastRunnerArtifactNote =
    'runner artifact predates honest hittable (#395): snapshot hittable values are stale ' +
    '(always false) — delete packages/qaren-ios-runner/build/DerivedData and re-run, ' +
    'or upgrade the plugin.';
}

// --- Lifecycle ---

/**
 * GH#202: only adopt an existing runner when it is bound to the SAME
 * simulator. The state file path is a fixed constant shared across projects,
 * so a stale state from another project (different deviceId) must never be
 * reused — that would drive the wrong simulator.
 */
export function shouldReuseRunner(state: FastRunnerState | null, deviceId: string): boolean {
  const authority = runnerAuthorityFromEnvironment(false);
  return (
    state !== null &&
    state.deviceId === deviceId &&
    authority !== null &&
    state.sessionId === authority.sessionId &&
    state.claimEpoch === authority.claimEpoch &&
    typeof state.capability === 'string' &&
    state.capability.length >= 32
  );
}

interface RunnerAuthority {
  instanceId: string;
  sessionId: string;
  claimEpoch: number;
  capability: string;
}

function runnerAuthorityFromEnvironment(required: boolean): RunnerAuthority | null {
  const lease = leaseFromEnvironment();
  if (!lease) {
    if (!required) return null;
    throw new Error(DEVICE_LEASE_REQUIRED);
  }
  return {
    instanceId: randomUUID(),
    sessionId: lease.sessionId,
    claimEpoch: lease.claimEpoch,
    capability: randomBytes(32).toString('base64url'),
  };
}

export function buildRunnerAuthorityEnv(authority: RunnerAuthority): Record<string, string> {
  const values: Record<string, string> = {
    RN_RUNNER_INSTANCE_ID: authority.instanceId,
    RN_RUNNER_SESSION_ID: authority.sessionId,
    RN_RUNNER_CLAIM_EPOCH: String(authority.claimEpoch),
    RN_RUNNER_CAPABILITY: authority.capability,
  };
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => [
      [key, value],
      [`TEST_RUNNER_${key}`, value],
    ]),
  );
}

function buildRunnerTargetEnv(deviceId: string, appId: string): Record<string, string> {
  return {
    RN_RUNNER_DEVICE_ID: deviceId,
    TEST_RUNNER_RN_RUNNER_DEVICE_ID: deviceId,
    RN_RUNNER_APP_ID: appId,
    TEST_RUNNER_RN_RUNNER_APP_ID: appId,
  };
}

// GH #383 (device-caught): xcodebuild only forwards TEST_RUNNER_-prefixed env
// vars to the XCUITest process (prefix stripped), so the plain var alone never
// reaches RunnerEnv.pluginVersion(). Keep both forms — plain for any direct
// launch path, TEST_RUNNER_ for xcodebuild test.
export function buildRunnerVersionEnv(pluginVersion: string | null): Record<string, string> {
  if (pluginVersion === null) return {};
  return {
    RN_PLUGIN_VERSION: pluginVersion,
    TEST_RUNNER_RN_PLUGIN_VERSION: pluginVersion,
  };
}

// xcodebuild only forwards TEST_RUNNER_-prefixed env vars to the XCUITest
// process (prefix stripped). Keep the plain form for any direct launch path.
export function buildRunnerPortEnv(port: number): Record<string, string> {
  const value = String(port);
  return {
    RN_FAST_RUNNER_PORT: value,
    TEST_RUNNER_RN_FAST_RUNNER_PORT: value,
  };
}

export function buildRunnerAttachOnlyEnv(attachOnly: boolean): Record<string, string> {
  const value = attachOnly ? '1' : '0';
  return {
    RN_RUNNER_ATTACH_ONLY: value,
    TEST_RUNNER_RN_RUNNER_ATTACH_ONLY: value,
  };
}

/**
 * xcodebuild strips TEST_RUNNER_ while forwarding values to XCUITest. Mirror
 * the compile-gated deterministic fault onto that launch contract; released
 * runner binaries contain no matching branch.
 */
export function buildRunnerTestFaultEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const value = env.TEST_RUNNER_RN_FAST_RUNNER_TEST_FAULT ?? env.RN_FAST_RUNNER_TEST_FAULT;
  if (!value) return {};
  return {
    RN_FAST_RUNNER_TEST_FAULT: value,
    TEST_RUNNER_RN_FAST_RUNNER_TEST_FAULT: value,
  };
}

let runnerTestFaultForwarded = false;

/**
 * GH #424: run a build-phase xcodebuild (build-for-testing) to completion.
 * Unlike the launch invocation it exits on its own and emits no READY marker,
 * so success is exit code 0 — the .xctestrun it writes is what makes every
 * later start warm.
 */
function runXcodebuildToExit(args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('xcodebuild', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrTail = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(
        new Error(
          `xcodebuild ${args[0]} did not complete within ${timeoutMs / 1000}s (cold build — first run compiles the runner)`,
        ),
      );
    }, timeoutMs);
    child.stderr!.setEncoding('utf-8');
    child.stderr!.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(isAbort(err) ? err : new Error(`Failed to spawn xcodebuild: ${err.message}`));
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `xcodebuild ${args[0]} failed (code ${code})${stderrTail ? `: ${stderrTail.trim()}` : ''}`,
          ),
        );
    });
  });
}

export function resolveRunnerRequestedPort(explicitPort?: number): number {
  // Simulator listeners bind in the host network namespace and may occupy an
  // IPv6 wildcard while a 127.0.0.1 IPv4 probe still reports the same number
  // free. Defaulting to NWListener's port 0 is the only race- and
  // address-family-safe allocation when multiple simulators have live runners.
  // The READY handshake reports the actual assigned port back to the client.
  return explicitPort ?? 0;
}

export interface FastRunnerStartOptions {
  forceLocalBuild?: boolean;
  attachOnly?: boolean;
  // performance.now() ms by which the start's wait ends, whatever its stage windows say.
  readyDeadline?: number;
  // AI-523: the caller restarts once after a missed window, so a window may end the start
  // while a restart still fits before readyDeadline; otherwise the start keeps the time.
  restartable?: boolean;
  // A physical iPhone: its own signed build, its tunnel address, and attach-only to the CLI's app process.
  physical?: IosPhysicalTarget;
}

// A start that missed its window returns what QaReN saw of it; any other failure is logged.
export async function ensureFastRunner(
  deviceId: string,
  bundleId: string,
  opts: FastRunnerStartOptions = {},
): Promise<RunnerStartReport | undefined> {
  const liveness = await probeFastRunnerLiveness();
  if (liveness === 'alive') return;
  if (liveness === 'stale') {
    await reapStaleFastRunner();
  }
  try {
    await startFastRunner(deviceId, bundleId, undefined, opts);
  } catch (err) {
    if (err instanceof RunnerArtifactMismatchError || err instanceof IosRunnerSigningError)
      throw err;
    console.error(
      `Fast runner auto-start failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (err instanceof RunnerStartTimeoutError) return err.report;
  }
}

// The CLI's build deadline ends the build entry's process group, xcodebuild included, before this.
const PHYSICAL_BUILD_CEILING_MS = 7_200_000;
const XCODE_VERSION_TIMEOUT_MS = 30_000;

async function readXcodeFingerprint(): Promise<string | undefined> {
  try {
    const read = await runXcodebuildCapturing(['-version'], XCODE_VERSION_TIMEOUT_MS);
    const text = read.output.trim();
    return read.code === 0 && text !== '' ? text : undefined;
  } catch (error) {
    if (isAbort(error)) throw error;
    return undefined;
  }
}

/**
 * The phone runner's signed build for a team, run by the CLI before the session core starts
 * (runners/ios-physical-build.ts); the session only launches what this leaves.
 */
export async function preparePhysicalRunner(
  physical: Pick<IosPhysicalTarget, 'teamId' | 'runnerBundleId'>,
  now: () => number = Date.now,
): Promise<PhysicalRunnerBuildStatus> {
  const projectPath = join(FAST_RUNNER_PROJECT, 'QarenIosRunner', 'QarenIosRunner.xcodeproj');
  if (!existsSync(projectPath)) {
    const hint = legacyNativeRunnerDirHint('qaren-ios-runner');
    throw new Error(
      `QarenIosRunner.xcodeproj not found at ${projectPath}.${hint ? ` ${hint}` : ''}`,
    );
  }
  const derivedDataPath = derivedDataPathForRunner(physical);
  // Every run signed by this team shares its DerivedData, and the simulator rebuild takes the same
  // lock. Waiting is bounded by the CLI's build deadline; the build that held it is then reused.
  while (!acquireRunnerRebuildLock()) await cancellableSleep(PHYSICAL_BUILD_LOCK_POLL_MS);
  try {
    return await ensureTeamRunner(physical, projectPath, derivedDataPath, now);
  } finally {
    releaseRunnerRebuildLock();
  }
}

/** The CLI's cleanup after a run whose core could not remove its own XCTest results. */
export function removeTeamRunnerResults(teamId: string): RunnerResultsRemoval {
  return removePhysicalRunnerResults(FAST_RUNNER_PROJECT, teamId);
}

const PHYSICAL_BUILD_LOCK_POLL_MS = 500;

async function ensureTeamRunner(
  physical: Pick<IosPhysicalTarget, 'teamId' | 'runnerBundleId'>,
  projectPath: string,
  derivedDataPath: string,
  now: () => number,
): Promise<PhysicalRunnerBuildStatus> {
  const xcode = await readXcodeFingerprint();
  return ensurePhysicalRunnerBuilt({
    project: { projectPath, scheme: QAREN_IOS_RUNNER_SCHEME, derivedDataPath },
    teamId: physical.teamId,
    runnerBundleIds: [physical.runnerBundleId, physicalRunnerTestBundleId(physical.runnerBundleId)],
    runnerVersion: getPluginVersion() ?? undefined,
    xcode,
    now: now(),
    hasTestProduct: () => hasBuiltTestProduct(derivedDataPath),
    run: (args) => runXcodebuildCapturing(args, PHYSICAL_BUILD_CEILING_MS),
  });
}

export async function startFastRunner(
  deviceId: string,
  bundleId: string,
  port?: number,
  opts: FastRunnerStartOptions = {},
): Promise<FastRunnerState> {
  throwIfCancelled();
  const physical = opts.physical;
  if (physical && physical.hardwareUdid !== deviceId)
    throw new Error('the physical iPhone runner was asked to start for another device');
  if (!runnerState) assertRunnerDriverExited();
  adoptPersistedFastRunnerState(deviceId);
  if (shouldReuseRunner(runnerState, deviceId)) return runnerState!;
  if (runnerState) await stopFastRunner(deviceId);
  const authority = runnerAuthorityFromEnvironment(true)!;

  const desired = resolveRunnerRequestedPort(port);

  const projectPath = join(FAST_RUNNER_PROJECT, 'QarenIosRunner', 'QarenIosRunner.xcodeproj');
  if (!existsSync(projectPath)) {
    const hint = legacyNativeRunnerDirHint('qaren-ios-runner');
    throw new Error(
      `QarenIosRunner.xcodeproj not found at ${projectPath}.${hint ? ` ${hint}` : ''}`,
    );
  }

  // Released prebuilt runners are simulator builds; a phone's runner is always built and signed here.
  const artifacts = physical
    ? {
        provenance: 'build-local' as const,
        derivedDataPath: derivedDataPathForRunner(physical),
        note: undefined,
      }
    : await resolveIosRunnerArtifacts(
        getPluginVersion(),
        derivedDataPathForRunner(),
        undefined,
        opts.forceLocalBuild,
      );
  throwIfCancelled();
  const derivedDataPath = artifacts.derivedDataPath;
  if (artifacts.note) pendingFastRunnerArtifactNote = artifacts.note;
  if (physical && !hasBuiltTestProduct(derivedDataPath))
    throw new Error(physicalRunnerNotBuiltMessage(physical.teamId));
  const plan: RunnerStartStep[] = physical
    ? [
        {
          action: 'test-without-building',
          args: physicalRunnerLaunchArgs({
            projectPath,
            scheme: QAREN_IOS_RUNNER_SCHEME,
            derivedDataPath,
            onlyTesting: QAREN_IOS_RUNNER_ONLY_TESTING,
            hardwareUdid: physical.hardwareUdid,
          }),
        },
      ]
    : resolveRunnerStartPlan({
        projectPath,
        scheme: QAREN_IOS_RUNNER_SCHEME,
        deviceId,
        derivedDataPath,
        onlyTesting: QAREN_IOS_RUNNER_ONLY_TESTING,
        hasBuiltTestProduct: hasBuiltTestProduct(derivedDataPath),
      });

  for (const step of plan.slice(0, -1)) {
    await runXcodebuildToExit(step.args, BUILD_READY_TIMEOUT_MS);
    if (!hasBuiltTestProduct(derivedDataPath)) {
      throw new Error(
        `xcodebuild ${step.action} completed but left no .xctestrun under ${derivedDataPath}/Build/Products — unexpected DerivedData layout`,
      );
    }
  }
  const launch = plan[plan.length - 1];
  const preparation = prepareReader(bundleId);
  const fixture = preparation ? await preparation : undefined;
  const runnerTestFaultEnv = runnerTestFaultForwarded ? {} : buildRunnerTestFaultEnv(process.env);

  // A hard-killed core leaves its bundle: the CLI's cleanup removes an iPhone's
  // (runners/ios-physical-build.ts), a simulator's stays until this next launch.
  removeRunnerResultBundles(runnerResultBundleDirs(physical));
  const takeStart = await prepareRunnerStart('Fast runner');
  const signal = cancellationSignal();
  const hardDeadline = opts.readyDeadline ?? Infinity;
  const readyMs = Math.min(READY_TIMEOUT_MS, hardDeadline - performance.now());
  if (!(readyMs > 0)) throw new Error('Fast runner readiness deadline elapsed');
  assertRunnerDriverExited();
  return new Promise((resolve, reject) => {
    takeStart();
    const child = spawn('xcodebuild', launch.args, {
      env: {
        ...process.env,
        ...buildRunnerPortEnv(desired),
        ...buildRunnerVersionEnv(getPluginVersion()),
        // A phone's app is the CLI's to launch; the runner only ever attaches to its proven process.
        ...buildRunnerAttachOnlyEnv(opts.attachOnly === true || physical !== undefined),
        ...buildRunnerQuiescenceEnv(process.env),
        ...buildRunnerAuthorityEnv(authority),
        ...buildRunnerTargetEnv(deviceId, bundleId),
        ...(physical ? buildRunnerPhysicalEnv(physical) : {}),
        ...runnerTestFaultEnv,
        ...fixture?.ios,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    runnerProcess = child;
    runnerProcessDeviceId = deviceId;
    if (child.pid !== undefined) runnerDriverObserver?.(child.pid);
    runnerLaunchCount += 1;
    runnerOutputTail = '';
    runnerMarkers = noRunnerMarkers();
    runnerMarkerLines = { stdout: '', stderr: '' };
    lastRunnerCommand = null;
    lastRunnerPostMortem = null;
    const launchedAt = performance.now();
    let testStartedAt: number | undefined;
    // A window that ends with no restart left gives the start the time up to hardDeadline, once.
    let extended = false;
    let windowMissed = false;
    let resolved = false;
    let timer: NodeJS.Timeout;
    // Kept apart from the post-mortem tail, which a private run withholds, and never reported verbatim.
    let launchOutput = '';
    const seen = (now: number) => ({
      stage: testStartedAt === undefined ? ('xctest' as const) : ('listener' as const),
      ...(testStartedAt === undefined
        ? {}
        : { testStartMs: Math.round(testStartedAt - launchedAt) }),
      waitedMs: Math.round(now - launchedAt),
    });
    const expire = (): void => {
      if (resolved) return;
      if (signal?.aborted) {
        resolved = true;
        reject(signal.reason);
        return;
      }
      const now = performance.now();
      const restart = opts.restartable === true && hardDeadline - now >= RESTART_RESERVE_MS;
      if (!restart && !extended && Number.isFinite(hardDeadline) && hardDeadline > now) {
        extended = true;
        windowMissed = true;
        timer = setTimeout(expire, hardDeadline - now);
        return;
      }
      resolved = true;
      cancelStartingRunner(child);
      reject(new RunnerStartTimeoutError({ ...seen(now), restart }));
    };
    timer = setTimeout(expire, readyMs);
    // The listener's window starts when XCTest has started the runner's test.
    const parser = createReadySignalParser(() => {
      if (resolved) return;
      testStartedAt = performance.now();
      clearTimeout(timer);
      extended = false;
      timer = setTimeout(
        expire,
        Math.max(0, Math.min(READY_TIMEOUT_MS, hardDeadline - testStartedAt)),
      );
    });

    const handleChunk = (chunk: string, stream: 'stdout' | 'stderr'): void => {
      appendRunnerOutput(stream, chunk);
      if (physical && !resolved) launchOutput = (launchOutput + chunk).slice(-16_000);
      if (resolved) return;
      if (signal?.aborted) {
        resolved = true;
        clearTimeout(timer);
        reject(signal.reason);
        return;
      }
      const result = parser.feed(chunk);
      if (!result) return;
      resolved = true;
      clearTimeout(timer);
      if ('error' in result) {
        reject(new Error(`Fast runner failed to start: ${result.error}`));
        return;
      }
      const state: FastRunnerState = {
        schemaVersion: 1,
        port: result.port,
        pid: child.pid!,
        deviceId,
        bundleId,
        startedAt: new Date().toISOString(),
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        ...(getPluginVersion() !== null ? { runnerVersion: getPluginVersion()! } : {}),
        provenance: artifactProvenanceToState(artifacts.provenance),
        ...(result.quiescence !== undefined ? { quiescence: result.quiescence } : {}),
        ...authority,
        ...(physical ? { physical } : {}),
      };
      const processBirth = readProcessBirth(child.pid!);
      if (!processBirth) {
        cancelStartingRunner(child);
        reject(
          new Error(
            'PROCESS_BIRTH_UNAVAILABLE: native runner process identity could not be proven',
          ),
        );
        return;
      }
      state.processBirth = processBirth.token;
      runnerState = state;
      if (Object.keys(runnerTestFaultEnv).length > 0) runnerTestFaultForwarded = true;
      quiescenceAnnouncementPending = true;
      try {
        writeJsonStateFileAtomic(iosStatePath(deviceId), state);
      } catch {
        /* ignore */
      }
      cleanupLegacyTmpState();
      console.error(
        `Fast runner ready after ${seconds(performance.now() - launchedAt)} s (${testStartedAt === undefined ? 'no runner test start seen' : `runner test started after ${seconds(testStartedAt - launchedAt)} s`})`,
      );
      resolve(state);
    };

    child.stdout!.setEncoding('utf-8');
    child.stdout!.on('data', (chunk: string) => handleChunk(chunk, 'stdout'));

    child.stderr!.setEncoding('utf-8');
    child.stderr!.on('data', (chunk: string) => handleChunk(chunk, 'stderr'));

    child.on('error', (err) => {
      resolved = true;
      clearTimeout(timer);
      if (runnerProcess === child) {
        clearStateFile();
      }
      reject(isAbort(err) ? err : new Error(`Failed to spawn xcodebuild: ${err.message}`));
    });

    child.on('exit', (code, signal) => {
      // AI-523: a driver that ends by itself while its start waits past a window keeps the facts.
      const ended = !resolved && windowMissed ? seen(performance.now()) : undefined;
      const signing = physical && !resolved ? signingFailureCause(launchOutput) : undefined;
      resolved = true;
      lastRunnerPostMortem = {
        available: true,
        provenance: 'spawned',
        lastCommand: lastRunnerCommand,
        exitCode: code,
        signal,
        outputTail: runnerOutputTail,
      };
      if (runnerProcess === child) {
        clearStateFile();
      }
      clearTimeout(timer);
      reject(
        signing
          ? new IosRunnerSigningError(signing, physical!.teamId)
          : ended
            ? new RunnerStartTimeoutError({ ...ended, restart: true, ended: true })
            : new Error(
                `xcodebuild exited unexpectedly (code ${code}, signal ${signal ?? 'none'})`,
              ),
      );
    });
  });
}

/** GH #629: launches observed so far — sample across a start to prove one ran. */
export function getRunnerLaunchCount(): number {
  return runnerLaunchCount;
}

// A failed launch must exit before retry; never kill XCTest helpers during initialization.
export async function awaitSpawnedRunnerExit(
  graceMs = 5000,
  expectedLaunchCount?: number,
): Promise<boolean> {
  // A concurrent successful launch belongs to its caller.
  if (runnerState) return false;
  if (expectedLaunchCount !== undefined && runnerLaunchCount !== expectedLaunchCount) return false;
  const launchCount = runnerLaunchCount;
  if (runnerProcess) cancelStartingRunner(runnerProcess);
  const exited = await awaitChildExit(runnerProcess, graceMs);
  return exited && runnerLaunchCount === launchCount && !runnerState;
}

export async function awaitChildExit(child: ChildProcess | null, graceMs = 5000): Promise<boolean> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise<boolean>((resolve) => {
    const backstop = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, graceMs);
    const onExit = (): void => {
      clearTimeout(backstop);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

// Adopt before teardown so recovery closes the persisted runner too.
export async function stopFastRunner(deviceId?: string, signal?: AbortSignal): Promise<void> {
  adoptPersistedFastRunnerState(deviceId);
  if (!runnerState && runnerProcess) {
    if (deviceId && runnerProcessDeviceId !== deviceId) {
      throw new Error(
        'RUNNER_ADOPTION_REQUIRED: initializing iOS runner belongs to another device',
      );
    }
    cancelStartingRunner(runnerProcess);
    if (!(await awaitChildExit(runnerProcess, 30_000))) {
      throw new Error('RUNNER_ADOPTION_REQUIRED: iOS runner initialization has not settled');
    }
  }
  await reapStaleFastRunner({ signal });
}

// Mirrors RN_FAST_RUNNER_APP_BUNDLE_ID in QarenIosRunner.xcodeproj.
export const RUNNER_HOST_BUNDLE_ID = 'dev.lykhoyda.rndevagent.fastrunner';

// The UI-test host app outlives its xcodebuild parent; the next admission would read it as a foreign driver.
export async function terminateRunnerHost(deviceId?: string): Promise<void> {
  if (!deviceId || !isIosSimulatorUdid(deviceId)) return;
  await promisify(execFile)('xcrun', ['simctl', 'terminate', deviceId, RUNNER_HOST_BUNDLE_ID], {
    timeout: 10_000,
  }).catch((error: { stderr?: unknown }) => {
    if (!/found nothing to terminate/.test(String(error?.stderr ?? ''))) throw error;
  });
}

export const RUNNER_TEST_BUNDLE_ID = `${RUNNER_HOST_BUNDLE_ID}.uitests.xctrunner`;
const runnerDataContainers = new Map<string, string>();

export async function captureRunnerScreenshot(
  deviceId: string,
  appId: string,
  destination: string,
): Promise<boolean> {
  if (!isIosSimulatorUdid(deviceId)) return false;
  try {
    const result = await runIOS({
      command: 'screenshot',
      bundleId: appId,
      deviceId,
      qaReadOnly: true,
    });
    if (result.isError) return false;
    const relative = (JSON.parse(result.content[0].text) as { data?: { message?: unknown } }).data
      ?.message;
    if (typeof relative !== 'string' || !/^tmp\/screenshot-\d+\.png$/.test(relative)) return false;
    let container = runnerDataContainers.get(deviceId);
    if (!container) {
      const { stdout } = await promisify(execFile)(
        'xcrun',
        ['simctl', 'get_app_container', deviceId, RUNNER_TEST_BUNDLE_ID, 'data'],
        { timeout: 10_000 },
      );
      container = stdout.trim();
      runnerDataContainers.set(deviceId, container);
    }
    const source = join(container, relative);
    try {
      copyFileSync(source, destination);
    } finally {
      rmSync(source, { force: true });
    }
    return statSync(destination).size > 0;
  } catch {
    runnerDataContainers.delete(deviceId);
    return false;
  }
}

export function clearFastRunnerAfterVerifiedStop(binding: Record<string, unknown>): void {
  const expected = {
    pid: Number(binding.pid),
    processBirth: String(binding.processBirth ?? ''),
    instanceId: String(binding.instanceId ?? ''),
    deviceId: String(binding.deviceId ?? ''),
  };
  if (
    !Number.isSafeInteger(expected.pid) ||
    !expected.processBirth ||
    !expected.instanceId ||
    !expected.deviceId
  ) {
    throw new Error('RUNNER_ADOPTION_REQUIRED: verified runner identity is incomplete');
  }
  const path = iosStatePath(expected.deviceId);
  const persisted = readJsonStateFile<Partial<FastRunnerState>>(path);
  const identityMatches = (observed: Partial<FastRunnerState>): boolean =>
    observed.pid === expected.pid &&
    observed.processBirth === expected.processBirth &&
    observed.instanceId === expected.instanceId &&
    observed.deviceId === expected.deviceId;
  if (
    (runnerState && !identityMatches(runnerState)) ||
    (persisted && !identityMatches(persisted))
  ) {
    throw new Error('RUNNER_ADOPTION_REQUIRED: local runner identity changed before cleanup');
  }
  if (runnerProcess?.pid !== undefined && runnerProcess.pid !== expected.pid) {
    throw new Error('RUNNER_ADOPTION_REQUIRED: local runner process changed before cleanup');
  }
  assertRunnerDriverExited();
  runnerState = null;
  runnerProcess = null;
  lastKnownCapabilities = [];
  if (persisted !== null) deleteStateFile(path);
}

// iOS coordinate swipes use the drag command; the Swift swipe case is tvOS-only.

interface FastRunnerResponse {
  ok: boolean;
  error?: string;
  hint?: string;
  [key: string]: unknown;
}

// What happened to a drag's requested end hold, decided after the readiness check.
export type DragEndHold = 'none' | 'unsupported' | `${number}ms`;

export async function fastSwipe(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs?: number,
  bundleId?: string,
  qaContext?: QaDispatchContext,
  deviceId?: string,
  endHoldMs?: number,
  onEndHold?: (endHold: DragEndHold) => void,
): Promise<FastRunnerResponse> {
  if (qaContext) await requireQaFastRunner(qaContext, bundleId, deviceId);
  const body: Record<string, unknown> = { command: 'drag', x: x1, y: y1, x2, y2 };
  if (durationMs != null) body.durationMs = durationMs;
  // An older runner ignores an unknown field and would fling, so the hold is sent only to one that lists it.
  if (endHoldMs === undefined) onEndHold?.('none');
  else if (getFastRunnerCapabilities().includes(DRAG_END_HOLD_CAPABILITY)) {
    body.endHoldMs = endHoldMs;
    onEndHold?.(`${endHoldMs}ms`);
  } else onEndHold?.('unsupported');
  // Omitting appBundleId foregrounds the runner host and sends the drag to its blank screen.
  if (bundleId) body.appBundleId = bundleId;
  const authority = captureFastRunnerCommandAuthority();
  try {
    const resp = await postCommand(body, qaContext);
    checkQaNativeOutcome(
      qaContext,
      resp.error?.code,
      resp.data,
      resp.error?.reason,
      resp.error?.mutation,
    );
    if (qaContext && !resp.ok && resp.error?.code === 'RUNNER_TIMEOUT') {
      await containRunnerTimeout('drag', resp.error.message ?? 'RUNNER_TIMEOUT', authority);
      qaContext.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    }
    if (
      qaContext &&
      !resp.ok &&
      resp.error?.code === 'APP_ALERT_INTERRUPTION' &&
      resp.error.mutation === 'none'
    )
      qaContext.refuse('ACTION_OUTCOME_UNCERTAIN', 'alert-blocked');
    return resp as unknown as FastRunnerResponse;
  } catch (error) {
    throwIfCancelled();
    if (error instanceof QaDispatchError) throw error;
    if (qaContext) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('RUNNER_TIMEOUT'))
        await containRunnerTimeout('drag', message, authority);
      qaContext.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    }
    throw error;
  }
}

// --- Health check ---

export async function fastHealthCheck(): Promise<boolean> {
  if (!runnerState) return false;
  try {
    const result = await defaultHttpProbe(runnerState.port, 2000);
    return result.ok && result.status === 200 && result.bodyOk === true;
  } catch {
    throwIfCancelled();
    return false;
  }
}

// Liveness probes never signal a living process; shutdown belongs to reapStaleFastRunner.

export type FastRunnerLiveness = 'alive' | 'stale' | 'dead';

export interface StateSnapshot {
  pid: number;
  port: number;
  deviceId: string;
  bundleId: string;
  /** Learned from /health; the spawn-time stamp is only the bridge's own version. */
  protocolVersion?: number;
  instanceId?: string;
  sessionId?: string;
  claimEpoch?: number;
  processBirth?: string;
  physical?: IosPhysicalTarget;
}

export interface HttpProbeResult {
  ok: boolean;
  status: number;
  bodyOk?: boolean;
  wedged?: boolean;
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

export interface LivenessProbeDeps {
  /** Defaults to the module singleton. Tests inject a fake snapshot. */
  getState?: () => StateSnapshot | null;
  /** Defaults to `process.kill(pid, 0)` guard. */
  processAlive?: (pid: number) => boolean;
  /** Defaults to GET /health over IPv6 loopback with the timeout. */
  httpProbe?: (port: number, timeoutMs: number) => Promise<HttpProbeResult>;
  /** Called when probe discovers 'dead' state. Defaults to the real teardown. */
  clearState?: () => void;
  /** HTTP probe timeout in ms. Default: the greater of 2000 and the cut command's remaining budget. */
  timeoutMs?: number;
  /** GH #383: injected plugin version for hermetic tests; undefined → getPluginVersion(). */
  pluginVersion?: string | null;
}

export interface ReapDeps {
  getState?: () => StateSnapshot | null;
  processAlive?: (pid: number) => boolean;
  sendSignal?: (pid: number, sig: NodeJS.Signals) => void;
  matchesProcessBirth?: (expected: { pid: number; token: string }) => boolean;
  probeProcessBirth?: (pid: number) => ProcessBirthProbe;
  sleep?: (ms: number) => Promise<void>;
  clearState?: (expected: StateSnapshot) => void;
  /** Time to wait between SIGTERM and SIGKILL escalation. Default 500ms. */
  graceMs?: number;
  requestShutdown?: (state: StateSnapshot) => Promise<boolean>;
  /** Time to wait for the runner to exit after an accepted `shutdown`. Default 3000ms. */
  shutdownWaitMs?: number;
  signal?: AbortSignal;
}

// Ending the XCTest method lets XCTest close its automation session; signals mid-init crash SpringBoard.
async function requestRunnerShutdown(state: StateSnapshot): Promise<boolean> {
  if (runnerState?.pid !== state.pid || runnerState.port !== state.port) return false;
  try {
    const reply = await sendCommandOnce(state.port, { command: 'shutdown' }, 1_000);
    return reply.ok === true;
  } catch {
    return false;
  }
}

async function reapDelay(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await sleep(ms);
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener('abort', finish);
      resolve();
    };
    signal.addEventListener('abort', finish, { once: true });
    sleep(ms).then(finish, (error: unknown) => {
      signal.removeEventListener('abort', finish);
      reject(error);
    });
  });
}

// A phone's runner answers at its tunnel address; anything else is the simulator's loopback listener.
function runnerHostForPort(port: number): string {
  return runnerHttpHost(runnerState?.port === port ? runnerState.physical : undefined);
}

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function defaultHttpProbe(
  port: number,
  timeoutMs: number,
  capabilityOverride?: string,
): Promise<HttpProbeResult> {
  // Use the same host as the /command client (postCommand): IPv4 loopback on a simulator. The prior
  // [::1] here meant the health probe and the command channel could resolve to
  // different stacks, so a healthy IPv4 listener looked dead over IPv6.
  const url = `http://${runnerHostForPort(port)}:${port}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // fetchImpl (not bare fetch) so the _setFetchForTest seam covers the health
    // probe like every other client call — production default is globalThis.fetch.
    const capability =
      capabilityOverride ?? (runnerState?.port === port ? runnerState.capability : undefined);
    const res = await readerFetch(fetchImpl, url, {
      signal: controller.signal,
      headers: capability ? { authorization: `Bearer ${capability}` } : {},
    });
    if (!res.ok) return { ok: false, status: res.status };
    let bodyOk: boolean | undefined;
    let wedged = false;
    let protocolVersion: number | undefined;
    let runnerVersion: string | undefined;
    let capabilities: string[] | undefined;
    let commands: string[] | undefined;
    let instanceId: string | undefined;
    let sessionId: string | undefined;
    let claimEpoch: number | undefined;
    let deviceId: string | undefined;
    let appId: string | undefined;
    try {
      const body = (await res.json()) as {
        ok?: boolean;
        reason?: unknown;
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
      bodyOk = body.ok === true;
      wedged = body.reason === 'wedged';
      if (typeof body.protocolVersion === 'number') protocolVersion = body.protocolVersion;
      if (typeof body.runnerVersion === 'string') runnerVersion = body.runnerVersion;
      if (Array.isArray(body.capabilities)) {
        capabilities = body.capabilities.filter((c): c is string => typeof c === 'string');
      }
      if (Array.isArray(body.commands)) {
        commands = body.commands.filter((c): c is string => typeof c === 'string');
      }
      if (typeof body.instanceId === 'string') instanceId = body.instanceId;
      if (typeof body.sessionId === 'string') sessionId = body.sessionId;
      if (typeof body.claimEpoch === 'number') claimEpoch = body.claimEpoch;
      if (typeof body.deviceId === 'string') deviceId = body.deviceId;
      if (typeof body.appId === 'string') appId = body.appId;
    } catch {
      throwIfCancelled();
      bodyOk = false;
    }
    return {
      ok: true,
      status: res.status,
      bodyOk,
      ...(wedged ? { wedged } : {}),
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
      ...(runnerVersion !== undefined ? { runnerVersion } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(commands !== undefined ? { commands } : {}),
      ...(instanceId !== undefined ? { instanceId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(claimEpoch !== undefined ? { claimEpoch } : {}),
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(appId !== undefined ? { appId } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeFastRunnerAuthority(input: {
  port: number;
  capability: string;
  instanceId: string;
  sessionId: string;
  claimEpoch: number;
  deviceId: string;
  appId: string;
}): Promise<boolean> {
  try {
    const result = await defaultHttpProbe(input.port, 2_000, input.capability);
    return (
      result.ok &&
      result.status === 200 &&
      result.bodyOk === true &&
      result.instanceId === input.instanceId &&
      result.sessionId === input.sessionId &&
      result.claimEpoch === input.claimEpoch &&
      result.deviceId === input.deviceId &&
      result.appId === input.appId
    );
  } catch {
    return false;
  }
}

function clearStateFile(): void {
  // GH #383: capture the per-device path before nulling so the right hardened
  // state file is removed (the /tmp singleton is gone).
  const path = runnerState ? iosStatePath(runnerState.deviceId) : null;
  runnerState = null;
  lastKnownCapabilities = [];
  if (!hasLiveRunnerProcess()) runnerProcess = null;
  if (path) deleteStateFile(path);
}

function clearStateFileIfMatches(expected: StateSnapshot): void {
  const identityMatches = (observed: Partial<FastRunnerState>): boolean =>
    observed.pid === expected.pid &&
    observed.deviceId === expected.deviceId &&
    observed.processBirth === expected.processBirth;
  const path = iosStatePath(expected.deviceId);
  const persisted = readJsonStateFile<Partial<FastRunnerState>>(path);
  let clearedCurrent = false;
  if (runnerState && identityMatches(runnerState)) {
    runnerState = null;
    clearedCurrent = true;
  }
  if (runnerProcess?.pid === expected.pid && !hasLiveRunnerProcess()) {
    runnerProcess = null;
    clearedCurrent = true;
  }
  if (persisted && identityMatches(persisted)) deleteStateFile(path);
  if (clearedCurrent) lastKnownCapabilities = [];
}

export type FastRunnerStaleReason = 'health' | 'authority-mismatch' | RunnerIncompatibilityReason;

export interface FastRunnerLivenessDetail {
  liveness: FastRunnerLiveness;
  staleReason?: FastRunnerStaleReason;
  runnerProtocolVersion?: number;
  runnerVersion?: string;
  capabilities?: string[];
  /** GH #418: set only when staleReason === 'missing-commands'. */
  missingCommands?: string[];
  /** GH #656: set only when staleReason === 'missing-features'. */
  missingFeatures?: string[];
  healthDetail?: HealthDetail;
}

function healthDetailForReply(res: HttpProbeResult): HealthDetail {
  if (!res.ok) return res.status >= 500 ? 'http-5xx' : 'http-4xx';
  return res.wedged ? 'wedged' : 'body-not-ok';
}

function healthDetailForError(error: unknown): HealthDetail {
  try {
    const failure = error as {
      name?: unknown;
      code?: unknown;
      cause?: { name?: unknown; code?: unknown };
    };
    if (failure?.name === 'AbortError' || failure?.name === 'TimeoutError') return 'abort';
    const code = failure?.code ?? failure?.cause?.code;
    if (code === 'ECONNREFUSED') return 'refused';
    if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE') return 'reset';
    if (
      code === 'ETIMEDOUT' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'UND_ERR_HEADERS_TIMEOUT'
    )
      return 'transport-timeout';
    // fetch's parser error carries no code, only its class name.
    if (failure?.cause?.name === 'HTTPParserError') return 'http-protocol';
  } catch {
    // Diagnostics cannot change readiness.
  }
  return 'other';
}

export async function probeFastRunnerLivenessDetailed(
  deps: LivenessProbeDeps = {},
): Promise<FastRunnerLivenessDetail> {
  const getState = deps.getState ?? (() => runnerState);
  const processAlive = deps.processAlive ?? defaultProcessAlive;
  const httpProbe = deps.httpProbe ?? defaultHttpProbe;
  const clearState = deps.clearState ?? clearStateFile;

  const state = getState();
  if (!state) return { liveness: 'dead' };
  // A cut command's budget runs from its send, but even a probe near the end gets at least 2 s.
  const held = unanswered?.runner === state ? unanswered : undefined;
  const busyMs = held ? held.sentAt + CAPTURE_BUDGET_MS - performance.now() : 0;
  const timeoutMs = deps.timeoutMs ?? Math.max(2000, busyMs);

  if (!processAlive(state.pid)) {
    clearState();
    return { liveness: 'dead' };
  }

  try {
    const res = await httpProbe(state.port, timeoutMs);
    if (!(res.ok && res.status === 200 && res.bodyOk === true)) {
      lastKnownCapabilities = [];
      return { liveness: 'stale', staleReason: 'health', healthDetail: healthDetailForReply(res) };
    }
    if (
      state.sessionId !== undefined &&
      (res.instanceId !== state.instanceId ||
        res.sessionId !== state.sessionId ||
        res.claimEpoch !== state.claimEpoch ||
        res.deviceId !== state.deviceId ||
        res.appId !== state.bundleId)
    ) {
      lastKnownCapabilities = [];
      return { liveness: 'stale', staleReason: 'authority-mismatch' };
    }
    const plugin = deps.pluginVersion !== undefined ? deps.pluginVersion : getPluginVersion();
    const compat = classifyRunnerCompatibility(
      {
        ...(res.protocolVersion !== undefined ? { protocolVersion: res.protocolVersion } : {}),
        ...(res.runnerVersion !== undefined ? { runnerVersion: res.runnerVersion } : {}),
        ...(res.commands !== undefined ? { commands: res.commands } : {}),
        ...(res.capabilities !== undefined ? { capabilities: res.capabilities } : {}),
      },
      plugin,
      REQUIRED_IOS_COMMANDS,
      REQUIRED_IOS_FEATURES,
    );
    if (!compat.compatible) {
      lastKnownCapabilities = [];
      return {
        liveness: 'stale',
        staleReason: compat.reason,
        ...(compat.missing !== undefined && compat.reason === 'missing-commands'
          ? { missingCommands: compat.missing }
          : {}),
        ...(compat.missing !== undefined && compat.reason === 'missing-features'
          ? { missingFeatures: compat.missing }
          : {}),
        ...(res.protocolVersion !== undefined
          ? { runnerProtocolVersion: res.protocolVersion }
          : {}),
        ...(res.runnerVersion !== undefined ? { runnerVersion: res.runnerVersion } : {}),
      };
    }
    lastKnownCapabilities = res.capabilities ?? [];
    noteStaleHittableArtifact(res.capabilities);
    // startFastRunner stamps the bridge's own RUNNER_PROTOCOL_VERSION optimistically;
    // /health is the only place the artifact's real wire version is learned. Without
    // writing it back, a compatible v1 runner reads as v2 and the client-side
    // dismiss-first fallback that v1 requires is silently skipped.
    if (typeof res.protocolVersion === 'number') {
      state.protocolVersion = res.protocolVersion;
    }
    if (unanswered === held) unanswered = undefined;
    return {
      liveness: 'alive',
      ...(res.protocolVersion !== undefined ? { runnerProtocolVersion: res.protocolVersion } : {}),
      ...(res.runnerVersion !== undefined ? { runnerVersion: res.runnerVersion } : {}),
      ...(res.capabilities !== undefined ? { capabilities: res.capabilities } : {}),
    };
  } catch (error) {
    throwIfCancelled();
    lastKnownCapabilities = [];
    return { liveness: 'stale', staleReason: 'health', healthDetail: healthDetailForError(error) };
  }
}

export async function probeFastRunnerLiveness(
  deps: LivenessProbeDeps = {},
): Promise<FastRunnerLiveness> {
  return (await probeFastRunnerLivenessDetailed(deps)).liveness;
}

export async function reapStaleFastRunner(deps: ReapDeps = {}): Promise<void> {
  const getState = deps.getState ?? (() => runnerState);
  const sendSignal = deps.sendSignal ?? ((pid, sig) => process.kill(pid, sig));
  const sleep = deps.sleep ?? cancellableSleep;
  const clearState = (expected: StateSnapshot): void => {
    (deps.clearState ?? clearStateFileIfMatches)(expected);
    removeRunnerResultBundles(runnerResultBundleDirs(expected.physical));
  };
  const graceMs = deps.graceMs ?? 500;

  const state = getState();
  if (!state) {
    removeRunnerResultBundles();
    return;
  }
  const expectedBirth =
    typeof state.processBirth === 'string' ? { pid: state.pid, token: state.processBirth } : null;
  if (!expectedBirth) {
    const observed = deps.probeProcessBirth
      ? deps.probeProcessBirth(state.pid)
      : deps.processAlive
        ? deps.processAlive(state.pid)
          ? { status: 'present' as const }
          : { status: 'absent' as const }
        : probeProcessBirth(state.pid);
    if (observed.status === 'absent') {
      clearState(state);
      return;
    }
    throw new Error(
      'RUNNER_ADOPTION_REQUIRED: live persisted iOS runner lacks process-birth authority',
    );
  }
  const probeExpected = (): 'match' | 'gone' | 'unknown' => {
    if (deps.probeProcessBirth) {
      const observed = deps.probeProcessBirth(expectedBirth.pid);
      if (observed.status === 'unknown') return 'unknown';
      if (observed.status === 'absent') return 'gone';
      return observed.birth.token === expectedBirth.token ? 'match' : 'gone';
    }
    if (deps.matchesProcessBirth) {
      return deps.matchesProcessBirth(expectedBirth) ? 'match' : 'gone';
    }
    const observed = probeProcessBirth(expectedBirth.pid);
    if (observed.status === 'unknown') return 'unknown';
    if (observed.status === 'absent') return 'gone';
    return observed.birth.token === expectedBirth.token ? 'match' : 'gone';
  };
  const initial = probeExpected();
  if (initial === 'unknown') {
    throw new Error('RUNNER_ADOPTION_REQUIRED: iOS runner process identity is unproven');
  }
  if (initial === 'gone') {
    clearState(state);
    return;
  }
  const spawnedChild = runnerProcess?.pid === state.pid ? runnerProcess : null;
  const spawnedExit = spawnedChild
    ? new Promise<void>((resolve) => spawnedChild.once('exit', () => resolve()))
    : null;

  const shutdownWaitMs = deps.shutdownWaitMs ?? 3_000;
  const shutdownAt = Date.now();
  const accepted =
    !deps.signal?.aborted &&
    (await (deps.requestShutdown ?? requestRunnerShutdown)(state).catch(() => false));
  if (accepted) {
    let afterShutdown = probeExpected();
    for (let waited = 0; afterShutdown === 'match' && waited < shutdownWaitMs; waited += 100) {
      await interruptible(() => reapDelay(sleep, 100, deps.signal));
      if (deps.signal?.aborted) break;
      afterShutdown = probeExpected();
    }
    if (afterShutdown === 'unknown') {
      throw new Error('RUNNER_ADOPTION_REQUIRED: iOS runner termination is unproven');
    }
    if (afterShutdown === 'gone') {
      await interruptible(() => reapDelay(sleep, 150, deps.signal));
      console.error(`iOS runner exited after shutdown in ${Date.now() - shutdownAt}ms`);
      clearState(state);
      return;
    }
    console.error(`iOS runner did not exit within ${shutdownWaitMs}ms of shutdown; signalling`);
  }

  // This core's own driver leads its group, so its helpers go with it.
  const signalRunner = (signal: NodeJS.Signals): void => {
    if (spawnedChild) {
      try {
        sendSignal(-state.pid, signal);
        return;
      } catch {
        // No such group: fall back to the leader alone.
      }
    }
    sendSignal(state.pid, signal);
  };
  try {
    signalRunner('SIGTERM');
  } catch {
    /* already dead */
  }
  await interruptible(() => reapDelay(sleep, graceMs, deps.signal));
  const afterTerm = probeExpected();
  if (afterTerm === 'unknown') {
    throw new Error('RUNNER_ADOPTION_REQUIRED: iOS runner termination is unproven');
  }
  if (afterTerm === 'gone') {
    clearState(state);
    return;
  }
  try {
    signalRunner('SIGKILL');
  } catch {
    /* race: died between checks */
  }
  if (spawnedExit) {
    await Promise.race([spawnedExit, sleep(250)]);
  } else {
    await sleep(50);
  }
  const afterKill = probeExpected();
  if (afterKill !== 'gone') {
    throw new Error('RUNNER_ADOPTION_REQUIRED: iOS runner termination is unproven');
  }
  clearState(state);
}

// Snapshot replies are flat; updateRefMapFromFlat binds later ref-based interactions.

export interface RunIOSArgs {
  qaTiming?: TimingContext;
  qaContext?: QaDispatchContext;
  qaReadOnly?: boolean;
  /** Settle snapshots leave timeout recovery to the next real command. */
  advisorySnapshot?: boolean;
  deviceId?: string;
  command:
    | 'snapshot'
    | 'tap'
    | 'hitProbe'
    | 'swipe'
    | 'drag'
    | 'longPress'
    | 'pinch'
    | 'findText'
    | 'type'
    | 'verifyInput'
    | 'systemAlertTap'
    | 'keyboardDismiss'
    | 'isScreenStatic'
    | 'screenshot'
    | 'back'
    | 'scroll'
    | 'pressHome'
    | 'appState'
    | 'activate'
    | 'status'
    | 'terminate';
  bundleId?: string;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  text?: string;
  /** systemAlertTap: the exact title of the only alert whose button may be tapped. */
  alertTitle?: string;
  /** Exact-fill descriptor resolved afresh by the runner within one command. */
  exactIdentifier?: string;
  exactType?: string;
  durationMs?: number;
  direction?: 'up' | 'down' | 'left' | 'right';
  scale?: number;
  platformPresence?: boolean;
  /** Tap only when the live hit read proves the target hittable; refuse otherwise. */
  requireLiveHit?: boolean;
  /** Tap without the runner's keyboard guard, which closes a keyboard that the target overlaps. */
  guardKeyboard?: false;
  /** Send two taps back to back; the runner answers with taps: 2. */
  doubleTap?: boolean;
  labelProvenance?: number[];
  presenceBudgetMs?: number;
  /** Snapshot: every node in tree order, with no filter and no deduplication. */
  raw?: boolean;
  interactiveOnly?: boolean;
  compact?: boolean;
  depth?: number;
  scope?: string;
  /** Optional per-character delay for explicit native type commands. */
  delayMs?: number;
  /** Clear before an explicit native type command. */
  clearFirst?: boolean;
  /**
   * Internal sentinel: when buildRunIOSArgs() in agent-device-wrapper resolves
   * a @ref via refCenter() and gets back null (snapshot stale), it injects
   * the ref here so runIOS() returns a STALE_REF failResult with cached
   * metadata + a hint to refresh. Production callers should never set this
   * directly.
   */
  _staleRef?: string;
  /** Ref identity retained client-side for post-keyboard relayout resolution. */
  _targetRef?: string;
  targetBounds?: { x: number; y: number; width: number; height: number };
  snapshotGeneration?: number;
  snapshotNodeIndex?: number;
  snapshotElementType?: string;
  snapshotLabel?: string;
  snapshotIdentifier?: string;
  keyboardStateAtSnapshot?: boolean;
  /** GH #581: declared focus-tap point for exact `type` (wrapper center for Pressable-wrapped inputs). */
  focusX?: number;
  focusY?: number;
  focusWaitMs?: number;
  /** Type into the first responder instead of binding an input. */
  focused?: boolean;
  _focusedProof?: (focusOnly?: boolean) => Promise<boolean>;
  replacementDeleteCount?: number;
  operationToken?: string;
  /** verifyInput of an empty text: an input that reads as its placeholder keeps the QA context. */
  _placeholderIsEmpty?: boolean;
  /** Independent CDP/helper readback; never serialized onto the runner wire. */
  _verifyExactReadback?: (
    expected: string,
  ) => Promise<{ matches: boolean; actual?: string | null }>;
}

interface RunnerResponse {
  ok: boolean;
  data?: unknown;
  error?: { message: string; code?: string; mutation?: string; reason?: string };
  v?: number;
}

interface RunnerSnapshotNode {
  presence?: unknown;
  index?: number;
  parentIndex?: number;
  depth?: number;
  type?: string;
  label?: string;
  value?: string;
  identifier?: string;
  rect?: { x: number; y: number; width: number; height: number };
  enabled?: boolean;
  hittable?: boolean;
  selected?: boolean;
}

let fetchImpl: typeof fetch = globalThis.fetch;

export function _setFetchForTest(fn: typeof fetch): void {
  fetchImpl = fn;
}

// Test seam: override the per-command timeout so the abort path can be
// exercised without waiting the full production window.
let httpTimeoutOverrideMs: number | null = null;
export function _setHttpTimeoutForTest(ms: number | null): void {
  httpTimeoutOverrideMs = ms;
}

// `type` and `snapshot` legitimately run long (the runner's typeText
// quiescence shim can sit up to its own 30s main-thread timeout before
// returning the success-shaped message we depend on, and large trees take a
// while to serialize), so they get a window wider than that internal cap.
// Everything else is a fast interaction and must not hang past HTTP_TIMEOUT_MS.
const SLOW_RUNNER_COMMANDS = new Set(['type', 'verifyInput', 'snapshot', 'screenshot']);
function commandTimeoutMs(command: unknown): number {
  if (httpTimeoutOverrideMs !== null) return httpTimeoutOverrideMs;
  return SLOW_RUNNER_COMMANDS.has(command as string) ? 35_000 : HTTP_TIMEOUT_MS;
}

async function sendCommandOnce(
  port: number,
  body: { command?: unknown; commandId?: string },
  timeoutMs: number,
  qaContext?: QaDispatchContext,
  qaTiming?: TimingContext,
  focusedProof?: () => Promise<boolean>,
  resend = false,
): Promise<RunnerResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const now = qaTiming?.now ?? (() => performance.now());
  let typeStarted: number | undefined;
  let typeOutcome: 'ok' | 'failed' = 'failed';
  let sent: typeof unanswered;
  const settled = () => {
    if (unanswered === sent) unanswered = undefined;
  };
  try {
    const capability = runnerState?.port === port ? runnerState.capability : undefined;
    if (!capability) {
      throw new Error('RUNNER_OWNERSHIP_MISMATCH: runner capability is unavailable');
    }
    const serialized = JSON.stringify(body);
    const resp = await measureTiming(qaTiming?.observe, now, 'native-transport', async () => {
      if (focusedProof && !(await focusedProof())) return undefined;
      if (isMutatingCommand(body.command)) qaContext?.authorize();
      if (body.command === 'type' && qaTiming) {
        typeStarted = now();
        observeTiming(qaTiming.observe, {
          stage: 'type-call',
          edge: 'start',
          outcome: 'ok',
          at: typeStarted,
        });
      }
      unanswered = sent = { runner: runnerState, sentAt: performance.now() };
      return readerFetch(
        fetchImpl,
        `http://${runnerHostForPort(port)}:${port}/command`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${capability}`,
          },
          body: serialized,
          signal: controller.signal,
        },
        body,
        resend,
      );
    });
    settled();
    if (!resp)
      return {
        ok: false,
        error: {
          code: 'NO_TEXT_INPUT_TARGET',
          message: 'The intended input is not focused; no text was entered.',
          mutation: 'none',
          reason: 'focus-proof-refused',
        },
      };
    const parsed = (await measureTiming(qaTiming?.observe, now, 'native-decode', () =>
      resp.json(),
    )) as RunnerResponse;
    recordDecoded(body, parsed);
    noteSnapshotReply(parsed);
    // GH #383: defense-in-depth — the liveness gate already reaps a
    // protocol-mismatched runner, but a runner that flipped protocol mid-session
    // (hot-swapped binary) is caught here on the /command reply's `v` stamp.
    if (
      typeof parsed.v === 'number' &&
      (parsed.v < MIN_SUPPORTED_RUNNER_PROTOCOL || parsed.v > RUNNER_PROTOCOL_VERSION)
    ) {
      throw new Error(
        `RUNNER_PROTOCOL_MISMATCH: runner replied with wire protocol v${parsed.v}, bridge supports v${MIN_SUPPORTED_RUNNER_PROTOCOL}..${RUNNER_PROTOCOL_VERSION}`,
      );
    }
    typeOutcome = parsed.ok ? 'ok' : 'failed';
    return parsed;
  } catch (err) {
    throwIfCancelled();
    settled();
    if ((err as { name?: string } | undefined)?.name === 'AbortError') {
      throw new Error(
        `RUNNER_TIMEOUT: qaren-ios-runner did not respond to "${String(body.command)}" within ${timeoutMs}ms — listener may be wedged`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (typeStarted !== undefined) {
      const at = now();
      observeTiming(qaTiming?.observe, {
        stage: 'type-call',
        edge: 'end',
        outcome: typeOutcome,
        at,
        ms: at - typeStarted,
      });
    }
  }
}

export interface TransportRecovery {
  commandId: string;
  outcome: 'recovered' | 'recovered-error' | 'resent';
}

const STATUS_PROBE_TIMEOUT_MS = 2000;

async function probeCommandStatus(
  port: number,
  commandId: string,
  qaTiming?: TimingContext,
): Promise<ReturnType<typeof parseStatusProbeReply>> {
  try {
    const resp = await sendCommandOnce(
      port,
      { command: 'status', commandId },
      STATUS_PROBE_TIMEOUT_MS,
      undefined,
      qaTiming,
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
// unresolvable probe falls through to the existing invalidation path.
// Recovery info travels in the return value so callers that don't surface
// meta (fastSwipe, settle probes) discard it with the response.
async function postCommandWithRecovery(
  body: {
    command?: unknown;
    [key: string]: unknown;
  },
  qaContext?: QaDispatchContext,
  qaTiming?: TimingContext,
  focusedProof?: () => Promise<boolean>,
  qaRecovery?: { probeState?: ProbeState; sendUnresolved?: true },
  resend = false,
): Promise<{ resp: RunnerResponse; recovery?: TransportRecovery }> {
  if (runnerPoisoned && body.command !== 'status') {
    throw new Error(
      'RUNNER_TIMEOUT: qaren-ios-runner is poisoned after a non-cancellable main-thread timeout; command refused before dispatch while the runner is reaped',
    );
  }
  const state = runnerState;
  if (!state) {
    throw new Error('qaren-ios-runner not started — re-run (a new run starts the runner).');
  }
  const commandId = generateCommandId();
  lastRunnerCommand = typeof body.command === 'string' ? body.command : String(body.command);
  const timeoutMs = commandTimeoutMs(body.command);
  const authorizedBefore = qaContext?.authorizations ?? 0;
  try {
    return {
      resp: await sendCommandOnce(
        state.port,
        { ...body, commandId },
        timeoutMs,
        qaContext,
        qaTiming,
        focusedProof,
        resend,
      ),
    };
  } catch (err) {
    throwIfCancelled();
    if (err instanceof QaDispatchError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (!isAmbiguousTransportFailure(message)) throw err;
    const probe = await probeCommandStatus(state.port, commandId, qaTiming);
    if (qaRecovery) qaRecovery.probeState = probe?.state;
    // An authorised tap with no usable reply whose journal could not say whether it ran.
    if (
      qaRecovery &&
      body.command === 'tap' &&
      (qaContext?.authorizations ?? 0) > authorizedBefore &&
      (!probe || probe.state === 'unknown')
    )
      qaRecovery.sendUnresolved = true;
    const decision = decideRecovery(probe, body.command);
    if (decision.action === 'return-recovered') {
      return {
        resp: noteSnapshotReply(decision.response as RunnerResponse),
        recovery: { commandId, outcome: decision.outcome },
      };
    }
    if (decision.action === 'resend-once') {
      const resent = await sendCommandOnce(
        state.port,
        { ...body, commandId: generateCommandId() },
        timeoutMs,
        qaContext,
        qaTiming,
        focusedProof,
        true,
      );
      return { resp: resent, recovery: { commandId, outcome: 'resent' } };
    }
    throw err;
  }
}

async function postCommand(
  body: {
    command?: unknown;
    [key: string]: unknown;
  },
  qaContext?: QaDispatchContext,
): Promise<RunnerResponse> {
  return (await postCommandWithRecovery(body, qaContext)).resp;
}

async function reapAndRelaunchFastRunner(
  state: Pick<FastRunnerState, 'deviceId' | 'bundleId' | 'physical'>,
  reapDisposition: 'reaped' | 'already-absent' = 'reaped',
): Promise<RunnerPostMortem> {
  poisonReap ??= (async () => {
    relaunchCapturePending = true;
    await reapStaleFastRunner();
    const postMortem = getRunnerPostMortem();
    const started = performance.now();
    const deadline = started + READY_TIMEOUT_MS;
    const timing = readerRelaunchTiming;
    const timingStarted = timing?.now() ?? 0;
    readerRelaunch = { outcome: 'attempted', ms: 0 };
    observeTiming(timing?.observe, {
      stage: 'relaunch',
      edge: 'start',
      outcome: 'ok',
      at: timingStarted,
      relaunch: 'attempted',
      reapDisposition,
    });
    try {
      await repairRunner(
        () =>
          ensureFastRunner(state.deviceId, state.bundleId, {
            attachOnly: true,
            readyDeadline: deadline,
            ...(state.physical ? { physical: state.physical } : {}),
          }),
        false,
      );
      const launched = runnerState;
      let ready = false;
      while (launched && runnerState === launched && performance.now() < deadline) {
        const readiness = await probeFastRunnerLivenessDetailed({
          clearState: () => {},
          timeoutMs: Math.min(2000, deadline - performance.now()),
        });
        if (
          runnerState === launched &&
          readiness.liveness === 'alive' &&
          readiness.capabilities?.includes('PLATFORM_PRESENCE_V2')
        ) {
          ready = true;
          break;
        }
        await cancellableSleep(Math.min(500, Math.max(0, deadline - performance.now())));
      }
      readerRelaunch.outcome =
        performance.now() >= deadline ? 'timeout' : ready ? 'ready' : 'failed';
    } finally {
      readerRelaunchCompletedAt = performance.now();
      readerRelaunchState = runnerState;
      if (readerRelaunch.outcome === 'attempted') readerRelaunch.outcome = 'failed';
      readerRelaunch.ms = Math.max(0, readerRelaunchCompletedAt - started);
      observeTiming(timing?.observe, {
        stage: 'relaunch',
        edge: 'end',
        outcome: readerRelaunch.outcome === 'ready' ? 'ok' : 'failed',
        at: timing?.now() ?? 0,
        ms: readerRelaunch.ms,
        relaunch: readerRelaunch.outcome,
        reapDisposition,
      });
    }
    return postMortem;
  })();
  return poisonReap;
}

// A QA step that sent nothing found the runner not answering. Probes it; with `relaunch`, a runner that
// stopped (never one refused for its identity, version or credential) gets the one bounded attach-only
// start that a timeout containment uses, under the same single-flight guard.
export async function recoverDownFastRunner(
  deviceId: string,
  bundleId: string,
  relaunch: boolean,
  physical?: IosPhysicalTarget,
): Promise<'alive' | 'relaunched' | 'down'> {
  // A timeout containment owns the runner until its own reap and relaunch have finished: wait for
  // that one bounded relaunch (READY window), then judge the runner it left.
  const owned = poisonReap;
  const stateBefore = runnerState;
  if (owned) {
    try {
      await owned;
    } catch (error) {
      if (isAbort(error)) throw error;
    }
  }
  // Its reap is done; its own bookkeeping may still hold the poison for a tick. A new reap is not ours.
  if (owned ? poisonReap !== null && poisonReap !== owned : runnerPoisoned) return 'down';
  const first = await probeFastRunnerLivenessDetailed();
  // A runner that answers is not down. One that answers for another identity, version or
  // credential is not QaReN's to restart (a relaunch cannot fix it and could end another driver's
  // runner): the step's own failure stands, as it does for a live one.
  if (first.liveness === 'alive') {
    const ready = readerRelaunch?.outcome === 'ready';
    const waitedFor = owned !== null && runnerState !== stateBefore && ready;
    // A finished containment can leave the step holding refs from the old runner.
    const finishedBefore =
      owned === null &&
      ready &&
      runnerState !== null &&
      runnerState === readerRelaunchState &&
      refsRunnerState !== null &&
      refsRunnerState !== runnerState &&
      adoptedRelaunchState !== runnerState;
    if (waitedFor || finishedBefore) {
      adoptedRelaunchState = runnerState;
      return 'relaunched';
    }
    return 'alive';
  }
  if (
    first.liveness === 'stale' &&
    (first.staleReason !== 'health' || first.healthDetail === 'http-4xx')
  )
    return 'alive';
  if (!relaunch || runnerPoisoned || poisonReap) return 'down';
  try {
    await reapAndRelaunchFastRunner(
      { deviceId, bundleId, ...(physical ? { physical } : {}) },
      runnerState ? 'reaped' : 'already-absent',
    );
  } catch (error) {
    if (isAbort(error)) throw error;
    return 'down';
  } finally {
    if (poisonHolders === 0) poisonReap = null;
  }
  if (readerRelaunch?.outcome !== 'ready') return 'down';
  // This start is counted by the caller now; a later question must not count it again.
  adoptedRelaunchState = runnerState;
  return 'relaunched';
}

async function containTypeTimeout(
  args: RunIOSArgs,
  authorityBefore: FastRunnerCommandAuthority | null = captureFastRunnerCommandAuthority(),
  trigger: 'main-thread-timeout' | 'post-settle-runner-authority-lost' = 'main-thread-timeout',
): Promise<ToolResult> {
  // Poison before readback so queued mutators cannot reach this XCTest instance.
  const runnerBefore = authorityBefore;
  runnerPoisoned = true;
  poisonHolders++;
  let verification: { matches: boolean; actual?: string | null } = { matches: false };
  const readback = await measureTiming(
    args.qaTiming?.observe,
    args.qaTiming?.now ?? (() => performance.now()),
    'type-readback',
    async () => {
      if (!args._verifyExactReadback || typeof args.text !== 'string') return undefined;
      try {
        return await args._verifyExactReadback(args.text);
      } catch {
        return undefined;
      }
    },
    (result) => (result === undefined ? 'unavailable' : result.matches ? 'ok' : 'failed'),
  );
  verification = readback ?? { matches: false };

  let reapDisposition: 'reaped' | 'already-absent' | 'replacement-preserved';
  let runnerPostMortem = getRunnerPostMortem();
  try {
    if (runnerBefore && runnerState?.pid === runnerBefore.pid) {
      runnerPostMortem = await reapAndRelaunchFastRunner(runnerState);
      reapDisposition = 'reaped';
    } else {
      // A concurrent health gate may have replaced the runner; preserve that replacement.
      reapDisposition = runnerState ? 'replacement-preserved' : 'already-absent';
    }
  } finally {
    poisonHolders--;
    if (poisonHolders <= 0) {
      poisonHolders = 0;
      poisonReap = null;
      runnerPoisoned = false;
    }
  }
  const runnerTimeoutRecovery = {
    trigger,
    poisoned: true,
    reaped: reapDisposition === 'reaped',
    reapDisposition,
    ...(reapDisposition === 'reaped' ? { relaunch: currentReaderRelaunch() } : {}),
    verification: verification.matches ? 'exact-readback' : 'unverified',
    runner: {
      before: runnerBefore,
      afterReapPid: runnerState?.pid ?? null,
      stateCleared: runnerState === null,
      nextMutationRequiresRespawn: runnerState === null,
    },
    runnerPostMortem,
    containmentOrder: [
      'poison',
      'independent-readback',
      'reap',
      ...(reapDisposition === 'reaped' ? ['relaunch'] : []),
      'result',
    ],
    lateMutationContainment:
      reapDisposition === 'reaped'
        ? 'runner-process-reaped-before-next-mutation'
        : reapDisposition === 'replacement-preserved'
          ? 'replacement-preserved-no-signal-dispatched'
          : 'triggering-runner-state-already-absent',
    targetApp: {
      wasRunningBeforeRecovery: 'unverified',
      pidPreserved: 'unverified',
      activateLaunchedApp: 'unverified',
      semantics:
        'runner relaunch is attempted after a proven reap and attaches only to the existing target app',
    },
    // GH #581: never carry the actual field value — the verdict alone ships.
  };
  if (verification.matches) {
    return okResult(
      {
        typed: true,
        recovered: true,
        verification: 'exact-readback',
      },
      { meta: { runnerTimeoutRecovery } },
    );
  }
  return failResult(
    trigger === 'main-thread-timeout'
      ? 'RUNNER_TIMEOUT: qaren-ios-runner main-thread execution timed out and independent exact CDP readback did not prove the requested value. The poisoned runner was contained before any further mutation.'
      : 'RUNNER_TIMEOUT: qaren-ios-runner authority was lost after a success-shaped type response, and independent exact CDP readback did not prove the requested value. The triggering runner was contained without signaling any replacement.',
    'RUNNER_TIMEOUT',
    { mutation: 'possible', runnerTimeoutRecovery },
  );
}

async function containRunnerTimeout(
  command: unknown,
  message: string,
  authorityBefore: FastRunnerCommandAuthority | null = captureFastRunnerCommandAuthority(),
): Promise<ToolResult> {
  runnerPoisoned = true;
  poisonHolders++;
  let reapDisposition: 'reaped' | 'already-absent' | 'replacement-preserved';
  try {
    if (authorityBefore && runnerState?.pid === authorityBefore.pid) {
      await reapAndRelaunchFastRunner(runnerState);
      reapDisposition = 'reaped';
    } else {
      reapDisposition = runnerState ? 'replacement-preserved' : 'already-absent';
    }
  } finally {
    poisonHolders--;
    if (poisonHolders <= 0) {
      poisonHolders = 0;
      poisonReap = null;
      runnerPoisoned = false;
    }
  }
  return failResult(message, 'RUNNER_TIMEOUT', {
    runnerTimeoutRecovery: {
      trigger: 'main-thread-timeout',
      command: String(command),
      poisoned: true,
      reaped: reapDisposition === 'reaped',
      reapDisposition,
      ...(reapDisposition === 'reaped' ? { relaunch: currentReaderRelaunch() } : {}),
      runner: {
        before: authorityBefore,
        afterReapPid: runnerState?.pid ?? null,
        stateCleared: runnerState === null,
        nextMutationRequiresRespawn: runnerState === null,
      },
      containmentOrder: [
        'poison',
        'reap',
        ...(reapDisposition === 'reaped' ? ['relaunch'] : []),
        'result',
      ],
    },
  });
}

function hasRunnerTimeoutRecovery(result: ToolResult): boolean {
  try {
    const envelope = JSON.parse(result.content[0]?.text ?? '{}') as {
      meta?: { runnerTimeoutRecovery?: unknown };
    };
    return envelope.meta?.runnerTimeoutRecovery !== undefined;
  } catch {
    return false;
  }
}

/**
 * A success-shaped native type reply is not authoritative if the XCTest runner
 * wedges, disappears, or is replaced before post-mutation settling finishes.
 * Re-check the exact dispatch authority and /health after settle; only exact
 * independent readback may recover such a result to success.
 */
const POST_SETTLE_HEALTH_ATTEMPTS = 2;
const POST_SETTLE_HEALTH_RETRY_MS = 250;

export async function verifyTypeResultAfterSettle(
  args: RunIOSArgs,
  result: ToolResult,
  authorityBefore: FastRunnerCommandAuthority | null,
): Promise<ToolResult> {
  if (args.command !== 'type' || result.isError || hasRunnerTimeoutRecovery(result)) return result;
  const sameAuthority =
    authorityBefore !== null &&
    runnerState?.pid === authorityBefore.pid &&
    runnerState.port === authorityBefore.port &&
    runnerState.deviceId === authorityBefore.deviceId;
  if (sameAuthority) {
    // A single probe right after a heavy type+settle can time out transiently;
    // only a repeated non-alive verdict is evidence of lost authority.
    for (let attempt = 0; attempt < POST_SETTLE_HEALTH_ATTEMPTS; attempt += 1) {
      const health = await probeFastRunnerLivenessDetailed();
      if (health.liveness === 'alive') return result;
      if (attempt < POST_SETTLE_HEALTH_ATTEMPTS - 1) {
        await cancellableSleep(POST_SETTLE_HEALTH_RETRY_MS);
      }
    }
  }
  const contained = await containTypeTimeout(
    args,
    authorityBefore,
    'post-settle-runner-authority-lost',
  );
  const context = args.qaContext;
  if (context)
    context.diagnoseRefusal(
      () => ({
        stage: 'settle',
        mutating: true,
        ...(sameAuthority ? {} : { nativeCode: 'RUNNER_OWNERSHIP_MISMATCH' }),
      }),
      () => context.invalidate(),
    );
  return contained;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function mapRunnerNodesToFlat(
  nodes: RunnerSnapshotNode[],
  privateValues = false,
  inventory?: ReturnType<typeof snapshotInventory>,
): (FlatNode & { value?: string })[] {
  const out: (FlatNode & { value?: string })[] = [];
  const nativeIndices = new Set<number>();
  let synthCounter = 0;
  for (const n of nodes) {
    const kind = inventory ? diagnosticKind(diagnosticField(n, 'type')) : 0;
    if (inventory) {
      inventory.emittedCount++;
      inventory.emittedByKind[kind]++;
    }
    if (!n.rect) {
      if (inventory) {
        inventory.missingRectCount++;
        inventory.missingRectByKind[kind]++;
      }
      continue;
    }
    if (inventory) {
      inventory.normalizedCount++;
      inventory.normalizedByKind[kind]++;
    }
    const refId = n.index !== undefined ? `e${n.index}` : `e${synthCounter++}`;
    const flat: FlatNode & { value?: string } = {
      ref: `@${refId}`,
      type: n.type ?? '',
      rect: n.rect,
    };
    if (isNonNegativeSafeInteger(n.index)) flat.index = n.index;
    if (isNonNegativeSafeInteger(n.depth)) flat.depth = n.depth;
    if (
      isNonNegativeSafeInteger(n.parentIndex) &&
      flat.index !== undefined &&
      n.parentIndex < flat.index &&
      nativeIndices.has(n.parentIndex)
    ) {
      flat.parentIndex = n.parentIndex;
    }
    if (flat.index !== undefined) nativeIndices.add(flat.index);
    if (Object.hasOwn(n, 'presence')) flat.presence = n.presence;
    if (n.label !== undefined) flat.label = n.label;
    if (privateValues && typeof n.value === 'string') flat.value = n.value;
    if (n.identifier !== undefined) flat.identifier = n.identifier;
    if (n.enabled !== undefined) flat.enabled = n.enabled;
    if (n.hittable !== undefined) flat.hittable = n.hittable;
    if (n.selected === true) flat.selected = true;
    out.push(flat);
  }
  return out;
}

function staleAfterKeyboardDismissal(ref: string | undefined): ToolResult {
  return failResult(
    `Element at ref ${ref ?? '?'} could not be re-resolved by identity after the keyboard was dismissed — no tap was performed`,
    'STALE_REF',
    {
      keyboardGuard: 'auto_dismissed',
      reResolved: false,
      cachedMetadata: ref ? getCachedMetadata(ref) : null,
      reResolution: 'no-signature',
      candidates: [],
      hint: 'The keyboard was dismissed successfully; the ref no longer identifies the same element. Read the screen again and retry with the new ref.',
    },
  );
}

function presenceCaptureUnavailable(
  reason: string,
  code: ToolErrorCode = 'RN_FAST_RUNNER_DOWN',
  dispatched = false,
  containmentAttempted = false,
): ToolResult {
  return failResult(
    `Platform presence capture unavailable: ${reason}; ${containmentAttempted ? 'runner timeout containment attempted' : 'no recovery attempted'}.`,
    code,
    {
      capture: 'unknown',
      mutation: 'none',
      dispatched,
      ...(code === 'RN_FAST_RUNNER_DOWN' && relaunchCapturePending ? { runnerRelaunch: true } : {}),
      ...(currentReaderRelaunch() ? { readerRelaunch: currentReaderRelaunch() } : {}),
    },
  );
}

async function probeQaReadiness(
  qaTiming: TimingContext | undefined,
  count: number,
): Promise<FastRunnerLivenessDetail> {
  let alive = false;
  let readinessReason: NativeReadinessReason = 'unknown';
  let healthDetail: HealthDetail | undefined;
  const readiness = await measureTiming(
    qaTiming &&
      ((event) =>
        observeTiming(qaTiming.observe, {
          ...event,
          count,
          ...(event.edge === 'end'
            ? { outcome: alive ? 'ok' : 'failed', readinessReason, healthDetail }
            : {}),
        })),
    qaTiming?.now ?? (() => performance.now()),
    'native-readiness',
    async () => {
      const readiness = await probeFastRunnerLivenessDetailed({ clearState: () => {} });
      alive = readiness.liveness === 'alive';
      readinessReason =
        readiness.liveness === 'stale' ? (readiness.staleReason ?? 'unknown') : readiness.liveness;
      healthDetail = readiness.healthDetail;
      return readiness;
    },
  );
  if (!alive && qaTiming)
    observeTiming(qaTiming.observe, {
      stage: 'runner-post-mortem',
      edge: 'point',
      outcome: 'failed',
      count,
      ...runnerHostPostMortem(),
      // A relaunch reread expects failed probes; its retry window must not pay for a host lookup.
      appProcess: relaunchCapturePending ? 'unknown' : await appProcessContinuity(),
      at: qaTiming.now(),
    });
  return readiness;
}

// Waits for the runner to finish a command that a caller's deadline cut, before the next read starts its own clock.
// True when there was one.
export async function finishCutCommand(qaTiming?: TimingContext): Promise<boolean> {
  const held = unanswered;
  if (!held || held.runner !== runnerState) return false;
  await probeQaReadiness(qaTiming, 1);
  // It answered, is gone or used up its time, so no later probe waits for that command again.
  if (unanswered === held) unanswered = undefined;
  return true;
}

function runnerHostPostMortem(): Partial<TimingEvent> {
  const child = runnerProcess;
  if (child && child.exitCode === null && child.signalCode === null)
    return { hostChild: 'alive', ...runnerMarkers };
  const exit = lastRunnerPostMortem;
  if (!exit?.available) return { hostChild: 'unknown' };
  return {
    hostChild: 'exited',
    ...(typeof exit.exitCode === 'number' ? { exitCode: exit.exitCode } : {}),
    ...(exit.signal
      ? { exitSignal: RUNNER_SIGNALS.find((signal) => signal === exit.signal) ?? 'other' }
      : {}),
    ...runnerMarkers,
  };
}

async function appProcessContinuity(): Promise<NonNullable<TimingEvent['appProcess']>> {
  const expected = lastReadAppProcess;
  if (!appProcessProbe || expected === undefined) return 'unknown';
  try {
    const observed = await appProcessProbe();
    return observed === undefined ? 'absent' : observed === expected ? 'same' : 'changed';
  } catch {
    throwIfCancelled();
    return 'unknown';
  }
}

function attestQaReadOnly(
  qaTiming: TimingContext | undefined,
  state: FastRunnerState,
  readiness: FastRunnerLivenessDetail,
  count: number,
): void {
  if (!qaTiming) return;
  const attested =
    runnerState === state &&
    !runnerPoisoned &&
    readiness.liveness === 'alive' &&
    readiness.capabilities?.includes(QA_READ_ONLY_CAPABILITY) &&
    !!state.instanceId &&
    !!state.sessionId &&
    Number.isSafeInteger(state.claimEpoch) &&
    !!state.deviceId &&
    !!state.bundleId;
  observeTiming(qaTiming.observe, {
    stage: 'native-read-only-v1',
    edge: 'point',
    outcome: attested ? 'ok' : 'unknown',
    at: qaTiming.now(),
    count,
  });
}

async function requireQaFastRunner(
  qaContext?: QaDispatchContext,
  bundleId?: string,
  deviceId?: string,
  readOnly = false,
  qaTiming?: TimingContext,
): Promise<{ runner: FastRunnerState; readiness: FastRunnerLivenessDetail } | undefined> {
  qaContext?.assertComplete();
  const before = runnerState;
  const readiness = await probeQaReadiness(qaTiming, 1);
  if (
    !qaContext &&
    readOnly &&
    relaunchCapturePending &&
    (!before ||
      runnerPoisoned ||
      readiness.liveness === 'dead' ||
      (readiness.liveness === 'stale' && readiness.staleReason === 'health'))
  )
    return undefined;
  if (
    !before ||
    runnerState !== before ||
    runnerPoisoned ||
    readiness.liveness !== 'alive' ||
    (readOnly && !readiness.capabilities?.includes(QA_READ_ONLY_CAPABILITY)) ||
    (bundleId !== undefined && before.bundleId !== bundleId) ||
    (deviceId !== undefined && before.deviceId !== deviceId)
  ) {
    if (qaContext) qaContext.invalidate();
    throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
  }
  if (readOnly) attestQaReadOnly(qaTiming, before, readiness, 1);
  return { runner: before, readiness };
}

export async function runIOS(args: RunIOSArgs): Promise<ToolResult> {
  const advisorySnapshot = args.command === 'snapshot' && args.advisorySnapshot === true;
  const qaReadOnly =
    args.command === 'hitProbe' ||
    ((args.qaContext !== undefined || args.qaReadOnly === true) &&
      !isMutatingCommand(args.command));
  if (args.qaReadOnly && isMutatingCommand(args.command)) {
    if (args.qaContext) args.qaContext.invalidate();
    throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
  }
  let qaRunner: Awaited<ReturnType<typeof requireQaFastRunner>>;
  if (args.qaContext || args.qaReadOnly || args.command === 'hitProbe') {
    qaRunner = await requireQaFastRunner(
      args.qaContext,
      args.bundleId,
      args.deviceId,
      qaReadOnly,
      args.qaTiming,
    );
    if (!qaRunner) return presenceCaptureUnavailable('the relaunched runner is not ready');
  }
  const presenceRequested = args.command === 'snapshot' && args.platformPresence === true;
  const presenceRunner = presenceRequested ? (qaRunner?.runner ?? runnerState) : null;
  if (presenceRequested) {
    if (!Number.isSafeInteger(args.presenceBudgetMs) || (args.presenceBudgetMs ?? 0) <= 0) {
      return presenceCaptureUnavailable(
        'presenceBudgetMs must be an explicit positive integer',
        'INVALID_ARGUMENT',
      );
    }
    // A QA read's own probe just above already answered for this runner; only a read outside QA asks here.
    // Observation may probe readiness, but must not tear down or repair a dead runner.
    const readiness = qaRunner?.readiness ?? (await probeQaReadiness(args.qaTiming, 2));
    if (
      !presenceRunner ||
      runnerState !== presenceRunner ||
      runnerPoisoned ||
      readiness.liveness !== 'alive'
    ) {
      return presenceCaptureUnavailable(
        readiness.staleReason ?? 'an existing healthy runner is required',
        readiness.staleReason === 'authority-mismatch'
          ? 'RUNNER_OWNERSHIP_MISMATCH'
          : 'RN_FAST_RUNNER_DOWN',
      );
    }
    if (!readiness.capabilities?.includes('PLATFORM_PRESENCE_V2')) {
      return presenceCaptureUnavailable(
        'the runner lacks PLATFORM_PRESENCE_V2',
        'RN_FAST_RUNNER_STALE',
      );
    }
  }
  // STALE_REF sentinel from buildRunIOSArgs(): the caller tried to press/type
  // a @ref but refCenter() returned null. Surface cached metadata so the agent
  // knows what it asked for, plus a hint to read the screen again.
  if (args._staleRef) {
    args.qaContext?.invalidate();
    return failResult(
      `Element at ref ${args._staleRef} no longer hittable — UI re-rendered since snapshot`,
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

  const body: Record<string, unknown> = { command: args.command };
  if (qaReadOnly) body.qaReadOnly = true;
  if (args.bundleId) body.appBundleId = args.bundleId;
  if (args.x !== undefined) body.x = args.x;
  if (args.y !== undefined) body.y = args.y;
  if (args.x2 !== undefined) body.x2 = args.x2;
  if (args.y2 !== undefined) body.y2 = args.y2;
  if (args.text !== undefined) body.text = args.text;
  if (args.alertTitle !== undefined) body.alertTitle = args.alertTitle;
  if (args.exactIdentifier !== undefined) body.exactIdentifier = args.exactIdentifier;
  if (args.exactType !== undefined) body.exactType = args.exactType;
  if (args.durationMs !== undefined) body.durationMs = args.durationMs;
  if (args.delayMs !== undefined) body.delayMs = args.delayMs;
  if (args.clearFirst !== undefined) body.clearFirst = args.clearFirst;
  if (args.direction !== undefined) body.direction = args.direction;
  if (args.scale !== undefined) body.scale = args.scale;
  if (presenceRequested) {
    body.platformPresence = true;
    body.presenceBudgetMs = args.presenceBudgetMs;
    if (args.labelProvenance) body.labelProvenance = args.labelProvenance;
  } else {
    if (args.raw === true) body.raw = true;
    if (args.interactiveOnly !== undefined) body.interactiveOnly = args.interactiveOnly;
    if (args.compact !== undefined) body.compact = args.compact;
    if (args.depth !== undefined) body.depth = args.depth;
    if (args.scope !== undefined) body.scope = args.scope;
  }
  if (args.targetBounds !== undefined) body.targetBounds = args.targetBounds;
  if (args.snapshotGeneration !== undefined) body.snapshotGeneration = args.snapshotGeneration;
  if (args.snapshotNodeIndex !== undefined) body.snapshotNodeIndex = args.snapshotNodeIndex;
  if (args.snapshotElementType !== undefined) body.snapshotElementType = args.snapshotElementType;
  if (args.snapshotLabel !== undefined) body.snapshotLabel = args.snapshotLabel;
  if (args.snapshotIdentifier !== undefined) body.snapshotIdentifier = args.snapshotIdentifier;
  if (args.keyboardStateAtSnapshot !== undefined)
    body.keyboardStateAtSnapshot = args.keyboardStateAtSnapshot;
  if (args.focusX !== undefined) body.focusX = args.focusX;
  if (args.focusY !== undefined) body.focusY = args.focusY;
  if (args.focusWaitMs !== undefined) body.focusWaitMs = args.focusWaitMs;
  if (args.focused === true) body.focused = true;
  if (args.requireLiveHit === true) body.requireLiveHit = true;
  if (args.guardKeyboard === false) body.guardKeyboard = false;
  if (args.doubleTap === true) body.doubleTap = true;
  if (args.operationToken !== undefined) body.operationToken = args.operationToken;

  // Transport-level refusals must surface as typed results from every runner
  // round trip, not just the main dispatch — `withSession` does not catch, so a
  // raw throw from the keyboard preamble becomes an MCP-level crash.
  const mapRunnerDispatchError = (err: unknown): ToolResult | null => {
    const m = err instanceof Error ? err.message : String(err);
    if (m.startsWith('RUNNER_PROTOCOL_MISMATCH')) {
      return failResult(m, 'RUNNER_PROTOCOL_MISMATCH');
    }
    if (m.startsWith('RUNNER_TIMEOUT') && runnerPoisoned) {
      return failResult(m, 'RUNNER_TIMEOUT', { poisoned: true, dispatched: false });
    }
    return null;
  };

  const isExactKeyboardTarget =
    args.snapshotElementType === 'Key' || args.snapshotElementType === 'Keyboard';
  if (
    isExactKeyboardTarget &&
    (runnerState?.protocolVersion === 1 ||
      !lastKnownCapabilities.includes('EXACT_KEYBOARD_TARGET_GUARD'))
  ) {
    return failResult(
      'RN_FAST_RUNNER_STALE: the active iOS runner cannot safely validate exact keyboard targets; re-run, and if it repeats, update or reinstall the plugin.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: ['EXACT_KEYBOARD_TARGET_GUARD'], dispatched: false },
    );
  }

  // Strict fills also require the probe generation: older strict-tap runners ignore the type flag.
  const strictFeatures = [
    STRICT_LIVE_HIT_CAPABILITY,
    ...(args.command === 'type' ? [LIVE_HIT_PROBE_CAPABILITY] : []),
  ];
  const missingStrictFeatures = strictFeatures.filter(
    (feature) => !lastKnownCapabilities.includes(feature),
  );
  if (
    (args.command === 'tap' || args.command === 'type') &&
    args.requireLiveHit === true &&
    missingStrictFeatures.length
  ) {
    return failResult(
      args.command === 'tap'
        ? 'RN_FAST_RUNNER_STALE: the active iOS runner cannot require a live hit read before a tap; no tap was performed. Re-run, and if it repeats, update or reinstall the plugin.'
        : 'RN_FAST_RUNNER_STALE: the active iOS runner cannot require a live hit read before focus; no focus or typing was performed. Re-run, and if it repeats, update or reinstall the plugin.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: missingStrictFeatures, dispatched: false, mutation: 'none' },
    );
  }

  // An older runner ignores the field and would send one tap.
  if (
    args.command === 'tap' &&
    args.doubleTap === true &&
    !lastKnownCapabilities.includes(DOUBLE_TAP_CAPABILITY)
  ) {
    return failResult(
      'RN_FAST_RUNNER_STALE: the active iOS runner cannot send a double tap; nothing was tapped. Re-run, and if it repeats, update or reinstall the plugin.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: [DOUBLE_TAP_CAPABILITY], dispatched: false, mutation: 'none' },
    );
  }

  if (args.command === 'hitProbe' && !lastKnownCapabilities.includes(LIVE_HIT_PROBE_CAPABILITY)) {
    return failResult(
      'The active iOS runner cannot read a live hit point; no action was performed.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: [LIVE_HIT_PROBE_CAPABILITY], dispatched: false, mutation: 'none' },
    );
  }

  if (args.command === 'hitProbe') {
    const observedRunner = runnerState;
    // The client's own refusals carry their word in meta, which a runner reply never fills.
    const local = (word: (typeof CLIENT_UNAVAILABLE)[number]) =>
      okResult({ hitProbe: 'unavailable' }, { meta: { hitProbeUnavailable: word } });
    if (!observedRunner) return local('runner-refused');
    try {
      args.qaContext?.check();
      const reply = await sendCommandOnce(
        observedRunner.port,
        { ...body, commandId: generateCommandId() },
        commandTimeoutMs(args.command),
        args.qaContext,
        args.qaTiming,
      );
      if (!reply.ok || runnerState !== observedRunner) return local('runner-refused');
      if (args.qaContext?.expired) return local(expiredHitProbeReason(args.qaContext));
      return okResult(reply.data ?? { hitProbe: 'unavailable' });
    } catch (error) {
      throwIfCancelled();
      if (error instanceof QaDispatchError && error.code === 'RUN_CANCELLED') throw error;
      return local(hitProbeErrorReason(error));
    }
  }

  // An older runner could only tap a SpringBoard alert by coordinate through the app, which proves nothing.
  if (args.command === 'systemAlertTap' && !lastKnownCapabilities.includes('SYSTEM_ALERT_TAP_V1')) {
    return failResult(
      'RN_FAST_RUNNER_STALE: the active iOS runner cannot tap a system alert button by its label; re-run, and if it repeats, update or reinstall the plugin.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: ['SYSTEM_ALERT_TAP_V1'], dispatched: false, mutation: 'none' },
    );
  }

  // An older runner ignores the title and would tap the button of any alert.
  if (
    args.command === 'systemAlertTap' &&
    args.alertTitle !== undefined &&
    !lastKnownCapabilities.includes(SYSTEM_ALERT_TITLE_CAPABILITY)
  ) {
    return failResult(
      'RN_FAST_RUNNER_STALE: the active iOS runner cannot check the title of a system alert before it taps a button; nothing was tapped. Re-run, and if it repeats, update or reinstall the plugin.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: [SYSTEM_ALERT_TITLE_CAPABILITY], dispatched: false, mutation: 'none' },
    );
  }

  // A runner without the replace sequence would append to a focused field instead of replacing it.
  if (
    args.command === 'type' &&
    args.focused === true &&
    args.clearFirst === true &&
    !lastKnownCapabilities.includes('FILL_EVIDENCE_V1')
  ) {
    return failResult(
      'RN_FAST_RUNNER_STALE: the active iOS runner cannot replace a focused field; re-run, and if it repeats, update or reinstall the plugin.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: ['FILL_EVIDENCE_V1'], dispatched: false, mutation: 'none' },
    );
  }

  if (
    args.command === 'type' &&
    args.focused &&
    args.clearFirst &&
    !lastKnownCapabilities.includes('FOCUSED_REPLACE_V2')
  ) {
    return failResult(
      'Focused replacement requires a current runner and an operation-fresh focus proof.',
      'RN_FAST_RUNNER_STALE',
      { missingFeatures: ['FOCUSED_REPLACE_V2'], mutation: 'none', dispatched: false },
    );
  }
  if (args.command === 'type' && args.focused && args.clearFirst && !args._focusedProof) {
    return failResult(
      'Focused replacement has no focus proof; no clearing or typing was performed.',
      'NO_TEXT_INPUT_TARGET',
      { mutation: 'none', dispatched: false },
    );
  }

  const dispatchStarted = args.qaTiming?.now() ?? 0;
  const keyboardEvent = (event: 'shown' | 'hidden' | 'relayout') => {
    if (!args.qaTiming) return;
    const at = args.qaTiming.now();
    observeTiming(args.qaTiming.observe, {
      stage: 'keyboard',
      edge: 'point',
      outcome: 'ok',
      at,
      ms: at - dispatchStarted,
      event,
    });
  };
  let keyboardRelayoutRecovered = false;
  // Protocol-v1 runners ignore fresh-geometry fields. Enforce the corrected
  // policy client-side instead of silently downgrading to point containment.
  if (
    withKeyboardGuard(body, args.command, process.env).guardKeyboard === true &&
    runnerState?.protocolVersion === 1
  ) {
    args.qaContext?.invalidate();
    try {
      const legacyDismiss = await postCommand({
        command: 'keyboardDismiss',
        ...(args.bundleId ? { appBundleId: args.bundleId } : {}),
      });
      const data = (legacyDismiss.data ?? {}) as {
        wasVisible?: boolean;
        dismissed?: boolean;
        visible?: boolean;
      };
      if (data.wasVisible && (!data.dismissed || data.visible)) {
        return failResult(
          'KEYBOARD_DISMISS_FAILED: protocol-v1 runner could not dismiss the visible keyboard; no guarded tap was dispatched.',
          'KEYBOARD_DISMISS_FAILED',
          { attemptedTiers: ['native-control', 'native-swipe'], protocolVersion: 1 },
        );
      }
      if (data.wasVisible && data.dismissed) {
        keyboardRelayoutRecovered = true;
        keyboardEvent('hidden');
      }
    } catch (err) {
      throwIfCancelled();
      const mapped = mapRunnerDispatchError(err);
      if (mapped) return mapped;
      throw err;
    }
  }

  const refreshFailure: { result: ToolResult | null } = { result: null };
  const refreshTargetAfterKeyboard = async (): Promise<boolean> => {
    if (!args._targetRef) return true; // raw coordinates remain meaningful after dismissal
    const signature = getCachedSignature(args._targetRef);
    let snapshot: RunnerResponse;
    try {
      snapshot = await postCommand({
        command: 'snapshot',
        interactiveOnly: false,
        ...(args.bundleId ? { appBundleId: args.bundleId } : {}),
      });
    } catch (err) {
      throwIfCancelled();
      refreshFailure.result = mapRunnerDispatchError(err);
      if (refreshFailure.result) return false;
      throw err;
    }
    if (!snapshot.ok || !snapshot.data || typeof snapshot.data !== 'object') return false;
    const data = snapshot.data as {
      nodes?: RunnerSnapshotNode[];
      snapshotGeneration?: number;
      keyboardVisible?: boolean;
    };
    if (!Array.isArray(data.nodes)) return false;
    const flat = mapRunnerNodesToFlat(data.nodes);
    const outcome = updateRefMapFromFlat(flat, {
      ...(typeof data.snapshotGeneration === 'number'
        ? { snapshotGeneration: data.snapshotGeneration }
        : {}),
      ...(typeof data.keyboardVisible === 'boolean'
        ? { keyboardVisible: data.keyboardVisible }
        : {}),
    });
    if (outcome.applied) refsRunnerState = runnerState;
    if (!signature) return false;
    const refreshed = refreshRef(signature, flat);
    if (refreshed.kind === 'ambiguous') {
      refreshFailure.result = failResult(
        'Multiple identities match the keyboard target',
        'TARGET_AMBIGUOUS',
        { mutation: 'none' },
      );
      return false;
    }
    if (refreshed.kind !== 'unique' || refreshed.node.ref !== args._targetRef) return false;
    const target = getFreshRefTarget(args._targetRef, { allowUnknownKeyboardState: true });
    if (!target) return false;
    body.x = Math.round(target.rect.x + target.rect.width / 2);
    body.y = Math.round(target.rect.y + target.rect.height / 2);
    body.targetBounds = target.rect;
    body.snapshotGeneration = target.snapshotGeneration;
    body.snapshotNodeIndex = target.snapshotNodeIndex;
    body.snapshotElementType = target.snapshotElementType;
    if (target.snapshotLabel !== undefined) body.snapshotLabel = target.snapshotLabel;
    else delete body.snapshotLabel;
    if (target.snapshotIdentifier !== undefined)
      body.snapshotIdentifier = target.snapshotIdentifier;
    else delete body.snapshotIdentifier;
    if (target.keyboardStateAtSnapshot !== null)
      body.keyboardStateAtSnapshot = target.keyboardStateAtSnapshot;
    return true;
  };
  if (keyboardRelayoutRecovered && !(await refreshTargetAfterKeyboard())) {
    return refreshFailure.result ?? staleAfterKeyboardDismissal(args._targetRef);
  }

  let resp: RunnerResponse;
  let recovery: TransportRecovery | undefined;
  const qaRecovery: { probeState?: ProbeState; sendUnresolved?: true } = {};
  const diagnoseRefusal = <T>(
    stage: 'dispatch-error' | 'native-response',
    operation: () => T,
    nativeCode?: string,
  ): T =>
    args.qaContext
      ? args.qaContext.diagnoseRefusal(
          () => ({
            stage,
            mutating: isMutatingCommand(args.command),
            ...(stage === 'native-response'
              ? {
                  responseOk: resp?.ok,
                  nativeCode: resp?.error?.code,
                  nativeReason: resp?.error?.reason,
                  nativeMutation: resp?.error?.mutation,
                }
              : {}),
            ...(nativeCode ? { nativeCode } : {}),
            probeState: qaRecovery.probeState,
            recovery: recovery?.outcome,
            sendUnresolved: qaRecovery.sendUnresolved,
          }),
          operation,
        )
      : operation();
  let commandAuthorityBefore = captureFastRunnerCommandAuthority();
  try {
    if (presenceRunner) {
      resp = await sendCommandOnce(
        presenceRunner.port,
        { ...body, commandId: generateCommandId() },
        commandTimeoutMs(args.command),
        undefined,
        args.qaTiming,
      );
    } else {
      let prepared: Awaited<ReturnType<typeof postCommandWithRecovery>> | undefined;
      if (args.command === 'type' && args.focused && args.clearFirst) {
        prepared = await postCommandWithRecovery(
          {
            ...body,
            text: '',
            prepareReplacement: true,
            replacementDeleteCount: args.replacementDeleteCount ?? 0,
          },
          args.qaContext,
          args.qaTiming,
          args._focusedProof,
        );
        if (prepared.resp.ok) body.clearFirst = false;
      }
      ({ resp, recovery } =
        prepared && !prepared.resp.ok
          ? prepared
          : await postCommandWithRecovery(
              withKeyboardGuard(body, args.command, process.env) as Record<string, unknown>,
              args.qaContext,
              args.qaTiming,
              args.command === 'type' && args.focused && args._focusedProof
                ? () => args._focusedProof!(args.clearFirst === true)
                : undefined,
              args.qaContext ? qaRecovery : undefined,
            ));
      if (prepared?.resp.ok && !resp.ok) {
        resp.error = {
          ...resp.error,
          mutation: 'possible',
          message:
            resp.error?.reason === 'focus-proof-refused'
              ? 'Focus left the intended field after clearing; no replacement text was entered.'
              : (resp.error?.message ?? 'Focused replacement failed after clearing.'),
        };
      }
    }
  } catch (err) {
    throwIfCancelled();
    if (presenceRequested) {
      return presenceCaptureUnavailable(
        err instanceof Error ? err.message : String(err),
        'RN_FAST_RUNNER_DOWN',
        true,
      );
    }
    const mapped = mapRunnerDispatchError(err);
    if (mapped) {
      diagnoseRefusal('dispatch-error', () => args.qaContext?.invalidate());
      return mapped;
    }
    const m = err instanceof Error ? err.message : String(err);
    if (m.startsWith('RUNNER_TIMEOUT')) {
      if (advisorySnapshot) return failResult(m, 'RUNNER_TIMEOUT');
      const result = await (args.command === 'type'
        ? containTypeTimeout(args, commandAuthorityBefore)
        : containRunnerTimeout(args.command, m, commandAuthorityBefore));
      diagnoseRefusal(
        'dispatch-error',
        () => args.qaContext?.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed'),
        'RUNNER_TIMEOUT',
      );
      return result;
    }
    diagnoseRefusal('dispatch-error', () =>
      args.qaContext?.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed'),
    );
    throw err;
  }
  if (!presenceRequested && !resp.ok && resp.error?.code === 'KEYBOARD_RELAYOUT_REQUIRED') {
    keyboardEvent('relayout');
    diagnoseRefusal(
      'native-response',
      () => args.qaContext?.refuse('ACTION_OUTCOME_UNCERTAIN', 'keyboard-visible'),
      'KEYBOARD_RELAYOUT_REQUIRED',
    );
    const relayoutFailure = await measureTiming(
      args.qaTiming?.observe,
      args.qaTiming?.now ?? (() => performance.now()),
      'relayout-retap',
      async () => {
        if (!(await refreshTargetAfterKeyboard())) {
          return refreshFailure.result ?? staleAfterKeyboardDismissal(args._targetRef);
        }
        commandAuthorityBefore = captureFastRunnerCommandAuthority();
        try {
          ({ resp, recovery } = await postCommandWithRecovery(
            withKeyboardGuard(body, args.command, process.env) as Record<string, unknown>,
            args.qaContext,
            args.qaTiming,
            args.command === 'type' && args.focused ? args._focusedProof : undefined,
            undefined,
            true,
          ));
        } catch (err) {
          throwIfCancelled();
          const mapped = mapRunnerDispatchError(err);
          if (mapped) return mapped;
          const message = err instanceof Error ? err.message : String(err);
          if (message.startsWith('RUNNER_TIMEOUT')) {
            return args.command === 'type'
              ? containTypeTimeout(args, commandAuthorityBefore)
              : containRunnerTimeout(args.command, message, commandAuthorityBefore);
          }
          throw err;
        }
        keyboardRelayoutRecovered = true;
        return undefined;
      },
      (result) => (result || !resp.ok ? 'failed' : 'ok'),
    );
    if (relayoutFailure) return relayoutFailure;
  }
  if (resp.data && typeof resp.data === 'object') {
    const data = resp.data as Record<string, unknown>;
    if (
      ['dismissed', 'auto_dismissed', 'no_keyboard'].includes(data.keyboardGuard as string) ||
      data.dismissed === true
    )
      keyboardEvent('hidden');
    else if (
      ['keyboard_target', 'not_occluded'].includes(data.keyboardGuard as string) ||
      data.visible === true
    )
      keyboardEvent('shown');
  }
  const recoveryMeta = recovery ? { transportRecovery: recovery } : {};
  const { verifyVerdict, verifyStable } = (resp.data ?? {}) as {
    verifyVerdict?: unknown;
    verifyStable?: unknown;
  };
  // Several inputs at the descriptor are ambiguous too, but the runner never calls that answer stable.
  const readsAsPlaceholder =
    args._placeholderIsEmpty && verifyVerdict === 'ambiguous' && verifyStable === true;
  if (resp.error?.reason !== 'focus-proof-refused' && !readsAsPlaceholder)
    diagnoseRefusal('native-response', () =>
      // Interim moved-Fill rule: a lost verify verdict before any send is the runner finding no
      // single input at the bound descriptor, the same fact the wrapper's rebind refusal reports.
      // An empty expected value that reads as the placeholder is also ambiguous, from a resolved
      // input, so only a non-empty expected value lets ambiguous mean the input was not found.
      args.qaContext &&
      args.command === 'verifyInput' &&
      !resp.error?.code &&
      (verifyVerdict === 'target-lost' || (verifyVerdict === 'ambiguous' && !!args.text)) &&
      args.qaContext.authorizations === 0
        ? args.qaContext.loseBinding('no-input-at-edge')
        : checkQaNativeOutcome(
            args.qaContext,
            resp.error?.code,
            resp.data,
            resp.error?.reason,
            resp.error?.mutation,
          ),
    );
  const announce = resp.ok ? takeQuiescenceAnnouncement() : null;
  if (!resp.ok) {
    const message = resp.error?.message ?? 'runner returned !ok with no error';
    const code = resp.error?.code;
    const shown = runnerMessage(message, code, args);
    if (presenceRequested && resp.error?.reason !== 'app-not-running') {
      if (code === 'IOS_OWNER_PROMPT_PRESENT') return failResult(shown, code, { mutation: 'none' });
      if (
        !advisorySnapshot &&
        (code === 'RUNNER_TIMEOUT' || message.includes('main thread execution timed out'))
      ) {
        await containRunnerTimeout(args.command, shown, commandAuthorityBefore);
        return presenceCaptureUnavailable(shown, 'RN_FAST_RUNNER_DOWN', true, true);
      }
      return presenceCaptureUnavailable(shown, 'RN_FAST_RUNNER_DOWN', true);
    }
    if (code === 'RUNNER_TIMEOUT') {
      if (advisorySnapshot) return failResult(shown, 'RUNNER_TIMEOUT');
      const result = await (args.command === 'type'
        ? containTypeTimeout(args, commandAuthorityBefore)
        : containRunnerTimeout(args.command, shown, commandAuthorityBefore));
      diagnoseRefusal(
        'native-response',
        () => args.qaContext?.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed'),
        'RUNNER_TIMEOUT',
      );
      return result;
    }
    if (
      args.command === 'type' &&
      typeof message === 'string' &&
      message.includes('main thread execution timed out')
    ) {
      const result = await containTypeTimeout(args, commandAuthorityBefore);
      diagnoseRefusal(
        'native-response',
        () => args.qaContext?.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed'),
        'RUNNER_TIMEOUT',
      );
      return result;
    }
    const mutation = resp.error?.mutation;
    const reason = resp.error?.reason;
    const failExtras = {
      ...(recovery ? { transportRecovery: recovery } : {}),
      ...(mutation !== undefined ? { mutation } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
    if (code) {
      return failResult(
        shown,
        code as Parameters<typeof failResult>[1],
        Object.keys(failExtras).length > 0 ? failExtras : undefined,
      );
    }
    return Object.keys(failExtras).length > 0 ? failResult(shown, failExtras) : failResult(shown);
  }

  // Snapshot post-processing: feed the ref map so future press/fill calls
  // can resolve @refs without a separate fetch.
  if (
    args.command === 'snapshot' &&
    (presenceRequested || (resp.data && typeof resp.data === 'object'))
  ) {
    const data = (resp.data ?? {}) as {
      nodes?: RunnerSnapshotNode[];
      snapshotDiagnostics?: unknown;
      tree?: unknown;
      presenceCapture?: unknown;
      truncated?: boolean;
      systemModal?: unknown;
      openAlerts?: unknown;
      snapshotGeneration?: number;
      keyboardVisible?: boolean;
      appProcessIdentifier?: number;
    };
    if (args.labelProvenance) {
      const metadata = resp.data as
        | {
            labelProvenance?: unknown;
            labelProvenanceDiagnostics?: unknown;
            appProcessIdentifier?: unknown;
          }
        | undefined;
      const evidence =
        typeof lastReadAppProcess === 'number' &&
        metadata?.appProcessIdentifier === lastReadAppProcess
          ? labelProvenanceFromWire(metadata?.labelProvenance, args.labelProvenance)
          : undefined;
      return okResult({
        labelProvenance: evidence,
        labelProvenanceDiagnostics:
          typeof lastReadAppProcess !== 'number' ||
          metadata?.appProcessIdentifier !== lastReadAppProcess
            ? unavailableProvenance('process-mismatch')
            : (provenanceDiagnosticFromWire(metadata?.labelProvenanceDiagnostics) ??
              unavailableProvenance(evidence ? 'available' : 'unavailable')),
      });
    }
    const missingRefFreshness =
      presenceRequested &&
      (typeof data.keyboardVisible !== 'boolean' ||
        !isNonNegativeSafeInteger(data.snapshotGeneration) ||
        !Array.isArray(data.nodes));
    if (missingRefFreshness) {
      clearRefMap();
      dirtySnapshotPlatforms.add('ios');
    }
    // A snapshot whose caller's deadline or run already ended publishes no refs.
    throwIfCancelled();
    if (Array.isArray(data.nodes)) {
      const inventory = qaReadOnly ? snapshotInventory() : undefined;
      const flat = mapRunnerNodesToFlat(data.nodes, false, inventory);
      const outcome: RefMapUpdateOutcome = missingRefFreshness
        ? { applied: false, reason: 'snapshot-ref-freshness-unknown' }
        : updateRefMapFromFlat(flat, {
            ...(typeof data.snapshotGeneration === 'number'
              ? { snapshotGeneration: data.snapshotGeneration }
              : {}),
            ...(typeof data.keyboardVisible === 'boolean'
              ? { keyboardVisible: data.keyboardVisible }
              : {}),
          });
      if (outcome.applied) refsRunnerState = runnerState;
      const snapshotVerdict = buildSnapshotVerdict('qaren-ios-runner', flat.length, outcome);
      if (
        qaReadOnly &&
        snapshotVerdict.state === 'ok' &&
        data.truncated === false &&
        data.nodes.length === flat.length
      )
        relaunchCapturePending = false;
      if (Number.isSafeInteger(data.appProcessIdentifier) && (data.appProcessIdentifier ?? 0) > 0)
        lastReadAppProcess = data.appProcessIdentifier;
      const systemModal = systemModalDiagnostic(data.systemModal);
      return okResult(
        {
          nodes: qaReadOnly ? mapRunnerNodesToFlat(data.nodes, true) : flat,
          ...(inventory
            ? {
                snapshotDiagnostics: normalizedSnapshotDiagnostics(
                  diagnosticField(data, 'snapshotDiagnostics'),
                  inventory,
                ),
              }
            : {}),
          ...(Object.hasOwn(data, 'presenceCapture')
            ? { presenceCapture: data.presenceCapture }
            : {}),
          normalizationDroppedNodes: data.nodes.length - flat.length,
          ...(typeof data.truncated === 'boolean' ? { truncated: data.truncated } : {}),
          ...(typeof data.keyboardVisible === 'boolean'
            ? { keyboardVisible: data.keyboardVisible }
            : {}),
          ...(typeof data.snapshotGeneration === 'number'
            ? { snapshotGeneration: data.snapshotGeneration }
            : {}),
          ...(typeof data.appProcessIdentifier === 'number'
            ? { appProcessIdentifier: data.appProcessIdentifier }
            : {}),
          ...(isNonNegativeSafeInteger(data.openAlerts) ? { openAlerts: data.openAlerts } : {}),
        },
        {
          meta: {
            ...announce,
            snapshotVerdict,
            ...recoveryMeta,
            ...(systemModal ? { systemModal } : {}),
          },
        },
      );
    }
    // Defensive fallback: the test seam mocks `{ tree: ... }`. Don't crash.
    const fallbackMeta = {
      ...announce,
      ...recoveryMeta,
      ...(missingRefFreshness
        ? {
            snapshotVerdict: buildSnapshotVerdict('qaren-ios-runner', 0, {
              applied: false,
              reason: 'snapshot-ref-freshness-unknown',
            }),
          }
        : {}),
    };
    const fallbackData = { ...data };
    delete fallbackData.snapshotDiagnostics;
    return okResult(
      fallbackData,
      Object.keys(fallbackMeta).length ? { meta: fallbackMeta } : undefined,
    );
  }

  const finalMeta = {
    ...announce,
    ...recoveryMeta,
    ...(keyboardRelayoutRecovered ? { keyboardGuard: 'auto_dismissed' } : {}),
  };
  return okResult(resp.data ?? {}, Object.keys(finalMeta).length ? { meta: finalMeta } : undefined);
}

export async function readIOSHitProbe(
  ref: string,
  bundleId: string,
  generation: number,
  qaContext: QaDispatchContext,
  identity: HitProbeIdentity,
): Promise<HitProbeResult> {
  return (await readIOSHitProbeWithReason(ref, bundleId, generation, qaContext, identity)).result;
}

// The same read, with the fixed word that says why an unavailable read gave no answer.
export async function readIOSHitProbeWithReason(
  ref: string,
  bundleId: string,
  generation: number,
  qaContext: QaDispatchContext,
  identity: HitProbeIdentity,
): Promise<HitProbeRead> {
  const target = getFreshRefTarget(ref);
  if (!target || target.snapshotGeneration !== generation)
    return { result: 'unavailable', reason: 'stale-ref' };
  if (
    (identity.identifier
      ? target.snapshotIdentifier !== identity.identifier
      : target.snapshotLabel !== identity.label) ||
    (['x', 'y', 'width', 'height'] as const).some(
      (key) => target.rect[key] !== identity.rect[key],
    ) ||
    (!target.snapshotIdentifier && !target.snapshotLabel)
  )
    return { result: 'unavailable', reason: 'identity-changed' };
  if (qaContext.expired) return { result: 'unavailable', reason: expiredHitProbeReason(qaContext) };
  try {
    const response = await runIOS({
      command: 'hitProbe',
      bundleId,
      qaContext,
      qaReadOnly: true,
      targetBounds: target.rect,
      snapshotGeneration: target.snapshotGeneration,
      snapshotNodeIndex: target.snapshotNodeIndex,
      snapshotElementType: target.snapshotElementType,
      snapshotIdentifier: target.snapshotIdentifier,
      snapshotLabel: target.snapshotLabel,
    });
    if (response.isError) return { result: 'unavailable', reason: 'runner-refused' };
    if (qaContext.expired)
      return { result: 'unavailable', reason: expiredHitProbeReason(qaContext) };
    // Name what changed during the read: the ref is gone, its generation moved, or its identity or frame did.
    const after = getFreshRefTarget(ref);
    if (JSON.stringify(after) !== JSON.stringify(target))
      return {
        result: 'unavailable',
        reason: !after
          ? 'stale-ref'
          : after.snapshotGeneration !== target.snapshotGeneration
            ? 'generation-changed'
            : 'identity-changed',
      };
    const { data, meta } = JSON.parse(response.content[0]?.text ?? '{}') as {
      data?: { hitProbe?: unknown; snapshotGeneration?: unknown; liveCheckReason?: unknown };
      meta?: { hitProbeUnavailable?: unknown };
    };
    const local = CLIENT_UNAVAILABLE.find((word) => word === meta?.hitProbeUnavailable);
    if (local) return { result: 'unavailable', reason: local };
    // A runner reply speaks for this read only at this generation, and only in the runner's own words;
    // a reply without a numeric generation shows no mismatch, so it explains nothing.
    if (typeof data?.snapshotGeneration !== 'number')
      return { result: 'unavailable', reason: 'unreported' };
    if (data.snapshotGeneration !== generation)
      return { result: 'unavailable', reason: 'generation-changed' };
    const result = HIT_PROBE_RESULTS.find((listed) => listed === data?.hitProbe);
    if (result !== undefined && result !== 'unavailable') return { result };
    // A runner word explains only an exact `unavailable`; a missing or unknown result explains nothing.
    return {
      result: 'unavailable',
      reason:
        (result === 'unavailable' &&
          RUNNER_LIVE_CHECK_REASONS.find((word) => word === data?.liveCheckReason)) ||
        'unreported',
    };
  } catch (error) {
    if (isAbort(error) || (error instanceof QaDispatchError && error.code === 'RUN_CANCELLED'))
      throw error;
    return { result: 'unavailable', reason: hitProbeErrorReason(error) };
  }
}

export async function readIOSLabelProvenance(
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
  const result = await runIOS({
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
