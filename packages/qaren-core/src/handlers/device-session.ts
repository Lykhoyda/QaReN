import {
  isAbort,
  execFile as execFileCb,
  interruptible,
  cancellationSignal,
  timeLeft,
  sleep,
  withCancellation,
  withDeadline,
} from '../domain/cancellation.js';
import { QaDispatchError, type QaDispatchContext } from '../domain/qa-dispatch.js';
import { appProcessIds, PROCESS_LOOK_MS } from '../domain/app-process.js';
import { setPlayProtectPhase } from '../domain/play-protect-prompt.js';
import type { TimingContext } from '../qa/timing.js';
import { isMockWalk } from '../domain/mock-world.js';
import {
  admitAndroidOpen,
  readAndroidOpeningFront,
  type AndroidFrontRefusalCode,
  type AndroidOpenAdmission,
  type AndroidOpeningFront,
  openingRefusalMessage,
  openingWaited,
} from '../qa/android-front.js';
import type { AndroidFrontHold } from '../qa/walker.js';
import { promisify } from 'node:util';
import {
  runNative,
  setActiveSession,
  clearActiveSession,
  getActiveSession,
  ensureFastRunner,
  ensureRunnerForCommand,
  attachMetaNote,
  cacheSnapshot,
  markSnapshotDirty,
  getAdbSerial,
} from '../agent-device-wrapper.js';
import {
  consumePendingFastRunnerArtifactNote,
  READY_TIMEOUT_MS,
  resetRunnerRebuildBudgetForCurrentPlugin,
  stopFastRunner,
  terminateRunnerHost,
} from '../runners/qaren-ios-runner-client.js';
import {
  stopAndroidRunner,
  reapActiveAndroidRunner,
  startAndroidRunner,
  runAndroid,
  getAndroidRunnerState,
  waitForAndroidRunnerHealth,
  consumePendingAndroidUpgradeNote,
} from '../runners/qaren-android-runner-client.js';
import { launchApp, resolveAndroidLifecycleTarget } from './app-lifecycle.js';
import { markCdpStale } from '../cdp/recovery.js';
import {
  detectAndroidExternalRunner,
  detectIosExternalRunner,
  foreignRunnerNotice,
} from '../runners/external-runner-detect.js';
import { foregroundTimeoutMessage } from '../runners/runner-text.js';
import { ensureSingleRunner } from '../runners/ensure-single-runner.js';
import { foreignGateEnabled } from '../lifecycle/foreign-flow-gate.js';
import { suppressIOSAutocorrect } from '../runners/suppress-ios-autocorrect.js';
import { resetWedgeRecoveryCounter } from '../cdp/recover-wedge.js';
import { resetDetachedRecoveryCounter } from '../cdp/recover-detached.js';
import type { ToolResult } from '../utils.js';
import type { ToolErrorCode } from '../types.js';
import { okResult, failResult, warnResult } from '../utils.js';
import { resolveBundleId } from '../project-config.js';
import { isValidBundleId } from '../domain/maestro-validator.js';
import { runnerStartRefusal } from '../domain/runner-start-refusal.js';
import { logger } from '../logger.js';
import {
  isAgentDeviceRunnerSentinel,
  recoverFromRunnerLeak,
  type RunnerLeakNode,
} from './runner-leak-recovery.js';
import { closeDeviceSession } from './device-session-close.js';
import type { IosPhysicalTarget } from '../domain/ios-physical-target.js';
import { recommendForegroundSurfaceRemedy } from '../domain/foreground-surface-remedy.js';
import { foregroundSurfaceFromSnapshot } from './expo-dev-menu.js';

const execFile = promisify(execFileCb);

// The iOS open's app launch after a ready runner, bounded by its own timeout.
const IOS_APP_LAUNCH_TIMEOUT_MS = 10_000;
// AI-523: an open keeps this after its runner start for the launch, the bind and the bundle proof.
const OPEN_AFTER_RUNNER_MS = IOS_APP_LAUNCH_TIMEOUT_MS + 5_000;

// How long an Android opening goes on trying to read the app, counted from its first try. The runner's own
// wait for the app is 10 s; just booted emulators took up to 13.5 s to draw an app's first screen.
const ANDROID_OPENING_WAIT_MS = 60_000;
const ANDROID_OPENING_PAUSE_MS = 1_000;
// An Android opening keeps this before its deadline to stop the runner and answer with the cause.
const ANDROID_OPENING_CLEANUP_MS = 10_000;
// And this for the read that names what is in front when the tries end.
const ANDROID_OPENING_LAST_READ_MS = 5_000;
// A slow device's runner can miss the client's one-second health check, so it counts as gone only after this.
const ANDROID_OPENING_HEALTH_MS = 5_000;

type SnapshotAction = 'open' | 'close' | 'snapshot';

interface SnapshotArgs {
  qaTiming?: TimingContext;
  qaContext?: QaDispatchContext;
  qaReadOnly?: boolean;
  leakRecovery?: false;
  action: SnapshotAction;
  appId?: string;
  /** Exact authority-bound iOS UDID or Android serial. */
  deviceId?: string;
  platform?: string;
  sessionName?: string;
  /** Attach to the exact already-running app process without relaunching it. */
  attachOnly?: boolean;
  /** A run's first open on iOS: start the runner attach-only when the app is running, with a full
   * start as the fallback; ignored on Android and when attachOnly is true. */
  attachFirst?: boolean;
  /** Told the process that the open's own iOS launch answered with. */
  iosAppLaunched?: (pid: number) => Promise<void>;
  /** AI-523: performance.now() ms by which the open must finish; its iOS runner start fits inside. */
  openDeadline?: number;
  /** An attach-only open on a physical iPhone: the CLI launched and proved the app; no simctl runs. */
  iosPhysical?: IosPhysicalTarget;
  platformPresence?: boolean;
  presenceBudgetMs?: number;
  /** iOS: list every view, also one with no label, testID or value. */
  everyView?: boolean;
  /** Android: read NotificationManagerService's active toast queue for an absence check. */
  includeToast?: boolean;
  /** Android: also tell which words the screen shows. */
  textPaint?: boolean;
}

/**
 * Check app liveness on the exact selected device; never use an ambiguous
 * simulator or adb target.
 */
export async function isAppRunning(
  platform: string | undefined,
  bundleId: string,
  probes?: {
    ios?: (bundleId: string, deviceId: string) => Promise<boolean>;
    android?: (bundleId: string, deviceId?: string) => Promise<boolean>;
  },
  deviceId?: string,
): Promise<boolean> {
  const p = (platform ?? 'ios').toLowerCase();
  if (p === 'android') {
    return (probes?.android ?? defaultAndroidProbe)(bundleId, deviceId);
  }
  const exactDeviceId = deviceId?.trim();
  if (!exactDeviceId) return false;
  return (probes?.ios ?? defaultIOSProbe)(bundleId, exactDeviceId);
}

export function buildIosAppRunningArgs(deviceId: string): string[] {
  return ['simctl', 'spawn', deviceId, 'launchctl', 'list'];
}

