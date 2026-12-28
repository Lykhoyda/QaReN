import {
  DevTargetUnavailableError,
  allTargetsNonDev,
  type DevelopmentTargetCounts,
} from '../domain/dev-target.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import {
  cancellableFetch,
  cancellationSignal,
  interruptible,
  withCancellation,
  withDeadline,
  isAbort,
  sleep,
} from '../domain/cancellation.js';
import {
  BundleReadinessTimeoutError,
  TargetReadinessTimeoutError,
  TargetListAttemptTimeoutError,
  TargetListUnreachableError,
  TargetSelectionError,
  clearFailedPackageProbes,
  type AdvertisedPages,
  type PlatformInferenceSummary,
} from '../cdp/discovery.js';
import {
  CDPProbeTimeoutError,
  CDPHandshakeTimeoutError,
  CDPTargetClosedError,
  ConnectionSetupSupersededError,
} from '../cdp/connect.js';
import { REACT_READY_POLL_MS } from '../cdp/setup.js';
import { CDPRequestTimeoutError } from '../cdp/transport.js';
import { REACT_READY_PROBE_JS } from '../injected-helpers.js';
import type { AttachRestart } from './admission-facts.js';
import { HandlerError, describeError } from './adapt.js';
import { AppEndedError, type AppEnd, type AppWatch } from './ios-app-watch.js';
import type { ProveOutcome } from './prove.js';
import {
  ADMISSION_BOUNDARIES,
  ADMISSION_DECISIONS,
  ADMISSION_INNER_CLASSES,
  ADMISSION_LIVENESS,
  ADMISSION_BUNDLE_REQUESTS,
  ADMISSION_BUNDLE_BUILT,
  ADMISSION_RELAUNCH_BLOCKED,
  type TimingEvent,
  observeTiming,
} from './timing.js';

export interface AdmissionSteps {
  metroPort: number;
  readinessMs: number;
  // Baseline stall refusal limit; patient manifest recovery may extend it.
  attachBudgetMs: number;
  remainingMs(): number;
  waitTargets?(deadline: number): Promise<void>;
  attach(deadline: number): Promise<void>;
  // Inside the attach deadline: the attached client must have run its bundle before anything reads it.
  bundleReady?(deadline: number): Promise<void>;
  developmentTargets?(): DevelopmentTargetCounts | undefined;
  observeDevelopmentTargets?(
    observe: (counts: DevelopmentTargetCounts | undefined) => void,
  ): () => void;
  manifest?(deadline: number, retry: ManifestRetry): Promise<ManifestWarm>;
  // Only a proven slow manifest probe permits additional relaunches.
  relaunch?(deadline: number): Promise<ManifestWarm | void>;
  // Initial warm-up measurements, replaced by each successful admission warm-up.
  launchWarm?: ManifestWarm;
  // Before relaunching without a target, preserve a live app with a bundle request.
  appAlive?(): Promise<boolean>;
  // No request permits relaunch; a received request does not prove that a bundle finished loading.
  bundleRequested?(): Promise<boolean | undefined>;
  // Port-wide, read synchronously: the raw request count now, and bundle outcomes since the latest launch.
  bundleRequestCount?(): number | undefined;
  bundleBuilt?(): BundleBuilt;
  // Value-free counts from the latest target-list read.
  pages?(): AdvertisedPages;
  // Android: Metro's request count against its launch value, read now from a local file, without waiting;
  // with `outcomes`, and a request recorded, also the build outcomes.
  startCounts?(outcomes: boolean): StartCounts;
  // iOS: follows the app's process while the session attaches; without it an ended app is only a missing page.
  appWatch?: AppWatch;
  // iOS: `waitTargets` also waits until the app has run its bundle, so no start's attach budget counts before that.
  holdsForBundle?: boolean;
  // iOS: the app runs again after its process ended; called at most once.
  appStartedAgain?(restart: AttachRestart): void;
  // Android: the app's process, read now.
  startProcess?(): Promise<boolean>;
  // Android: the first-views gate's last decision was to hold this start.
  startHeld?(): boolean;
  // Android, only with the CLI's launch URL: one restart of a dead or silent start.
  startRecovery?: AndroidStartRecovery;
  refusalNote?(facts?: AdmissionRefusalFacts): string;
  foreignDriver(): Promise<string | undefined>;
  // AI-523: the deadline the open must finish by; an iOS runner start is fitted inside it.
  open(deadline: number): Promise<void>;
  prove(): Promise<ProveOutcome>;
  close(): Promise<void>;
  load?(): number;
  timing?(event: TimingEvent): void;
  // Value-free facts at each retry decision and when admission ends without a proof.
  observe?(decision: AdmissionDecision, facts: AdmissionRefusalFacts): void;
  // Mock runs keep relaunch error text closed so launch argv and nonces never leak.
  mockScenario?: boolean;
}

type Proven = Extract<ProveOutcome, { ok: true }>;

export type ManifestWarm = { ms: number; attempts: number };
export type AndroidStartRecovery = {
  // The strict process-table check for destructive work; only `clear` permits the force-stop.
  driver(): Promise<'clear' | 'busy' | 'unknown'>;
  // Force-stop, prove the process gone, rebase the counts, send the same start once, hold again.
  relaunch(): Promise<void>;
};
// A restart step failed; the message is fixed words, never command output.
export class StartRelaunchError extends Error {}
export type StartCounts = {
  bundleRequest: 'received' | 'not_received' | 'unknown';
  bundleBuilt?: BundleBuilt;
};
export type ManifestProbe = { ms: number; outcome: 'ok' | 'failed' | 'timeout' };
export interface ManifestRetry {
  requestTimeoutMs?: number;
  observe(probe: ManifestProbe): { deadline: number; backoffMs: number };
}

export type AdmissionBoundary = (typeof ADMISSION_BOUNDARIES)[number];
export type AdmissionInnerClass = (typeof ADMISSION_INNER_CLASSES)[number];
export type AdmissionLiveness = (typeof ADMISSION_LIVENESS)[number];
export type AdmissionDecision = (typeof ADMISSION_DECISIONS)[number];
export type BundleBuilt = (typeof ADMISSION_BUNDLE_BUILT)[number];

export type AdmissionRefusalFacts = {
  attempt: number;
  lastStarted: AdmissionBoundary;
  lastCompleted: AdmissionBoundary | 'none';
  inner: AdmissionInnerClass;
  relaunches: number;
  relaunchFailed: boolean;
  relaunchBlocked?: (typeof ADMISSION_RELAUNCH_BLOCKED)[number];
  liveness: AdmissionLiveness;
  bundleRequest?: (typeof ADMISSION_BUNDLE_REQUESTS)[number];
  bundleBuilt?: BundleBuilt;
  elapsedMs: number;
  remainingMs: number;
  budgetMs: number;
  attachBudgetMs?: number;
  walkBudgetMs?: number;
  targetsTotal?: number;
  devTrue?: number;
  devFalse?: number;
  devUndefined?: number;
  devUnknown?: number;
  foreignPages?: number;
  sameNameDevices?: number;
  inference?: PlatformInferenceSummary;
  warmMs?: number;
  warmAttempts?: number;
};

// Classified by type only; an error's message or name never reaches the record.
export function admissionInnerClass(error: unknown): AdmissionInnerClass {
  if (error instanceof TargetSelectionError) {
    switch (error.code) {
      case 'TARGET_PLATFORM_CONFLICT':
        return 'target_selection_platform_conflict';
      case 'DEVICE_TARGET_NOT_FOUND':
        return 'target_selection_device_not_found';
      case 'DEVICE_TARGET_AMBIGUOUS':
        return 'target_selection_device_ambiguous';
      case 'BUNDLE_TARGET_NOT_FOUND':
        return 'target_selection_bundle_not_found';
      case 'PLATFORM_TARGET_NOT_FOUND':
        return 'target_selection_platform_not_found';
    }
  }
  if (error instanceof AppEndedError) return 'app_process_ended';
  if (error instanceof DevTargetUnavailableError)
    return allTargetsNonDev(error.counts) ? 'non_dev_bundle' : 'no_dev_target_unknown';
  if (error instanceof TargetListUnreachableError) return 'target_list_unreachable';
  if (error instanceof TargetListAttemptTimeoutError) return 'target_list_attempt_timeout';
  if (error instanceof BundleReadinessTimeoutError) return 'bundle_readiness_timeout';
  if (error instanceof TargetReadinessTimeoutError && error.state === 'empty')
    return 'target_list_empty';
  if (error instanceof TargetReadinessTimeoutError && error.state === 'other_device')
    return 'target_other_device';
  if (error instanceof TargetReadinessTimeoutError) return 'target_readiness_timeout';
  if (error instanceof CDPProbeTimeoutError) return 'cdp_probe_timeout';
  if (error instanceof CDPHandshakeTimeoutError) return 'cdp_handshake_timeout';
  if (error instanceof CDPTargetClosedError) return 'cdp_target_closed';
  if (error instanceof CDPRequestTimeoutError) return 'cdp_request_timeout';
  return 'untyped';
}

