import { dismissAndroidKeyboardForQa } from './android-ime.js';
import { keyboardEnterRefusal, planHasKeyboardEnter } from './keyboard-enter.js';
import {
  OwnerPromptStop,
  isOwnerPromptReply,
  physicalNavigation,
  physicalPlanRefusal,
  physicalReadOnlyAct,
} from './physical-read-only.js';
import {
  FULL_INTERACTION,
  NAVIGATION_ONLY_ANDROID,
  PLAN_NOT_NAVIGATION_ONLY,
  PLAN_NOT_NAVIGATION_ONLY_MESSAGE,
  navigationOnly,
  navigationOnlyRefusals,
  type InteractionPolicy,
} from './interaction-policy.js';
import {
  admitPlannedKeyboardHide,
  androidKeyboardHideAdapter,
  planHasKeyboardHide,
} from './keyboard-hide-session.js';
import { admitPlannedLinks, createLinkSession, planHasLinkStep } from './link-session.js';
import { validateReactHostEvidence, type Screen } from './screen.js';
import { routeWalkDiagnostic } from './diagnostics.js';
import { androidStartGate } from './android-start-gate.js';
import { androidStartSteps } from './android-start-steps.js';
import {
  type HitProbeIdentity,
  type LiveCheckReason,
  sentAfterUnavailableRead,
} from './live-hit.js';
import type { PressEvidence } from './selection-press.js';
import { devOverlayDeadline } from '../domain/dev-overlay.js';
import {
  configurePlayProtectRun,
  setPlayProtectPhase,
  summarizePlayProtect,
} from '../domain/play-protect-prompt.js';
import { establishRunner, repairRunner, withMockWorld } from '../domain/mock-world.js';
import { QaDispatchError } from '../domain/qa-dispatch.js';
import { FINGER_DIRECTION, type EndAtRest } from '../domain/scroll-gesture.js';
import { ownedLogin, parseInputPreflight } from './input-preflight.js';
import { observeSnapshots } from '../runners/snapshot-observer.js';
import {
  prepareAndroidRunnerBuild,
  readAndroidLabelProvenance,
  recoverDownAndroidRunner,
  withSingleNativeRead,
} from '../runners/qaren-android-runner-client.js';
import { ANDROID_RUNNER_BUILD_CEILING_MS } from '../domain/android-runner-build.js';
import { ObservedPrivacy } from './privacy.js';
import { InputPrivacyRefusal, withInputs, currentInputs, type RunInputs } from './inputs.js';
import {
  cancellationSignal,
  interruptible,
  isAbort,
  throwIfCancelled,
  withCancellation,
  withDeadline,
  sleep,
} from '../domain/cancellation.js';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CDPClient } from '../cdp-client.js';
import { waitForExactPortTargets, type AdvertisedPages } from '../cdp/discovery.js';
import { REACT_READY_POLL_MS, REACT_READY_TIMEOUT_MS } from '../cdp/setup.js';
import {
  clearDevOverlays,
  createDevSettingsHandler,
  recoverDevOverlays,
} from '../handlers/dev-settings.js';
import {
  cdpClientOrNull,
  createDeviceBackHandler,
  createDeviceFillHandler,
  extractMutationDisposition,
  createDevicePressHandler,
  createDeviceScrollHandler,
  scrollDrag,
  createDeviceDrawHandler,
  dismissKeyboardForQa,
  dismissViaJs,
  readReactInputValue,
  inputAlreadyHolds,
  entryMismatchOf,
} from '../handlers/device-interact.js';
import { withFixture } from './fixture/keys.js';
import { ledger as sendLedger } from './fixture/send-ledger.js';
import { captureQaScreenshot } from './screenshot.js';
import {
  APP_PROCESSES_UNREAD,
  createDeviceSnapshotHandler,
  androidAppProcessId,
  androidAppProcessIds,
  androidProcessParents,
  androidFirstScreen,
  iosAppProcessId,
  isAppRunning,
} from '../handlers/device-session.js';
import {
  openingRefusalMessage,
  readAndroidFailureFront,
  readAndroidFrontAfterBack,
  recoverAndroidFront,
} from './android-front.js';
import { relaunchIosDevClient } from '../handlers/app-lifecycle.js';
import {
  createDeviceAcceptSystemDialogHandler,
  createDeviceDismissSystemDialogHandler,
  createDeviceTapSystemDialogButtonHandler,
} from '../handlers/device-system-dialog.js';
import {
  classifyForegroundSurface,
  foregroundSurfaceFromSnapshot,
} from '../handlers/expo-dev-menu.js';
import { compileFlow, FlowCompileError } from '../flow/compile.js';
import { type ForeignCheckResult, foreignFlowGate } from '../lifecycle/foreign-flow-gate.js';
import { ANDROID_RUNNER_PACKAGES } from '../domain/android-runner-identity.js';
import { LEGACY_BUNDLE_IDS } from '../runners/ensure-single-runner.js';
import {
  physicalRunnerTestBundleId,
  type IosPhysicalTarget,
} from '../domain/ios-physical-target.js';
import { androidForeignDriverMessage } from '../runners/external-runner-detect.js';
import {
  readIOSLabelProvenance,
  readIOSHitProbeWithReason,
  RUNNER_HOST_BUNDLE_ID,
  RUNNER_TEST_BUNDLE_ID,
  observeAppProcess,
  observeRunnerDrivers,
  observeRunnerRelaunches,
  recoverDownFastRunner,
} from '../runners/qaren-ios-runner-client.js';
import type { ToolResult } from '../utils.js';
import type { QaDispatchContext } from '../domain/qa-dispatch.js';
import { resolveKeyboardGuard } from '../runners/keyboard-guard.js';
import { cleanAdmissionFacts, type AttachRestart } from './admission-facts.js';
import { createIosAppWatch } from './ios-app-watch.js';
import { bundleHold, registersItsBundle } from './ios-bundle-hold.js';
import { HandlerError, adapt, describeError, fillEvidence, unwrap } from './adapt.js';
import {
  AppProcessGoneError,
  NativeCaptureError,
  admitAndroidApp,
  androidProcessGuard,
  type AndroidAdmission,
  type AndroidProcessReads,
  boundedCapture,
  captureScreen,
  nativeDevOverlayObservation,
  postAdmissionSnapshots,
  type NativeObservation,
} from './capture.js';
import { captureQaReact, createQaReactCapture } from './react-capture.js';
import { createRunnerRecovery } from './runner-recovery.js';
import type { LedgerRow, StepStart } from './ledger.js';
import { parsePlanWithJev, planRequiredApp, planTitle, readPreparedPlan } from './plan.js';
import { createJev } from './jev.js';
import { isRecord, withheldJudge } from './questions.js';
import {
  createTimingObserver,
  formatTimingEvent,
  keptWithoutInputs,
  observeDispatchPhases,
  observeTiming,
  type TimingContext,
  type TimingEvent,
} from './timing.js';
import { preflightPlan } from './preflight.js';
import { summarizeJev } from './ledger.js';
import { isSecretEnvName, redactApiKey, setRedactionKey } from '../util/redact.js';
import { createStop, watchOwnerPipe, watchParent } from './stop.js';
import { prove } from './prove.js';
import { firstScreenFacts, warmLaneRefusal } from './warm-lane.js';
import {
  admissionMetric,
  admit,
  awaitBundleReady,
  awaitDevClientManifest,
  launchBundleRequests,
  createBundleReload,
  devClientLaunchUrl,
  keptAppReload,
  type ContinuationReason,
  logAdmissionRefusal,
  metroDevicePin,
  type AdmissionRefusalFacts,
} from './admission.js';
import { type TapCover } from './resolve.js';
import {
  type ActResult,
  type WalkerDeps,
  WAIT_BUDGET_MS,
  androidProcessFailure,
  loginBlock,
  runPlan,
} from './walker.js';
import type { AppAlertCounts } from './app-alert.js';
import { loadBlock, readBlock } from './blocks.js';
import type { CorpusScope } from '../domain/action-store.js';
import {
  type ResultPayload,
  type WireRequest,
  type Refusal,
  createWriter,
  lostMockResult,
  missingResult,
  parsePrivateRequest,
  PrivateListInvalid,
  RequestFixturesInvalid,
  parsePublicRequest,
  readPrivateLine,
  resultForWalk,
  startupRow,
} from './wire.js';
import {
  MOCK_BUILD_MESSAGES,
  MockRefused,
  MockSession,
  mockSession,
  mockedProcessGuard,
} from './mock-scenario.js';
import { createTextReader } from './text-reader.js';
import {
  RequestFaultSession,
  type RequestFaultSummary,
  RequestFaultActionUnavailable,
  RequestFaultFetchUnknown,
  RequestFaultLapsed,
  refuseOnRequestFaultStop,
  requestFaultRefusal,
} from './request-faults.js';

const log = (message: string): void => {
  process.stderr.write(
    `qaren-core: ${redactApiKey(currentInputs()?.redact(message) ?? message)}\n`,
  );
};

export const makeRequestFaultSession = (
  request: Pick<WireRequest, 'requestFixtures'>,
  evaluate: ConstructorParameters<typeof RequestFaultSession>[0],
): RequestFaultSession =>
  new RequestFaultSession(evaluate, undefined, undefined, request.requestFixtures);

const WITHHELD_WRITE = '[private output withheld]\n';

// Writes what the log guard still holds, and calls back once the pipe has taken it and all output before it.
let drainCoreLog = (done?: () => void): unknown => process.stderr.write('', done);

// Masks by whole lines, since a write can end inside a private text. An unfinished line waits here for its end or the
// process's; the log step saves none earlier either.
// withholdAll: the app may hold a fixture's text, which no matcher knows, so nothing the run prints is kept.
export function guardCoreLog(inputs: RunInputs, withholdAll = false): void {
  if (!inputs.hasInputs && !inputs.hasListed && !withholdAll) return;
  const write = process.stderr.write.bind(process.stderr);
  const bytes = new StringDecoder('utf8');
  const withheld = (): boolean => inputs.hasStrictInputs || withholdAll;
  // The core matcher also covers trimmed and Unicode-normalized forms the CLI redactor cannot.
  const masked = inputs.logMask();
  process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
    const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    if (withheld()) {
      // What still waited is dropped.
      masked('', '', true);
      return write(WITHHELD_WRITE, callback);
    }
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array))
      return Reflect.apply(write, process.stderr, [chunk, ...args]);
    // A letter that a write cut is saved as each write alone reads it. The whole letter can part or join words, so it only
    // says what else to hide. The decoder joins bytes. A string's text ends their letter; its halves join by themselves.
    const whole = chunk && typeof chunk === 'string' ? bytes.end() + chunk : bytes.write(chunk);
    return write(masked(Buffer.from(chunk).toString(), whole), callback);
  }) as typeof process.stderr.write;
  drainCoreLog = (done) => {
    const rest = masked('', bytes.end(), true);
    return write(rest && withheld() ? WITHHELD_WRITE : rest, done);
  };
  // For an end that waits for nothing, such as a stopped walk's deadline: the pipe takes what it has room for.
  process.once('exit', () => drainCoreLog());
}

// The fields a screen is built from, out of one snapshot reply. A settle read's reply carries no admitted surface, so
// with `appId` the surface is worked out from the reply itself.
export function nativeObservation(result: ToolResult, appId?: string) {
  const { data, meta } = unwrap<
    NativeObservation & { presenceCapture?: unknown; snapshotGeneration?: unknown }
  >(result);
  return {
    appProcessIdentifier: data.appProcessIdentifier,
    pointScale: data.pointScale,
    statusBarBottom: data.statusBarBottom,
    paintMissed: data.paintMissed,
    keyboardVisible: data.keyboardVisible,
    nodes: data.nodes,
    presenceCapture: data.presenceCapture,
    snapshotGeneration: data.snapshotGeneration,
    truncated: data.truncated,
    normalizationDroppedNodes: data.normalizationDroppedNodes,
    appAlertWindowIndex: data.appAlertWindowIndex,
    openAlerts: data.openAlerts,
    focusedWindowId: data.focusedWindowId,
    ...(Object.hasOwn(data, 'toast') ? { toast: data.toast } : {}),
    snapshotVerdict: meta?.snapshotVerdict,
    systemModal: meta?.systemModal,
    snapshotDiagnostics: data.snapshotDiagnostics,
    surface:
      typeof meta?.foregroundSurface === 'string'
        ? meta.foregroundSurface
        : appId
          ? classifyForegroundSurface(
              // Android lists the open keyboard under the keyboard's own package, which would read as another app.
              (data.nodes ?? []).filter((n) => n.type !== 'Keyboard'),
              appId,
            )
          : undefined,
  };
}