// launchctl list rows are "PID Status Label"; a loaded-but-dead job shows "-" as PID.
export function iosAppJobPid(launchctlList: string, bundleId: string): number | undefined {
  const label = `UIKitApplication:${bundleId}[`;
  for (const line of launchctlList.split('\n')) {
    const [pid, , job] = line.trim().split(/\s+/);
    if (/^\d+$/.test(pid ?? '') && job?.startsWith(label) === true) return Number(pid);
  }
  return undefined;
}

export function iosAppJobRunning(launchctlList: string, bundleId: string): boolean {
  return iosAppJobPid(launchctlList, bundleId) !== undefined;
}

export async function iosAppProcessId(
  bundleId: string,
  deviceId: string,
  until = Infinity,
): Promise<number | undefined> {
  const { stdout } = await execFile('xcrun', buildIosAppRunningArgs(deviceId), {
    timeout: timeLeft(5000, until),
    encoding: 'utf8',
  });
  return iosAppJobPid(stdout, bundleId);
}

// A failed or timed-out probe rejects: an unanswered launchctl is not evidence that the app is gone.
async function defaultIOSProbe(bundleId: string, deviceId: string): Promise<boolean> {
  return (await iosAppProcessId(bundleId, deviceId)) !== undefined;
}

export function buildAndroidPidofArgs(bundleId: string, deviceId?: string): string[] {
  return [...(deviceId ? ['-s', deviceId] : []), 'shell', 'pidof', bundleId];
}

export const APP_PROCESSES_UNREAD = "the app's processes could not be read";

// A failed read rejects, as in the iOS probe: an adb that lost the device says nothing about the app.
async function defaultAndroidProbe(bundleId: string, deviceId?: string): Promise<boolean> {
  const read = await adbPidof(buildAndroidPidofArgs(bundleId, deviceId), performance.now() + 3000);
  const answer = androidPidofAnswer(read);
  if (answer === 'fault') throw new Error(APP_PROCESSES_UNREAD);
  return answer === 'running';
}

export type AndroidPidofRead = {
  code: unknown;
  stdout: string;
  stderr: string;
  killed?: boolean;
};

// "Not running" is only a clean exit with nothing on either stream; anything else unexpected is a fault.
export function androidPidofAnswer({
  code,
  stdout,
  stderr,
  killed,
}: AndroidPidofRead): 'running' | 'none' | 'fault' {
  if (killed) return 'fault';
  if (
    code === 0 &&
    stdout.split(/\s+/).some((token) => /^\d+$/.test(token) && Number(token) <= 4_294_967_295)
  )
    return 'running';
  if ((code === 0 || code === 1) && !stdout.trim() && !stderr.trim()) return 'none';
  return 'fault';
}

async function adbPidof(args: string[], until = Infinity): Promise<AndroidPidofRead> {
  const timeout = timeLeft(5000, until);
  try {
    const { stdout, stderr } = await execFile('adb', args, { timeout, encoding: 'utf8' });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (isAbort(error)) throw error;
    const failed = error as { code?: unknown; stdout?: string; stderr?: string; killed?: unknown };
    return {
      code: failed.code,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
      killed: failed.killed === true,
    };
  }
}

// Unlike in the liveness probe above, "not running" needs two empty reads a second apart.
export async function androidAppProcess(
  appId: string,
  serial: string,
  run: (args: string[]) => Promise<AndroidPidofRead> = adbPidof,
): Promise<boolean> {
  if (
    typeof appId !== 'string' ||
    !/^[A-Za-z0-9._]+$/.test(appId) ||
    typeof serial !== 'string' ||
    !serial
  )
    throw new Error('the app process read needs an exact app id and adb serial');
  const args = [...resolveAndroidLifecycleTarget(serial), 'shell', 'pidof', appId];
  for (let read = 1; ; read++) {
    const answer = androidPidofAnswer(await run(args));
    if (answer === 'running') return true;
    if (answer === 'fault') throw new Error("the app's process could not be read");
    if (read === 2) return false;
    await sleep(1000);
  }
}

// The app's one process id, undefined when two empty reads a second apart show it is not running. Several ids are
// looked at again after a second, which leaves out a short-lived child; a failed read, or no single app process
// then, rejects. A live app is in every answer, so with `known`, the process the caller compares with, one answer
// is enough: `known` when it is listed, any other id when it is not.
export async function androidAppProcessId(
  appId: string,
  serial: string,
  {
    known,
    until = Infinity,
    run = adbPidof,
    pause = sleep,
  }: {
    known?: number;
    until?: number;
    run?: TimedAdbRead;
    pause?: (ms: number) => Promise<void>;
  } = {},
): Promise<number | undefined> {
  for (let attempt = 1; ; attempt++) {
    const ids = await androidAppProcessIds(appId, serial, until, run);
    if (known !== undefined && ids.includes(known)) return known;
    if (ids.length === 1 || (known !== undefined && ids.length)) return ids[0];
    if (!ids.length && attempt === 2) return undefined;
    // The pause and at least a moment to read after it.
    timeLeft(PROCESS_LOOK_MS, until - PROCESS_LOOK_MS);
    await pause(PROCESS_LOOK_MS);
    if (!ids.length) continue;
    const running = appProcessIds(ids, await androidProcessParents(ids, serial, until, run));
    if (running.length === 1) return running[0];
    throw new Error(
      running.length
        ? 'more than one process of the app is running, as when it is open in two profiles'
        : "the app's process ended while it was read",
    );
  }
}

// `until` is a performance.now() deadline, as in adbPidof.
type TimedAdbRead = (args: string[], until: number) => Promise<AndroidPidofRead>;

// Every id one answer prints; an empty list is one empty answer, not yet proof that the app is gone.
export async function androidAppProcessIds(
  appId: string,
  serial: string,
  until: number,
  run: TimedAdbRead = adbPidof,
): Promise<number[]> {
  if (
    typeof appId !== 'string' ||
    !/^[A-Za-z0-9._]+$/.test(appId) ||
    typeof serial !== 'string' ||
    !serial
  )
    throw new Error('the app process read needs an exact app id and adb serial');
  const read = await run(
    [...resolveAndroidLifecycleTarget(serial), 'shell', 'pidof', appId],
    until,
  );
  const answer = androidPidofAnswer(read);
  if (answer === 'fault') throw new Error(APP_PROCESSES_UNREAD);
  if (answer === 'none') return [];
  return read.stdout
    .split(/\s+/)
    .filter((token) => /^\d+$/.test(token))
    .map(Number);
}

// The parent of each given id that is still running. The header line is the answer: with no row to print,
// Android 11 exits 0 and Android 14 and later exit 1.
export async function androidProcessParents(
  ids: readonly number[],
  serial: string,
  until: number,
  run: TimedAdbRead = adbPidof,
): Promise<Map<number, number>> {
  if (!ids.length || !ids.every((id) => Number.isSafeInteger(id) && id > 0) || !serial)
    throw new Error('the parent read needs process ids and an adb serial');
  const read = await run(
    [
      ...resolveAndroidLifecycleTarget(serial),
      'shell',
      'ps',
      '-o',
      'PID,PPID',
      '-p',
      ids.join(','),
    ],
    until,
  );
  const [header, ...rows] = read.stdout.trim().split(/\r?\n/);
  if (read.killed || !/^\s*PID\s+PPID\s*$/.test(header ?? ''))
    throw new Error("the processes' parents could not be read");
  const parents = new Map<number, number>();
  for (const row of rows) {
    const [, id, parent] = /^\s*(\d+)\s+(\d+)\s*$/.exec(row) ?? [];
    if (id === undefined) throw new Error("the processes' parents could not be read");
    parents.set(Number(id), Number(parent));
  }
  return parents;
}