const TARGET_FIELDS = {
  token: ['ios', 'android', 'none'],
  name: ['absent', 'neither', 'ios_only', 'android_only', 'both', 'not_reached'],
  identity: ['present', 'missing', 'not_reached'],
  packages: ['neither', 'ios_only', 'android_only', 'both', 'not_reached'],
  confidence: ['probed', 'defaulted', 'ambiguous'],
} as const;
const READER_OUTCOMES = ['not_consumed', 'null', 'empty', 'nonempty'] as const;
const READERS = [
  'androidPackages',
  'iosPackages',
  'iosDeviceNames',
  'androidDeviceModels',
] as const;
const MAX_RECORDED_TARGETS = 8;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const member = (value: unknown, allowed: readonly string[]): string =>
  typeof value === 'string' && allowed.includes(value) ? value : 'unknown';
const count = (value: unknown): number | 'unknown' =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 'unknown';
const flag = (value: unknown): boolean | 'unknown' =>
  typeof value === 'boolean' ? value : 'unknown';

// Rebuilds the record from allowlisted keys and values only, so no producer can leak a string through it.
export function formatAdmissionRefusal(
  meta: unknown,
  attachStage?: 'wait_targets' | 'connect_exact',
): string {
  const facts = isObject(meta) ? meta : {};
  const lastStarted = member(facts.lastStarted, ADMISSION_BOUNDARIES);
  const record: Record<string, unknown> = {
    attempt: count(facts.attempt),
    lastStarted,
    lastCompleted: member(facts.lastCompleted, [...ADMISSION_BOUNDARIES, 'none']),
    ...(lastStarted === 'attach' && attachStage !== undefined
      ? { attachStage: member(attachStage, ['wait_targets', 'connect_exact']) }
      : {}),
    inner: member(facts.inner, ADMISSION_INNER_CLASSES),
    relaunches: count(facts.relaunches),
    relaunchFailed: flag(facts.relaunchFailed),
    ...(facts.relaunchBlocked === undefined
      ? {}
      : { relaunchBlocked: member(facts.relaunchBlocked, ADMISSION_RELAUNCH_BLOCKED) }),
    liveness: member(facts.liveness, ADMISSION_LIVENESS),
    ...(facts.bundleRequest === undefined
      ? {}
      : { bundleRequest: member(facts.bundleRequest, ADMISSION_BUNDLE_REQUESTS) }),
    ...(facts.bundleBuilt === undefined
      ? {}
      : { bundleBuilt: member(facts.bundleBuilt, ADMISSION_BUNDLE_BUILT) }),
    elapsedMs: count(facts.elapsedMs),
    remainingMs: count(facts.remainingMs),
    budgetMs: count(facts.budgetMs),
    ...Object.fromEntries(
      [
        'attachBudgetMs',
        'walkBudgetMs',
        'targetsTotal',
        'devTrue',
        'devFalse',
        'devUndefined',
        'devUnknown',
        'foreignPages',
        'sameNameDevices',
      ]
        .filter((key) => facts[key] !== undefined)
        .map((key) => [key, count(facts[key])]),
    ),
    ...(facts.warmMs === undefined ? {} : { warmMs: count(facts.warmMs) }),
    ...(facts.warmAttempts === undefined ? {} : { warmAttempts: count(facts.warmAttempts) }),
  };
  if (isObject(facts.inference)) {
    const readers = isObject(facts.inference.readers) ? facts.inference.readers : {};
    const targets = Array.isArray(facts.inference.targets) ? facts.inference.targets : [];
    record.inference = {
      readers: Object.fromEntries(
        READERS.map((key) => [key, member(readers[key], READER_OUTCOMES)]),
      ),
      targetsTotal: targets.length,
      targets: targets.slice(0, MAX_RECORDED_TARGETS).map((entry: unknown) => {
        const target = isObject(entry) ? entry : {};
        return {
          ...Object.fromEntries(
            Object.entries(TARGET_FIELDS).map(([key, allowed]) => [
              key,
              member(target[key], allowed),
            ]),
          ),
          ...(target.deviceMatch === undefined ? {} : { deviceMatch: flag(target.deviceMatch) }),
          ...(target.bundleMatch === undefined ? {} : { bundleMatch: flag(target.bundleMatch) }),
        };
      }),
    };
  }
  return JSON.stringify(record);
}

export function logAdmissionRefusal(
  error: unknown,
  attachStage: 'wait_targets' | 'connect_exact' | undefined,
  log: (message: string) => void,
): void {
  if (!(error instanceof HandlerError && error.meta)) return;
  try {
    log(`admission-refusal=${formatAdmissionRefusal(error.meta, attachStage)}`);
  } catch {
    // Diagnostics cannot change the refusal.
  }
}

export function admissionMetric(
  decision: AdmissionDecision,
  facts: AdmissionRefusalFacts,
  attachStage: 'wait_targets' | 'connect_exact' | undefined,
  at: number,
): TimingEvent {
  const { inference: _inference, warmMs: _warmMs, warmAttempts: _warmAttempts, ...rest } = facts;
  return {
    stage: 'admission',
    edge: 'point',
    outcome: decision === 'retry' ? 'unknown' : 'failed',
    at,
    admission: decision,
    ...(facts.lastStarted === 'attach' && attachStage !== undefined ? { attachStage } : {}),
    ...rest,
  };
}

function transientReadinessFailure(error: unknown): boolean {
  return (
    error instanceof AppEndedError ||
    error instanceof DevTargetUnavailableError ||
    error instanceof ConnectionSetupSupersededError ||
    error instanceof TargetReadinessTimeoutError ||
    error instanceof CDPProbeTimeoutError ||
    error instanceof CDPHandshakeTimeoutError ||
    error instanceof CDPTargetClosedError ||
    error instanceof CDPRequestTimeoutError
  );
}

export function unprovenPlatformSelection(error: unknown): boolean {
  if (!(error instanceof TargetSelectionError) || error.code !== 'PLATFORM_TARGET_NOT_FOUND')
    return false;
  const inference = error.inference;
  if (!inference) return false;
  const candidates = inference.targets.filter(
    (target) => target.deviceMatch !== false && target.bundleMatch !== false,
  );
  const { androidPackages, iosPackages, iosDeviceNames, androidDeviceModels } = inference.readers;
  return (
    candidates.length > 0 &&
    candidates.every(
      (target) =>
        target.confidence === 'defaulted' &&
        ((target.identity === 'present' &&
          (androidPackages === 'null' || iosPackages === 'null')) ||
          (target.name === 'neither' &&
            (iosDeviceNames === 'null' || androidDeviceModels === 'null'))),
    )
  );
}

// Each unproven selection re-runs synchronous simctl/adb probes, so its retries back off.
const SELECTION_RETRY_BASE_MS = 1_000;
const SELECTION_RETRY_MAX_MS = 15_000;
export const selectionRetryDelayMs = (retry: number): number =>
  Math.min(SELECTION_RETRY_BASE_MS * 2 ** Math.max(0, retry - 1), SELECTION_RETRY_MAX_MS);

// iOS simulators share host loopback, so a sibling's runtime registers on the run's Metro; Android's Metro device name is a model, not the serial.
export function metroDevicePin(
  platform: 'ios' | 'android',
  deviceName: string,
): string | undefined {
  return platform === 'ios' ? deviceName.trim() : undefined;
}