/** One settle read as a screen, without React and without a trace in the walk's own readings. */
export async function settleReadScreen(
  read: ToolResult,
  { appId, releaseApp }: { appId: string; releaseApp: boolean },
): Promise<Screen | undefined> {
  if (read.isError) return undefined;
  const native = nativeObservation(read, appId);
  // Another app over this one, or an alert: `captureScreen` would still call the front the app.
  if (native.surface === 'unknown') return undefined;
  return captureScreen({
    appId,
    releaseApp,
    native: async () => native,
    react: async () => ({}),
  });
}

export async function reactFocused(client: CDPClient | null, testID: string): Promise<boolean> {
  return (await readReactInputValue(client, testID, { focusOnly: true }))?.focused === true;
}

export function scrollArgs(
  direction: Parameters<WalkerDeps['scroll']>[0],
  clearance?: number,
  within?: Parameters<WalkerDeps['scroll']>[3],
  endAtRest?: EndAtRest,
) {
  return {
    direction: FINGER_DIRECTION[direction],
    amount: 0.6,
    ...(clearance !== undefined ? { distance: clearance } : {}),
    ...(within ? { within } : {}),
    ...(endAtRest ? { endAtRest } : {}),
  };
}

// stdout and stderr are pipes: wait for both to drain before the process exits. The CLI ends a reader whose log stays
// blocked, and keeps its result.
function exitAfterDrain(code: number): Promise<never> {
  return new Promise(() => {
    process.stdout.write('', () => drainCoreLog(() => process.exit(code)));
  });
}

async function parseOnly(planFile: string, probe: boolean, apiKey?: string): Promise<never> {
  let markdown: string;
  try {
    markdown = readFileSync(planFile, 'utf8');
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: 'PLAN_UNPARSEABLE', refused: [{ line: 0, text: '', reason: `cannot read ${planFile}: ${describeError(error).message}` }] })}\n`,
    );
    return exitAfterDrain(4);
  }
  const judge = createJev({ apiKey });
  if (probe) {
    const result = await preflightPlan(markdown, judge);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return exitAfterDrain(result.ok ? 0 : 4);
  }
  const parsed = await parsePlanWithJev(markdown, judge);
  if (parsed.refused) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: 'PLAN_UNPARSEABLE', refused: parsed.refused })}\n`,
    );
    return exitAfterDrain(4);
  }
  const items = parsed.blocks.reduce((n, b) => n + b.items.length, 0);
  process.stdout.write(`${JSON.stringify({ ok: true, blocks: parsed.blocks.length, items })}\n`);
  return exitAfterDrain(0);
}

function compileOnly(args: string[]): Promise<never> {
  const refuse = (code: string, refused: object): Promise<never> => {
    process.stdout.write(`${JSON.stringify({ ok: false, code, refused: [refused] })}\n`);
    return exitAfterDrain(4);
  };
  const usage = (): Promise<never> =>
    refuse('FLOW_USAGE', {
      line: 0,
      reason:
        'usage: --compile <action.yaml> --platform ios|android [--params <JSON object of strings>]',
    });
  const parse = () => {
    try {
      return parseArgs({
        args,
        options: { platform: { type: 'string' }, params: { type: 'string' } },
        allowPositionals: true,
      });
    } catch {
      return undefined;
    }
  };
  const parsed = parse();
  if (!parsed) return usage();
  const [file, ...extra] = parsed.positionals;
  const platform = parsed.values.platform;
  let params: unknown;
  try {
    params = JSON.parse(parsed.values.params ?? '{}');
  } catch {
    params = undefined;
  }
  const paramsValid =
    typeof params === 'object' &&
    params !== null &&
    !Array.isArray(params) &&
    Object.values(params).every((value) => typeof value === 'string');
  if (!file || extra.length > 0 || (platform !== 'ios' && platform !== 'android') || !paramsValid) {
    return usage();
  }
  try {
    const plan = compileFlow({ file, platform, params: params as Record<string, string> });
    process.stdout.write(`${JSON.stringify({ ok: true, plan })}\n`);
    return exitAfterDrain(0);
  } catch (error) {
    if (!(error instanceof FlowCompileError)) throw error;
    const { file: source, line, command, reason } = error;
    return refuse('FLOW_UNSUPPORTED', {
      ...(source ? { file: source } : {}),
      line,
      command,
      reason,
    });
  }
}

interface Session {
  deps: WalkerDeps;
  close(): Promise<void>;
  requestFaults?: RequestFaultSession;
  // Epoch ms once the bundle is proven and dev overlays are cleared. The published clip starts no earlier; it shows an
  // earlier frame only when the recording ended before the clip starts and the CLI holds its last frame.
  admittedAtMs: number;
}

type Handler<A> = (args: A) => Promise<ToolResult>;

export const stop = createStop();

// Kept outside the session, because a walk that is refused or cancelled while it opens never gets one.
let attachRestart: AttachRestart | undefined;

const QAREN_RUNNER_APP_IDS: readonly string[] = [
  ...LEGACY_BUNDLE_IDS,
  RUNNER_HOST_BUNDLE_ID,
  RUNNER_TEST_BUNDLE_ID,
  ...ANDROID_RUNNER_PACKAGES,
];

type AppProcessRead = (
  bundleId: string,
  deviceId: string,
  options?: { known?: number; until?: number },
) => Promise<number | undefined>;

// The closed reason a continued run's refusal carries beside its sentence, which strict inputs mask.
function continuationOf(code: string, meta: unknown): { continuation?: ContinuationReason } {
  const reason = (meta as { continuation?: unknown } | undefined)?.continuation;
  return code === 'CONTINUATION_UNPROVEN' &&
    (reason === 'app_not_running' ||
      reason === 'app_process_changed' ||
      reason === 'app_identity_unknown' ||
      reason === 'app_reloaded' ||
      reason === 'app_reload_unknown')
    ? { continuation: reason }
    : {};
}

// A continued Android run's admission refusal names the kept process, which QaReN never relaunches.
function keptAppNote<T extends { refusalNote(facts?: AdmissionRefusalFacts): string }>(
  steps: T,
  continued: { pid: number } | undefined,
  metroPort: number,
): T {
  if (!continued) return steps;
  return {
    ...steps,
    refusalNote: (facts?: AdmissionRefusalFacts) =>
      `${steps.refusalNote(facts)}; the app is the process an earlier run left running (pid ${continued.pid}), and QaReN does not relaunch it: its inspector did not reach Metro on port ${metroPort}`,
  };
}

function platformAppProcessRead(platform: string): AppProcessRead {
  return platform === 'android'
    ? androidAppProcessId
    : (bundleId, deviceId, { until } = {}) => iosAppProcessId(bundleId, deviceId, until);
}

type InstalledStartStage = 'driver-check' | 'process-read' | 'session-open' | 'bind' | 'proof-read';

async function openInstalled({
  appId,
  attachBudgetMs,
  walkDeadline,
  foreignDriver,
  appProcessId,
  snapshotCarriesProcess,
  physical,
  prepare,
  open,
  close,
  snapshots,
}: {
  appId: string;
  attachBudgetMs: number;
  walkDeadline: number;
  foreignDriver: () => Promise<string | undefined>;
  appProcessId: () => Promise<number | undefined>;
  // iOS snapshots name the app's process; Android's do not, so the process is read again after each read.
  snapshotCarriesProcess: boolean;
  // On a phone the CLI checked for foreign drivers and proved the app's process before the core started.
  physical?: IosPhysicalTarget;
  // Work that must finish before the start clock below begins, such as building QaReN's own runner.
  prepare?: () => Promise<void>;
  open: (deadline: number) => Promise<void>;
  close: () => Promise<void>;
  snapshots: {
    snapshot: Handler<{ action: 'snapshot'; qaReadOnly?: true; leakRecovery?: false }>;
    admit: () => void;
  };
}): Promise<number> {
  const ownRunners = physical
    ? [
        ...QAREN_RUNNER_APP_IDS,
        physical.runnerBundleId,
        physicalRunnerTestBundleId(physical.runnerBundleId),
      ]
    : QAREN_RUNNER_APP_IDS;
  if (ownRunners.includes(appId))
    throw new HandlerError(
      'CORE_REFUSED',
      "installed-app mode cannot test one of QaReN's own runner apps",
    );
  if (prepare) await prepare();

  const started = performance.now();
  const startDeadline = devOverlayDeadline(started, attachBudgetMs, walkDeadline);
  const budgetMs = Math.max(0, Math.min(attachBudgetMs, startDeadline - started));
  const budgetSeconds = Math.ceil(budgetMs / 1000);
  const startTimeout = new Error('installed-app start deadline');
  let stage: InstalledStartStage = 'driver-check';
  let opening: Promise<void> | undefined;

  const checkDeadline = () => {
    if (performance.now() >= startDeadline) throw startTimeout;
  };
  const runStage = async <T extends number | void>(
    name: InstalledStartStage,
    work: () => Promise<T>,
  ): Promise<T> => {
    stage = name;
    const stageStarted = performance.now();
    const elapsed = () => performance.now() - stageStarted;
    const heartbeat = setInterval(() => {
      // Android omits the first-build hint: prepare normally builds its runner before this clock,
      // and a rebuild inside the open is the exception, not the first start.
      const note =
        name === 'session-open' && !prepare
          ? '; a first start on a device builds or downloads the runner'
          : '';
      log(
        `installed app: ${name} running for ${Math.floor(elapsed() / 1000)} s of ${budgetSeconds} s${note}`,
      );
    }, 10_000);
    heartbeat.unref?.();
    try {
      const result = await interruptible(work);
      // Synchronous work in an awaited handler can delay the deadline timer.
      checkDeadline();
      const process = typeof result === 'number' ? `, process ${result}` : '';
      log(`installed app: ${name} done in ${Math.round(elapsed())} ms${process}`);
      return result;
    } finally {
      clearInterval(heartbeat);
    }
  };
  const processUnproven = (reason: string) =>
    new HandlerError(
      'INSTALLED_APP_PROCESS_UNPROVEN',
      `the app the run launched could not be proven to be the app in front (${stage}: ${reason})`,
    );
  // A phone's runner reads only the process the CLI proved; any other answer is another owner's app.
  const otherProcess = (launched: number, observed: unknown) =>
    physical
      ? new HandlerError(
          'RUNNER_OWNERSHIP_MISMATCH',
          `the runner did not read the app process the run proved on the iPhone (${stage})`,
        )
      : typeof observed === 'number'
        ? processUnproven(`process ${launched} became ${observed}`)
        : processUnproven('no process id in the read');
  const readProcess = async (): Promise<number> => {
    let pid: number | undefined;
    try {
      pid = await appProcessId();
    } catch (error) {
      if (isAbort(error)) throw error;
      throw processUnproven('process read failed');
    }
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0)
      throw processUnproven('no process');
    return pid;
  };
  const proveProcess = async (launched: number, readOnly: boolean): Promise<number> => {
    let observed: unknown;
    try {
      const { data } = unwrap<{ appProcessIdentifier?: unknown }>(
        await snapshots.snapshot(
          readOnly
            ? { action: 'snapshot', qaReadOnly: true }
            : { action: 'snapshot', leakRecovery: false },
        ),
      );
      observed = snapshotCarriesProcess ? data?.appProcessIdentifier : undefined;
    } catch (error) {
      if (isAbort(error)) throw error;
      if (readOnly && error instanceof HandlerError && error.meta?.reason === 'app-not-running')
        throw processUnproven('app not running');
      const code =
        error instanceof HandlerError || error instanceof QaDispatchError ? error.code : '';
      const inner = /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'UNKNOWN';
      // A phone's runner refuses another process, or an owner-only prompt, under its own code; neither is retried.
      if (physical && inner === 'RUNNER_OWNERSHIP_MISMATCH')
        throw otherProcess(launched, undefined);
      if (physical && inner === 'IOS_OWNER_PROMPT_PRESENT')
        throw new HandlerError(
          'IOS_OWNER_PROMPT_PRESENT',
          `a system prompt only the iPhone's owner may answer is open (${stage})`,
        );
      throw readOnly
        ? new HandlerError(
            'INSTALLED_APP_READ_FAILED',
            `the first read-only read of the installed app failed (${inner})`,
          )
        : new HandlerError(
            'INSTALLED_APP_BIND_FAILED',
            `the runner could not bind the installed app (${inner})`,
          );
    }
    if (!snapshotCarriesProcess) observed = await readProcess();
    if (typeof observed !== 'number' || !Number.isSafeInteger(observed) || observed <= 0)
      throw otherProcess(launched, undefined);
    if (observed !== launched) throw otherProcess(launched, observed);
    return observed;
  };

  log(`installed app: start (budget ${budgetSeconds} s)`);
  let proven = 0;
  try {
    await withDeadline(startDeadline, startTimeout, async () => {
      if (!physical)
        await runStage('driver-check', async () => {
          const foreign = await foreignDriver();
          if (foreign !== undefined) throw new HandlerError('BUSY_FOREIGN_FLOW', foreign);
        });
      const launched = physical ? physical.appPid : await runStage('process-read', readProcess);
      await runStage('session-open', () => (opening = open(startDeadline)));
      await runStage('bind', () => proveProcess(launched, false));
      proven = await runStage('proof-read', () => proveProcess(launched, true));
    });
    throwIfCancelled();
    checkDeadline();
    snapshots.admit();
  } catch (error) {
    if (opening) {
      // A runner can be starting before the handler has a session that close can stop.
      let timer: NodeJS.Timeout | undefined;
      const backstop = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 35_000);
        timer.unref?.();
      });
      try {
        await Promise.race([opening.catch(() => undefined), backstop]);
      } finally {
        clearTimeout(timer);
      }
      await close();
    }
    throwIfCancelled();
    if (error === startTimeout)
      throw new HandlerError(
        'INSTALLED_APP_OPEN_TIMEOUT',
        `the installed-app start did not finish within ${budgetSeconds} s; it stopped in stage ${stage}`,
      );
    throw error;
  }
  log(`installed app: start done in ${Math.round(performance.now() - started)} ms`);
  return proven;
}