export function buildAndroidAppLaunchArgs(deviceId: string, appId: string): string[] {
  // Keyless AVDs abort monkey with exit 251 when its default SYS_KEYS bucket is
  // non-empty. This invocation injects only the launcher event, so disabling
  // that unavailable random-event bucket changes no intended behavior.
  return [
    '-s',
    deviceId,
    'shell',
    'monkey',
    '--pct-syskeys',
    '0',
    '-p',
    appId,
    '-c',
    'android.intent.category.LAUNCHER',
    '1',
  ];
}

class AndroidAppLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AndroidAppLaunchError';
  }
}

class AndroidOpeningError extends Error {
  constructor(
    readonly code: AndroidFrontRefusalCode | 'ANDROID_APP_NOT_READY',
    message: string,
    // How long the opening waited without telling the window, often for lack of time; the walk may still name it.
    readonly unreadMs?: number,
  ) {
    super(message);
    this.name = 'AndroidOpeningError';
  }
}

interface AndroidReadRefusal {
  message: string;
  // The runner answered, but it could not read the app's screen.
  unread: boolean;
}

const UNREAD_CODES = new Set([
  'ACTION_CONTEXT_CHANGED',
  'ACCESSIBILITY_UNAVAILABLE',
  'NATIVE_CAPTURE_UNAVAILABLE',
  'SYSTEM_DIALOG_INTERRUPTED',
]);

function androidReadRefusal(readiness: ToolResult, appId: string): AndroidReadRefusal | undefined {
  if (!readiness.isError) return undefined;
  const envelope = JSON.parse(readiness.content[0]?.text ?? '{}') as {
    error?: string;
    code?: string;
    meta?: { code?: string };
  };
  const readCode = envelope.code ?? envelope.meta?.code;
  return {
    message: `${envelope.code ?? 'ANDROID_UI_NOT_READY'}: ${envelope.error ?? 'the app did not expose its UI through accessibility after launch'}`,
    unread:
      UNREAD_CODES.has(readCode ?? '') ||
      (readCode === 'RUNNER_ERROR' && envelope.error === foregroundTimeoutMessage(appId)),
  };
}

function androidOpeningError(
  seen: AndroidOpeningFront | undefined,
  waitedMs: number,
): AndroidOpeningError {
  const front = seen?.front ?? 'unknown';
  if (!seen?.named)
    return new AndroidOpeningError(
      'ANDROID_APP_NOT_READY',
      `the app was opened, but QaReN could not read its screen; front: ${front}; ${openingWaited(waitedMs)}`,
      front === 'unknown' ? waitedMs : undefined,
    );
  const { refusal } = seen.named;
  return new AndroidOpeningError(
    refusal.code,
    openingRefusalMessage(refusal, waitedMs, seen.appAlive),
  );
}

interface DeviceSnapshotDependencies {
  probeAndroidUi?: (deviceId: string, appId: string, readOnly: boolean) => Promise<ToolResult>;
  probeReactNativeUi?: (
    platform: 'ios' | 'android',
    deviceId: string,
    appId: string,
  ) => Promise<boolean>;
  isAppRunning?: (platform: string, appId: string, deviceId: string) => Promise<boolean>;
  startAndroidRunner?: (deviceId: string, appId: string) => Promise<unknown>;
  launchIosApp?: (deviceId: string, appId: string) => Promise<{ stdout: string } | void>;
  launchAndroidApp?: (deviceId: string, appId: string) => Promise<void>;
  admitAndroidOpen?: (
    deviceId: string,
    appId: string,
    budgetMs: number,
    launch: (() => Promise<void>) | undefined,
  ) => Promise<AndroidOpenAdmission>;
  readAndroidOpeningFront?: typeof readAndroidOpeningFront;
  pauseAndroidOpening?: (ms: number) => Promise<void>;
  bindRunner?: (
    platform: 'ios' | 'android',
    deviceId: string,
    appId: string,
  ) => Promise<void> | void;
  unbindRunner?: (beforeRelease?: (platform: 'ios' | 'android') => void) => Promise<void> | void;
  resetIosRunnerRebuildBudget?: () => void;
  ensureIosRunner?: typeof ensureRunnerForCommand;
  stopIosRunner?: typeof stopFastRunner;
  terminateIosRunnerHost?: typeof terminateRunnerHost;
  ensureSingleIosRunner?: typeof ensureSingleRunner;
  suppressIosAutocorrect?: typeof suppressIOSAutocorrect;
  reapAndroidRunner?: typeof reapActiveAndroidRunner;
  remedyAuthorityAvailable?: () => boolean | Promise<boolean>;
}

const openNote = (line: string): void => {
  process.stderr.write(`qaren-core: ${line}\n`);
};