// A first launch can attach while Metro still builds the bundle; React readiness, not a fixed wait, gates the proof.
export async function awaitBundleReady(
  evaluate: (expression: string) => Promise<{ value?: unknown }>,
  deadline: number,
  pollMs = REACT_READY_POLL_MS,
): Promise<void> {
  const timeout = new BundleReadinessTimeoutError(
    'React never became ready on the attached client',
  );
  return withDeadline(deadline, timeout, async () => {
    for (;;) {
      try {
        if ((await interruptible(() => evaluate(REACT_READY_PROBE_JS))).value === true) return;
      } catch (error) {
        if (isAbort(error) || error instanceof CDPTargetClosedError) throw error;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw timeout;
      await sleep(Math.min(pollMs, remaining));
    }
  });
}

export interface BundleReloadSteps {
  evaluate(expression: string): Promise<{ value?: unknown; error?: string }>;
  // The walk's injected helpers, injected again into the replacement runtime within the deadline.
  reinjectHelpers(waitMs: number): Promise<boolean>;
  // The admission origin proof, read again on the reloaded bundle.
  prove(): Promise<ProveOutcome>;
  remainingMs(): number;
  pollMs?: number;
}

// The runtime a reload replaces carries the mark; its replacement starts without it.
// The mark is a hex nonce, so it needs no quoting inside the evaluated expression.
const markBundleExpression = (mark: string) =>
  `(function () { globalThis.__QAREN_BUNDLE_MARK = '${mark}'; return globalThis.__QAREN_BUNDLE_MARK; })()`;
const bundleMarkedExpression = (mark: string) => `globalThis.__QAREN_BUNDLE_MARK === '${mark}'`;

// A reload is over once the marked runtime is gone, React is ready in its replacement, the walk helpers are back and that bundle passes the origin proof.
export function createBundleReload(steps: BundleReloadSteps): {
  mark(): Promise<void>;
  settled(lostAfterMs?: number): Promise<boolean>;
} {
  const mark = randomUUID().replaceAll('-', '');
  const pollMs = steps.pollMs ?? REACT_READY_POLL_MS;
  const replaced = async (deadline: number, lostAfterMs: number): Promise<boolean> => {
    let answeringSince: number | undefined;
    for (;;) {
      let marked: unknown;
      try {
        marked = (await interruptible(() => steps.evaluate(bundleMarkedExpression(mark)))).value;
      } catch (error) {
        if (isAbort(error)) throw error;
      }
      if (marked === false) return true;
      // A runtime that stops answering may be the reload under way, so only an unbroken run of answers counts.
      answeringSince = marked === true ? (answeringSince ?? performance.now()) : undefined;
      if (answeringSince !== undefined && performance.now() - answeringSince >= lostAfterMs)
        return false;
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw new TargetReadinessTimeoutError('the dev client never reloaded its bundle');
      await sleep(Math.min(pollMs, remaining));
    }
  };
  return {
    async mark() {
      let answer: { value?: unknown; error?: string };
      try {
        answer = await interruptible(() => steps.evaluate(markBundleExpression(mark)));
      } catch (error) {
        if (isAbort(error)) throw error;
        answer = { error: describeError(error).message };
      }
      if (answer.value !== mark)
        throw new HandlerError(
          'CDP_NOT_CONNECTED',
          `the running bundle could not be marked before Fast Refresh was turned off (${answer.error ?? 'no answer'})`,
        );
    },
    async settled(lostAfterMs = Infinity) {
      const deadline = performance.now() + steps.remainingMs();
      try {
        return await withDeadline(
          deadline,
          new TargetReadinessTimeoutError('the reload did not finish before the attach deadline'),
          async () => {
            for (;;) {
              try {
                if (!(await replaced(deadline, lostAfterMs))) return false;
                await awaitBundleReady(steps.evaluate, deadline, pollMs);
                const waitMs = Math.max(1, deadline - performance.now());
                if (!(await interruptible(() => steps.reinjectHelpers(waitMs))))
                  throw new HandlerError(
                    'HELPERS_NOT_INJECTED',
                    'the walk helpers could not be injected into the reloaded bundle',
                  );
                const proof = await interruptible(steps.prove);
                if (!proof.ok) throw new HandlerError(proof.code, proof.message);
                return true;
              } catch (error) {
                const remaining = deadline - performance.now();
                if (isAbort(error) || !transientReadinessFailure(error) || remaining <= 0)
                  throw error;
                await sleep(Math.min(pollMs, remaining));
              }
            }
          },
        );
      } catch (error) {
        if (isAbort(error) || error instanceof HandlerError) throw error;
        throw new HandlerError(
          'CDP_NOT_CONNECTED',
          `the Fast Refresh reload was not proven finished: ${describeError(error).message}`,
        );
      }
    },
  };
}

export async function admit(
  steps: AdmissionSteps,
  stop: { readonly signal: AbortSignal },
): Promise<Proven> {
  try {
    steps.appWatch?.follow('running');
    return await withCancellation(stop.signal, () => attach(steps, stop.signal));
  } catch (error) {
    await withCancellation(undefined, steps.close);
    stop.signal.throwIfAborted();
    throw error;
  } finally {
    steps.appWatch?.pause();
  }
}

const isForeignDriver = (error: unknown): error is HandlerError =>
  error instanceof HandlerError && error.code === 'BUSY_FOREIGN_FLOW';

async function refuseForeignDriver(steps: AdmissionSteps): Promise<void> {
  const foreign = await interruptible(steps.foreignDriver);
  if (foreign !== undefined) throw new HandlerError('BUSY_FOREIGN_FLOW', foreign);
}

async function probeLiveness(steps: AdmissionSteps): Promise<AdmissionLiveness> {
  if (!steps.appAlive) return 'not_probed';
  try {
    return (await interruptible(steps.appAlive)) ? 'alive' : 'dead';
  } catch (error) {
    if (isAbort(error)) throw error;
    return 'probe_failed';
  }
}

function peekCounts(steps: AdmissionSteps, outcomes: boolean): StartCounts | undefined {
  try {
    return steps.startCounts?.(outcomes);
  } catch {
    return undefined;
  }
}

async function readProcess(steps: AdmissionSteps): Promise<AdmissionLiveness> {
  if (!steps.startProcess) return 'not_probed';
  try {
    return (await interruptible(steps.startProcess)) ? 'alive' : 'dead';
  } catch (error) {
    if (isAbort(error)) throw error;
    return 'probe_failed';
  }
}

type BundleRequest = 'not_probed' | 'received' | 'not_received' | 'unknown' | 'probe_failed';

async function probeBundleRequest(steps: AdmissionSteps): Promise<BundleRequest> {
  if (!steps.bundleRequested) return 'unknown';
  try {
    const requested = await interruptible(steps.bundleRequested);
    return requested === undefined ? 'unknown' : requested ? 'received' : 'not_received';
  } catch (error) {
    if (isAbort(error)) throw error;
    return 'probe_failed';
  }
}

function readBundleBuilt(steps: AdmissionSteps): BundleBuilt {
  try {
    return steps.bundleBuilt?.() ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function readRequestCount(steps: AdmissionSteps): number | undefined {
  try {
    return steps.bundleRequestCount?.();
  } catch {
    return undefined;
  }
}

function readPages(steps: AdmissionSteps): AdvertisedPages {
  try {
    const { foreignPages, sameNameDevices } = steps.pages?.() ?? {};
    return {
      ...(foreignPages === undefined ? {} : { foreignPages }),
      ...(sameNameDevices === undefined ? {} : { sameNameDevices }),
    };
  } catch {
    return {};
  }
}

const foreignPagesNote = (pages: AdvertisedPages): string =>
  pages.foreignPages
    ? `; pages from ${pages.foreignPages} other device(s) are advertised on this Metro port; give each lane its own metroPort and its own simulator name`
    : '';

type ReadCount = (path: string) => string;
const readCountFile: ReadCount = (path) => readFileSync(path, 'utf8');

function bundleRequestCount(path: string, read: ReadCount): number | undefined {
  let text: string;
  try {
    text = read(path).trim();
  } catch {
    return undefined;
  }
  if (!/^\d+$/.test(text)) return undefined;
  const count = Number(text);
  return Number.isSafeInteger(count) ? count : undefined;
}

// Why a continued run did not walk on the kept app: a closed word the CLI reads beside the refusal, since the
// refusal's sentence is masked when the run holds strict inputs.
export type ContinuationReason =
  | 'app_not_running'
  | 'app_process_changed'
  | 'app_identity_unknown'
  | 'app_reloaded'
  | 'app_reload_unknown';

// A continued Android run's Metro is its own, so the kept app asked it for nothing before step 1 unless it reloaded:
// a bundle request reloads its JavaScript in the same process. The refusal, or undefined when none came.
export function keptAppReload(
  path: string | undefined,
  read: ReadCount = readCountFile,
): { reason: ContinuationReason; message: string } | undefined {
  const count = path === undefined ? undefined : bundleRequestCount(path, read);
  if (count === undefined)
    return {
      reason: 'app_reload_unknown',
      message:
        "QaReN could not read whether the kept app asked this run's Metro for a new bundle, so its JavaScript state is not proven kept (app_reload_unknown)",
    };
  if (count > 0)
    return {
      reason: 'app_reloaded',
      message:
        "the kept app asked this run's Metro for a new bundle before step 1, which resets its JavaScript state (app_reloaded)",
    };
  return undefined;
}

export function bundleRequestedSinceLaunch(
  signal: { path: string; atLaunch: number },
  read: ReadCount = readCountFile,
): boolean | undefined {
  const count = bundleRequestCount(signal.path, read);
  if (count === undefined || count < signal.atLaunch) return undefined;
  return count > signal.atLaunch;
}

function bundleOutcomeCounts(
  path: string,
  read: ReadCount,
): { completed: number; failed: number } | undefined {
  let text: string;
  try {
    text = read(path).trim();
  } catch {
    return undefined;
  }
  const match = /^(\d+) (\d+)$/.exec(text);
  if (!match) return undefined;
  const [completed, failed] = [Number(match[1]), Number(match[2])];
  return Number.isSafeInteger(completed) && Number.isSafeInteger(failed)
    ? { completed, failed }
    : undefined;
}

// Request and outcome evidence belong to the latest launch; an unreadable count at relaunch leaves it unknown.
export function launchBundleRequests(
  signal: {
    path: string;
    atLaunch: number;
    outcomesPath?: string;
    completedAtLaunch?: number;
    failedAtLaunch?: number;
    registeredPath?: string;
    registeredAtLaunch?: number;
  },
  read: ReadCount = readCountFile,
): {
  requested(): boolean | undefined;
  registered(): boolean | undefined;
  count(): number | undefined;
  built(): BundleBuilt;
  relaunching(): void;
} {
  let atLaunch: number | undefined = signal.atLaunch;
  const { outcomesPath, registeredPath } = signal;
  let { registeredAtLaunch } = signal;
  let outcomesAtLaunch =
    outcomesPath !== undefined &&
    signal.completedAtLaunch !== undefined &&
    signal.failedAtLaunch !== undefined
      ? { completed: signal.completedAtLaunch, failed: signal.failedAtLaunch }
      : undefined;
  return {
    requested: () =>
      atLaunch === undefined
        ? undefined
        : bundleRequestedSinceLaunch({ path: signal.path, atLaunch }, read),
    // An app on this Metro has run its bundle since the launch.
    registered: () =>
      registeredPath === undefined || registeredAtLaunch === undefined
        ? undefined
        : bundleRequestedSinceLaunch({ path: registeredPath, atLaunch: registeredAtLaunch }, read),
    count: () => bundleRequestCount(signal.path, read),
    built: () => {
      if (outcomesPath === undefined || outcomesAtLaunch === undefined) return 'unknown';
      const now = bundleOutcomeCounts(outcomesPath, read);
      if (
        !now ||
        now.completed < outcomesAtLaunch.completed ||
        now.failed < outcomesAtLaunch.failed
      )
        return 'unknown';
      return now.completed > outcomesAtLaunch.completed
        ? 'completed'
        : now.failed > outcomesAtLaunch.failed
          ? 'failed'
          : 'none';
    },
    relaunching: () => {
      atLaunch = bundleRequestCount(signal.path, read);
      if (outcomesPath !== undefined) outcomesAtLaunch = bundleOutcomeCounts(outcomesPath, read);
      if (registeredPath !== undefined)
        registeredAtLaunch = bundleRequestCount(registeredPath, read);
    },
  };
}

// The dev client opens this run's own Metro, never a server its launcher remembers.
export const devClientLaunchUrl = (target: { metroUrlForDevice: string }): string =>
  `${target.metroUrlForDevice}/?disableOnboarding=1`;

// The dev client waits this long for each manifest answer, then stays on its launcher without requesting a bundle.
export const DEV_CLIENT_REQUEST_TIMEOUT_MS = 10_000;
// Metro rebuilds the manifest per request, so one fast answer does not predict the dev client's own.
export const DEV_CLIENT_MANIFEST_MARGIN_MS = DEV_CLIENT_REQUEST_TIMEOUT_MS / 2;
export const DEV_CLIENT_MANIFEST_ANSWERS = 2;
const PATIENT_MANIFEST_MS = 90_000;
const MAX_PATIENT_RELAUNCHES = 3;
// Android's death read: androidAppProcess's two 5 s reads and its 1 s pause.
const START_READ_MS = 11_000;
// The restart from the force-stop until its start returns, as the sum of its command allowances: the force-stop 10 s, its proof 11 s and the start 60 s.
const START_STOP_MS = 81_000;
// The restart before its start returns (94 s): the process table 2 s, a confirming death read, then the stop and start.
const START_RESTART_MS = 2_000 + START_READ_MS + START_STOP_MS;
// The CLI's first-pid grace after its own am start (ANDROID_FIRST_PID_GRACE_MS in cli/commands/prepare.rs); a restarted
// start gets its own attach budget, never less than this, before D-26's rules judge it.
const START_FIRST_PID_MS = 60_000;
// An advertised page that answers `__DEV__` undefined this long has not run its bundle.
const IDLE_WINDOW_MIN_MS = 60_000;

// Like the CLI's launch: (re)launch only once Metro answers the dev client's own manifest request with margin, twice in a row.
export async function awaitDevClientManifest(
  url: string,
  deadline: number,
  retry?: ManifestRetry,
): Promise<ManifestWarm> {
  let attempts = 0;
  let inMargin = 0;
  let ms: number | undefined;
  while (performance.now() < deadline) {
    attempts++;
    const startedAt = performance.now();
    let response: Response | undefined;
    let failure: unknown;
    try {
      await withDeadline(
        Math.min(deadline, startedAt + (retry?.requestTimeoutMs ?? Infinity)),
        new DOMException('dev client manifest probe timed out', 'TimeoutError'),
        async () => {
          response = await cancellableFetch(fetch, url, {
            headers: { 'expo-platform': 'ios', accept: 'application/expo+json,application/json' },
          });
          await response.arrayBuffer();
        },
      );
    } catch (error) {
      failure = error;
      response = undefined;
    }
    ms = Math.round(performance.now() - startedAt);
    const timedOut = (failure as { name?: unknown } | null)?.name === 'TimeoutError';
    const next = retry?.observe({
      ms,
      outcome: response?.ok ? 'ok' : timedOut ? 'timeout' : 'failed',
    });
    if (failure) {
      if (isAbort(failure)) throw failure;
      if (!timedOut)
        throw new Error(`dev client manifest request failed: ${describeError(failure).message}`);
    }
    if (response && !response.ok)
      throw new Error(`dev client manifest answered HTTP ${response.status}`);
    inMargin = response && ms < DEV_CLIENT_MANIFEST_MARGIN_MS ? inMargin + 1 : 0;
    if (next) deadline = next.deadline;
    if (inMargin === DEV_CLIENT_MANIFEST_ANSWERS && performance.now() < deadline)
      return { ms, attempts };
    if (next) {
      const pause = Math.min(next.backoffMs, deadline - performance.now());
      if (pause > 0) await sleep(pause);
    }
  }
  throw new Error(
    `dev client manifest never answered ${DEV_CLIENT_MANIFEST_ANSWERS} times in a row inside ${DEV_CLIENT_MANIFEST_MARGIN_MS / 1000}s, half the dev client's ${DEV_CLIENT_REQUEST_TIMEOUT_MS / 1000}s request timeout: ${ms === undefined ? 'no request' : `last ${ms} ms`} after ${attempts} attempts`,
  );
}

async function attach(steps: AdmissionSteps, signal: AbortSignal): Promise<Proven> {
  const started = performance.now();
  const deadline = started + steps.remainingMs();
  const refuseStalledAt = Math.min(deadline, started + steps.attachBudgetMs);
  const relaunchAt = started + steps.readinessMs;
  let relaunches = 0;
  let patientUntil: number | undefined;
  let patientRefuseAt = refuseStalledAt;
  const probeTimings: number[] = [];
  const relaunchTimings: number[] = [];
  let nextNoTargetProbe = started;
  // first probe/handshake timeout against a registered target; it gets a full readiness window before a relaunch
  let stallSeenAt: number | undefined;
  let liveness: AdmissionLiveness = 'not_probed';
  let bundleRequest: BundleRequest = 'not_probed';
  let bundleBuilt: BundleBuilt | undefined;
  // Android: the failed wait a start was refused on, and what was read for it.
  let startDecided:
    | { error: unknown; counts?: StartCounts; liveness?: AdmissionLiveness }
    | undefined;
  // Android: when D-26's two rules begin (the death read and the zero count); after a restart, the end of the restarted start's own budget.
  let startJudgedAt = started;
  const startReadTimeout = new Error('the app process read outlived its share');
  let relaunchBlocked: AdmissionRefusalFacts['relaunchBlocked'];
  // A complete scan whose every page answered `__DEV__` undefined, held continuously since `since`.
  let idle: { since: number; candidates: string; requests: number | undefined } | undefined;
  let idleExtended = false;
  let idleRelaunches = 0;
  const idleWindowMs = Math.max(steps.readinessMs, IDLE_WINDOW_MIN_MS);
  let opened = false;
  let attaching = true;
  let relaunchFailure: string | undefined;
  let attempt = 0;
  let lastStarted: AdmissionBoundary = 'attach';
  let lastCompleted: AdmissionBoundary | 'none' = 'none';
  let retried: unknown;
  let devObservation: DevelopmentTargetCounts | undefined;
  const stopObservingTargets = steps.observeDevelopmentTargets?.((counts) => {
    devObservation = counts;
  });
  let devTargetSeen = false;
  let registeredTargetSeen = false;
  let waitingForTargets = false;
  let activeDeadline = refuseStalledAt;
  const registeredTimeout = new CDPProbeTimeoutError('Registered-target attach deadline exceeded');
  let selectionRetries = 0;
  let warm = steps.launchWarm;
  const attachTimeout = new CDPProbeTimeoutError('CDP attach deadline exceeded');
  const watch = steps.appWatch;
  let attachRestart: AttachRestart | undefined;
  let blockedBy: string | undefined;
  // The app ended while the session opened, and no new process has been read yet.
  let endedInOpen: AppEndedError | undefined;
  const restartedByOpen = new Error('the app was started again while the session opened');
  // Runs a wait that has nothing left to wait for once the app's process has ended.
  const watched = <T>(operation: () => Promise<T>): Promise<T> =>
    watch
      ? withCancellation(cancellationSignal(watch.signal), () => interruptible(operation))
      : operation();
  const facts = (inner: AdmissionInnerClass): AdmissionRefusalFacts => {
    const now = performance.now();
    return {
      attempt,
      lastStarted,
      lastCompleted,
      inner,
      relaunches,
      relaunchFailed: relaunchFailure !== undefined,
      ...(relaunchBlocked === undefined ? {} : { relaunchBlocked }),
      liveness,
      ...(bundleRequest === 'not_probed' ? {} : { bundleRequest }),
      ...(bundleBuilt === undefined ? {} : { bundleBuilt }),
      elapsedMs: Math.round(now - started),
      remainingMs: Math.max(0, Math.round(deadline - now)),
      budgetMs: Math.round(deadline - started),
      ...readPages(steps),
    };
  };
  const observe = (decision: AdmissionDecision, recorded: AdmissionRefusalFacts): void => {
    try {
      steps.observe?.(decision, recorded);
    } catch {
      // Diagnostics cannot change the admission.
    }
  };
  const observeProbe = (probe: ManifestProbe): void => {
    probeTimings.push(probe.ms);
    observeTiming(steps.timing, {
      stage: 'manifest-probe',
      edge: 'end',
      outcome: probe.outcome === 'ok' ? 'ok' : 'failed',
      at: performance.now() - started,
      ms: probe.ms,
      count: probeTimings.length,
      method: probe.outcome === 'timeout' ? 'timeout' : 'unknown',
    });
  };
  // Every restart of an app whose process ended is recorded here, whoever started it: there is only one.
  // The new process owes nothing to what the old one showed, so it gets its own attach budget.
  const startedAgain = (end: AppEnd, by: AttachRestart['by']): void => {
    attachRestart = { ...end, by };
    endedInOpen = undefined;
    devTargetSeen = false;
    registeredTargetSeen = false;
    waitingForTargets = false;
    idle = undefined;
    devObservation = undefined;
    patientUntil = undefined;
    stallSeenAt = undefined;
    retried = undefined;
    liveness = 'not_probed';
    bundleRequest = 'not_probed';
    bundleBuilt = undefined;
    nextNoTargetProbe = performance.now();
    patientRefuseAt = Math.min(deadline, performance.now() + steps.attachBudgetMs);
    steps.appStartedAgain?.(attachRestart);
  };
  // The driver check before an ended app is started again: the refusal then names both.
  const refuseBlockedRestart = async (until: number, ended: AppEndedError): Promise<void> => {
    lastStarted = 'foreign_driver';
    try {
      await withDeadline(until, attachTimeout, () => refuseForeignDriver(steps));
    } catch (driverError) {
      if (!isForeignDriver(driverError)) throw driverError;
      relaunchBlocked = 'driver_busy';
      blockedBy = driverError.message;
      throw ended;
    }
    lastCompleted = 'foreign_driver';
  };
  // After the manifest wait, during which anything may have changed: a driver blocks the restart, and an app
  // that something else started is kept.
  const restartEnded = async (
    watch: AppWatch,
    ended: AppEndedError,
    relaunch: NonNullable<AdmissionSteps['relaunch']>,
    warmFailure: { error: unknown } | undefined,
  ): Promise<void> => {
    const until = Math.min(deadline, performance.now() + steps.readinessMs);
    await refuseBlockedRestart(until, ended);
    lastStarted = 'relaunch';
    let running: number | undefined;
    try {
      running = await withDeadline(until, attachTimeout, () => watch.read());
    } catch (readError) {
      if (isAbort(readError)) throw readError;
      // The watch has already confirmed the end, so an unreadable process does not stop the restart.
    }
    relaunches++;
    if (running !== undefined) {
      watch.follow('running');
      startedAgain(ended.end, 'outside');
    } else {
      if (warmFailure) throw warmFailure.error;
      await timedRelaunch(relaunch, until);
      startedAgain(ended.end, 'relaunch');
    }
    lastCompleted = 'relaunch';
  };
  // An ordinary relaunch is about to start an app that is already gone: then it is the one restart. The watch may be
  // unable to read the process while the relaunch's own probe finds the app dead.
  const endedBefore = (probedAtMs: number): AppEndedError | undefined =>
    watch &&
    (watch.ended ??
      (liveness === 'dead'
        ? new AppEndedError({
            endedAtMs: probedAtMs,
            ...(watch.pid === undefined ? {} : { pid: watch.pid }),
          })
        : undefined));
  const timedRelaunch = async (
    relaunch: NonNullable<AdmissionSteps['relaunch']>,
    launchDeadline: number,
  ): Promise<void> => {
    const launchStarted = performance.now();
    let outcome: TimingEvent['outcome'] = 'failed';
    watch?.pause();
    try {
      const launched = await withDeadline(launchDeadline, attachTimeout, () =>
        relaunch(launchDeadline),
      );
      if (launched) warm = launched;
      outcome = 'ok';
      watch?.follow('running');
    } finally {
      const ms = Math.round(performance.now() - launchStarted);
      relaunchTimings.push(ms);
      observeTiming(steps.timing, {
        stage: 'dev-client-relaunch',
        edge: 'end',
        outcome,
        at: performance.now() - started,
        ms,
        count: relaunchTimings.length,
        relaunch: outcome === 'ok' ? 'ready' : 'failed',
      });
    }
  };
  // One restart in all, with the walk time a start needs, and never of an app the run may not relaunch.
  const restartable = (): boolean =>
    attachRestart === undefined &&
    steps.relaunch !== undefined &&
    relaunches < MAX_PATIENT_RELAUNCHES &&
    Math.min(deadline - performance.now(), steps.remainingMs()) >= steps.readinessMs;
  // The open starts an ended app again by itself, so a first end lets it finish; a second one interrupts it.
  // Answers whether the app runs in a new process, which needs a new connection.
  const openSession = async (until: number): Promise<boolean> => {
    if (!watch) {
      await interruptible(() => steps.open(until));
      return false;
    }
    const secondEnd = new AbortController();
    let followed = watch.signal;
    const onEnd = (): void => {
      if (!watch.ended) return;
      if (endedInOpen === undefined && restartable()) {
        endedInOpen = watch.ended;
        watch.follow('starting');
        followed = watch.signal;
        followed.addEventListener('abort', onEnd, { once: true });
        return;
      }
      if (endedInOpen) {
        relaunches++;
        startedAgain(endedInOpen.end, 'session-open');
      }
      secondEnd.abort(watch.ended);
    };
    followed.addEventListener('abort', onEnd, { once: true });
    try {
      await withCancellation(cancellationSignal(secondEnd.signal), async () => {
        await interruptible(() => steps.open(until));
        await watch.check();
      });
      secondEnd.signal.throwIfAborted();
      if (!endedInOpen) return false;
      // Nothing starts the app any more, so a process that is still missing stays missing.
      if (watch.pid === undefined) watch.follow('running');
      await watch.started();
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof AppEndedError) throw endedInOpen ?? error;
      await watch.check();
      throw endedInOpen ?? watch.ended ?? error;
    } finally {
      followed.removeEventListener('abort', onEnd);
    }
    relaunches++;
    startedAgain(endedInOpen.end, 'session-open');
    return true;
  };
  // One extension for visible bundle progress, then one relaunch; a later full window refuses.
  const idleWindowExpired = async (error: unknown): Promise<void> => {
    if (!idle) return;
    if (idleRelaunches > 0) throw error;
    liveness = await probeLiveness(steps);
    const probedAtMs = Date.now();
    bundleRequest = await probeBundleRequest(steps);
    bundleBuilt = readBundleBuilt(steps);
    const requests = readRequestCount(steps);
    const progressed =
      bundleBuilt === 'completed' ||
      (idle.requests !== undefined && requests !== undefined && requests > idle.requests);
    if (progressed && !idleExtended) {
      idleExtended = true;
      idle = { ...idle, since: performance.now(), requests };
      return;
    }
    const bound = Math.min(activeDeadline, performance.now() + steps.remainingMs());
    const relaunch = steps.relaunch;
    if (
      !relaunch ||
      opened ||
      relaunches >= MAX_PATIENT_RELAUNCHES ||
      bound - performance.now() < steps.readinessMs
    ) {
      // Without a relaunch the attach deadline refuses; re-probe once per window meanwhile.
      idle = { ...idle, since: performance.now(), requests };
      return;
    }
    lastStarted = 'foreign_driver';
    await refuseForeignDriver(steps);
    lastCompleted = 'foreign_driver';
    lastStarted = 'relaunch';
    try {
      let warmFailure: { error: unknown } | undefined;
      if (steps.manifest) {
        try {
          const warmed = await steps.manifest(bound, {
            observe: (probe) => {
              observeProbe(probe);
              return { deadline: bound, backoffMs: 0 };
            },
          });
          if (warmed) warm = warmed;
        } catch (warmError) {
          if (isAbort(warmError)) throw warmError;
          warmFailure = { error: warmError };
        }
      }
      const ended = endedBefore(probedAtMs);
      if (watch && ended) {
        if (attachRestart) throw ended;
        await restartEnded(watch, ended, relaunch, warmFailure);
        return;
      }
      relaunches++;
      idleRelaunches++;
      if (warmFailure) throw warmFailure.error;
      await timedRelaunch(relaunch, bound);
    } catch (relaunchError) {
      if (
        isAbort(relaunchError) ||
        isForeignDriver(relaunchError) ||
        relaunchError instanceof AppEndedError
      )
        throw relaunchError;
      relaunchFailure = steps.mockScenario
        ? 'the mock dev-client relaunch failed'
        : describeError(relaunchError).message;
      throw error;
    }
    lastCompleted = 'relaunch';
    liveness = 'not_probed';
    bundleRequest = 'not_probed';
    bundleBuilt = undefined;
    // Launch-scoped evidence: an empty list after this relaunch still qualifies for the patient path.
    devTargetSeen = false;
    if (steps.holdsForBundle) {
      registeredTargetSeen = false;
      patientRefuseAt = Math.min(deadline, performance.now() + steps.attachBudgetMs);
    }
    devObservation = undefined;
    idle = undefined;
  };
  let cancellationObserved = false;
  const observeCancellation = (): void => {
    if (cancellationObserved) return;
    cancellationObserved = true;
    observe('cancelled', facts(retried === undefined ? 'none' : admissionInnerClass(retried)));
  };
  signal.addEventListener('abort', observeCancellation, { once: true });
  try {
    if (signal.aborted) observeCancellation();
    return await withDeadline(deadline, attachTimeout, async () => {
      for (;;) {
        if (
          (devTargetSeen || registeredTargetSeen) &&
          !waitingForTargets &&
          performance.now() >= Math.min(deadline, patientRefuseAt)
        )
          throw registeredTimeout;
        attempt++;
        try {
          attaching = true;
          lastStarted = 'attach';
          activeDeadline = Math.min(deadline, patientRefuseAt);
          const waitTargets = steps.waitTargets;
          if (waitTargets) {
            const targetsDeadline =
              devTargetSeen || registeredTargetSeen ? activeDeadline : deadline;
            await withDeadline(
              targetsDeadline,
              registeredTargetSeen ? registeredTimeout : attachTimeout,
              () => watched(() => waitTargets(targetsDeadline)),
            );
            if (!registeredTargetSeen) {
              registeredTargetSeen = true;
              if (patientUntil === undefined || steps.holdsForBundle)
                patientRefuseAt = Math.min(
                  deadline,
                  Math.max(patientRefuseAt, performance.now() + steps.attachBudgetMs),
                );
              activeDeadline = Math.min(deadline, patientRefuseAt);
            }
          }
          await withDeadline(
            !steps.waitTargets && waitingForTargets ? deadline : activeDeadline,
            registeredTimeout,
            () => watched(() => steps.attach(activeDeadline)),
          );
          devObservation = undefined;
          idle = undefined;
          if (performance.now() >= activeDeadline) throw registeredTimeout;
          devTargetSeen = false;
          waitingForTargets = false;
          retried = undefined;
          lastCompleted = 'attach';
          return await withDeadline(activeDeadline, registeredTimeout, async () => {
            const bundleReady = steps.bundleReady;
            if (bundleReady) {
              lastStarted = 'bundle_ready';
              await watched(() => bundleReady(activeDeadline));
              lastCompleted = 'bundle_ready';
            }
            if (performance.now() >= activeDeadline) throw registeredTimeout;
            attaching = false;
            if (!opened) {
              lastStarted = 'foreign_driver';
              await watched(() => refuseForeignDriver(steps));
              lastCompleted = 'foreign_driver';
              if (performance.now() >= activeDeadline) throw registeredTimeout;
              watch?.signal.throwIfAborted();
              lastStarted = 'open';
              const restarted = await openSession(activeDeadline);
              lastCompleted = 'open';
              opened = true;
              if (restarted) throw restartedByOpen;
            }
            if (performance.now() >= activeDeadline) throw registeredTimeout;
            lastStarted = 'prove';
            const proof = await watched(() => interruptible(steps.prove));
            if (performance.now() >= activeDeadline) throw registeredTimeout;
            lastCompleted = 'prove';
            if (!proof.ok) throw new HandlerError(proof.code, proof.message);
            return proof;
          });
        } catch (caught) {
          if (isAbort(caught) || caught === registeredTimeout) throw caught;
          if (caught === restartedByOpen) continue;
          // The app's end often shows first as a closed connection or a failed proof.
          const error: unknown =
            caught instanceof AppEndedError ? caught : ((await watch?.check()) ?? caught);
          if (
            error instanceof CDPTargetClosedError ||
            error instanceof ConnectionSetupSupersededError ||
            (error instanceof TargetReadinessTimeoutError &&
              (error.state === 'empty' ||
                error.state === 'other_device' ||
                error.state === 'other_bundle'))
          )
            devObservation = undefined;
          if (error instanceof DevTargetUnavailableError) {
            devTargetSeen = true;
            if (error.complete) devObservation = error.counts;
          }
          // Only fresh qualifying evidence keeps the idle clock; anything else restarts it.
          const idleScan =
            error instanceof DevTargetUnavailableError &&
            error.complete &&
            error.counts.targetsTotal > 0 &&
            error.counts.devUndefined === error.counts.targetsTotal
              ? error
              : undefined;
          if (!idleScan) idle = undefined;
          else if (idle?.candidates !== idleScan.candidates)
            idle = {
              since: performance.now(),
              candidates: idleScan.candidates,
              requests: readRequestCount(steps),
            };
          const remaining = Math.min(deadline - performance.now(), steps.remainingMs());
          const unproven = unprovenPlatformSelection(error);
          if (
            error instanceof BundleReadinessTimeoutError ||
            !(transientReadinessFailure(error) || unproven) ||
            remaining <= 0
          )
            throw error;
          const relaunch = steps.relaunch;
          const ended = error instanceof AppEndedError ? error : undefined;
          if (ended) {
            if (opened || lastStarted === 'open' || !restartable()) throw error;
            patientUntil = undefined;
          }
          retried = error;
          const stalledAttach =
            lastStarted === 'attach' && error instanceof TargetReadinessTimeoutError;
          const noTarget =
            !devTargetSeen && stalledAttach && !(error instanceof TargetListAttemptTimeoutError);
          waitingForTargets = noTarget;
          if (
            (devTargetSeen || registeredTargetSeen) &&
            !waitingForTargets &&
            performance.now() >= activeDeadline
          )
            throw registeredTimeout;
          const probeStall =
            error instanceof CDPProbeTimeoutError || error instanceof CDPHandshakeTimeoutError;
          if (probeStall && stallSeenAt === undefined) stallSeenAt = performance.now();
          const recoveryWaitExpired =
            noTarget ||
            (probeStall &&
              stallSeenAt !== undefined &&
              performance.now() >= Math.max(relaunchAt, stallSeenAt + steps.readinessMs));
          let probed = false;
          if (
            relaunch &&
            (ended ||
              (!devTargetSeen &&
                !opened &&
                (relaunches === idleRelaunches ||
                  (patientUntil !== undefined &&
                    relaunches < MAX_PATIENT_RELAUNCHES &&
                    noTarget &&
                    error.state === 'empty')) &&
                (!noTarget || performance.now() >= nextNoTargetProbe) &&
                remaining >= steps.readinessMs &&
                recoveryWaitExpired))
          ) {
            const completed = lastCompleted;
            const soon = Math.min(deadline, performance.now() + steps.readinessMs);
            if (ended) await refuseBlockedRestart(soon, ended);
            else {
              lastStarted = 'foreign_driver';
              await refuseForeignDriver(steps);
              lastCompleted = 'foreign_driver';
            }
            let probedAtMs = Date.now();
            if (noTarget) {
              liveness = await probeLiveness(steps);
              probedAtMs = Date.now();
              if (liveness === 'alive') bundleRequest = await probeBundleRequest(steps);
              probed = true;
              nextNoTargetProbe = performance.now() + steps.readinessMs;
            }
            if (
              ended ||
              ((!noTarget || liveness !== 'alive' || bundleRequest === 'not_received') &&
                ((relaunches === idleRelaunches && patientUntil === undefined) ||
                  (liveness === 'alive' && bundleRequest === 'not_received')))
            ) {
              try {
                lastStarted = 'relaunch';
                const until = ended
                  ? Math.min(deadline, performance.now() + steps.readinessMs)
                  : Math.min(
                      deadline,
                      Math.max(refuseStalledAt, performance.now() + steps.readinessMs),
                    );
                const eligible =
                  noTarget &&
                  error.state === 'empty' &&
                  liveness === 'alive' &&
                  bundleRequest === 'not_received';
                let backoffs = 0;
                let warmDeadline =
                  patientUntil === undefined
                    ? until
                    : Math.min(
                        deadline,
                        Math.max(patientUntil, performance.now() + steps.readinessMs),
                      );
                let warmFailure: { error: unknown } | undefined;
                try {
                  const warmed =
                    steps.manifest &&
                    (await steps.manifest(warmDeadline, {
                      ...(eligible ? { requestTimeoutMs: DEV_CLIENT_REQUEST_TIMEOUT_MS } : {}),
                      observe: (probe) => {
                        observeProbe(probe);
                        if (
                          eligible &&
                          patientUntil === undefined &&
                          ((probe.outcome === 'ok' && probe.ms > DEV_CLIENT_REQUEST_TIMEOUT_MS) ||
                            (probe.outcome === 'timeout' &&
                              probe.ms >= DEV_CLIENT_REQUEST_TIMEOUT_MS))
                        )
                          warmDeadline = patientUntil = Math.min(
                            deadline,
                            performance.now() + PATIENT_MANIFEST_MS,
                          );
                        return {
                          deadline: Math.min(
                            deadline,
                            performance.now() + steps.remainingMs(),
                            warmDeadline,
                          ),
                          backoffMs:
                            patientUntil === undefined
                              ? 0
                              : Math.min(5_000, 1_000 * 2 ** backoffs++),
                        };
                      },
                    }));
                  if (warmed) warm = warmed;
                } catch (warmError) {
                  if (isAbort(warmError)) throw warmError;
                  warmFailure = { error: warmError };
                }
                let foreign: string | undefined;
                let gone = ended ?? endedBefore(probedAtMs);
                if (!gone && noTarget && steps.manifest) {
                  // The wait can outlive the decision. The bundle count is read last, right before the relaunch.
                  foreign = await interruptible(steps.foreignDriver);
                  liveness = await probeLiveness(steps);
                  gone = endedBefore(Date.now());
                  bundleRequest = await probeBundleRequest(steps);
                }
                const silent = liveness === 'alive' && bundleRequest === 'not_received';
                const asked = liveness !== 'dead' && bundleRequest === 'received';
                const safe =
                  !gone &&
                  (!noTarget ||
                    silent ||
                    (patientUntil === undefined && liveness !== 'alive' && !asked));
                if (watch && gone) await restartEnded(watch, gone, relaunch, warmFailure);
                else if (safe && foreign !== undefined)
                  throw new HandlerError('BUSY_FOREIGN_FLOW', foreign);
                if (!gone && warmFailure && (safe || liveness === 'dead')) {
                  relaunches++;
                  throw warmFailure.error;
                }
                if (safe) {
                  const launchDeadline = Math.min(
                    deadline,
                    performance.now() + steps.remainingMs(),
                    Math.max(refuseStalledAt, performance.now() + steps.readinessMs),
                  );
                  relaunches++;
                  await timedRelaunch(relaunch, launchDeadline);
                  lastCompleted = 'relaunch';
                  liveness = 'not_probed';
                  bundleRequest = 'not_probed';
                  // The new start is held until its own bundle has run, and the attach budget starts after that hold.
                  if (steps.holdsForBundle) registeredTargetSeen = false;
                  if (patientUntil !== undefined) {
                    nextNoTargetProbe = performance.now() + steps.readinessMs;
                    patientRefuseAt = Math.max(refuseStalledAt, nextNoTargetProbe);
                  }
                } else if (!gone) {
                  // The kept app asked for its bundle: its target gets the normal attach budget.
                  if (asked) patientUntil = undefined;
                  lastStarted = 'attach';
                  lastCompleted = completed;
                }
              } catch (relaunchError) {
                if (
                  isAbort(relaunchError) ||
                  isForeignDriver(relaunchError) ||
                  relaunchError instanceof AppEndedError
                )
                  throw relaunchError;
                relaunchFailure = steps.mockScenario
                  ? 'the mock dev-client relaunch failed'
                  : describeError(relaunchError).message;
                throw error;
              }
            } else {
              lastStarted = 'attach';
              lastCompleted = completed;
            }
          }
          if (steps.startCounts && !registeredTargetSeen && stalledAttach) {
            const end = (): number => Math.min(deadline, performance.now() + steps.remainingMs());
            // A death read, the retry pause and one full wait.
            const reserve = START_READ_MS + REACT_READY_POLL_MS + steps.readinessMs;
            const readStart = async (): Promise<AdmissionLiveness | undefined> => {
              try {
                return await withDeadline(performance.now() + START_READ_MS, startReadTimeout, () =>
                  readProcess(steps),
                );
              } catch (readError) {
                if (readError !== startReadTimeout) throw readError;
                return undefined;
              }
            };
            // Taken when the wait failed, before any read: a read cannot make the count due.
            const turnAt = performance.now();
            const due = turnAt >= startJudgedAt;
            const counts =
              due && !(error instanceof TargetListAttemptTimeoutError) && turnAt >= refuseStalledAt
                ? peekCounts(steps, false)
                : undefined;
            const silent = counts?.bundleRequest === 'not_received';
            const read =
              due && !silent && steps.startHeld?.() !== true && end() - performance.now() >= reserve
                ? await readStart()
                : undefined;
            const dead = read === 'dead';
            if (dead || silent) {
              const decided = { error, counts: silent ? counts : undefined, liveness: read };
              const recovery = steps.startRecovery;
              const restartedBudget = Math.max(steps.attachBudgetMs, START_FIRST_PID_MS);
              // The restarted start must return by then to keep its own budget inside the walk.
              const latestReturn = end() - restartedBudget;
              // Restart only while the walk still holds the restarted start's own budget after its slowest start.
              if (
                !recovery ||
                relaunches > 0 ||
                performance.now() + START_RESTART_MS > latestReturn
              ) {
                startDecided = decided;
                throw error;
              }
              lastStarted = 'relaunch';
              const driver = await interruptible(recovery.driver);
              // The start may have moved while the table was read: a reason must still hold before the stop.
              let confirmed = read;
              let still = false;
              if (driver === 'clear') {
                still = silent && peekCounts(steps, false)?.bundleRequest === 'not_received';
                if (!still && dead) {
                  confirmed = (await readStart()) ?? 'probe_failed';
                  still = confirmed === 'dead';
                }
              }
              if (driver !== 'clear' || (!still && dead && confirmed !== 'alive')) {
                relaunchBlocked = driver === 'busy' ? 'driver_busy' : 'device_unreadable';
                startDecided = { ...decided, liveness: confirmed };
                throw error;
              }
              // The reads before the stop may have taken the restart's share: then no stop, refused as without a restart.
              const late = still && performance.now() + START_STOP_MS > latestReturn;
              if (!still || late) {
                lastStarted = 'attach';
                if (late) {
                  startDecided = { ...decided, liveness: confirmed };
                  throw error;
                }
              } else {
                relaunches++;
                try {
                  await interruptible(recovery.relaunch);
                } catch (relaunchError) {
                  // The counts may already be rebased: keep what this launch showed, else claim nothing.
                  const kept = counts ?? { bundleRequest: 'unknown' as const };
                  if (relaunchError === attachTimeout) {
                    relaunchFailure = 'the walk budget ended during the restart';
                    // The builder receives attachTimeout itself and matches the decision by its error.
                    startDecided = { error: attachTimeout, counts: kept };
                    throw relaunchError;
                  }
                  if (isAbort(relaunchError)) throw relaunchError;
                  relaunchFailure =
                    relaunchError instanceof StartRelaunchError
                      ? relaunchError.message
                      : 'the restart did not complete';
                  startDecided = { error, counts: kept };
                  throw error;
                }
                lastCompleted = 'relaunch';
                startJudgedAt = performance.now() + restartedBudget;
              }
            }
          }
          if (stalledAttach && lastStarted !== 'relaunch' && performance.now() >= patientRefuseAt) {
            if (!probed) {
              liveness = await probeLiveness(steps);
              if (liveness !== 'dead' && bundleRequest !== 'received' && steps.bundleRequested)
                bundleRequest = await probeBundleRequest(steps);
            }
            if (
              liveness === 'dead' ||
              (bundleRequest === 'not_received' &&
                !(
                  patientUntil !== undefined &&
                  !opened &&
                  steps.relaunch &&
                  Math.min(deadline - performance.now(), steps.remainingMs()) >=
                    steps.readinessMs &&
                  relaunches < MAX_PATIENT_RELAUNCHES &&
                  liveness === 'alive' &&
                  noTarget &&
                  error.state === 'empty'
                ))
            )
              throw error;
          }
          if (idle && performance.now() - idle.since >= idleWindowMs)
            await withDeadline(
              Math.min(activeDeadline, performance.now() + steps.remainingMs()),
              registeredTimeout,
              () => idleWindowExpired(error),
            );
          observe('retry', facts(admissionInnerClass(error)));
          lastStarted = 'retry_wait';
          if (unproven) clearFailedPackageProbes();
          const pause = unproven ? selectionRetryDelayMs(++selectionRetries) : REACT_READY_POLL_MS;
          try {
            await watched(() =>
              sleep(
                Math.min(
                  pause,
                  remaining,
                  noTarget ? Infinity : Math.max(0, activeDeadline - performance.now()),
                ),
              ),
            );
          } catch (pauseError) {
            // The next attempt's first wait meets the same end, where it is decided.
            if (!(pauseError instanceof AppEndedError)) throw pauseError;
          }
          lastCompleted = 'retry_wait';
        }
      }
    });
  } catch (error) {
    if (isAbort(error)) {
      observeCancellation();
      throw error;
    }
    if (error instanceof HandlerError) throw error;
    const ended = error instanceof AppEndedError ? error : (watch?.ended ?? endedInOpen);
    if (!ended && !attaching && !transientReadinessFailure(error)) throw error;
    const load = (steps.load ?? (() => loadavg()[0]))();
    const boundary = facts('none').lastStarted;
    const cause =
      (error === attachTimeout || error === registeredTimeout) &&
      (boundary === 'attach' || boundary === 'retry_wait')
        ? (retried ?? error)
        : error;
    const devMissing = !ended && devObservation !== undefined && allTargetsNonDev(devObservation);
    const inner = ended
      ? 'app_process_ended'
      : boundary === 'bundle_ready'
        ? 'react_readiness_timeout'
        : devMissing
          ? 'non_dev_bundle'
          : idle !== undefined
            ? 'dev_runtime_unproven'
            : devTargetSeen || (attaching && error === registeredTimeout && retried === undefined)
              ? 'no_dev_target_unknown'
              : admissionInnerClass(cause);
    // A refusal says whether the app ran and asked Metro for its bundle, whatever stopped the attach.
    if (ended) {
      liveness = 'dead';
      bundleRequest = 'not_probed';
      bundleBuilt = undefined;
    } else if (steps.startCounts) {
      // Android: the decision's own reads, else one process read inside the time left; Metro's counts only while no wait has returned a target.
      const decided =
        !registeredTargetSeen && startDecided !== undefined && startDecided.error === error
          ? startDecided
          : undefined;
      liveness = decided?.liveness ?? 'not_probed';
      const until = Math.min(deadline, performance.now() + steps.remainingMs());
      if (decided?.liveness === undefined && until > performance.now()) {
        try {
          liveness = await withDeadline(until, attachTimeout, () => readProcess(steps));
        } catch (processError) {
          if (processError !== attachTimeout) throw processError;
        }
      }
      const counts =
        decided?.counts ??
        (!registeredTargetSeen || inner === 'dev_runtime_unproven'
          ? peekCounts(steps, true)
          : undefined);
      bundleRequest = counts?.bundleRequest ?? 'not_probed';
      bundleBuilt = counts?.bundleBuilt;
    } else {
      if (inner === 'dev_runtime_unproven') {
        bundleRequest = await probeBundleRequest(steps);
        bundleBuilt = readBundleBuilt(steps);
      }
      if (
        attaching &&
        !['non_dev_bundle', 'no_dev_target_unknown', 'react_readiness_timeout'].includes(inner)
      ) {
        const probeDeadline = Math.min(
          inner === 'dev_runtime_unproven' ? activeDeadline : deadline,
          performance.now() + steps.remainingMs(),
        );
        if (liveness === 'not_probed' && probeDeadline > performance.now()) {
          try {
            liveness = await withDeadline(probeDeadline, attachTimeout, () => probeLiveness(steps));
          } catch (probeError) {
            if (probeError !== attachTimeout) throw probeError;
          }
        }
        if (liveness !== 'dead' && bundleRequest === 'not_probed' && steps.bundleRequested)
          bundleRequest = await probeBundleRequest(steps);
      }
    }
    let refusal: AdmissionRefusalFacts | undefined;
    try {
      refusal = {
        ...facts(inner),
        ...([
          'non_dev_bundle',
          'no_dev_target_unknown',
          'dev_runtime_unproven',
          'react_readiness_timeout',
        ].includes(inner)
          ? {
              attachBudgetMs: Math.round(activeDeadline - started),
              walkBudgetMs: Math.round(deadline - started),
              ...(devObservation ??
                (boundary === 'bundle_ready' ? steps.developmentTargets?.() : undefined)),
            }
          : {}),
        ...(cause instanceof TargetSelectionError && cause.inference
          ? { inference: cause.inference }
          : {}),
        ...(warm ? { warmMs: warm.ms, warmAttempts: warm.attempts } : {}),
      };
      observe('refused', refusal);
    } catch {
      // Diagnostics cannot change the refusal.
    }
    const manifestCause =
      bundleRequest !== 'not_received' || steps.startCounts !== undefined
        ? ''
        : patientUntil !== undefined
          ? `; host contention is the likely cause; QaReN manifest probes ${probeTimings.join(', ')} ms; relaunches ${relaunchTimings.join(', ')} ms`
          : `; likely cause: the dev client's manifest request outlasted its ${DEV_CLIENT_REQUEST_TIMEOUT_MS / 1000}s timeout, so it never requested a bundle`;
    const endedMessage = attachRestart
      ? "the app's process ended again after its one restart while QaReN was attaching"
      : `the app's process ended while QaReN was attaching${blockedBy === undefined ? '' : `; QaReN did not start it again: ${blockedBy}`}${relaunchFailure === undefined ? '' : `; starting it again failed: ${relaunchFailure}`}`;
    const restartNote =
      attachRestart && !ended
        ? "; the app's process had ended once while QaReN was attaching, and the app was started again"
        : '';
    const typedMessage = ended
      ? endedMessage
      : inner === 'non_dev_bundle'
        ? 'No scoped target uses a development JS bundle'
        : inner === 'no_dev_target_unknown'
          ? 'Development mode could not be established before the attach deadline'
          : inner === 'react_readiness_timeout'
            ? 'React did not become ready before the attach deadline'
            : inner === 'dev_runtime_unproven'
              ? `the app's page on port ${steps.metroPort} never proved development mode before the attach deadline; bundle request on the port: ${bundleRequest === 'received' ? 'received' : bundleRequest === 'not_received' ? 'not received' : 'unknown'}; bundle completion on the port: ${bundleBuilt ?? 'unknown'}${relaunchFailure === undefined ? '' : `; relaunch failed: ${relaunchFailure}`}`
              : undefined;
    let refusalNote = '';
    try {
      refusalNote = steps.refusalNote?.(refusal) ?? '';
    } catch {
      // Diagnostics cannot change the refusal.
    }
    throw new HandlerError(
      relaunchBlocked === 'driver_busy'
        ? 'BUSY_FOREIGN_FLOW'
        : devMissing
          ? 'DEV_TARGET_MISSING'
          : 'CDP_NOT_CONNECTED',
      (typedMessage ??
        `cannot attach to the dev client through Metro ${steps.metroPort}: ${describeError(error).message} (observed ${refusal?.lastStarted ?? lastStarted}: ${inner}; app ${liveness}; bundle request ${bundleRequest}${warm ? `; last manifest warm-up ${warm.ms} ms after ${warm.attempts} attempts` : ''}${manifestCause}; host 1-minute load ${load.toFixed(1)}${relaunchFailure === undefined ? '' : `; relaunch failed: ${relaunchFailure}`})`) +
        restartNote +
        foreignPagesNote(readPages(steps)) +
        refusalNote,
      refusal,
    );
  } finally {
    stopObservingTargets?.();
    signal.removeEventListener('abort', observeCancellation);
  }
}