// A continued walk keeps its own guard, and an iOS snapshot names the process itself. An installed app is judged by the
// id its opening proved; every other Android walk chooses its ids once, here.
export async function admitWalkProcess(
  walk: { platform: 'ios' | 'android'; continued: boolean; launched?: number },
  reads: AndroidProcessReads,
  pause?: (ms: number) => Promise<void>,
): Promise<AndroidAdmission | undefined> {
  if (walk.platform !== 'android' || walk.continued) return undefined;
  return walk.launched === undefined ? admitAndroidApp(reads, pause) : [walk.launched];
}

// Exported here, not where it is declared: two tests run the built file from `act` to `openSession` as a script,
// and a script with an `export` in it does not parse.
export { codedError };

function act(
  handler: () => Promise<ToolResult>,
  proven: boolean,
  timing?: TimingContext,
): Promise<ActResult> {
  if (stop.stopping)
    return Promise.resolve({
      ok: false,
      proven: false,
      mutation: 'none',
      error: 'RUN_CANCELLED: the device session is closing',
    });
  return stop.track(handler).then(
    (result) => {
      try {
        const { data, meta } = unwrap<{
          executed?: boolean;
          tapped?: boolean;
          typedLength?: number;
          observedLengths?: unknown;
          caseNormalizedChars?: unknown;
          tappedLabel?: unknown;
          tappedRect?: unknown;
          taps?: unknown;
          appAlertsBeforeDispatch?: unknown;
          appAlertsAfterDispatch?: unknown;
        }>(result);
        const method = fillMethodOf(meta);
        const settle = logActionSettle(meta, timing);
        const keyboard = actionKeyboard(meta);
        if (data?.executed === false || data?.tapped === false)
          return {
            ...settle,
            ok: false,
            proven: false,
            executed: false,
            mutation: 'none',
            error: 'the action did not execute',
            ...(method ? { method } : {}),
          };
        const verified = meta?.verify === 'exact';
        const rect = data?.tappedRect as Record<string, unknown> | undefined;
        const dialog =
          verified &&
          typeof data?.tappedLabel === 'string' &&
          rect &&
          ['x', 'y', 'width', 'height'].every((k) => typeof rect[k] === 'number')
            ? {
                label: data.tappedLabel,
                rect: rect as { x: number; y: number; width: number; height: number },
              }
            : undefined;
        const observed = data?.observedLengths;
        const kept =
          typeof data?.typedLength === 'number' &&
          Array.isArray(observed) &&
          observed.length > 0 &&
          observed.every((n) => typeof n === 'number')
            ? { typed: data.typedLength, observed: observed as number[] }
            : undefined;
        const chars = data?.caseNormalizedChars;
        const liveCheck = actionLiveCheck(data);
        const count = (value: unknown) =>
          Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
        const appAlert = {
          before: count(data?.appAlertsBeforeDispatch),
          after: count(data?.appAlertsAfterDispatch),
        };
        return {
          ...settle,
          ok: true,
          proven: proven || verified,
          ...(liveCheck ? { liveCheck } : {}),
          ...(data?.taps === 2 ? { taps: 2 as const } : {}),
          ...(appAlert.before !== undefined
            ? {
                appAlert: Object.fromEntries(
                  Object.entries(appAlert).filter(([, v]) => v !== undefined),
                ) as AppAlertCounts,
              }
            : {}),
          ...(keyboard !== undefined ? { keyboardShown: keyboard } : {}),
          ...(dialog ? { dialog } : {}),
          ...(kept ? { kept } : {}),
          ...(typeof chars === 'number' ? { caseNormalized: { chars } } : {}),
          ...(method ? { method } : {}),
        };
      } catch (error) {
        const settle = logActionSettle(
          error instanceof HandlerError ? error.meta : undefined,
          timing,
        );
        const keyboard = actionKeyboard(error instanceof HandlerError ? error.meta : undefined);
        const { code, message } = describeError(error);
        return {
          ...settle,
          ok: false,
          proven: false,
          mutation: extractMutationDisposition(result),
          error: codedError(code, message),
          ...(keyboard !== undefined ? { keyboardShown: keyboard } : {}),
          ...(fillEvidence(error) ? { evidence: fillEvidence(error) } : {}),
          ...(code === 'TARGET_AMBIGUOUS' ? { ambiguous: true } : {}),
          ...(fillMethodOf(error instanceof HandlerError ? error.meta : undefined)
            ? { method: fillMethodOf((error as HandlerError).meta) }
            : {}),
          ...entryMismatchFrom(error),
          ...bindingLostFrom(error),
          ...tapCoverFrom(error),
        };
      }
    },
    (error) => {
      if (error instanceof AppProcessGoneError) throw error;
      const settle = logActionSettle(
        error instanceof HandlerError
          ? error.meta
          : error instanceof QaDispatchError
            ? error.settleMeta
            : undefined,
        timing,
      );
      const { code, message } = describeError(error);
      return {
        ...settle,
        ok: false,
        proven: false,
        mutation:
          error instanceof HandlerError && error.meta?.mutation === 'none'
            ? 'none'
            : error instanceof HandlerError && error.meta?.mutation === 'observed'
              ? 'observed'
              : 'possible',
        error: codedError(code, message),
        ...(fillEvidence(error) ? { evidence: fillEvidence(error) } : {}),
        ...(code === 'TARGET_AMBIGUOUS' ? { ambiguous: true } : {}),
        ...(fillMethodOf(error instanceof HandlerError ? error.meta : undefined)
          ? { method: fillMethodOf((error as HandlerError).meta) }
          : {}),
        ...entryMismatchFrom(error),
        ...bindingLostFrom(error),
        ...tapCoverFrom(error),
      };
    },
  );
}

// The runners' own texts already start with their code; every other text gets it in front.
const codedError = (code: string, message: string): string =>
  message.startsWith(`${code}: `) ? message : `${code}: ${message}`;

function tapCoverFrom(error: unknown): Pick<ActResult, 'cover'> {
  const cover = error instanceof HandlerError ? error.meta?.cover : undefined;
  if (!isRecord(cover)) return {};
  const { x, y, width, height, identifier } = cover;
  if (![x, y, width, height].every((edge) => Number.isFinite(edge))) return {};
  return {
    cover: {
      frame: { x, y, width, height } as TapCover['frame'],
      ...(typeof identifier === 'string' && identifier ? { identifier } : {}),
    },
  };
}

const blockScope = (request: WireRequest): CorpusScope =>
  request.ownBlocksOnly ? 'own-checkout' : 'main-copy-link';

// A missing, unreadable or foreign login block is configured but cannot replay.
function readLoginBlock(request: WireRequest): NonNullable<WalkerDeps['login']>['block'] {
  if (!request.loginBlock) return undefined;
  try {
    const text = loadBlock(request.appRoot, request.loginBlock, blockScope(request));
    const stored = text === null ? undefined : readBlock(text);
    if (!stored || 'invalid' in stored) return undefined;
    if (stored.header.appId !== request.appId || stored.header.platform !== request.platform)
      return undefined;
    return loginBlock(request.loginBlock, stored);
  } catch {
    return undefined;
  }
}

// Whether the keyboard an exact Android tap waited for was shown; logged value-free.
function actionKeyboard(meta?: Record<string, unknown>): boolean | undefined {
  const shown = meta?.keyboardShown;
  if (typeof shown !== 'boolean') return undefined;
  try {
    log(`action-keyboard=${JSON.stringify({ shown })}`);
  } catch {
    // Diagnostics cannot change an action's outcome.
  }
  return shown;
}

// The reason an iOS tap was sent after an unavailable live check; logged value-free.
function actionLiveCheck(data: unknown): LiveCheckReason | undefined {
  const read = sentAfterUnavailableRead(data);
  if (!read) return undefined;
  try {
    log(`action-live-check=${JSON.stringify(read)}`);
  } catch {
    // Diagnostics cannot change an action's outcome.
  }
  return read.reason;
}

function logActionSettle(
  meta?: Record<string, unknown>,
  timing?: TimingContext,
): Pick<ActResult, 'settle' | 'send'> {
  let measured: Pick<ActResult, 'settle' | 'send'> = {};
  try {
    const settle = isRecord(meta?.settle) ? meta.settle : {};
    const ms = isRecord(meta?.timings_ms) ? meta.timings_ms.settle : undefined;
    const send: NonNullable<ActResult['send']> = {};
    for (const [source, target] of [
      ['keyboardGuard', 'keyboardGuardMs'],
      ['liveCheck', 'liveCheckMs'],
      ['gesture', 'gestureMs'],
      ['runner', 'runnerMs'],
    ] as const) {
      const value = isRecord(meta?.timings_ms) ? meta.timings_ms[source] : undefined;
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) send[target] = value;
    }
    const probes =
      typeof settle.probes === 'number' && Number.isSafeInteger(settle.probes) && settle.probes >= 0
        ? settle.probes
        : undefined;
    if (probes !== undefined) send.settleProbes = probes;
    if (Object.keys(send).length) measured.send = send;
    const summary: Pick<TimingEvent, 'method' | 'settled' | 'hierarchyChanged'> & {
      ms: number | 'unknown';
    } = {
      method:
        typeof settle.method === 'string' &&
        ['window-gate', 'screen-static', 'snapshot-eq', 'timeout'].includes(settle.method)
          ? (settle.method as TimingEvent['method'])
          : 'unknown',
      settled: typeof settle.settled === 'boolean' ? settle.settled : 'unknown',
      hierarchyChanged:
        typeof settle.hierarchyChanged === 'boolean' ? settle.hierarchyChanged : 'unknown',
      ms:
        typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER
          ? ms
          : 'unknown',
    };
    if (typeof summary.ms === 'number')
      measured.settle = {
        method: summary.method,
        ms: summary.ms,
        ...(probes !== undefined ? { probes } : {}),
      };
    if (timing)
      observeTiming(timing.observe, {
        stage: 'settle',
        edge: 'end',
        outcome: summary.settled === true ? 'ok' : summary.settled === false ? 'failed' : 'unknown',
        at: timing.now(),
        method: summary.method,
        settled: summary.settled,
        hierarchyChanged: summary.hierarchyChanged,
        ...(measured.send ? { send: measured.send } : {}),
        ...(typeof summary.ms === 'number' ? { ms: summary.ms } : {}),
      });
    log(`action-settle=${JSON.stringify(summary)}`);
  } catch {
    // Diagnostics cannot change an action's outcome.
  }
  return measured;
}

function entryMismatchFrom(error: unknown): Pick<ActResult, 'entryMismatch'> {
  const entryMismatch =
    error instanceof HandlerError ? entryMismatchOf(error.meta?.entryMismatch) : undefined;
  return entryMismatch ? { entryMismatch } : {};
}

function bindingLostFrom(error: unknown): Pick<ActResult, 'bindingLost'> {
  const lost = error instanceof HandlerError ? error.meta?.bindingLost : undefined;
  return lost === 'moved' ||
    lost === 'no-input-at-edge' ||
    lost === 'bind-lost' ||
    lost === 'dispatch-context'
    ? { bindingLost: lost }
    : {};
}