export function createDeviceSnapshotHandler(
  deps: DeviceSnapshotDependencies = {},
): (args: SnapshotArgs) => Promise<ToolResult> {
  const probeAndroidUi =
    deps.probeAndroidUi ??
    ((deviceId: string, appId: string, readOnly: boolean) =>
      runAndroid({
        command: 'snapshot',
        deviceId,
        bundleId: appId,
        interactiveOnly: false,
        ...(readOnly ? { qaReadOnly: true } : {}),
      }));
  const isAppRunningFn =
    deps.isAppRunning ??
    ((platform: string, appId: string, deviceId: string) =>
      isAppRunning(platform, appId, undefined, deviceId));
  const startAndroidRunnerFn =
    deps.startAndroidRunner ??
    ((deviceId: string, appId: string) =>
      interruptible(() =>
        startAndroidRunner(deviceId, appId, undefined, { allowArtifactRebuild: true }),
      ));
  const launchAndroidApp =
    deps.launchAndroidApp ??
    (async (deviceId: string, appId: string) => {
      await execFile('adb', buildAndroidAppLaunchArgs(deviceId, appId), {
        timeout: 10_000,
        encoding: 'utf8',
      });
    });
  const admitOpen = deps.admitAndroidOpen ?? admitAndroidOpen;
  const readOpeningFront = deps.readAndroidOpeningFront ?? readAndroidOpeningFront;
  const pauseOpening = deps.pauseAndroidOpening ?? sleep;
  const runnerAnswers = async (): Promise<boolean> => {
    const runner = getAndroidRunnerState();
    return (
      runner !== null &&
      (await waitForAndroidRunnerHealth(runner.hostPort, {
        timeoutMs: ANDROID_OPENING_HEALTH_MS,
      }))
    );
  };
  // Tries again only while the runner answers but cannot read the app; any other refusal is the caller's.
  const readOpenedApp = async (
    deviceId: string,
    appId: string,
    openDeadline: number,
    attachOnly: boolean,
  ): Promise<AndroidReadRefusal | undefined> => {
    const started = performance.now();
    const elapsed = (): number => performance.now() - started;
    const lastRead = openDeadline - ANDROID_OPENING_CLEANUP_MS;
    const limit = Math.min(
      started + ANDROID_OPENING_WAIT_MS,
      lastRead - ANDROID_OPENING_LAST_READ_MS,
    );
    const cut = new Error('Android opening wait ended');
    let tries = 1;
    const note = (line: string): void =>
      openNote(`open-wait ${line} tries=${tries} ms=${Math.round(elapsed())}`);
    const readApp = async (
      read: () => Promise<ToolResult>,
      before?: AndroidReadRefusal,
    ): Promise<AndroidReadRefusal | undefined> => {
      try {
        return androidReadRefusal(await read(), appId);
      } catch (error) {
        const unread =
          error === cut ||
          (error instanceof QaDispatchError && error.code === 'ACTION_CONTEXT_CHANGED') ||
          (error instanceof Error && error.message.startsWith('RUNNER_TIMEOUT'));
        if (!unread) throw error;
        // An app too busy to be read and a runner that is gone end a read in the same ways, so only the
        // runner's own answer tells them apart.
        if (await interruptible(runnerAnswers))
          return before ?? { message: (error as Error).message, unread: true };
        note('runner=not-answering next=stop');
        return {
          message:
            "RN_ANDROID_RUNNER_DOWN: QaReN's Android runner stopped answering while the app was coming up",
          unread: false,
        };
      }
    };
    let refusal = await readApp(() =>
      interruptible(() => probeAndroidUi(deviceId, appId, attachOnly)),
    );
    for (; ; tries++) {
      if (!refusal) {
        if (tries > 1) note('result=ready');
        return undefined;
      }
      if (!refusal.unread) return refusal;
      const seen = await interruptible(() => readOpeningFront(deviceId, appId, lastRead));
      if (!seen) {
        // An unread refusal means that the runner answered, so the runner is not the cause.
        note('front=unread next=limit');
        throw androidOpeningError(undefined, elapsed());
      }
      const atLimit = performance.now() + ANDROID_OPENING_PAUSE_MS >= limit;
      // A mocked app started from here would lose the scenario it was launched with.
      const next = attachOnly && seen.step === 'bring-forward' ? 'read-again' : seen.step;
      const step = next !== 'stop' && atLimit ? 'limit' : next;
      const app =
        seen.appAlive === undefined ? 'unread' : seen.appAlive ? 'running' : 'not-running';
      note(`front=${seen.front} app=${app} next=${step}`);
      if (step === 'stop' || step === 'limit') throw androidOpeningError(seen, elapsed());
      await interruptible(() => pauseOpening(ANDROID_OPENING_PAUSE_MS));
      refusal = await readApp(
        () =>
          withDeadline(limit, cut, () => probeAndroidUi(deviceId, appId, step !== 'bring-forward')),
        refusal,
      );
    }
  };
  const ensureIosRunner = deps.ensureIosRunner ?? ensureRunnerForCommand;
  const stopIosRunner = deps.stopIosRunner ?? stopFastRunner;
  const reapAndroidRunner = deps.reapAndroidRunner ?? reapActiveAndroidRunner;
  return async (args) => {
    const action = args.action ?? 'snapshot';
    if ((args.qaContext || args.qaReadOnly) && action !== 'snapshot') {
      if (args.qaContext) args.qaContext.invalidate();
      throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
    }

    if (action === 'open') {
      let appId = args.appId;
      let autoDetected = false;
      let reactNativeUiReady: boolean | null = null;
      let androidUiReadRefused = false;
      let openHold: AndroidFrontHold | undefined;

      if (!appId) {
        const platform = args.platform ?? 'ios';
        appId = resolveBundleId(platform) ?? undefined;
        if (!appId) {
          return failResult(
            'appId is required for action=open (e.g. "com.example.app"). ' +
              'Could not auto-detect from app.json — provide appId explicitly.',
          );
        }
        autoDetected = true;
      }

      // Phase 134.2 (deepsec HIGH): when attachOnly=true on Android,
      // `appId` reaches `adb shell pidof <appId>`, where the remote shell
      // re-interprets argv. Validate against the strict bundle-ID regex
      // before any adb invocation. Expo Go bundles (`host.exp.Exponent`)
      // satisfy the regex so the EXPO_GO_BUNDLES check below still fires
      // correctly.
      if (!isValidBundleId(appId)) {
        return failResult(
          `Invalid appId "${String(appId).slice(0, 80)}" — must be reverse-DNS bundle identifier (e.g. com.example.app)`,
          'INVALID_APPID',
        );
      }

      // Refuse Expo Go — the in-tree device runner needs a Dev Client or
      // standalone build and cannot drive Expo Go.
      const EXPO_GO_BUNDLES = ['host.exp.Exponent', 'host.exp.exponent'];
      if (EXPO_GO_BUNDLES.includes(appId)) {
        return failResult(
          'Expo Go is not supported — the in-tree device runner needs a Dev Client or standalone build.',
        );
      }

      const sessionName = args.sessionName ?? `qaren-${Date.now()}`;

      // A device_snapshot action=open with `platform` OMITTED still opens an iOS session.
      const platform = (args.platform ?? 'ios').toLowerCase();
      const lockPlatform: 'ios' | 'android' = platform === 'android' ? 'android' : 'ios';

      // GH#202 Phase 2 Task 4: resolve device id NATIVELY (no agent-device).
      const deviceId = args.deviceId?.trim();
      if (!deviceId) {
        return failResult(
          `Exact ${platform} deviceId is required; ambient booted/first-device selection is diagnostic only.`,
          'DEVICE_AUTHORITY_MISMATCH',
        );
      }

      const physical = args.iosPhysical;
      if (
        physical &&
        (lockPlatform !== 'ios' || physical.hardwareUdid !== deviceId || args.attachOnly !== true)
      ) {
        return failResult(
          'A physical iPhone opens attach-only, on iOS, for the device the run named.',
          'DEVICE_AUTHORITY_MISMATCH',
        );
      }

      // An unread process list cannot prove the app stopped. Only an ordinary open may fall back to a full start.
      const readRunning = () =>
        interruptible(() =>
          isAppRunningFn(platform, appId, deviceId).catch((error: unknown) => {
            if (isAbort(error)) throw error;
            return undefined;
          }),
        );
      // A phone has no simctl: the CLI proved its app process, and the runner binds only that pid.
      if (args.attachOnly && !physical) {
        const running = await readRunning();
        if (running === undefined) {
          return failResult(
            `attachOnly=true but QaReN could not tell whether ${appId} is running on ${platform}: ${APP_PROCESSES_UNREAD}.`,
            'NOT_CONNECTED',
            { reason: 'app-processes-unread' },
          );
        }
        if (!running) {
          return failResult(
            `attachOnly=true but ${appId} is not running on ${platform}. Launch it manually or drop attachOnly.`,
            'NOT_CONNECTED',
          );
        }
      }

      // Ensure runner + launch.
      // GH #383: the transparent-upgrade note must surface on EVERY entry path,
      // not just runNative — capture it here and attach to the open result.
      let upgradeNote: string | undefined;
      try {
        if (lockPlatform === 'ios') {
          // ensureRunnerForCommand re-probes liveness and returns a clean
          // {ok:false,message} when the XCUITest rig can't come up (ensureFastRunner
          // swallows its own start error), so `open` surfaces RN_FAST_RUNNER_DOWN
          // here instead of falsely reporting success against an un-prebuilt rig.
          // GH #383: propagate its typed code (RUNNER_PROTOCOL_MISMATCH) when set.
          // GH #418: open is the only entry allowed to invalidate a stale
          // runner artifact and pay the cold rebuild (mid-flow refuses fast).
          // AI-523: the start leaves the open its tail, never less than one window from now.
          const readyDeadline =
            args.openDeadline === undefined
              ? undefined
              : Math.max(
                  args.openDeadline - OPEN_AFTER_RUNNER_MS,
                  Math.min(args.openDeadline, performance.now() + READY_TIMEOUT_MS),
                );
          // A full start shows the runner's own app over the target before the launch below returns it.
          // Attach-only keeps the target in front, but fails when it is not running, so it is tried
          // only while the ladder's one full retry still has a window of its own.
          const attachFirst = args.attachFirst === true && args.attachOnly !== true;
          const roomForTwoStarts = (): boolean =>
            readyDeadline === undefined ||
            readyDeadline - performance.now() >= 2 * READY_TIMEOUT_MS;
          const findFullStartReason = async (): Promise<
            'short-deadline' | 'app-not-running' | 'app-processes-unread' | undefined
          > => {
            if (!roomForTwoStarts()) return 'short-deadline';
            const running = await readRunning();
            if (running === undefined) return 'app-processes-unread';
            if (!running) return 'app-not-running';
            // The read itself takes time from the start's deadline.
            return roomForTwoStarts() ? undefined : 'short-deadline';
          };
          const fullStartReason = attachFirst ? await findFullStartReason() : undefined;
          const tryAttachFirst = attachFirst && fullStartReason === undefined;
          const ready = await interruptible(() =>
            ensureIosRunner(deviceId, appId, {
              allowArtifactRebuild: true,
              attachOnly: args.attachOnly === true,
              ...(tryAttachFirst ? { attachFirst: true } : {}),
              ...(readyDeadline !== undefined ? { readyDeadline } : {}),
              ...(physical ? { physical } : {}),
            }),
          );
          if (!ready.ok) {
            if (tryAttachFirst) openNote('ios-open start=failed after=attach-first');
            // AI-523: a start QaReN interrupted may still be initializing XCTest; never wait on it
            // again here. In a run, teardown interrupts its recorded driver and keeps the lease
            // until it exits; elsewhere the driver's exit clears its handle.
            if (ready.settled !== false)
              await withCancellation(undefined, () => stopIosRunner(deviceId));
            // GH #382: a failed start may have left a pending artifact note —
            // discard it so it never leaks onto a later successful result.
            consumePendingFastRunnerArtifactNote();
            return failResult(ready.message, ready.code ?? 'RN_FAST_RUNNER_DOWN');
          }
          // GH #382: an upgrade note wins; otherwise surface the artifact note
          // (e.g. "downloaded prebuilt runner (~4 MB)").
          upgradeNote = ready.note ?? consumePendingFastRunnerArtifactNote();
          // Full-open foregrounding may be best-effort; attach-only activation
          // is performed by XCTest under target process-identity checks.
          const attached = args.attachOnly === true || ready.attachFirst === 'attached';
          if (attachFirst) {
            const reason =
              fullStartReason ??
              (ready.attachFirst === 'full-retry' ? 'attach-only-not-ready' : 'other');
            openNote(`ios-open start=${attached ? 'attach-only' : `full reason=${reason}`}`);
          }
          if (!attached) {
            const launch = await interruptible(() =>
              deps.launchIosApp
                ? deps.launchIosApp(deviceId, appId)
                : execFile('xcrun', ['simctl', 'launch', deviceId, appId], {
                    timeout: IOS_APP_LAUNCH_TIMEOUT_MS,
                    encoding: 'utf8',
                  }),
            ).catch((error) => {
              if (isAbort(error)) throw error;
            });
            // `simctl launch` answers "<bundle id>: <pid>".
            const pid = launch && /: (\d+)\s*$/.exec(launch.stdout)?.[1];
            if (pid) await args.iosAppLaunched?.(Number(pid));
          }
        } else {
          // GH #418: open may invalidate stale runner APKs + Gradle-rebuild.
          await startAndroidRunnerFn(deviceId, appId);
          upgradeNote = consumePendingAndroidUpgradeNote();
          setPlayProtectPhase('open');
          const sendLaunch = async (): Promise<void> => {
            try {
              await interruptible(() => launchAndroidApp(deviceId, appId));
            } catch (err) {
              if (isAbort(err)) throw err;
              throw new AndroidAppLaunchError(
                `Failed to launch ${appId} on ${deviceId}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          };
          // Check before launch so an optional Play Protect prompt can be declined once, or left
          // in front for the operator when auto-decline is disabled.
          // A mock walk never launches here: the CLI launched the app with its scenario.
          const walkOpen = args.openDeadline !== undefined && (!args.attachOnly || isMockWalk());
          let launch: 'sent' | 'skipped' | undefined;
          if (walkOpen) {
            openNote('android-open runner=ready');
            const budget = Math.min(5_000, args.openDeadline! - performance.now());
            const opening: AndroidOpenAdmission =
              budget > 0
                ? await interruptible(() =>
                    admitOpen(deviceId, appId, budget, args.attachOnly ? undefined : sendLaunch),
                  )
                : { kind: 'not-applicable' };
            if (opening.kind !== 'not-applicable') {
              openNote(`play-protect-recovery scope=open cut=admission result=${opening.kind}`);
              if (opening.kind === 'held') {
                openHold = opening.reason;
                androidUiReadRefused = true;
                throw new Error(
                  `ANDROID_UI_NOT_READY: the app was not in front; hold: ${opening.reason}`,
                );
              }
              launch = opening.launched ? 'sent' : 'skipped';
            }
          }
          if (!args.attachOnly && launch === undefined) {
            await sendLaunch();
            launch = 'sent';
          }
          if (walkOpen) openNote(`launch=${launch ?? 'skipped'}`);
          // An ordinary runner snapshot starts the app's launcher activity when the app is not in front; an
          // attach-only open must read the app it found, never start it.
          const refusal = walkOpen
            ? await readOpenedApp(deviceId, appId, args.openDeadline!, args.attachOnly === true)
            : androidReadRefusal(
                await interruptible(() =>
                  probeAndroidUi(deviceId, appId, args.attachOnly === true),
                ),
                appId,
              );
          if (refusal) {
            androidUiReadRefused = refusal.unread;
            throw new Error(refusal.message);
          }
          if (walkOpen) openNote('readiness=app');
          reactNativeUiReady = deps.probeReactNativeUi
            ? await interruptible(() => deps.probeReactNativeUi!('android', deviceId, appId)).catch(
                (error) => {
                  if (isAbort(error)) throw error;
                  cancellationSignal();
                  return false;
                },
              )
            : null;
        }
      } catch (err) {
        let cleanupFailure: string | undefined;
        try {
          if (lockPlatform === 'ios')
            await withCancellation(undefined, () => stopIosRunner(deviceId));
          else await withCancellation(undefined, () => reapAndroidRunner(deviceId));
        } catch (cleanupErr) {
          if (isAbort(cleanupErr)) throw cleanupErr;
          cleanupFailure = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        }
        // GH #383: startAndroidRunner may have set a pending upgrade note (reap
        // on protocol mismatch) before throwing for an unrelated reason (adb
        // forward race, exit-before-ready, spawn error). Discard it here so it
        // doesn't leak onto the next successful Android result.
        consumePendingAndroidUpgradeNote();
        if (isAbort(err)) throw err;
        cancellationSignal();
        const rawMsg = err instanceof Error ? err.message : String(err);
        const msg = cleanupFailure
          ? `${rawMsg}; runner cleanup also failed: ${cleanupFailure}`
          : rawMsg;
        if (err instanceof AndroidAppLaunchError) {
          return failResult(msg, 'APP_LAUNCH_FAILED');
        }
        // A typed refusal keeps its own code, never the generic runner-down: a command surface still
        // stale after the open-path rebuild, a protocol mismatch that survived the reap and reinstall,
        // an ownership mismatch, a blocked install, an unanswered Play Protect prompt.
        const refusal = runnerStartRefusal(msg);
        if (refusal) return failResult(refusal.text, refusal.code);
        // A runner that could not be stopped is the more urgent fact, so it keeps the runner's code.
        if (err instanceof AndroidOpeningError && cleanupFailure === undefined)
          return failResult(err.message, err.code, {
            androidOpeningRefusal: true,
            ...(err.unreadMs === undefined
              ? {}
              : { androidUiReadRefused: true, androidOpeningUnreadMs: err.unreadMs }),
          });
        const code = lockPlatform === 'ios' ? 'RN_FAST_RUNNER_DOWN' : 'RN_ANDROID_RUNNER_DOWN';
        return failResult(
          `Failed to start device runner: ${msg}`,
          code,
          androidUiReadRefused && cleanupFailure === undefined
            ? { androidUiReadRefused: true, ...(openHold ? { androidFrontHold: openHold } : {}) }
            : undefined,
        );
      }

      // Set session LAST — only after runner + launch both succeeded.
      cancellationSignal();
      setActiveSession({
        name: sessionName,
        platform,
        deviceId,
        openedAt: new Date().toISOString(),
        appId,
      });
      try {
        await interruptible(async () => {
          await deps.bindRunner?.(lockPlatform, deviceId, appId);
        });
      } catch (error) {
        let cleanupFailure: string | undefined;
        try {
          if (lockPlatform === 'ios')
            await withCancellation(undefined, () => stopIosRunner(deviceId));
          else await withCancellation(undefined, () => reapAndroidRunner(deviceId));
        } catch (cleanupErr) {
          if (isAbort(cleanupErr)) throw cleanupErr;
          cleanupFailure = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        } finally {
          clearActiveSession();
        }
        if (isAbort(error)) throw error;
        cancellationSignal();
        const rawMessage = error instanceof Error ? error.message : String(error);
        const code = /^([A-Z][A-Z0-9_]+):/.exec(rawMessage)?.[1] ?? 'RUNNER_OWNERSHIP_MISMATCH';
        const message = cleanupFailure
          ? `${rawMessage}; runner cleanup also failed: ${cleanupFailure}`
          : rawMessage;
        return failResult(message, code as ToolErrorCode);
      }

      // GH#202 Phase 2b: a genuinely-succeeded open is a fresh session — clear
      // the wedge-recovery budget.
      resetWedgeRecoveryCounter();
      resetDetachedRecoveryCounter(); // GH #208 (RC3): fresh session clears the auto-relaunch budget too

      // GH#202 Phase 1: enforce a single iOS interaction runner. The UDID is
      // known here (device-open), so scope-kill any stale AgentDeviceRunner
      // targeting THIS simulator and clear orphaned daemon lock files.
      // Default-on; opt out with RN_DEVICE_KILL_LEGACY=0.
      // Its legacy-app sweep is simctl's; a phone's runner products are the CLI's to retire.
      if (
        process.env.RN_DEVICE_KILL_LEGACY !== '0' &&
        platform === 'ios' &&
        deviceId &&
        !physical
      ) {
        try {
          const r = await (deps.ensureSingleIosRunner ?? ensureSingleRunner)({ udid: deviceId });
          if (r.killedPids.length) {
            logger.info(
              'rn-device',
              `ensureSingleRunner: killed stale runner PID(s) ${r.killedPids.join(', ')} on ${deviceId}`,
            );
          }
          if (r.removedFiles.length) {
            logger.info('rn-device', `ensureSingleRunner: removed ${r.removedFiles.join(', ')}`);
          }
          if (r.removedApps.length) {
            logger.info(
              'rn-device',
              `ensureSingleRunner: uninstalled legacy runner app(s) ${r.removedApps.join(', ')} from ${deviceId}`,
            );
          }
          for (const w of r.warnings) logger.warn('rn-device', w);
        } catch (err) {
          if (isAbort(err)) throw err;
          logger.warn(
            'rn-device',
            `ensureSingleRunner failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Task 9 of Android-MVP: warn on competing Android UIAutomator /
      // agent-device processes that would contend for input + focus with
      // our qaren-android-runner. Fires by default (Task 11 flipped the
      // runner default-on); opt-out via RN_ANDROID_RUNNER=0.
      if (platform === 'android' && process.env.RN_ANDROID_RUNNER !== '0') {
        await detectAndroidExternalRunner(undefined, getAdbSerial())
          .then((warning) => {
            if (!warning) return;
            logger.warn('rn-device', warning.message);
            for (const line of warning.processLines) {
              logger.warn('rn-device', `  ${line.trim()}`);
            }
          })
          .catch((error) => {
            if (isAbort(error)) throw error;
          });
      }

      // QaReN never changes a phone's settings.
      if (platform === 'ios' && !physical) {
        // #191 prong 3 — best-effort predictive-keyboard suppression. Gated on
        // iOS+udid only (NOT the kill-legacy opt-out — orthogonal concern).
        await (deps.suppressIosAutocorrect ?? suppressIOSAutocorrect)(deviceId)
          .then((sup) => {
            if (sup.warnings.length)
              logger.info('rn-device', `suppressIOSAutocorrect: ${sup.warnings.join('; ')}`);
          })
          .catch((error) => {
            if (isAbort(error)) throw error;
          });
      }

      // GH#202 Phase 3: proactive foreign-runner heads-up (informational only).
      // UDID-scoped + best-effort: the detector never throws (can't fail the
      // open); its ≤2s latency is surfaced in meta.timings_ms.
      let foreign: ReturnType<typeof foreignRunnerNotice> = null;
      let foreignDetectMs: number | undefined;
      if (platform === 'ios' && foreignGateEnabled()) {
        const t0 = Date.now();
        const detection = await detectIosExternalRunner(undefined, deviceId);
        foreignDetectMs = Date.now() - t0;
        foreign = foreignRunnerNotice(detection, false);
        if (foreign) {
          logger.warn('rn-device', foreign.warning);
          for (const line of foreign.meta.foreignRunner.processLines) {
            logger.warn('rn-device', `  ${line}`);
          }
        }
      }

      const data = {
        ok: true,
        sessionName,
        platform,
        deviceId,
        appId,
        readiness:
          platform === 'android'
            ? {
                appForeground: true,
                accessibilityUi: true,
                reactNativeUi: reactNativeUiReady === true ? 'ready' : ('unverified' as const),
              }
            : { appForeground: true },
      };
      const readinessWarning =
        platform === 'android' && reactNativeUiReady !== true
          ? 'Android app accessibility is ready, but the React Native helper boundary is unverified; do not treat the launch as React Native ready until the React tree has been read'
          : null;
      let result: ToolResult;
      if (autoDetected || foreign || readinessWarning) {
        const warning = [
          autoDetected ? `appId auto-detected from app.json: ${appId}` : null,
          foreign ? foreign.warning : null,
          readinessWarning,
        ]
          .filter(Boolean)
          .join('; ');
        const meta: Record<string, unknown> = { ...(foreign ? foreign.meta : {}) };
        if (foreignDetectMs !== undefined) meta.timings_ms = { foreignDetect: foreignDetectMs };
        result = warnResult(data, warning, meta);
      } else {
        result = okResult(data);
      }
      return upgradeNote ? attachMetaNote(result, upgradeNote) : result;
    }

    if (action === 'close') {
      const closingPlatform = getActiveSession()?.platform ?? args.platform;
      const result = await closeDeviceSession({
        hasActiveSession: () => getActiveSession() !== null,
        closeUnderlyingSession: async () => okResult({ closed: true }),
        clearActiveSession,
        stopFastRunner,
        terminateRunnerHost: deps.terminateIosRunnerHost ?? terminateRunnerHost,
        stopAndroidRunner: async (deviceId) => {
          if (getActiveSession()?.platform === 'android') {
            await reapActiveAndroidRunner(deviceId);
          }
        },
        finalizeSuccessfulClose: async () => {
          await deps.unbindRunner?.();
          if (closingPlatform === 'ios') {
            (deps.resetIosRunnerRebuildBudget ?? resetRunnerRebuildBudgetForCurrentPlugin)();
          }
        },
        getDeviceId: () => getActiveSession()?.deviceId,
      });
      return result;
    }

    // action === 'snapshot'
    if (!getActiveSession()) {
      if (args.qaContext) args.qaContext.invalidate();
      if (args.qaReadOnly) throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
      if (args.platformPresence === true) {
        return failResult(
          'Platform presence requires an existing device session.',
          'RN_FAST_RUNNER_DOWN',
          {
            capture: 'unknown',
            mutation: 'none',
            dispatched: false,
          },
        );
      }
      return failResult('No device session open. Re-run.');
    }

    const result = await rawSnapshot(
      args.platformPresence,
      args.qaContext,
      args.qaReadOnly,
      args.presenceBudgetMs,
      args.qaTiming,
      args.everyView,
      args.includeToast,
      args.textPaint,
    );
    const nodes = parseSnapshotNodes(result);

    if (!result.isError && nodes && isAgentDeviceRunnerSentinel(nodes)) {
      if (args.qaContext) args.qaContext.invalidate();
      if (args.qaReadOnly) throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
      if (args.leakRecovery === false)
        return failResult("the runner's own app is in front; no recovery attempted", {
          code: 'RUNNER_LEAK',
          recoveryReason: 'not-attempted',
          mutation: 'none',
        });
      const session = getActiveSession();
      if (args.platformPresence === true && presencePlatform(session?.platform)) {
        return failResult(
          'Platform presence observed the runner UI; no recovery attempted.',
          'RN_FAST_RUNNER_DOWN',
          {
            capture: 'unknown',
            mutation: 'none',
            dispatched: true,
          },
        );
      }
      markSnapshotDirty(session?.platform);
      const recovery = await recoverFromRunnerLeak(
        {
          platform: session?.platform,
          appId: session?.appId,
          deviceId: session?.deviceId,
          sessionName: session?.name,
        },
        {
          // B130 (D659): the recovery close must also clear the local session
          // state (activeSession → null, ref-map → empty, fast-runner stopped)
          // so the post-recovery re-snapshot goes through the daemon/CLI path
          // that populates ref refs, NOT the fast-runner path which returns
          // a tree-shaped result lacking @eN refs. Without this, `device_fill`
          // after recovery fails with "No snapshot in session" because the
          // ref-map is stale (from pre-recovery) OR non-existent (after fresh
          // session open), and fast-runner serves the (ref-less) snapshot.
          closeSession: async () => {
            await stopFastRunner(session?.deviceId);
            await stopAndroidRunner(session?.deviceId);
            await deps.unbindRunner?.();
            clearActiveSession();
            return okResult({ closed: true });
          },
          openSession: ({ appId, platform, deviceId, attachOnly }) =>
            reopenSessionForRecovery(appId, platform, attachOnly, deviceId, deps),
          resnapshot: () =>
            rawSnapshot(
              args.platformPresence,
              args.qaContext,
              args.qaReadOnly,
              args.presenceBudgetMs,
              args.qaTiming,
              args.everyView,
              args.includeToast,
              args.textPaint,
            ),
          parseNodes: parseSnapshotNodes,
          reacquire:
            session?.platform === 'ios' &&
            session?.appId &&
            session?.deviceId &&
            deps.bindRunner &&
            deps.unbindRunner
              ? () =>
                  reacquireIosTargetApp(session.appId!, session.deviceId!, {
                    bindRunner: deps.bindRunner!,
                    ensureFastRunner,
                    launchApp,
                    stopFastRunner,
                    unbindRunner: deps.unbindRunner!,
                  })
              : undefined,
        },
      );

      if (recovery.recovered) {
        cacheSnapshotIfPossible(recovery.result);
        // GH #186: the recovery re-foregrounded/relaunched the app, which can
        // leave the CDP target pinned to a now-stale context. Flag it so the
        // next cdp_* call re-pins proactively (fast) instead of hitting the
        // ~47s STALE_TARGET timeout that prompted this issue.
        markCdpStale();
        return attachForegroundSurfaceDiscovery(
          wrapWithMeta(recovery.result, {
            recovered: 'agent-device-runner-leak',
            recoveryTier: recovery.tier,
          }),
          getActiveSession()?.appId,
          deps.remedyAuthorityAvailable,
        );
      }

      return failResult(runnerLeakFailureMessage(recovery.reason, session), {
        code: 'RUNNER_LEAK',
        recoveryReason: recovery.reason,
        hint: runnerLeakFailureHint(recovery.reason, session),
      });
    }

    if (!args.qaContext && !args.qaReadOnly)
      cacheSnapshotIfPossible(result, args.platformPresence === true);
    return attachForegroundSurfaceDiscovery(
      result,
      getActiveSession()?.appId,
      deps.remedyAuthorityAvailable,
    );
  };
}

export async function attachForegroundSurfaceDiscovery(
  result: ToolResult,
  boundAppId: string | undefined,
  remedyAuthorityAvailable?: () => boolean | Promise<boolean>,
): Promise<ToolResult> {
  if (result.isError) return result;
  const foregroundSurface = foregroundSurfaceFromSnapshot(result, boundAppId);
  const authorityAvailable =
    foregroundSurface === 'expo_dev_menu' && (await remedyAuthorityAvailable?.()) === true;
  const recommendation = recommendForegroundSurfaceRemedy({
    condition: foregroundSurface,
    authority: authorityAvailable ? 'available' : 'unavailable',
  });
  return wrapWithMeta(result, {
    foregroundSurface,
    recommendation: recommendation ?? undefined,
  });
}

export function runnerLeakFailureMessage(
  reason: string | undefined,
  session: { appId?: string } | null,
): string {
  if (reason === 'no-session-context' && session && !session.appId) {
    return "The snapshot returned the runner app's own UI tree, but auto-recovery cannot run because the active session has no stored appId.";
  }
  return "The snapshot returned the runner app's own UI tree instead of the target app. Auto-recovery did not restore the target.";
}

export function runnerLeakFailureHint(
  reason: string | undefined,
  session: { appId?: string } | null,
): string {
  if (reason === 'no-session-context' && session && !session.appId) {
    return 'Re-run to start a session that supports auto-recovery.';
  }
  return 'Re-run; a new run opens a new session with a full launch.';
}

export async function reacquireIosTargetApp(
  appId: string,
  deviceId: string,
  dependencies: {
    bindRunner: NonNullable<DeviceSnapshotDependencies['bindRunner']>;
    ensureFastRunner: typeof ensureFastRunner;
    launchApp: typeof launchApp;
    stopFastRunner: typeof stopFastRunner;
    unbindRunner: NonNullable<DeviceSnapshotDependencies['unbindRunner']>;
  },
): Promise<ToolResult> {
  try {
    await dependencies.stopFastRunner(deviceId);
    await dependencies.unbindRunner();
    await dependencies.launchApp(appId, 'ios', deviceId);
    await dependencies.ensureFastRunner(deviceId, appId);
    await dependencies.bindRunner('ios', deviceId, appId);
    return okResult({ reacquired: true, appId });
  } catch (error) {
    if (isAbort(error)) throw error;
    return failResult(
      `Runner authority reacquire failed: ${error instanceof Error ? error.message : String(error)}`,
      'RUNNER_OWNERSHIP_MISMATCH',
    );
  }
}

// Both native runners capture platform presence for QA reads.
function presencePlatform(platform: string | undefined): boolean {
  return platform === 'ios' || platform === 'android';
}

async function rawSnapshot(
  platformPresence?: boolean,
  qaContext?: QaDispatchContext,
  qaReadOnly?: boolean,
  presenceBudgetMs?: number,
  qaTiming?: TimingContext,
  everyView?: boolean,
  includeToast?: boolean,
  textPaint?: boolean,
): Promise<ToolResult> {
  const platform = getActiveSession()?.platform;
  return runNative(
    platformPresence === true && presencePlatform(platform)
      ? ['snapshot', '--platform-presence']
      : everyView === true && platform === 'ios'
        ? ['snapshot', '--raw']
        : ['snapshot', '-i'],
    {
      qaContext,
      qaReadOnly,
      presenceBudgetMs,
      qaTiming,
      ...(includeToast ? { includeToast: true } : {}),
      textPaint,
    },
  );
}

function parseSnapshotNodes(result: ToolResult): RunnerLeakNode[] | null {
  if (result.isError) return null;
  try {
    const envelope = JSON.parse(result.content[0].text) as {
      ok?: boolean;
      data?: { nodes?: RunnerLeakNode[] };
    };
    if (!envelope.ok || !envelope.data?.nodes) return null;
    return envelope.data.nodes;
  } catch (error) {
    if (isAbort(error)) throw error;
    return null;
  }
}

function cacheSnapshotIfPossible(result: ToolResult, platformPresence = false): void {
  if (result.isError) return;
  try {
    const envelope = JSON.parse(result.content[0].text) as {
      ok?: boolean;
      meta?: { snapshotVerdict?: { state?: unknown; refMapUpdated?: unknown } };
      data?: {
        nodes?: {
          ref: string;
          label?: string;
          identifier?: string;
          type?: string;
          hittable?: boolean;
        }[];
      };
    };
    const platform = getActiveSession()?.platform;
    if (
      platformPresence &&
      presencePlatform(platform) &&
      (envelope.meta?.snapshotVerdict?.state !== 'ok' ||
        envelope.meta.snapshotVerdict.refMapUpdated !== true)
    ) {
      markSnapshotDirty(platform);
      return;
    }
    if (platform && envelope.ok && envelope.data?.nodes) {
      cacheSnapshot(platform, envelope.data.nodes);
    }
  } catch (error) {
    if (isAbort(error)) throw error;
    /* best-effort cache */
  }
}

function wrapWithMeta(result: ToolResult, meta: Record<string, unknown>): ToolResult {
  if (result.isError) return result;
  try {
    const envelope = JSON.parse(result.content[0].text) as {
      ok?: boolean;
      data?: unknown;
      meta?: Record<string, unknown>;
    };
    envelope.meta = { ...envelope.meta, ...meta };
    return { content: [{ type: 'text' as const, text: JSON.stringify(envelope) }] };
  } catch (error) {
    if (isAbort(error)) throw error;
    return result;
  }
}

export async function reopenSessionForRecovery(
  appId: string,
  platform: string,
  attachOnly: boolean,
  deviceId?: string,
  dependencies: DeviceSnapshotDependencies = {},
): Promise<ToolResult> {
  // Always mint a fresh recovery name (Gemini G3): reusing the original
  // session name risks silently re-attaching to the corrupted session.
  const recoveryName = `qaren-recovery-${Date.now()}`;

  // Delegate to the native open path: resolve device → ensure runner → launch → set session.
  return createDeviceSnapshotHandler(dependencies)({
    action: 'open',
    appId,
    deviceId,
    platform: platform as SnapshotArgs['platform'],
    attachOnly,
    sessionName: recoveryName,
  });
}

export type FirstScreenReader = (
  appId: string,
  serial: string,
) => Promise<'loaded' | 'loading' | 'unknown'>;

// Translate only the selected app's activity evidence; another task cannot release the hold.
// A process id anywhere in the app's header means it runs, even while its dump times out.
export function androidFirstViewsFromActivityTop(
  output: string,
  appId: string,
): Awaited<ReturnType<FirstScreenReader>> {
  let answer: 'loading' | 'unknown' = 'unknown';
  for (const section of output.split(/^\s*ACTIVITY\s+/m).slice(1)) {
    const end = section.indexOf('\n');
    const header = end < 0 ? section : section.slice(0, end);
    if (header.split('/')[0] !== appId) continue;
    if (!/\bpid=[1-9]\d*(?:\s|$)/.test(header)) continue;
    if (/^\s*com\.facebook\.react\.views\.[\w.$]+\{/m.test(section)) return 'loaded';
    answer = 'loading';
  }
  return answer;
}

export const androidFirstScreen: FirstScreenReader = async (appId, serial) => {
  if (
    typeof serial !== 'string' ||
    !serial ||
    typeof appId !== 'string' ||
    !/^[A-Za-z0-9._]+$/.test(appId)
  )
    return 'unknown';
  try {
    const target = resolveAndroidLifecycleTarget(serial);
    const { stdout } = await execFile('adb', [...target, 'shell', 'dumpsys', 'activity', 'top'], {
      timeout: 5000,
      encoding: 'utf8',
    });
    return androidFirstViewsFromActivityTop(stdout, appId);
  } catch (error) {
    if (isAbort(error)) throw error;
    return 'unknown';
  }
};