function fillMethodOf(meta: Record<string, unknown> | undefined): ActResult['method'] {
  const method = meta?.fillMethod;
  return method === 'already-set' ||
    method === 'keyboard' ||
    method === 'clear-type' ||
    method === 'set-handler'
    ? method
    : undefined;
}

// Attach over CDP, prove the bundle, open the device session, then hand the walker plain functions.
export async function openSession(
  request: WireRequest,
  emitRow: WalkerDeps['row'],
  emitStart: (start: StepStart) => void,
  onClose: (close: () => Promise<void>) => void,
  privacy: ObservedPrivacy,
  pinnedLogin: NonNullable<WalkerDeps['login']>['block'],
  diagnostic: (event: unknown) => void,
  apiKey: string | undefined,
  firstScreen = androidFirstScreen,
  snapshotHandler = createDeviceSnapshotHandler,
  foreignFlowCheck: (udid: string) => Promise<ForeignCheckResult> = (udid) =>
    foreignFlowGate.check(udid),
  appProcessId: AppProcessRead = platformAppProcessRead(request.platform),
  androidForeignDriver: (serial: string) => Promise<string | undefined> = (serial) =>
    androidForeignDriverMessage(serial),
  prepareAndroidRunner: typeof prepareAndroidRunnerBuild = prepareAndroidRunnerBuild,
  startTextReader: typeof createTextReader = createTextReader,
): Promise<Session> {
  const { target, platform, appId, continued } = request;
  const installed = request.appSource === 'installed';
  const mock = mockSession();
  if (request.privateHistory) privacy.inheritHistory();
  const screenContent = installed ? (request.screenContent ?? 'hide-text') : 'show';
  if (screenContent !== 'show')
    privacy.withholdScreens({ cause: 'run-policy', pictures: screenContent === 'hide-all' });
  // The wire admits a phone only for an installed iOS app; nothing below runs simctl for it.
  const interaction = interactionPolicy(request);
  const phone = installed && platform === 'ios' ? target.iosPhysical : undefined;
  // The runner holds its own copy of the list and refuses any other tap; without one it only reads.
  const physical =
    phone && interaction.mode === 'navigation-only' && physicalNavigation(interaction)
      ? { ...phone, navigationTargets: [...interaction.targets] }
      : phone;
  // Run-relative ms on a monotonic clock, anchored once to the CLI's t0.
  const runOffset = Date.now() - request.t0;
  const perfStart = performance.now();
  sendLedger()?.deadline('origin', perfStart, { runOffset });
  const now = (): number => Math.round(runOffset + performance.now() - perfStart);
  let currentLine: number | undefined;
  // Unlike currentLine, never a saved login's own line; undefined before the plan's first line.
  let planLine: number | undefined;
  // The clip can start on the screen of the newest snapshot before the first line, and that line's read may be too
  // late to see it. An older one counts by its time: only an old frame shows what was gone before the clip started.
  let beforeFirstLine: readonly unknown[] | undefined;
  const timing = createTimingObserver((event) => {
    if (
      currentLine !== undefined &&
      event.line === undefined &&
      ['type-call', 'type-readback', 'relayout-retap', 'settle', 'keyboard'].includes(event.stage)
    )
      event = { ...event, line: currentLine };
    if (currentInputs()?.hasInputs || keptWithoutInputs(event.stage, mock !== undefined))
      diagnostic({ kind: 'metric', ...event });
    else process.stderr.write(redactApiKey(formatTimingEvent(event)));
  });
  const cdp = new CDPClient(target.metroPort);
  const getClient = (): CDPClient => cdp;
  mock?.attach(cdp, (until) => appProcessId(appId, target.deviceId, { until }));
  const snapshot: Handler<{
    action: 'open' | 'close' | 'snapshot';
    appId?: string;
    deviceId?: string;
    platform?: string;
    attachOnly?: boolean;
    attachFirst?: boolean;
    iosAppLaunched?: (pid: number) => Promise<void>;
    openDeadline?: number;
    iosPhysical?: IosPhysicalTarget;
    sessionName?: string;
    platformPresence?: boolean;
    presenceBudgetMs?: number;
    everyView?: boolean;
    includeToast?: boolean;
    textPaint?: boolean;
    qaReadOnly?: boolean;
    leakRecovery?: false;
    qaTiming?: TimingContext;
  }> = snapshotHandler();
  let deviceOpen = false;
  // Started before the attach, so its warm-up overlaps the app's own start.
  const textReader = platform === 'ios' && !installed ? startTextReader({ log }) : undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= withCancellation(undefined, async () => {
      textReader?.stop();
      observeSnapshots(undefined);
      observeRunnerRelaunches(undefined);
      observeDispatchPhases(undefined);
      observeAppProcess(undefined);
      if (deviceOpen) await snapshot({ action: 'close' }).catch(() => undefined);
      mock?.dispose();
      await cdp.disconnect().catch(() => undefined);
    }));
  onClose(close);
  if (privacy.hasListed)
    observeSnapshots((nodes, answer) => {
      if (answer) privacy.watchToasts(answer, planLine);
      if (!nodes) return;
      privacy.watchSnapshot(nodes, planLine);
      if (planLine === undefined) beforeFirstLine = nodes;
    });
  const devicePin = metroDevicePin(platform, target.deviceName);
  const walkDeadlineMs = request.walkBudgetMs - 1000;
  const remainingMs = () => Math.max(0, walkDeadlineMs - now());
  const bundleRequests =
    target.metroBundleRequests && launchBundleRequests(target.metroBundleRequests);
  const walkDeadline = performance.now() + remainingMs();
  const hold =
    platform === 'ios' &&
    !installed &&
    !continued &&
    bundleRequests &&
    target.metroBundleRequests?.registeredPath !== undefined &&
    registersItsBundle(request.appRoot)
      ? bundleHold({ counts: bundleRequests, budgetMs: request.attachBudgetMs, log, at: now })
      : undefined;
  // The next start owes nothing to what Metro counted before it.
  const newIosStart = (): void => {
    bundleRequests?.relaunching();
    hold?.restart();
  };
  const appWatch =
    platform === 'ios' && !installed
      ? createIosAppWatch({
          read: () => appProcessId(appId, target.deviceId),
          onEnd: () => {
            newIosStart();
            log(`ios start: the app's process ended at ${now()} ms`);
          },
        })
      : undefined;
  const gate =
    platform === 'android' && firstScreen
      ? androidStartGate({ read: () => firstScreen(appId, target.deviceId), log, at: now })
      : undefined;
  let attachStage: 'wait_targets' | 'connect_exact' | undefined;
  let pages: AdvertisedPages = {};
  const logRefusal = (error: unknown): never => {
    logAdmissionRefusal(error, attachStage, log);
    throw error;
  };
  // The lease coordinates qaren processes only; a foreign Maestro, XCUITest or UIAutomator driver is a probe.
  const foreignDriver = async (): Promise<string | undefined> => {
    if (platform === 'android') {
      const message = await interruptible(() => androidForeignDriver(target.deviceId));
      if (gate && message === undefined)
        log(`android start: driver check allowed the opening at ${now()} ms`);
      return message;
    }
    if (platform !== 'ios') return undefined;
    const foreign = await interruptible(() => foreignFlowCheck(target.deviceId));
    return foreign.active
      ? (foreign.warning?.message ?? 'another automation driver holds the device')
      : undefined;
  };
  // A source runtime builds QaReN's own Android runner before the attach clock starts, under
  // its own bound: the 600 s ceiling, or less so at least half the walk left (up to the attach budget)
  // stays for attaching the app.
  const prepareRunner = async (): Promise<void> => {
    const start = performance.now();
    const startedAt = now();
    const reserveMs = Math.max(0, Math.min(request.attachBudgetMs, (walkDeadline - start) / 2));
    const ceilingAt = start + ANDROID_RUNNER_BUILD_CEILING_MS;
    const reserveAt = walkDeadline - reserveMs;
    const prepared = await prepareAndroidRunner({
      limitAt: Math.max(start, Math.min(ceilingAt, reserveAt)),
      bound:
        ceilingAt <= reserveAt
          ? { kind: 'ceiling' }
          : {
              kind: 'walk-reserve',
              reserveMs,
              suggestedWalkSeconds:
                Math.ceil(
                  (startedAt + ANDROID_RUNNER_BUILD_CEILING_MS + request.attachBudgetMs) / 1000,
                ) + 1,
            },
      // The raw probe: the walk's own driver check logs its marker once, inside admission.
      beforeBuild: async () => {
        const message = await interruptible(() => androidForeignDriver(target.deviceId));
        if (message !== undefined) throw new HandlerError('BUSY_FOREIGN_FLOW', message);
      },
    });
    log(
      `android-runner-build status=${prepared.status} seconds=${(prepared.ms / 1000).toFixed(1)} ended_at_ms=${now()}`,
    );
  };
  const keptAppUnread = (cause: string): HandlerError =>
    new HandlerError(
      'CONTINUATION_UNPROVEN',
      `QaReN could not tell which process runs the kept app before the walk (app_identity_unknown): ${cause}`,
      { continuation: 'app_identity_unknown' },
    );
  const keptAppLost = (pid: number, running?: number): HandlerError => {
    const continuation = running === undefined ? 'app_not_running' : 'app_process_changed';
    return new HandlerError(
      'CONTINUATION_UNPROVEN',
      `the app process is not the one the earlier run left running (${continuation}): expected pid ${pid}, found ${running ?? 'none'}`,
      { continuation },
    );
  };
  // AI-523: the open's deadline; an iOS runner start is fitted inside it.
  const openDevice = async (deadline: number): Promise<void> => {
    deviceOpen = true;
    if (appWatch) log(`ios start: opening the session at ${now()} ms`);
    await adapt(snapshot)({
      action: 'open',
      appId,
      deviceId: target.deviceId,
      platform,
      // A continued run must not bring the runner's host app to the front: that would background the kept app.
      // A mocked app keeps the process the CLI launched into its scenario.
      attachOnly: continued !== undefined || physical !== undefined || mock !== undefined,
      attachFirst: true,
      ...(appWatch ? { iosAppLaunched: appWatch.launched } : {}),
      openDeadline: deadline,
      ...(physical ? { iosPhysical: physical } : {}),
      sessionName: `qaren-${request.runId}`,
    }).catch((error: unknown) => {
      // An attach-only open answers NOT_CONNECTED only for what its process read found.
      const lost = continued && error instanceof HandlerError;
      if (!lost || error.code !== 'NOT_CONNECTED') throw error;
      throw error.meta?.reason === 'app-processes-unread'
        ? keptAppUnread(APP_PROCESSES_UNREAD)
        : keptAppLost(continued.pid);
    });
  };
  const open = !mock
    ? openDevice
    : async (deadline: number): Promise<void> => {
        await mock.proveProcess();
        try {
          await establishRunner(() => openDevice(deadline));
        } finally {
          await mock.proveProcess();
        }
      };
  const admittedSnapshots = postAdmissionSnapshots(snapshot, appId, { releaseApp: installed });
  // The CLI proved the process before launch; the session open and admission must have kept it, and the
  // previous run's helper state must not leak into this walk.
  const admitContinued = async (pid: number): Promise<void> => {
    let running: number | undefined;
    try {
      running = await interruptible(() => appProcessId(appId, target.deviceId, { known: pid }));
    } catch (error) {
      if (isAbort(error)) throw error;
      await close();
      throw keptAppUnread(error instanceof Error ? error.message : String(error));
    }
    if (running !== pid) {
      await close();
      throw keptAppLost(pid, running);
    }
    const rebuilt = await cdp
      .resetHelpersForContinuedRun(Math.max(1, Math.min(5_000, remainingMs())))
      .catch((error: unknown) => {
        if (isAbort(error)) throw error;
        return false;
      });
    if (!rebuilt) {
      await close();
      throw new HandlerError(
        'HELPERS_NOT_INJECTED',
        "QaReN could not rebuild its in-app helpers on the kept app after clearing the earlier run's helper state",
      );
    }
    log(`continued on the kept app process ${pid}; QaReN's in-app helpers were rebuilt`);
  };
  let launched: number | undefined;
  if (installed) {
    launched = await openInstalled({
      appId,
      attachBudgetMs: request.attachBudgetMs,
      walkDeadline,
      foreignDriver,
      appProcessId: () => appProcessId(appId, target.deviceId),
      snapshotCarriesProcess: platform === 'ios',
      ...(physical ? { physical } : {}),
      ...(platform === 'android' ? { prepare: prepareRunner } : {}),
      open,
      close,
      snapshots: admittedSnapshots,
    });
  }
  if (!installed && platform === 'android') await prepareRunner();
  const proof = installed
    ? undefined
    : await cdp.withAttachDeadline(performance.now() + remainingMs(), () =>
        admit(
          {
            metroPort: target.metroPort,
            ...(mock ? { mockScenario: true } : {}),
            readinessMs: REACT_READY_TIMEOUT_MS,
            attachBudgetMs: request.attachBudgetMs,
            ...(target.manifestWarm ? { launchWarm: target.manifestWarm } : {}),
            remainingMs,
            waitTargets: async (deadline) => {
              attachStage = 'wait_targets';
              const window = () =>
                Math.max(
                  1,
                  Math.floor(
                    Math.min(REACT_READY_TIMEOUT_MS, remainingMs(), deadline - performance.now()),
                  ),
                );
              if (gate) await gate.wait(window());
              await waitForExactPortTargets(
                target.metroPort,
                window(),
                REACT_READY_POLL_MS,
                stop.signal,
                devicePin,
                appId,
                (targets) => cdp.noteDevelopmentTargetCandidates(targets),
                (observed) => {
                  pages = observed;
                },
              );
              if (gate) log(`android start: target listed at ${now()} ms`);
              await hold?.wait();
            },
            ...(hold ? { holdsForBundle: true } : {}),
            pages: () => pages,
            ...(platform === 'android'
              ? keptAppNote(
                  androidStartSteps({
                    appId,
                    serial: target.deviceId,
                    metroPort: target.metroPort,
                    // The launch URL loads a new bundle, which a continued run's kept app must never get.
                    launchUrl: continued ? undefined : target.androidLaunchUrl,
                    ...(mock
                      ? { mockScenario: mock.scenario, relaunching: () => mock.relaunching() }
                      : {}),
                    bundleRequests,
                    gate,
                    log,
                    at: now,
                  }),
                  continued,
                  target.metroPort,
                )
              : {}),
            attach: async (deadline) => {
              attachStage = 'connect_exact';
              if (gate || appWatch) log(`${platform} start: debugger connect at ${now()} ms`);
              await cdp.connectExact(
                target.metroPort,
                { platform, bundleId: appId, ...(devicePin ? { deviceName: devicePin } : {}) },
                'qa',
                1,
                undefined,
                deadline,
                (observed) => {
                  pages = observed;
                },
              );
            },
            developmentTargets: () => cdp.developmentTargets,
            observeDevelopmentTargets: (observe) => cdp.observeDevelopmentTargets(observe),
            bundleReady: (deadline) => awaitBundleReady((expr) => cdp.evaluate(expr), deadline),
            // Same launch the CLI made: once Metro answers the manifest in time, terminate and open the dev client on its Metro.
            ...(platform === 'ios'
              ? {
                  manifest: async (deadline, retry) => {
                    const manifest = await awaitDevClientManifest(
                      devClientLaunchUrl(target),
                      deadline,
                      retry,
                    );
                    log(
                      `QaReN manifest probe answered in ${manifest.ms} ms (attempt ${manifest.attempts})`,
                    );
                    return manifest;
                  },
                  // A relaunch would end the kept app a continued run walks on, so its admission refuses instead.
                  ...(continued
                    ? {
                        refusalNote: (facts?: AdmissionRefusalFacts) =>
                          `; the app is the process an earlier run left running (pid ${continued.pid}), and QaReN does not relaunch it${facts?.inner === 'app_process_ended' ? '' : `: its inspector did not reach Metro on port ${target.metroPort}`}`,
                      }
                    : {
                        relaunch: async (deadline: number) => {
                          await withDeadline(
                            deadline,
                            new Error('Dev-client relaunch deadline exceeded'),
                            async () => {
                              newIosStart();
                              mock?.relaunching();
                              await relaunchIosDevClient(
                                appId,
                                target.deviceId,
                                devClientLaunchUrl(target),
                                mock?.scenario,
                              );
                            },
                          );
                        },
                      }),
                  appWatch,
                  appStartedAgain: (restart) => {
                    attachRestart = restart;
                    log(
                      `ios start: ${restart.by === 'relaunch' ? 'restart sent' : restart.by === 'session-open' ? 'started again by the session open' : 'started again by something other than QaReN'} at ${now()} ms`,
                    );
                  },
                  appAlive: async () => {
                    const alive = await isAppRunning('ios', appId, undefined, target.deviceId);
                    if (alive) log('app alive without a target');
                    return alive;
                  },
                  bundleRequested: async () => {
                    if (!bundleRequests) {
                      log('no bundle request signal');
                      return undefined;
                    }
                    const requested = bundleRequests.requested();
                    log(
                      requested === false
                        ? 'Metro received no bundle request since launch'
                        : requested
                          ? 'Metro received a bundle request'
                          : 'bundle request signal unknown',
                    );
                    return requested;
                  },
                  ...(bundleRequests
                    ? {
                        bundleRequestCount: () => bundleRequests.count(),
                        bundleBuilt: () => bundleRequests.built(),
                      }
                    : {}),
                }
              : {}),
            foreignDriver,
            open,
            // Opening the session may have relaunched the app: prove the bundle the walk will see.
            prove: () => {
              if (gate) log(`android start: proof starts at ${now()} ms`);
              return prove({ evaluate: (expr) => cdp.evaluate(expr) }, target);
            },
            close,
            observe: (decision, facts) =>
              timing(admissionMetric(decision, facts, attachStage, now())),
            timing: (event) => timing({ ...event, at: now() }),
          },
          stop,
        ).catch(logRefusal),
      );
  if (gate) log(`android start: admission returned at ${now()} ms`);
  cancellationSignal();
  if (continued) await admitContinued(continued.pid);
  // A plan holding Hide the keyboard admits the feature here, before the walk's first QA read.
  const planned = readPreparedPlan(request.plan, request.prepared) ?? [];
  if (platform === 'android' && planHasKeyboardHide(planned)) {
    const refused = await stop.track(() =>
      admitPlannedKeyboardHide(appId, target.deviceId, Math.min(5_000, remainingMs())),
    );
    if (refused) {
      await close();
      throw new HandlerError(refused.code, refused.message);
    }
  }
  // A phone's plan holds no link line: the read-only and navigation-only plan checks refuse it.
  let linkQuestion: string | undefined;
  if (planHasLinkStep(planned)) {
    const admitted = await stop.track(() =>
      admitPlannedLinks(
        {
          platform,
          appId,
          deviceId: target.deviceId,
          appRoot: request.appRoot,
          installed,
        },
        planned,
        Math.min(5_000, remainingMs()),
      ),
    );
    if ('code' in admitted) {
      await close();
      throw new HandlerError(admitted.code, admitted.message);
    }
    linkQuestion = admitted.question;
  }
  log(
    proof
      ? `bundle proven: ${proof.scriptURL} (${proof.appModules} app modules under ${target.worktree}) on device ${JSON.stringify(devicePin ?? target.deviceId)}`
      : 'installed app: no debugger and no bundle proof; React coverage is unknown for every step',
  );

  observeRunnerRelaunches({ now, observe: timing });
  observeDispatchPhases({ now, observe: timing });
  if (platform === 'ios' && !physical)
    observeAppProcess(() => iosAppProcessId(appId, target.deviceId));

  // A phone's runner refuses every read once the owner has a prompt open: the walk stops wherever it stands.
  const ownerPromptStop = (error: unknown): unknown => {
    if (!physical || !isOwnerPromptReply(error)) return error;
    const stopped = new OwnerPromptStop();
    stop.begin(stopped);
    return stopped;
  };
  const rawSnapshot = async (
    platformPresence = false,
    presenceBudgetMs?: number,
    qaTiming?: TimingContext,
    everyView = false,
    unrecorded = false,
    includeToast = false,
    textPaint = false,
  ) => {
    try {
      const read = unrecorded ? admittedSnapshots.unrecorded : admittedSnapshots.snapshot;
      const result = await read({
        action: 'snapshot',
        qaReadOnly: true,
        qaTiming,
        ...(platformPresence ? { platformPresence: true, presenceBudgetMs } : {}),
        ...(everyView ? { everyView: true } : {}),
        ...(includeToast ? { includeToast: true } : {}),
        ...(textPaint ? { textPaint: true } : {}),
      });
      return nativeObservation(result);
    } catch (error) {
      if (error instanceof HandlerError && error.meta?.reason === 'app-not-running')
        throw new AppProcessGoneError();
      throw ownerPromptStop(error);
    }
  };
  const observeDevOverlay = async () => nativeDevOverlayObservation(await rawSnapshot());
  // Android reloads the bundle when hot loading is set: step 1 must read the reloaded, re-proven app.
  const reload =
    platform === 'android'
      ? createBundleReload({
          evaluate: (expr) => cdp.evaluate(expr),
          reinjectHelpers: (waitMs) => cdp.reinjectHelpers(waitMs, true),
          prove: () => prove({ evaluate: (expr) => cdp.evaluate(expr) }, target),
          remainingMs,
        })
      : undefined;
  let bundleReloaded = false;
  // A release build has no development surfaces to clear.
  const overlays = installed
    ? undefined
    : {
        platform,
        devSettings: createDevSettingsHandler(getClient, {
          // An ordinary snapshot starts an app that is not in front, on Android through its launcher activity.
          // A continued run's kept app must never get that, nor a mocked one: it would lose its scenario.
          probeForegroundSurface: async () =>
            foregroundSurfaceFromSnapshot(
              await admittedSnapshots.snapshot(
                mock || (platform === 'android' && continued)
                  ? { action: 'snapshot', qaReadOnly: true }
                  : { action: 'snapshot' },
              ),
              appId,
            ),
        }),
        observeDevOverlay,
        log,
        ...(platform === 'android' && continued ? { keptRuntime: true as const } : {}),
        ...(reload
          ? {
              fastRefreshReload: {
                mark: reload.mark,
                settled: async (lostAfterMs?: number) => {
                  if (!(await reload.settled(lostAfterMs))) return false;
                  bundleReloaded = true;
                  log('Fast Refresh off: the reloaded bundle is proven');
                  return true;
                },
              },
            }
          : {}),
      };
  if (overlays) {
    const deadline = devOverlayDeadline(performance.now(), request.attachBudgetMs, walkDeadline);
    try {
      unwrap(
        await clearDevOverlays({
          ...overlays,
          observeDevOverlay: async () => nativeDevOverlayObservation(await rawSnapshot(), platform),
          deadline,
        }),
      );
      // The overlays may have reloaded the bundle, so only now is this the runtime the walk will use.
      if (mock) {
        diagnostic({
          kind: 'mock-phase',
          phase: 'overlay-settled',
          reloaded: bundleReloaded,
        });
        await mock.confirm(deadline);
        diagnostic({ kind: 'mock-phase', phase: 'marker-confirmed' });
      }
    } catch (error) {
      await close();
      throw error;
    }
  }
  // After the overlays, which are the last calls that could reload it: step 1 reads the kept JavaScript state or none.
  if (platform === 'android' && continued) {
    const reload = keptAppReload(continued.bundleRequests);
    if (reload) {
      await close();
      throw new HandlerError('CONTINUATION_UNPROVEN', reload.message, {
        continuation: reload.reason,
      });
    }
  }
  const processReads: AndroidProcessReads = {
    ids: (timeoutMs) =>
      stop.track(() => androidAppProcessIds(appId, target.deviceId, performance.now() + timeoutMs)),
    parents: (ids, timeoutMs) =>
      stop.track(() => androidProcessParents(ids, target.deviceId, performance.now() + timeoutMs)),
  };
  const processes = await admitWalkProcess(
    { platform, continued: continued !== undefined, launched },
    processReads,
  );
  const admittedAtMs = Date.now();
  const clipStart = performance.now();
  if (!installed) admittedSnapshots.admit();
  if (processes) {
    admittedSnapshots.trackAndroid(processes);
    if (processes === 'unproven')
      log("the app's process could not be read at admission; the walk stays unproven");
  }
  const processGuard = processes && androidProcessGuard(admittedSnapshots, processReads, now);
  cancellationSignal();

  // The app's process is read before every send; its runtime is checked again as the send leaves.
  const proven = <A extends unknown[], R>(sender: (...args: A) => Promise<R>) =>
    !mock
      ? sender
      : async (...args: A): Promise<R> => {
          await mock.prove();
          return sender(...args);
        };
  // Text, strokes, the runner's back gesture and prompt answers never reach a phone, in any mode.
  const send: typeof act = physical ? () => Promise.resolve(physicalReadOnlyAct()) : proven(act);
  // Taps and scrolls alone reach a phone, and only when the walk carries listed testIDs.
  const navigate: typeof act = !physical
    ? send
    : physicalNavigation(interaction)
      ? async (...args) => {
          const result = await act(...args);
          if (isOwnerPromptReply(new Error(result.error)))
            throw ownerPromptStop(new Error(result.error));
          return result;
        }
      : send;
  const press = createDevicePressHandler(getClient);
  const fill = createDeviceFillHandler(getClient);
  const scroll = createDeviceScrollHandler();
  const draw = createDeviceDrawHandler();
  const back = createDeviceBackHandler();
  const accept = createDeviceAcceptSystemDialogHandler();
  const dismiss = createDeviceDismissSystemDialogHandler();
  const tapButton = createDeviceTapSystemDialogButtonHandler();
  // A login replay types and taps, so a phone never replays one.
  const login =
    request.loginMarker && !physical
      ? { marker: request.loginMarker, block: pinnedLogin }
      : undefined;
  if (login && request.loginBlock && !login.block)
    log(`login block ${request.loginBlock} is missing or unreadable; a login wall fails the step`);

  const captureReact = createQaReactCapture(cdp, platform);
  // Only a pre-send failure can start this recovery; a lost read cannot authorize replay.
  const runnerRecovery = createRunnerRecovery({
    // A rejected read is an unknown process: the host cannot read a phone's processes without simctl.
    appProcess: () =>
      physical
        ? Promise.reject(new Error('no host process read on a physical iPhone'))
        : platform === 'ios'
          ? appProcessId(appId, target.deviceId)
          : androidAppProcessId(appId, target.deviceId),
    runner: async (relaunch) => {
      const recover = () =>
        platform === 'ios'
          ? recoverDownFastRunner(target.deviceId, appId, relaunch, physical)
          : recoverDownAndroidRunner(target.deviceId, appId, relaunch);
      return relaunch ? ((await repairRunner(recover, true)) ?? 'down') : recover();
    },
    relaunched: (fromPid, toPid) => admittedSnapshots.runnerRelaunched(fromPid, toPid),
    note: log,
    ...(mock ? { limit: Infinity } : {}),
  });
  const comparisonScreenshot = async (): Promise<Uint8Array | undefined> => {
    const withheld = () =>
      stop.stopping ||
      (request.videoPolicy === 'non-strict'
        ? currentInputs()?.hasStrictInputs
        : currentInputs()?.hasInputs);
    if (withheld()) return undefined;
    const directory = await mkdtemp(join(request.runDir, '.tap-pixels-'));
    try {
      return await stop.track(async () => {
        const path = join(directory, 'capture.png');
        const shot = await captureQaScreenshot(
          platform,
          path,
          target.deviceId,
          appId,
          request.videoPolicy,
        );
        return shot.ok && !withheld() ? await readFile(path) : undefined;
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  const androidImeWorld = new WeakMap<Screen, number>();
  const keyboardHide = androidKeyboardHideAdapter({
    appId,
    deviceId: target.deviceId,
    helperWorld: cdp,
    runtimeWorld: (screen) => androidImeWorld.get(screen),
    appProcess: androidAppProcessId,
    track: (operation) => stop.track(operation),
  });
  // Rules reach the app through the debugger, which an installed release build does not offer; a mocked
  // app owns its own network.
  const requestFaults =
    installed || mock
      ? undefined
      : makeRequestFaultSession(request, (expression, timeoutMs) =>
          cdp.evaluate(expression, false, timeoutMs, 'requestFault'),
        );
  const deps: WalkerDeps = {
    ...(requestFaults ? { requestFaults } : {}),
    platform,
    note: log,
    // This build reads a phone's screen as text only; no screenshot is requested from it.
    ...(physical
      ? { mediaUnavailable: { reason: 'physical-device' as const }, readOnly: true as const }
      : {}),
    mediaWithheld: diagnostic,
    pressRetry: diagnostic,
    walkDeadlineMs,
    ...(request.paceMs !== undefined ? { paceMs: request.paceMs } : {}),
    interaction,
    videoPolicy: request.videoPolicy ?? 'undeclared',
    privacy,
    // An empty key refuses every question before any request; undefined would read the environment.
    judge:
      request.privateHistory || request.requestFixtures
        ? withheldJudge
        : createJev({ apiKey: installed ? '' : apiKey, now, timing }),
    interruptionVeto: !installed && !request.privateHistory && !request.requestFixtures && !!apiKey,
    ...(installed ? { releaseApp: true } : {}),
    presenceUnavailable: platform === 'android',
    drawnText: !textReader
      ? { off: platform === 'ios' ? 'installed-app' : 'platform' }
      : textReader.state() === 'unavailable'
        ? { off: 'reader-missing' }
        : {
            reader: textReader,
            stepShot: (name) => readFile(join(request.runDir, name)).catch(() => undefined),
          },
    timing,
    publicationInterrupted: admittedSnapshots.interrupted,
    continuityEvents: admittedSnapshots.events,
    continuityEventsDropped: admittedSnapshots.dropped,
    continuityLine: (line) => {
      if (line !== undefined && planLine === undefined) {
        if (beforeFirstLine) privacy.watchSnapshot(beforeFirstLine, line);
        beforeFirstLine = undefined;
        privacy.watchFirstLine(line, clipStart);
      }
      planLine = line;
      admittedSnapshots.line(line);
    },
    // The run's last look can be answered before its toast is read, and only the answer to another look brings that
    // toast. One that fails or comes too late leaves the read out, which keeps the clip back like any unread toast.
    finishToastReads: async () => {
      if (!privacy.toastReadOut) return;
      await stop
        .track(() =>
          boundedCapture(2_000, () =>
            withSingleNativeRead(() => rawSnapshot(false, undefined, undefined, false, true, true)),
          ),
        )
        .catch(() => undefined);
    },
    readLabelProvenance: async (refs, deadline, report) => {
      const budget = Math.min(20_000, Math.floor(deadline - now()));
      if (budget <= 0) return undefined;
      const read = platform === 'ios' ? readIOSLabelProvenance : readAndroidLabelProvenance;
      return stop
        .track(() => read(refs, budget, appId, target.deviceId, report))
        .catch((error: unknown) => {
          throw ownerPromptStop(error);
        });
    },
    settleScreen: (read) => settleReadScreen(read, { appId, releaseApp: installed }),
    captureScreen: (options) =>
      stop.track(() =>
        boundedCapture(options?.budgetMs, async () => {
          const generation = cdp.helperWorldGeneration;
          const read = () =>
            captureScreen({
              appId,
              requirePrivateInputs: true,
              releaseApp: installed,
              observation: options?.observation,
              platformPresence: options?.platformPresence,
              everyView: options?.everyView,
              budgetMs: options?.budgetMs,
              ...(options?.droppedReread ? { droppedReread: true } : {}),
              now,
              timing: options?.timing,
              ...(options?.pressGuardRead
                ? { pressGuardRead: true }
                : options?.hideGuardRead
                  ? { hideGuardRead: true }
                  : { warn: log }),
              native: (presenceBudgetMs) =>
                rawSnapshot(
                  options?.platformPresence,
                  presenceBudgetMs,
                  options?.timing ? { now, observe: options.timing } : undefined,
                  options?.everyView,
                  false,
                  platform === 'android' && options?.absent !== undefined,
                  options?.textPaint,
                ),
              react: installed
                ? async () => ({})
                : () =>
                    captureReact(
                      options?.platformPresence === true ||
                        options?.typography === true ||
                        options?.everyView === true,
                      options?.absent,
                    ),
            });
          const screen = await (options?.hideGuardRead && platform === 'android'
            ? withSingleNativeRead(read)
            : read());
          if (
            platform === 'android' &&
            screen.captureCoverage?.react === 'complete' &&
            generation === cdp.helperWorldGeneration
          )
            androidImeWorld.set(screen, generation);
          return screen;
        }),
      ),
    // Side reads for a Wait that has passed, and of the layout for a Tap, Fill, Scroll or drawing about to be sent. They
    // bypass captureReact, which reports a reconnect once, to whoever asks first, and the snapshot record, which can
    // withhold the run's video.
    ...(platform === 'ios' && !installed
      ? {
          coverReads: {
            layout: (budgetMs: number) =>
              stop.track(() =>
                boundedCapture(budgetMs, async () =>
                  validateReactHostEvidence((await captureQaReact(cdp, true)).hostEvidence),
                ),
              ),
            dragStart: (direction, distance, within) =>
              scrollDrag(scrollArgs(direction, distance, within)).coords,
            everyView: (budgetMs?: number) =>
              stop.track(() =>
                boundedCapture(budgetMs, () =>
                  captureScreen({
                    appId,
                    requirePrivateInputs: true,
                    everyView: true,
                    budgetMs,
                    now,
                    native: (presenceBudgetMs) =>
                      rawSnapshot(false, presenceBudgetMs, undefined, true, true),
                    react: () => captureQaReact(cdp, true),
                  }),
                ),
              ),
          },
        }
      : {}),
    ...(platform === 'ios'
      ? {
          hitProbe: (
            ref: string,
            context: QaDispatchContext,
            generation: number,
            identity: HitProbeIdentity,
          ) =>
            stop.track(() => readIOSHitProbeWithReason(ref, appId, generation, context, identity)),
        }
      : {}),
    press: (ref, qaContext, options) =>
      navigate(
        () => press({ ref, qaContext, ...options, qaTiming: { now, observe: timing } }),
        false,
        {
          now,
          observe: timing,
        },
      ),
    fill: (ref, text, qaContext, privateValue, onPrivateInput, alwaysRetype, options) =>
      send(
        () =>
          fill({
            ref,
            text,
            qaContext,
            privateValue,
            onPrivateInput,
            alwaysRetype,
            requireLiveHit: options?.requireLiveHit,
            placeholderIdentity: options?.placeholder,
            withheldTap: options?.withheldTap,
            openPoint: options?.openPoint,
            qaTiming: { now, observe: timing },
          }),
        true,
        {
          now,
          observe: timing,
        },
      ),
    scroll: (direction, qaContext, clearance, within, endAtRest) =>
      navigate(
        () => scroll({ ...scrollArgs(direction, clearance, within, endAtRest), qaContext }),
        false,
      ),
    back: (qaContext) => send(() => back({ qaContext }), false),
    draw: (segment, qaContext) => send(() => draw({ ...segment, qaContext }), false),
    ...(platform === 'android'
      ? {
          frontAfterBack: () => stop.track(() => readAndroidFrontAfterBack(target.deviceId, appId)),
        }
      : {}),
    dialog: (action, qaContext) =>
      send(
        () =>
          typeof action === 'object'
            ? tapButton({ platform, qaContext, button: action.button })
            : action === 'accept'
              ? accept({ platform, qaContext, note: log })
              : dismiss({ platform, qaContext, note: log }),
        false,
      ),
    recoverRunner: () =>
      stop.track(async () => {
        const outcome = await runnerRecovery.recover();
        if (!mock || outcome !== 'app-changed') return outcome;
        await mock.prove();
        return 'down';
      }),
    comparisonScreenshot: physical ? undefined : comparisonScreenshot,
    async screenshot(name) {
      if (stop.stopping || physical) return undefined;
      const path = join(request.runDir, name);
      const shot = await stop.track(() =>
        captureQaScreenshot(platform, path, target.deviceId, appId, request.videoPolicy),
      );
      if (!shot.ok) log(`screenshot ${name} failed: ${shot.reason}`);
      return shot.ok ? name : undefined;
    },
    discardScreenshot(name) {
      rmSync(join(request.runDir, name), { force: true });
    },
    now,
    cancelled: () => stop.stopping,
    diagnostic: (event) =>
      routeWalkDiagnostic(event, currentInputs()?.hasInputs === true, diagnostic, log),
    blockOutcome: diagnostic,
    interruptionRejected: diagnostic,
    targetMiss: diagnostic,
    labelProvenanceDiagnostic: diagnostic,
    fillPrivacy: diagnostic,
    loginOutcome: (outcome) => diagnostic({ kind: 'login-outcome', outcome }),
    // Kept as a stub in installed-app mode: without it the step loop turns all recovery off.
    hideDevMenu: !overlays
      ? async () => ({
          ok: false,
          proven: false,
          error: 'an installed-app run has no dev menu to hide',
        })
      : () =>
          send(() => {
            const deadline = devOverlayDeadline(performance.now(), WAIT_BUDGET_MS, walkDeadline);
            return recoverDevOverlays({
              ...overlays,
              deadline,
              reconnect: () =>
                cdp.withAttachDeadline(deadline, async () => {
                  while (cdp.reconnectState.active) await sleep(250);
                  cancellationSignal();
                  if (!cdp.isConnected) await cdp.autoConnect();
                  cancellationSignal();
                }),
            });
          }, false),
    ...(login ? { login } : {}),
    sleep,
    row: emitRow,
    start: (start) => {
      currentLine = start.line;
      emitStart(start);
    },
    ...(platform === 'android' && !installed
      ? {
          keyboardHide: {
            ...keyboardHide,
            blur: proven(keyboardHide.blur),
            native: proven(keyboardHide.native),
          },
        }
      : {}),
    ...(physical
      ? {}
      : {
          linkSession: createLinkSession(
            { platform, appId, deviceId: target.deviceId, question: linkQuestion },
            {
              track: (operation) => stop.track(operation),
              ...(mock ? { prove: () => mock.prove() } : {}),
              ...(platform === 'android'
                ? {
                    appProcess: () => stop.track(() => androidAppProcessId(appId, target.deviceId)),
                  }
                : {}),
            },
          ),
        }),
    // Android's capture carries no process: a continued walk reads it beside each capture, for this guard only.
    ...(platform === 'android' && !installed && continued
      ? {
          appProcess: {
            expected: continued.pid,
            read: () =>
              stop.track(() =>
                androidAppProcessId(appId, target.deviceId, { known: continued.pid }),
              ),
          },
        }
      : {}),
    appRestart: {
      readyMs: request.attachBudgetMs,
      ...(installed ? {} : { metroPort: target.metroPort }),
    },
    ...(processGuard
      ? { processGuard: mock ? mockedProcessGuard(processGuard, mock) : processGuard }
      : {}),
    ...(platform === 'android' && !installed && resolveKeyboardGuard(process.env)
      ? {
          dismissAndroidKeyboard: proven((context: QaDispatchContext, screen: Screen) =>
            stop.track(() => {
              const generation = androidImeWorld.get(screen);
              return generation === undefined
                ? Promise.resolve('none' as const)
                : dismissAndroidKeyboardForQa(cdp, generation, context, now);
            }),
          ),
        }
      : {}),
    ...(platform === 'ios' && installed
      ? {
          appProcess: {},
          // Closing a keyboard is input too, and a phone's walk never sends it.
          ...(resolveKeyboardGuard(process.env) && !physical
            ? {
                dismissKeyboard: (qaContext: QaDispatchContext) =>
                  stop.track(() => dismissKeyboardForQa(getClient, qaContext)),
              }
            : {}),
        }
      : {}),
    ...(platform === 'ios' && !installed
      ? {
          // A continued walk must stay on the kept process from its first screen.
          appProcess: continued ? { expected: continued.pid } : {},
          reactFocused: (testID: string) => reactFocused(cdpClientOrNull(getClient), testID),
          fillAlreadySet: (testID, text, privateValue, onPrivateInput) =>
            inputAlreadyHolds(
              cdpClientOrNull(getClient),
              testID,
              text,
              privateValue,
              onPrivateInput,
            ),
          // RN_KEYBOARD_GUARD=0 turns off every QaReN keyboard clearance, this one included.
          ...(resolveKeyboardGuard(process.env)
            ? {
                blurFocusedInput: proven((qaContext: QaDispatchContext) =>
                  stop.track(async () => {
                    const client = cdpClientOrNull(getClient);
                    return client ? dismissViaJs(client, qaContext) : false;
                  }),
                ),
                dismissKeyboard: proven((qaContext: QaDispatchContext) =>
                  stop.track(() => dismissKeyboardForQa(getClient, qaContext)),
                ),
              }
            : {}),
          typeFocused: (
            ref,
            text,
            testID,
            qaContext,
            requireFocused,
            privateValue,
            onPrivateInput,
            alwaysRetype,
          ) =>
            send(
              () =>
                fill({
                  ref,
                  text,
                  ...(testID ? { testID } : {}),
                  focused: true,
                  vetoUnfocused: true,
                  requireFocused,
                  skipFinalValidation: true,
                  clearFirst: true,
                  alwaysRetype,
                  privateValue,
                  onPrivateInput,
                  qaContext,
                  qaTiming: { now, observe: timing },
                }),
              false,
              { now, observe: timing },
            ),
          setByHandler: (testID, text, qaContext, privateValue, onPrivateInput) =>
            send(
              () =>
                fill({
                  ref: testID,
                  text,
                  testID,
                  setByHandler: true,
                  privateValue,
                  onPrivateInput,
                  qaContext,
                  qaTiming: { now, observe: timing },
                }),
              false,
              { now, observe: timing },
            ),
        }
      : {}),
  };
  return {
    deps,
    close,
    admittedAtMs,
    ...(requestFaults ? { requestFaults } : {}),
  };
}

const interactionPolicy = (request: Pick<WireRequest, 'interaction'>): InteractionPolicy =>
  request.interaction ? navigationOnly(request.interaction.targets) : FULL_INTERACTION;

let privateRun = false;

export async function main(open?: typeof openSession): Promise<void> {
  const apiKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  setRedactionKey(apiKey);
  for (const key of Object.keys(process.env)) if (isSecretEnvName(key)) delete process.env[key];
  if (process.argv[2] === '--preflight-stdin') {
    try {
      const value: unknown = JSON.parse(await readPrivateLine(process.stdin));
      const result = await parseInputPreflight(value, createJev({ apiKey }));
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return exitAfterDrain((result as { ok?: boolean }).ok ? 0 : 4);
    } catch (error) {
      const message =
        error instanceof InputPrivacyRefusal ? error.message : 'runtime input preflight refused';
      process.stdout.write(`${JSON.stringify({ ok: false, code: 'CORE_REFUSED', message })}\n`);
      return exitAfterDrain(4);
    }
  }
  if (process.argv[2] === '--compile') return compileOnly(process.argv.slice(3));
  if (process.argv[2] === '--parse' || process.argv[2] === '--preflight')
    return parseOnly(process.argv[3] ?? '', process.argv[2] === '--preflight', apiKey);
  return runWalkStdin(apiKey, open);
}

export async function runWalkStdin(
  apiKey: string | undefined,
  open?: typeof openSession,
): Promise<void> {
  const cliParent = process.ppid;
  const line = await readPrivateLine(process.stdin);
  let parsed: ReturnType<typeof parsePrivateRequest>;
  try {
    parsed = parsePrivateRequest(line);
  } catch (error) {
    const publicRequest = parsePublicRequest(line);
    const writer = createWriter((line) => process.stdout.write(line), publicRequest.runId);
    return exitAfterDrain(
      writer.result({
        verdict: 'REFUSED',
        code: 'CORE_REFUSED',
        message:
          error instanceof RequestFixturesInvalid || error instanceof PrivateListInvalid
            ? error.message
            : 'runtime inputs are invalid',
        lease: publicRequest.lease,
        videoPublication: 'unknown',
      }),
    );
  }
  const answers = parsed.request.requestFixtures !== undefined;
  privateRun = parsed.inputs.hasInputs || answers;
  guardCoreLog(parsed.inputs, answers);
  parsed.inputs.onRefusal((reason) => stop.begin(reason));
  return withFixture(parsed.request, () =>
    withInputs(parsed.inputs, () =>
      mainRequest(parsed.request, parsed.privacy, cliParent, apiKey, open),
    ),
  );
}

// A mocked walk runs whole inside its session, so every send and runner start below it is held to it.
export function mainRequest(...args: Parameters<typeof walkRequest>): Promise<void> {
  const { mockScenario } = args[0];
  return mockScenario
    ? withMockWorld(new MockSession(mockScenario), () => walkRequest(...args))
    : walkRequest(...args);
}

async function walkRequest(
  request: WireRequest,
  privacy: ObservedPrivacy,
  cliParent: number,
  apiKey: string | undefined,
  open: typeof openSession = openSession,
  readFailureFront = readAndroidFailureFront,
): Promise<void> {
  const mock = mockSession();
  if (request.platform === 'android')
    configurePlayProtectRun({
      autoDecline: request.playProtectAutoDecline ?? true,
      phase: 'install',
    });
  let pinnedLogin = readLoginBlock(request);
  if (request.loginSnapshot) {
    const actual = ownedLogin(
      request.loginSnapshot.slug,
      request.appRoot,
      request.appId,
      request.platform,
      blockScope(request),
    );
    if (actual.content !== request.loginSnapshot.content)
      throw new Error('CORE_REFUSED: login corpus changed during admission');
    pinnedLogin =
      actual.content === null
        ? undefined
        : loginBlock(actual.slug, readBlock(actual.content) as import('./blocks.js').StoredBlock);
  }
  const writer = createWriter((line) => process.stdout.write(redactApiKey(line)), request.runId);
  observeRunnerDrivers((pid) => writer.runnerDriver(pid));
  const rows: LedgerRow[] = [];
  // The request origin and row emission are earlier than the CLI's watchdog
  // clock start and receipt of a progress row, respectively.
  const walkDeadline =
    performance.now() + request.walkBudgetMs - Math.max(0, Date.now() - request.t0);
  const history = sendLedger();
  history?.deadline('walk', walkDeadline, {
    walkMs: request.walkBudgetMs,
    stepMs: request.stepBudgetMs ?? null,
  });
  let lastProgressAt: number | undefined;
  let failedPlanRow: { line: number; sent: boolean } | undefined;
  const emitRow = (row: LedgerRow, sent?: boolean): void => {
    if (row.line > 0) {
      lastProgressAt = performance.now();
      history?.deadline('row', lastProgressAt, { line: row.line });
    }
    if (sent !== undefined)
      failedPlanRow = row.outcome === 'fail' ? { line: row.line, sent } : undefined;
    // A mocked result repeats only what the walk did; the startup row is not a step.
    if (!mock || row.line > 0) rows.push(row);
    writer.row(row, sent);
  };
  // The one exit owner; once stopping, no verdict other than the cancellation is reported.
  let written: 0 | 1 | 4 | undefined;
  let pressReadback: PressEvidence | undefined;
  let requestFaults: RequestFaultSession | undefined;
  // Ends shaping while the debugger connection still stands: before close() and before the result line.
  const settleRequestFaults = (): Promise<RequestFaultSummary | undefined> =>
    withCancellation(undefined, () => requestFaults?.settle() ?? Promise.resolve(undefined)).catch(
      () => undefined,
    );
  const finish = async (payload: ResultPayload, close?: () => Promise<void>): Promise<never> => {
    // A Wait's failure may show a screenshot no row lists; it must not outlast a result that drops it.
    const pictureOf = (result: object): string | undefined =>
      (result as { failure?: { screenshot?: string } }).failure?.screenshot;
    const walked = pictureOf(payload);
    const faults = await settleRequestFaults();
    if (faults) payload = { ...payload, requestFaults: faults };
    // A stop found after the walker's last check, at the final read included, still leaves the verdict
    // unknown. The log names which read found it first.
    if (requestFaults?.stoppedBy)
      log(
        `request faults: ${requestFaults.stoppedBy === 'end' ? 'the final read' : 'a read during the walk'} found ${requestFaults.stopped instanceof RequestFaultLapsed ? 'that the rules had lapsed in the app' : requestFaults.stopped instanceof RequestFaultFetchUnknown ? (requestFaults.stopped.cause === 'options' ? "a request whose URL, method or signal React Native's fetch got as a field that is not plain data" : 'a request through a fetch it cannot identify') : requestFaults.stopped instanceof RequestFaultActionUnavailable ? `a late failure it could not carry out (${requestFaults.stopped.reason})` : "a next rule's count unknown"}`,
      );
    payload = refuseOnRequestFaultStop(payload, requestFaults?.stopped, request.lease);
    if (mock) await stop.track(() => mock.settle()).catch(() => undefined);
    let tornDown = false;
    if ((currentInputs()?.hasInputs || request.requestFixtures) && close) {
      try {
        await close();
      } catch {
        tornDown = true;
        payload = {
          verdict: 'REFUSED',
          code: 'CORE_REFUSED',
          message: 'private run teardown refused',
          videoPublication: 'unknown',
          lease: request.lease,
          jev: payload.jev,
          ...(faults ? { requestFaults: faults } : {}),
          ...(mock ? { stop: 'teardown' as const } : {}),
        };
      }
      close = undefined;
    }
    // A stop or a failed teardown keeps its own cause; the loss is told beside it.
    const lost = mock?.lost ? { lost: true as const } : {};
    if (mock?.lost)
      payload = tornDown
        ? ({ ...payload, ...lost } as Refusal)
        : lostMockResult(payload, request.lease, failedPlanRow);
    const serial = request.target?.deviceId;
    const playProtect =
      request.platform === 'android' && serial !== undefined
        ? summarizePlayProtect(serial)
        : undefined;
    // A refusal that stopped the walk from inside names the run's end instead of a cancellation.
    const reason: unknown = stop.signal.reason;
    const stopRefusal =
      reason instanceof InputPrivacyRefusal || reason instanceof OwnerPromptStop
        ? reason
        : undefined;
    const result: ResultPayload = stop.stopping
      ? {
          verdict: 'REFUSED',
          code: stopRefusal?.code ?? 'RUN_CANCELLED',
          message: stopRefusal?.message ?? 'the run was cancelled',
          lease: request.lease,
          videoPublication: 'unknown',
          ...(pressReadback && !(stop.signal.reason instanceof InputPrivacyRefusal)
            ? { pressEvidence: pressReadback }
            : {}),
          jev: payload.jev,
          ...(attachRestart ? { attachRestart } : {}),
          ...(playProtect ? { playProtect } : {}),
          ...(faults ? { requestFaults: faults } : {}),
          ...(mock
            ? { stop: reason instanceof InputPrivacyRefusal ? 'privacy' : 'cancel', ...lost }
            : {}),
        }
      : {
          ...payload,
          ...(attachRestart ? { attachRestart } : {}),
          ...(playProtect ? { playProtect } : {}),
          ...(request.interaction ? { interaction: request.interaction.policy } : {}),
          ...(request.paceMs !== undefined ? { paceMs: request.paceMs } : {}),
        };
    if (walked && pictureOf(result) !== walked && !rows.some((row) => row.screenshot === walked))
      rmSync(join(request.runDir, walked), { force: true });
    const code = (written = writer.result(result));
    history?.mark('result', { code });
    if (close) await close();
    return exitAfterDrain(code);
  };
  const refuse = (
    code: string,
    message: string,
    close?: () => Promise<void>,
    admission?: unknown,
    mocked: Pick<Refusal, 'unconfirmed' | 'remedy'> = {},
  ): Promise<never> =>
    finish(
      {
        ...mocked,
        verdict: 'REFUSED',
        code,
        message: privacy.redactListed(message),
        lease: request.lease,
        videoPublication: 'unknown',
        ...(admission === undefined ? {} : { admission: cleanAdmissionFacts(admission) }),
        ...continuationOf(code, admission),
        jev: summarizeJev(request.preflightCalls ?? []),
      },
      close,
    );

  const refuseCaught = (error: unknown, close?: () => Promise<void>): Promise<never> => {
    const { code, message } = describeError(error);
    const build = mock && MOCK_BUILD_MESSAGES.get(code);
    return refuse(
      code,
      build ?? message,
      close,
      error instanceof HandlerError ? error.meta : undefined,
      error instanceof MockRefused && error.unconfirmed ? { unconfirmed: error.unconfirmed } : {},
    );
  };

  let release: (() => Promise<void>) | undefined;
  // Stopping makes the next device operation fail, so the walk ends through `finish`.
  // The fallback only covers a walk stuck inside one operation, within the CLI's grace.
  const halt = (why: string): void => {
    if (!stop.begin()) return;
    log(`${why}: stopping the walk`);
    setTimeout(() => {
      void stop
        .drained(1000)
        .then(() => settleRequestFaults())
        .then(() => release?.())
        .finally(() => process.exit(written ?? 1));
    }, 8000);
  };
  watchOwnerPipe(process.stdout, (code) =>
    halt(`the qaren CLI stopped reading the wire (${code})`),
  );
  emitRow(startupRow());

  if (process.env.QAREN_DEVICE_LEASE !== request.lease) {
    return refuse('LEASE_MISMATCH', 'QAREN_DEVICE_LEASE does not match the request lease');
  }
  const blocks = readPreparedPlan(request.plan, request.prepared);
  if (!blocks)
    return refuse(
      'PLAN_UNPARSEABLE',
      'the prepared plan is missing, invalid or does not match the preflight bytes',
    );

  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => halt(signal));
  watchParent(
    cliParent,
    () => process.ppid,
    () => halt('the qaren CLI exited'),
  );
  // The CLI's preflight judged the same plan; the walk does not rely on it.
  if (request.interaction) {
    if (request.platform === 'android') return refuse('CORE_REFUSED', NAVIGATION_ONLY_ANDROID);
    if (navigationOnlyRefusals(blocks, interactionPolicy(request)).length > 0)
      return refuse(PLAN_NOT_NAVIGATION_ONLY, PLAN_NOT_NAVIGATION_ONLY_MESSAGE);
  }
  if (planHasKeyboardEnter(blocks)) {
    const { code, message } = keyboardEnterRefusal(request.platform);
    return refuse(code, message);
  }
  // Refused before the session opens, so the phone's runner is never started for a plan that acts.
  const physicalRefusal = request.target?.iosPhysical
    ? physicalPlanRefusal(blocks, interactionPolicy(request))
    : undefined;
  if (physicalRefusal) return refuse(physicalRefusal.code, physicalRefusal.message);
  const faultRefusal = requestFaultRefusal(blocks, request.platform, request.appSource);
  if (faultRefusal) return refuse(faultRefusal.code, faultRefusal.message);
  let opened: Session;
  let inFlight: number | undefined;
  // Until the CLI ends the run: by the walk's limit, or by the step's, which counts from the last row.
  const limitsLeaveMs = () => {
    const stepDeadline =
      lastProgressAt === undefined ? Infinity : lastProgressAt + (request.stepBudgetMs ?? 0);
    return Math.min(walkDeadline, stepDeadline) - performance.now();
  };
  const failureFront = async (itemRemainingMs = Infinity) => {
    if (request.platform !== 'android' || stop.stopping) return undefined;
    // Keep the walk's existing one-second reserve for the terminal result.
    const budget = Math.min(itemRemainingMs, limitsLeaveMs() - 1_000);
    if (!(budget > 0)) return undefined;
    return stop
      .track(() => readFailureFront(request.target.deviceId, request.appId, budget))
      .catch((error: unknown) => {
        if (isAbort(error) && !stop.stopping) throw error;
        return undefined;
      });
  };
  const recoverFront: NonNullable<WalkerDeps['recoverFront']> = async (recovery) => {
    if (stop.stopping) return { kind: 'not-applicable' };
    const budgetMs = Math.max(0, Math.min(recovery.budgetMs, limitsLeaveMs() - 1_000));
    return stop.track(() =>
      recoverAndroidFront(request.target.deviceId, request.appId, { ...recovery, budgetMs }),
    );
  };
  try {
    opened = await stop.track(() =>
      open(
        request,
        emitRow,
        (start) => {
          if (start.mock?.origin !== 'support') inFlight = start.line;
          writer.start(start);
        },
        (close) => {
          release = close;
        },
        privacy,
        pinnedLogin,
        writer.diagnostic,
        apiKey,
      ),
    );
  } catch (error) {
    if (error instanceof HandlerError && error.meta?.androidUiReadRefused === true) {
      const front = await failureFront();
      const hold = error.meta.androidFrontHold;
      const unreadMs = error.meta.androidOpeningUnreadMs;
      if (front) {
        const message =
          typeof unreadMs === 'number'
            ? openingRefusalMessage(front.refusal, unreadMs)
            : front.refusal.message;
        return refuse(
          front.refusal.code,
          typeof hold === 'string' ? `${message}; hold: ${hold}` : message,
          release,
          undefined,
          mock && hold === 'runner-stale' ? { remedy: 'stale-front' } : {},
        );
      }
    }
    // Fixed words and a number of seconds only, so a run with private inputs keeps this message whole.
    if (error instanceof HandlerError && error.meta?.androidOpeningRefusal === true)
      return refuse(error.code, error.message, release);
    return refuseCaught(error, release);
  }
  if (stop.stopping)
    return refuse('RUN_CANCELLED', 'the run was cancelled before the walk started', () =>
      opened.close(),
    );
  // A pinned lane proves its first screen once, before row 1, through the projection rows read.
  if (request.target.warmLane) {
    let refusal: string | undefined;
    let refusedRead = false;
    try {
      const screen = await stop.track(() =>
        opened.deps.captureScreen({ platformPresence: request.platform === 'ios' }),
      );
      log(`warm lane first screen: ${firstScreenFacts(screen)}`);
      refusal = warmLaneRefusal(screen);
      refusedRead = refusal !== undefined && screen.front === 'dialog';
    } catch (error) {
      refusal = `the first screen could not be read (${describeError(error).code})`;
      refusedRead =
        error instanceof NativeCaptureError ||
        (error instanceof QaDispatchError && error.code === 'ACTION_CONTEXT_CHANGED');
    }
    if (stop.stopping)
      return refuse('RUN_CANCELLED', 'the run was cancelled before the walk started', () =>
        opened.close(),
      );
    if (refusal) {
      const front = refusedRead ? await failureFront() : undefined;
      try {
        // An app that changed explains the screen better than the lane does.
        await mock?.prove();
      } catch (error) {
        return refuseCaught(error, () => opened.close());
      }
      return front
        ? refuse(front.refusal.code, front.refusal.message, () => opened.close())
        : refuse('LANE_NOT_WARM', refusal, () => opened.close());
    }
  }
  requestFaults = opened.requestFaults;
  if (request.platform === 'android') {
    opened.deps.failureFront = failureFront;
    opened.deps.recoverFront = recoverFront;
    const { finishToastReads } = opened.deps;
    // The look gets its whole 2 s or is left out, so that it never costs the run its verdict. Before the result the run
    // may still need 25 s of adb calls to close the reader, and 5 s to read its request faults or mocked scenario.
    opened.deps.finishToastReads = async () => {
      if (limitsLeaveMs() >= 32_000) await finishToastReads?.();
    };
  }
  opened.deps.pressReadback = (evidence) => {
    pressReadback = evidence;
  };
  if (request.platform === 'android') setPlayProtectPhase('mid_walk');
  if (!mock) writer.admitted();
  else
    try {
      await stop.track(() => mock.admit(() => writer.admitted(true)));
      writer.diagnostic({ kind: 'mock-phase', phase: 'admitted' });
    } catch (error) {
      return refuseCaught(error, () => opened.close());
    }
  try {
    const ledger = await stop.track(() =>
      runPlan(
        blocks,
        opened.deps,
        request.preflightCalls,
        // A mocked walk neither replays nor saves blocks: they describe the real app.
        mock
          ? undefined
          : {
              appRoot: request.appRoot,
              platform: request.platform,
              appId: request.appId,
              scope: blockScope(request),
            },
        planTitle(request.plan),
        planRequiredApp(request.plan),
      ),
    );
    return finish(
      resultForWalk(
        {
          ...ledger,
          admittedAtMs: opened.admittedAtMs,
          ...(ledger.publishFromMs !== undefined
            ? { publishFromMs: request.t0 + ledger.publishFromMs }
            : {}),
        },
        request.lease,
      ),
      () => opened.close(),
    );
  } catch (error) {
    const { code, message } = describeError(error);
    const ledger = missingResult(rows, `${code}: ${message}`, inFlight);
    ledger.jev = summarizeJev([
      ...(request.preflightCalls ?? []),
      ...(opened.deps.judge?.calls ?? []),
    ]);
    ledger.admittedAtMs = opened.admittedAtMs;
    if (
      !stop.stopping &&
      code !== 'PRIVATE_INPUT_CAPTURE_UNKNOWN' &&
      !(error instanceof InputPrivacyRefusal)
    ) {
      // Its reads reject once the run is stopping; the stopped walk still ends through finish.
      const standing = await opened.deps.processGuard?.settle().catch((settling: unknown) => {
        if (!isAbort(settling)) throw settling;
        return undefined;
      });
      if (standing?.state === 'changed' && !standing.reported)
        ledger.failure = androidProcessFailure(standing, ledger.failure?.step ?? 0);
    }
    ledger.publicationInterrupted = opened.deps.publicationInterrupted?.() === true;
    ledger.continuityEvents = opened.deps.continuityEvents?.() ?? [];
    ledger.continuityEventsDropped = opened.deps.continuityEventsDropped?.() ?? 0;
    return finish(ledger, () => opened.close());
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    const detail = privateRun ? 'runtime request refused' : describeError(error).message;
    log(`fatal before the wire was established: ${detail}`);
    return exitAfterDrain(1);
  });
}
