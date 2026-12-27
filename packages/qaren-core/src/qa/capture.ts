import {
  nativeCaptureCoverage,
  reactCaptureCoverage,
  reactCoverage,
} from './acquisition-coverage.js';
export { nativeCaptureCoverage } from './acquisition-coverage.js';
import { AppProcessGoneError } from '../domain/app-process.js';
export { AppProcessGoneError } from '../domain/app-process.js';
import { isPermissionController } from '../domain/front-window.js';
import type { DevOverlayObservation } from '../domain/dev-overlay.js';
import { HandlerError } from './adapt.js';
import { systemModalDiagnostic } from '../domain/system-modal-diagnostic.js';
import { isAbort, sleep, throwIfCancelled, withDeadline } from '../domain/cancellation.js';
import { SETTLE_DEFAULT_BUDGET_MS } from '../lifecycle/settle.js';
import { WAIT_POLL_MS } from './walker.js';
import { diagnosticField, privateSnapshotDiagnostics } from './snapshot-diagnostics.js';
import type { ToolResult } from '../utils.js';
import { foregroundSurfaceFromSnapshot } from '../handlers/expo-dev-menu.js';
import { isRecord } from './questions.js';
import { appendContinuityEvent, type ContinuityEvent } from './ledger.js';
import {
  devErrorOverlay,
  frontFromSurface,
  join,
  joinedSnapshotDiagnostics,
  markDrawnWords,
  validateReactHostEvidence,
} from './screen.js';
import type { DigestEntry, NativeNode, Screen } from './screen.js';
import {
  clippingViewport,
  outsideViewport,
  validateNativePresence,
  viewportDiagnostic,
} from './native-presence.js';
import { sensitivePixelsReasons } from './privacy.js';
import {
  CAPTURE_BUDGET_MS,
  NATIVE_PRESENCE_BUDGET_MS,
  RESTART_WAIT_MS,
  measureTiming,
  observeTiming,
  type TimingObserver,
  type TimingStage,
} from './timing.js';
import {
  applyNativePrivateInputs,
  NativeSnapshotIncomplete,
  PrivateInputCaptureError,
  ReactCaptureIncomplete,
} from './private-input.js';

export class NativeCaptureError extends Error {
  readonly code = 'NATIVE_CAPTURE_UNAVAILABLE' as const;

  constructor() {
    super('Native capture is unavailable.');
    this.name = 'NativeCaptureError';
  }
}

// A wait's capture ran out of the wait's remaining time; the walker owns what that means.
export class CaptureDeadline extends Error {
  constructor() {
    super('the capture did not complete before the wait deadline');
    this.name = 'CaptureDeadline';
  }
}

// Called inside the run stop's scope, so the deadline reaches every cancellable read beneath it.
export function boundedCapture<T>(budgetMs: number | undefined, op: () => Promise<T>): Promise<T> {
  return budgetMs === undefined
    ? op()
    : withDeadline(performance.now() + budgetMs, new CaptureDeadline(), op);
}

export interface NativeObservation {
  appAlertWindowIndex?: unknown;
  focusedWindowId?: unknown;
  appProcessIdentifier?: unknown;
  pointScale?: unknown;
  statusBarBottom?: number;
  keyboardVisible?: unknown;
  presenceCapture?: unknown;
  snapshotGeneration?: unknown;
  nodes?: NativeNode[];
  truncated?: unknown;
  normalizationDroppedNodes?: unknown;
  surface?: string;
  snapshotVerdict?: unknown;
  systemModal?: unknown;
  snapshotDiagnostics?: unknown;
}

// Development surfaces a release app cannot show; words or windows that look like them are the app's own.
const RELEASE_APP_SURFACES: readonly unknown[] = [
  'dev_client_picker',
  'first_run_tutorial',
  'expo_dev_menu',
  'react_native_dev_menu',
];

// The ids of a first `pidof` look that are the app itself. A short-lived child carries the app's name too: its
// parent is the app, another id of that same look, or process 1 once the app that forked it has ended.
export function appProcessIds(
  first: readonly number[],
  parents: ReadonlyMap<number, number>,
  starting: readonly number[] = [],
): number[] {
  return first.filter((id) => {
    const parent = parents.get(id);
    return (
      parent !== undefined &&
      parent !== 1 &&
      !starting.includes(parent) &&
      !(first.includes(parent) && parent !== id)
    );
  });
}

export interface AndroidProcessReads {
  // Every id carrying the app's name; an empty list when nothing does. Rejects when the read failed.
  ids(timeoutMs: number): Promise<number[]>;
  // The parent of each given id that still runs. Rejects when the read failed.
  parents(ids: readonly number[], timeoutMs: number): Promise<Map<number, number>>;
}

// The starting ids an Android walk is judged by, that the app was already replaced, or that nothing was proven.
export type AndroidAdmission = readonly number[] | 'changed' | 'unproven';

const PROCESS_TRIES = 3;
const PROCESS_RETRY_MS = 300;
const PROCESS_LOOK_MS = 1_000;
const ADMISSION_READ_MS = 5_000;
const WALK_READ_MS = 1_000;
// A last-read try may take two calls and the pause between them, so the last one starts early enough to end near 6 s.
const LAST_READ_START_MS = 3_000;
const RESTART_POLL_MS = 500;

export async function admitAndroidApp(
  reads: AndroidProcessReads,
  pause: (ms: number) => Promise<void> = sleep,
): Promise<AndroidAdmission> {
  const tries = async <T>(read: () => Promise<T | undefined>): Promise<T | undefined> => {
    for (let attempt = 1; ; attempt++) {
      try {
        const answer = await read();
        if (answer !== undefined) return answer;
      } catch (error) {
        if (isAbort(error)) throw error;
      }
      if (attempt === PROCESS_TRIES) return undefined;
      await pause(PROCESS_RETRY_MS);
    }
  };
  // The app has just shown its screen, so an answer without an id is a failed try, not a gone app.
  const first = await tries(async () => {
    const ids = await reads.ids(ADMISSION_READ_MS);
    return ids.length ? ids : undefined;
  });
  if (!first) return 'unproven';
  // A live app is in every answer, so a single id is the app.
  if (first.length === 1) return first;
  await pause(PROCESS_LOOK_MS);
  const parents = await tries(() => reads.parents(first, ADMISSION_READ_MS));
  if (!parents) return 'unproven';
  const chosen = appProcessIds(first, parents);
  return chosen.length ? chosen : 'changed';
}

export type ProcessAnswer = 'same' | 'changed' | 'unproven';

// Where an Android walk stands: the first line its process was not proven at, and the last line that ran since.
export interface ProcessStanding {
  state: ProcessAnswer;
  line?: number;
  through?: number;
  // The first line still unproven from before a planned restart, when a later change ended the walk.
  since?: number;
  // The restart line itself found the change and names it in its own failure.
  reported?: true;
  // The change came while the restart line ran, so advice to add that line would be wrong.
  atRestart?: true;
}

// What the restart line learned: a new process, the old one still there, the old one gone without exactly one new
// one, or nothing.
export type RestartAnswer = 'restarted' | 'kept' | 'ended' | 'unproven';

export interface AndroidProcessGuard {
  // Asks once after a capture, within the time the step has left.
  check(deadline?: number): Promise<ProcessAnswer>;
  sent(): void;
  // Another reader proved that the app's process ended. False when this walk has no process to compare with.
  lost(): boolean;
  // The walk's last read, for a gap that is still open.
  settle(): Promise<ProcessStanding>;
  // The restart line: waits for one new process of the app and makes it the one the walk is judged by.
  restart(deadline?: number): Promise<RestartAnswer>;
  // Follows the processes the walk is judged by with their numbers, named or not; undefined when the read failed.
  running(): Promise<boolean | undefined>;
}

export function androidProcessGuard(
  continuity: {
    processes(ids: readonly number[] | undefined): ProcessAnswer;
    sent(): void;
    lost(): boolean;
    standing(): ProcessStanding;
    asks(): boolean;
    open(): boolean;
    restart: PlannedRestart;
  },
  reads: AndroidProcessReads,
  now: () => number,
  pause: (ms: number) => Promise<void> = sleep,
): AndroidProcessGuard {
  const read = async (timeoutMs: number): Promise<number[] | undefined> => {
    try {
      return await reads.ids(timeoutMs);
    } catch (error) {
      if (isAbort(error)) throw error;
      return undefined;
    }
  };
  const parentsOf = async (ids: readonly number[]): Promise<Map<number, number> | undefined> => {
    try {
      return await reads.parents(ids, WALK_READ_MS);
    } catch (error) {
      if (isAbort(error)) throw error;
      return undefined;
    }
  };
  // An app that is really gone answers empty twice, one second apart; undefined when that was not established.
  const look = async (left: () => number): Promise<number[] | undefined> => {
    if (left() <= 0) return undefined;
    const answer = await read(Math.min(WALK_READ_MS, left()));
    if (!answer || answer.length) return answer;
    if (left() <= PROCESS_LOOK_MS) return undefined;
    await pause(PROCESS_LOOK_MS);
    return left() <= 0 ? undefined : read(Math.min(WALK_READ_MS, left()));
  };
  return {
    sent: continuity.sent,
    lost: continuity.lost,
    async check(deadline = Infinity) {
      return continuity.processes(
        continuity.asks() ? await look(() => Math.floor(deadline - now())) : undefined,
      );
    },
    async settle() {
      const startedAt = now();
      for (
        let attempt = 1;
        attempt <= PROCESS_TRIES &&
        continuity.asks() &&
        continuity.open() &&
        now() - startedAt < LAST_READ_START_MS;
        attempt++
      ) {
        if (attempt > 1) await pause(PROCESS_RETRY_MS);
        const answer = await look(() => Infinity);
        if (!answer) continue;
        continuity.processes(answer);
        break;
      }
      return continuity.standing();
    },
    async restart(deadline = Infinity) {
      const starting = continuity.restart.begin();
      if (!starting.length) {
        continuity.restart.unproven();
        return 'unproven';
      }
      const limit = Math.min(now() + RESTART_WAIT_MS, deadline);
      let until = limit;
      // By id: when it first showed, and the answer that showed it, whose ids may be its parent.
      const seen = new Map<number, { at: number; beside: readonly number[] }>();
      let old: 'kept' | 'gone' | undefined;
      for (;;) {
        const askedAt = now();
        const answer = await read(WALK_READ_MS);
        // An ended process stays ended; that it still ran says nothing about later.
        if (old === 'kept') old = undefined;
        if (answer) {
          const shownAt = now();
          const fresh = answer.filter((id) => !starting.includes(id));
          for (const id of fresh)
            if (!seen.has(id)) {
              seen.set(id, { at: shownAt, beside: answer });
              if (shownAt <= limit) until = Math.max(until, shownAt + PROCESS_LOOK_MS);
            }
          if (starting.every((id) => answer.includes(id))) old ??= 'kept';
          else {
            // Asked in one call, so the new process and the end of the old one are true at the same moment.
            const parents = await parentsOf([...fresh, ...starting]);
            if (parents) {
              const alive = starting.filter((id) => parents.has(id));
              if (alive.length < starting.length) old = 'gone';
              else old ??= 'kept';
              const counted = fresh.filter((id) =>
                appProcessIds(seen.get(id)!.beside, parents, starting).includes(id),
              );
              const [id] = counted;
              if (
                alive.length < starting.length &&
                counted.length === 1 &&
                seen.get(id)!.at <= limit &&
                askedAt - seen.get(id)!.at >= PROCESS_LOOK_MS
              ) {
                continuity.restart.taken(id, alive);
                return 'restarted';
              }
            }
          }
        }
        const left = Math.min(until, deadline) - now();
        if (left <= 0) break;
        await pause(Math.min(RESTART_POLL_MS, left));
      }
      if (old === 'gone') {
        continuity.restart.ended();
        return 'ended';
      }
      if (old === 'kept') {
        continuity.processes(starting);
        return 'kept';
      }
      continuity.restart.unproven();
      return 'unproven';
    },
    async running() {
      const ids = continuity.restart.current();
      const parents = ids.length ? await parentsOf(ids) : undefined;
      if (!parents) return undefined;
      if (ids.every((id) => parents.has(id))) {
        continuity.processes(ids);
        return true;
      }
      continuity.restart.ended();
      return false;
    },
  };
}

// The restart line's part of the walk's process record.
export interface PlannedRestart {
  // The processes the walk is judged by until now. A gap older than the step in front of the line stays open.
  begin(): readonly number[];
  current(): readonly number[];
  taken(id: number, kept: readonly number[]): void;
  ended(): void;
  unproven(): void;
}

export function postAdmissionSnapshots<A>(
  snapshot: (args: A) => Promise<ToolResult>,
  appId: string,
  options: { releaseApp?: boolean } = {},
) {
  let admitted = false;
  let appProcess: number | undefined;
  // The plan line whose step is running: a change seen in its snapshot or runner recovery belongs to it,
  // even when that capture is then refused before the walker reads its process.
  let activeLine: number | undefined;
  const events: ContinuityEvent[] = [];
  let dropped = 0;
  let pending:
    | {
        baseline?: number;
        atMs: number;
        // The first line it was not proven at; the event is only written when the walk ends.
        line?: number;
        recoveries: ContinuityEvent[];
      }
    | undefined;
  // Android snapshots carry no process, so its ids are asked for beside them. Unset on iOS and on a continued
  // Android walk, whose own guard would never close a gap.
  let android: { starting: readonly number[] } | undefined;
  let firstLine: number | undefined;
  let gap: { atMs: number; line?: number } | undefined;
  let change:
    | { event: ContinuityEvent; through?: number; reported?: true; atRestart?: true }
    | undefined;
  // A gap the restart line found open: the old process is gone on purpose, so no later answer can settle it.
  let sealed: { atMs: number; line?: number } | undefined;
  let previousLine: number | undefined;
  let restartLine: number | undefined;
  const shownAtRestart = new Set<ContinuityEvent['signal']>();
  const record = (event: ContinuityEvent) => {
    if (!admitted) {
      event.counted = false;
      event.beforeAdmission = true;
    } else if (event.line === undefined && activeLine !== undefined) event.line = activeLine;
    dropped += appendContinuityEvent(events, event);
    return event;
  };
  const resolvePending = (counted: boolean, detail?: ContinuityEvent['detail']) => {
    if (!pending) return;
    for (const event of pending.recoveries) {
      event.counted = counted;
      if (detail) event.detail = { ...event.detail, ...detail };
    }
    if (counted) {
      const first = pending.recoveries[0];
      if (first && !events.includes(first)) {
        dropped--;
        record(first);
      } else if (!first && detail?.unresolved) {
        record({
          signal: 'app-process-unproven',
          atMs: pending.atMs,
          counted,
          ...(pending.line === undefined ? {} : { line: pending.line }),
          detail,
        });
      }
    }
    pending = undefined;
  };
  const openGap = (atMs: number) => {
    if (android && !change) gap ??= { atMs, line: activeLine };
  };
  // A gap opened before the first line, such as by a pinned lane's first screen, counts as that line.
  const lineOf = (open: { line?: number }) => open.line ?? firstLine;
  // One event for the whole walk, dated where the gap opened so it precedes whatever the change caused.
  const processLost = (toPid?: number) => {
    if (!android || change) return;
    const { starting } = android;
    openGap(Date.now());
    const { atMs, ...open } = gap!;
    const line = lineOf(open);
    gap = undefined;
    const event = record({
      signal: 'app-process-changed',
      atMs,
      counted: true,
      ...(line === undefined ? {} : { line }),
      detail: {
        ...(starting.length === 1 ? { fromPid: starting[0] } : {}),
        ...(toPid === undefined ? {} : { toPid }),
      },
    });
    change = {
      event,
      through: activeLine,
      ...(line !== undefined && line === restartLine ? { atRestart: true as const } : {}),
    };
  };
  const seal = () => {
    sealed ??= gap;
    gap = undefined;
  };
  const restart: PlannedRestart = {
    begin: () => {
      restartLine = activeLine;
      if (
        gap &&
        (gap.line === undefined || (previousLine !== undefined && gap.line < previousLine))
      )
        seal();
      return android?.starting ?? [];
    },
    current: () => (change ? [] : (android?.starting ?? [])),
    taken: (id, kept) => {
      const ended = android!.starting.filter((old) => !kept.includes(old));
      record({
        signal: 'app-process-changed',
        atMs: Date.now(),
        counted: true,
        detail: { ...(ended.length === 1 ? { fromPid: ended[0] } : {}), toPid: id, planned: true },
      });
      android = { starting: [...kept, id] };
      gap = undefined;
    },
    ended: () => {
      // The line reports this end as its own failure, so the event names that line too.
      if (gap) gap = { ...gap, line: activeLine };
      processLost();
      if (change) change.reported = true;
    },
    // The step before the line may have closed the gap, and the line's own failed reads open none.
    unproven: () => {
      openGap(Date.now());
      seal();
    },
  };
  // The line reads the screen many times over: one event per surface, or they would crowd out a later change.
  const repeatedAtRestart = (signal: ContinuityEvent['signal']): boolean => {
    if (restartLine === undefined || activeLine !== restartLine) return false;
    if (shownAtRestart.has(signal)) return true;
    shownAtRestart.add(signal);
    return false;
  };
  let unprovenRecorded = false;
  const finish = () => {
    resolvePending(true, { unresolved: true });
    const open = sealed ?? gap;
    if (!open || unprovenRecorded) return;
    unprovenRecorded = true;
    const line = lineOf(open);
    record({
      signal: 'app-process-unproven',
      atMs: open.atMs,
      counted: true,
      ...(line === undefined ? {} : { line }),
      detail: { unresolved: true },
    });
  };
  return {
    admit: () => {
      admitted = true;
    },
    // Called once an Android walk is admitted, never before admit(); without a starting id the walk stays unproven from its first line.
    trackAndroid: (admission: AndroidAdmission) => {
      android = { starting: typeof admission === 'string' ? [] : admission };
      if (typeof admission !== 'string') return;
      openGap(Date.now());
      if (admission === 'changed') processLost();
    },
    asks: () => !!android?.starting.length && !change,
    // Whether a last read could still settle anything.
    open: () => !!gap && !change,
    restart,
    // Undefined ids: the read failed or ran out of time. An empty list: two empty answers one second apart.
    processes: (ids: readonly number[] | undefined): ProcessAnswer => {
      if (change) return 'changed';
      if (!android?.starting.length || !ids) return 'unproven';
      const alive = android.starting.filter((id) => ids.includes(id)).length;
      if (alive === android.starting.length) {
        gap = undefined;
        return 'same';
      }
      if (alive) return 'unproven';
      processLost(ids.length === 1 ? ids[0] : undefined);
      return 'changed';
    },
    sent: () => openGap(Date.now()),
    lost: () => {
      if (change) return true;
      if (!android?.starting.length) return false;
      processLost();
      return true;
    },
    standing: (): ProcessStanding => {
      const open = sealed ?? gap;
      if (change)
        return {
          state: 'changed',
          line: change.event.line,
          through: change.through,
          ...(sealed ? { since: lineOf(sealed) } : {}),
          ...(change.reported ? { reported: true as const } : {}),
          ...(change.atRestart ? { atRestart: true as const } : {}),
        };
      return open
        ? { state: 'unproven', line: lineOf(open), through: activeLine }
        : { state: 'same' };
    },
    finish,
    interrupted: () => {
      finish();
      return events.some((event) => event.counted);
    },
    events: () => events.slice().sort((a, b) => a.atMs - b.atMs),
    line: (line: number | undefined) => {
      if (line !== activeLine) previousLine = activeLine;
      activeLine = line;
      firstLine ??= line;
      // A change that admission itself proved belongs to the first line that runs.
      if (change) change.event.line ??= line;
    },
    dropped: () => dropped,
    // QaReN restarted its own runner before the step sent anything. The same app
    // process on both sides is proof and is not counted; a different one is the app's interruption;
    // without both reads the next snapshot decides.
    runnerRelaunched(fromPid: number | undefined, toPid: number | undefined, atMs = Date.now()) {
      const proven = fromPid !== undefined && toPid !== undefined;
      const event = record({
        signal: 'runner-recovery',
        atMs,
        // With starting ids to compare against, a change is its own event.
        counted: !android && proven && fromPid !== toPid,
        detail: { recoveryTier: 'runner-relaunch', ...(proven ? { fromPid, toPid } : {}) },
      });
      if (android) {
        // The starting ids stay: moved to what recovery read, a replaced app would look like the same one.
        const { starting } = android;
        const other = [fromPid, toPid].find((id) => id !== undefined && !starting.includes(id));
        if (starting.length && other !== undefined) processLost(other);
        return;
      }
      if (proven) {
        // Only a platform whose snapshots carry the app's process keeps a baseline (iOS); on Android
        // a baseline the snapshots never confirm would read as an unresolved interruption at finish.
        if (appProcess !== undefined) {
          // The app changed after the last snapshot and before recovery first read it.
          if (fromPid !== appProcess)
            record({
              signal: 'app-process-changed',
              atMs,
              counted: true,
              detail: { fromPid: appProcess, toPid: fromPid },
            });
          appProcess = toPid;
        }
        return;
      }
      if (admitted) {
        pending ??= { baseline: appProcess, atMs, line: activeLine, recoveries: [] };
        if (pending.recoveries.length < 16) pending.recoveries.push(event);
      }
    },
    // For a read that no step or publication may depend on: what it sees is not counted as the app's continuity.
    unrecorded: (args: A): Promise<ToolResult> => snapshot(args),
    async snapshot(args: A): Promise<ToolResult> {
      // Dated before the read is sent, so the gap is older than anything the capture shows.
      openGap(Date.now());
      const result = await snapshot(args);
      const atMs = Date.now();
      let envelope: unknown;
      try {
        envelope = JSON.parse(result.content[0]?.text ?? '');
      } catch {
        envelope = undefined;
      }
      const meta = isRecord(envelope) && isRecord(envelope.meta) ? envelope.meta : undefined;
      const data = isRecord(envelope) && isRecord(envelope.data) ? envelope.data : undefined;
      const read = meta?.foregroundSurface ?? foregroundSurfaceFromSnapshot(result, appId);
      const surface = options.releaseApp && RELEASE_APP_SURFACES.includes(read) ? 'app' : read;
      const launcher = surface === 'dev_client_picker' || surface === 'first_run_tutorial';
      const shown = surface === 'dev_client_picker' ? 'dev-client-picker' : 'first-run-tutorial';
      if (launcher && !repeatedAtRestart(shown)) record({ signal: shown, atMs, counted: true });
      if (meta?.reason === 'app-not-running' && !repeatedAtRestart('app-not-running'))
        record({ signal: 'app-not-running', atMs, counted: true });
      const value = data?.appProcessIdentifier;
      const observed =
        typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
      const recovered =
        meta?.recovered !== undefined ||
        meta?.recoveryTier !== undefined ||
        meta?.recoveryReason !== undefined;
      for (const signal of [
        ...(recovered ? ['runner-recovery' as const] : []),
        ...(meta?.code === 'RUNNER_LEAK' ? ['runner-leak' as const] : []),
      ]) {
        const event = record({
          signal,
          atMs,
          counted: false,
          detail: {
            ...(typeof meta?.recoveryTier === 'string' ? { recoveryTier: meta.recoveryTier } : {}),
            ...(typeof meta?.recoveryReason === 'string'
              ? { recoveryReason: meta.recoveryReason }
              : {}),
          },
        });
        if (
          admitted &&
          !android &&
          !(appProcess !== undefined && observed === appProcess && surface === 'app')
        ) {
          pending ??= { baseline: appProcess, atMs, line: activeLine, recoveries: [] };
          if (pending.recoveries.length < 16) pending.recoveries.push(event);
        }
      }
      if (admitted) {
        if (pending && launcher) resolvePending(true);
        else if (pending && observed !== undefined && pending.baseline !== undefined) {
          if (observed !== pending.baseline)
            resolvePending(true, { fromPid: pending.baseline, toPid: observed });
          else if (surface === 'app' || pending.recoveries.length === 0) resolvePending(false);
        }
        if (appProcess !== undefined) {
          if (observed === undefined)
            pending ??= { baseline: appProcess, atMs, line: activeLine, recoveries: [] };
          else if (observed !== appProcess)
            record({
              signal: 'app-process-changed',
              atMs,
              counted: true,
              detail: { fromPid: appProcess, toPid: observed },
            });
        }
      } else if (appProcess !== undefined && observed !== undefined && observed !== appProcess) {
        record({
          signal: 'app-process-changed',
          atMs,
          counted: false,
          detail: { fromPid: appProcess, toPid: observed },
        });
      }
      if (observed !== undefined) appProcess = observed;
      return result;
    },
  };
}

export interface ReactObservation {
  renderError?: boolean;
  interactive?: DigestEntry[];
  truncated?: unknown;
  verdict?: unknown;
  hostEvidence?: unknown;
  // The quoted words the app compared; set by the capture beside the app's reply, never read from it.
  wordsOf?: string;
  reconnected?: true;
}

export interface CaptureDeps {
  observation?: number;
  platformPresence?: boolean;
  // The native read lists every view, without the live facts a platform-presence read adds.
  everyView?: boolean;
  timing?: TimingObserver;
  requirePrivateInputs?: boolean;
  pressGuardRead?: boolean;
  // Hide the keyboard: one native acquisition, and the Android overlay judged on that same raw read.
  hideGuardRead?: boolean;
  appId?: string;
  // An installed release build: no capture is read as a development surface.
  releaseApp?: boolean;
  // A wait's remaining time: it caps the presence budget and allows one presence read.
  budgetMs?: number;
  // A target poll's budgeted read re-reads dropped nodes, ending WAIT_POLL_MS before its budget.
  droppedReread?: true;
  now?(): number;
  native(presenceBudgetMs: number): Promise<NativeObservation>;
  react(): Promise<ReactObservation>;
  warn?(message: string): void;
}

// Only fresh native capture can attach this evidence to a screen.
const provenAppAlerts = new WeakSet<Screen>();
// The Android overlay observation of the raw read a Hide capture joined; the nodes are not kept.
const hideOverlays = new WeakMap<Screen, DevOverlayObservation>();

export function hideOverlayClear(screen: Screen): boolean {
  const observation = hideOverlays.get(screen);
  return observation?.state === 'clear' && observation.front === 'app';
}

const hideWindows = new WeakMap<Screen, number>();

// The app's focused top window a complete Hide read saw; its paired state read must see the same one.
export function hideWindowId(screen: Screen): number | undefined {
  return hideWindows.get(screen);
}

export function appAlertProven(screen: Screen): boolean {
  return provenAppAlerts.has(screen);
}

function appAlertWindowValid(nodes: NativeNode[], index: unknown): boolean {
  return (
    typeof index === 'number' &&
    Number.isSafeInteger(index) &&
    index >= 1 &&
    nodes[0]?.index === 0 &&
    nodes[0]?.type === 'Application' &&
    nodes[index]?.index === index &&
    nodes[index]?.type === 'Window' &&
    nodes[index]?.parentIndex === 0 &&
    !nodes.slice(index + 1).some((node) => node.type === 'Window' && node.parentIndex === 0)
  );
}

const captureDiagnostics = new WeakMap<Screen, () => void>();
const quotedTargetDiagnostics = new WeakMap<
  Screen,
  { report(quoted: string, line: number): void; count(identifier: string): number }
>();

export function emitCaptureDiagnostics(screen: Screen): void {
  const emit = captureDiagnostics.get(screen);
  captureDiagnostics.delete(screen);
  emit?.();
}

export function emitQuotedTargetDiagnostic(screen: Screen, quoted: string, line: number): void {
  try {
    quotedTargetDiagnostics.get(screen)?.report(quoted, line);
  } catch {
    // Diagnostics cannot change the failed step's outcome.
  }
}

// How many raw native nodes of this read carry exactly this identifier; labels never count.
export function nativeIdentifierCount(screen: Screen, identifier: string): number | undefined {
  return quotedTargetDiagnostics.get(screen)?.count(identifier);
}

type Coverage = NonNullable<Screen['coverage']>;

function nativeIncompleteCauses(observation: NativeObservation): string[] {
  const verdict = isRecord(observation.snapshotVerdict) ? observation.snapshotVerdict : undefined;
  const causes: string[] = [];
  if (observation.truncated === true) causes.push('truncated');
  if (
    typeof observation.normalizationDroppedNodes === 'number' &&
    observation.normalizationDroppedNodes > 0
  )
    causes.push(`dropped=${observation.normalizationDroppedNodes}`);
  if (verdict?.state === 'degraded' || verdict?.state === 'failed')
    causes.push(`verdict=${verdict.state}`);
  if (verdict?.refMapUpdated === false) causes.push('ref-map-not-updated');
  if (Array.isArray(verdict?.reasons))
    for (const reason of verdict.reasons)
      causes.push(`reason=${SNAPSHOT_REASONS.has(reason) ? reason : 'unrecognized'}`);
  if (
    Array.isArray(verdict?.reasons) &&
    verdict.reasons.includes('snapshot-ref-freshness-unknown')
  ) {
    if (typeof observation.keyboardVisible !== 'boolean') causes.push('keyboard-state-unknown');
    if (
      typeof observation.snapshotGeneration !== 'number' ||
      !Number.isSafeInteger(observation.snapshotGeneration) ||
      observation.snapshotGeneration < 0
    )
      causes.push('snapshot-generation-unknown');
    if (isRecord(observation.presenceCapture))
      causes.push(
        ...presenceDiagnostics(observation.presenceCapture.diagnostics).filter(
          (cause) =>
            cause.startsWith('presence-failure=') ||
            cause.startsWith('presence-incomplete=') ||
            cause.startsWith('presence-incomplete-mismatch=') ||
            cause.startsWith('presence-deadline='),
        ),
      );
  }
  if (
    Array.isArray(observation.nodes) &&
    typeof verdict?.nodeCount === 'number' &&
    (observation.nodes.length === 0 || verdict.nodeCount !== observation.nodes.length)
  )
    causes.push('node-count-mismatch');
  return causes;
}

const SNAPSHOT_REASONS = new Set<unknown>(['empty-capture', 'snapshot-ref-freshness-unknown']);

function retryableEmptyCapture(observation: NativeObservation): boolean {
  const verdict = observation.snapshotVerdict;
  return (
    Array.isArray(observation.nodes) &&
    observation.nodes.length === 0 &&
    observation.truncated === false &&
    observation.normalizationDroppedNodes === 0 &&
    isRecord(verdict) &&
    verdict.state === 'degraded' &&
    verdict.nodeCount === 0 &&
    typeof verdict.refMapUpdated === 'boolean' &&
    Array.isArray(verdict.reasons) &&
    verdict.reasons.length === 1 &&
    verdict.reasons[0] === 'empty-capture'
  );
}

function retryableDroppedCapture(observation: NativeObservation): boolean {
  const causes = nativeIncompleteCauses(observation);
  return (
    Array.isArray(observation.nodes) &&
    observation.nodes.length > 0 &&
    observation.truncated === false &&
    typeof observation.normalizationDroppedNodes === 'number' &&
    observation.normalizationDroppedNodes > 0 &&
    causes.length === 1 &&
    causes[0] === `dropped=${observation.normalizationDroppedNodes}`
  );
}

function retryablePresenceCapture(observation: NativeObservation): boolean {
  const verdict = observation.snapshotVerdict;
  const presence = observation.presenceCapture;
  return (
    Array.isArray(observation.nodes) &&
    observation.truncated === false &&
    observation.normalizationDroppedNodes === 0 &&
    observation.keyboardVisible === undefined &&
    typeof observation.snapshotGeneration === 'number' &&
    Number.isSafeInteger(observation.snapshotGeneration) &&
    observation.snapshotGeneration >= 0 &&
    isRecord(presence) &&
    presence.version === 2 &&
    presence.complete === false &&
    presence.generation === observation.snapshotGeneration &&
    isRecord(verdict) &&
    verdict.state === 'degraded' &&
    verdict.nodeCount === observation.nodes.length &&
    verdict.refMapUpdated === false &&
    Array.isArray(verdict.reasons) &&
    verdict.reasons.length === (observation.nodes.length === 0 ? 2 : 1) &&
    verdict.reasons.at(-1) === 'snapshot-ref-freshness-unknown' &&
    (observation.nodes.length > 0 || verdict.reasons[0] === 'empty-capture')
  );
}

const PRESENCE_PHASES = [
  'initial-eligibility',
  'preparation',
  'enumeration',
  'observation',
  'final-eligibility',
  'revalidation',
];
const PRESENCE_FAILURE_PHASES = new Set<unknown>([...PRESENCE_PHASES, 'finalization']);
const PRESENCE_FAILURE_REASONS = new Set<unknown>([
  'deadline',
  'read-unavailable',
  'ineligible',
  'node-limit',
  'enumeration-changed',
]);
const PRESENCE_READS = new Set<unknown>([
  'app-state',
  'alerts',
  'sheets',
  'root-snapshot',
  'preparation-poll',
  'enumeration',
  'observation-loop',
  'observation',
  'first-match',
  'all-matches',
  'candidate-snapshot',
  'candidate-hit',
  'post-hit-snapshot',
  'revalidation',
  'finalization',
]);

const boundedPresenceInteger = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;

function presenceGeometry(value: unknown): string | undefined {
  if (
    !isRecord(value) ||
    !boundedPresenceInteger(value.changedMask, 15) ||
    !boundedPresenceInteger(value.beforeFiniteMask, 15) ||
    !boundedPresenceInteger(value.afterFiniteMask, 15) ||
    !boundedPresenceInteger(value.deltaFiniteMask, 15) ||
    (value.deltaFiniteMask & value.beforeFiniteMask & value.afterFiniteMask) !==
      value.deltaFiniteMask
  )
    return undefined;
  const geometry: Record<string, number | boolean> = {
    changedMask: value.changedMask,
    beforeFiniteMask: value.beforeFiniteMask,
    afterFiniteMask: value.afterFiniteMask,
    deltaFiniteMask: value.deltaFiniteMask,
  };
  for (const [index, key] of ['dx', 'dy', 'dWidth', 'dHeight'].entries()) {
    const delta = value[key];
    const bit = 1 << index;
    if ((value.deltaFiniteMask & bit) === 0) {
      if (delta !== undefined) return undefined;
      continue;
    }
    if (
      typeof delta !== 'number' ||
      !Number.isFinite(delta) ||
      ((value.changedMask & bit) === 0 ? delta !== 0 : delta === 0)
    )
      return undefined;
    geometry[key] = delta;
  }
  for (const key of [
    'beforeNull',
    'afterNull',
    'beforeInfinite',
    'afterInfinite',
    'beforeInvalidSize',
    'afterInvalidSize',
  ]) {
    const flag = value[key];
    if (typeof flag !== 'boolean') return undefined;
    geometry[key] = flag;
  }
  return JSON.stringify(geometry);
}

const PRESENCE_MISMATCH_KINDS = new Set<unknown>([
  'descriptor-count',
  'added-node',
  'missing-node',
  'node',
]);

function presenceMismatch(value: unknown): string | undefined {
  if (!isRecord(value) || !PRESENCE_MISMATCH_KINDS.has(value.kind)) return undefined;
  // Bits mirror PlatformPresenceDiagnostics.Mismatch.Field; no descriptor content crosses this boundary.
  if (
    !boundedPresenceInteger(value.fieldMask, 511) ||
    (value.kind === 'node' ? value.fieldMask === 0 : value.fieldMask !== 0)
  )
    return undefined;
  if (
    value.kind === 'descriptor-count'
      ? value.index !== undefined
      : !boundedPresenceInteger(value.index, 599)
  )
    return undefined;
  const fields = [`kind=${value.kind}`];
  for (const [key, max] of [
    ['index', 599],
    ['fieldMask', 511],
    ['beforeType', 65535],
    ['afterType', 65535],
  ] as const) {
    if (value[key] === undefined) continue;
    if (!boundedPresenceInteger(value[key], max)) return undefined;
    fields.push(`${key}=${value[key]}`);
  }
  if (value.geometry !== undefined) {
    if (value.kind !== 'node' || value.beforeType === undefined || value.afterType === undefined)
      return undefined;
    const geometry = presenceGeometry(value.geometry);
    if (!geometry) return undefined;
    fields.push(`geometry=${geometry}`);
  }
  if (value.ancestorTypes !== undefined || value.ancestorsTruncated !== undefined) {
    if (
      value.kind !== 'node' ||
      !Array.isArray(value.ancestorTypes) ||
      value.ancestorTypes.length > 16 ||
      typeof value.ancestorsTruncated !== 'boolean'
    )
      return undefined;
    const types: number[] = [];
    for (const type of value.ancestorTypes) {
      if (!boundedPresenceInteger(type, 65535)) return undefined;
      types.push(type);
    }
    fields.push(
      `ancestorTypes=${JSON.stringify(types)}`,
      `ancestorsTruncated=${value.ancestorsTruncated}`,
    );
  }
  return `presence-mismatch=${fields.join(',')}`;
}

function preparationSampleCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function presenceDiagnostics(value: unknown): string[] {
  if (!isRecord(value)) return [];
  const causes: string[] = [];
  const modal = systemModalDiagnostic(value.systemModal);
  if (modal) causes.push(`presence-system-modal=${JSON.stringify(modal)}`);
  const { failure, deadline, phaseMs } = value;
  const samples = preparationSampleCount(value.preparationSamples);
  if (samples !== undefined) causes.push(`presence-preparation-samples=${samples}`);
  const resets = preparationSampleCount(value.preparationResets);
  const quietElapsed = value.preparationQuietElapsedMs;
  const preparationMs = isRecord(phaseMs) ? phaseMs.preparation : undefined;
  if (
    value.preparationQuietWindowMs === 500 &&
    samples !== undefined &&
    resets !== undefined &&
    resets <= Math.max(0, samples - 1) &&
    typeof quietElapsed === 'number' &&
    Number.isFinite(quietElapsed) &&
    quietElapsed >= 0 &&
    quietElapsed < NATIVE_PRESENCE_BUDGET_MS &&
    (samples >= 2 || quietElapsed === 0) &&
    typeof preparationMs === 'number' &&
    preparationMs >= quietElapsed &&
    preparationMs <= Number.MAX_SAFE_INTEGER
  )
    causes.push(
      'presence-preparation-quiet-window-ms=500',
      `presence-preparation-resets=${resets}`,
      `presence-preparation-quiet-elapsed-ms=${quietElapsed}`,
    );
  if (
    isRecord(failure) &&
    PRESENCE_FAILURE_PHASES.has(failure.phase) &&
    PRESENCE_FAILURE_REASONS.has(failure.reason)
  ) {
    causes.push(`presence-failure=${failure.phase}:${failure.reason}`);
    if (failure.phase === 'revalidation' && failure.reason === 'enumeration-changed') {
      const mismatch = presenceMismatch(failure.mismatch);
      if (mismatch) causes.push(mismatch);
    }
  }
  // The first failure can be a harmless node read; this one left the capture incomplete.
  const decisive = value.decisiveFailure;
  if (
    isRecord(decisive) &&
    PRESENCE_FAILURE_PHASES.has(decisive.phase) &&
    PRESENCE_FAILURE_REASONS.has(decisive.reason)
  ) {
    causes.push(`presence-incomplete=${decisive.phase}:${decisive.reason}`);
    const kind = isRecord(decisive.mismatch) ? decisive.mismatch.kind : undefined;
    if (PRESENCE_MISMATCH_KINDS.has(kind)) causes.push(`presence-incomplete-mismatch=${kind}`);
  }
  if (
    isRecord(deadline) &&
    PRESENCE_FAILURE_PHASES.has(deadline.phase) &&
    PRESENCE_READS.has(deadline.read) &&
    (deadline.edge === 'before' || deadline.edge === 'after')
  )
    causes.push(`presence-deadline=${deadline.phase}:${deadline.read}:${deadline.edge}`);
  if (isRecord(phaseMs))
    for (const phase of PRESENCE_PHASES) {
      const ms = phaseMs[phase];
      if (typeof ms === 'number' && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER)
        causes.push(`presence-${phase}-ms=${Math.round(ms)}`);
    }
  return causes;
}

function presenceCauses(
  capture: unknown,
  nodes: NativeNode[],
  evaluated: boolean,
  withinBudget: boolean,
  elapsed: number,
): string[] {
  if (!isRecord(capture)) return [];
  const { startedUptimeMs: started, endedUptimeMs: ended } = capture;
  const measured = [
    ...(typeof started === 'number' && typeof ended === 'number' && Number.isFinite(ended - started)
      ? [`presence-ms=${Math.round(ended - started)}`]
      : []),
    `nodes=${nodes.length}`,
    `reported-observed=${nodes.filter((node) => isRecord(node.presence) && node.presence.status === 'observed').length}`,
    ...presenceDiagnostics(capture.diagnostics),
  ];
  if (capture.complete !== true) return ['presence-incomplete', ...measured];
  if (!evaluated) return [];
  return [
    withinBudget ? 'presence-rejected' : 'capture-over-budget',
    ...measured,
    `capture-ms=${Math.round(elapsed)}`,
  ];
}

export function nativeDevOverlayObservation(
  observation: NativeObservation,
  platform?: 'ios' | 'android',
): DevOverlayObservation {
  const coverage = nativeCaptureCoverage(observation);
  if (coverage !== 'complete')
    return {
      state: 'unknown',
      error: coverage === 'incomplete' ? 'coverage_incomplete' : 'coverage_unknown',
    };
  const front = frontFromSurface(observation.surface, observation.nodes ?? [], platform);
  if (front === 'dev-fab' || front === 'dev-menu' || front === 'dev-redbox')
    return { state: 'shown', front };
  return { state: 'clear', front };
}

export async function captureScreen(deps: CaptureDeps): Promise<Screen> {
  try {
    return await capture(deps);
  } catch (error) {
    if (
      isAbort(error) ||
      error instanceof NativeCaptureError ||
      error instanceof NativeSnapshotIncomplete ||
      error instanceof AppProcessGoneError
    )
      throw error;
    if (deps.requirePrivateInputs || error instanceof PrivateInputCaptureError)
      throw new PrivateInputCaptureError();
    throw error;
  }
}

function reportPresenceDiagnostics(deps: CaptureDeps, native: NativeObservation): void {
  if (deps.warn && isRecord(native.presenceCapture)) {
    try {
      for (const cause of presenceDiagnostics(native.presenceCapture.diagnostics)) {
        if (
          cause.startsWith('presence-failure=') ||
          cause.startsWith('presence-incomplete=') ||
          cause.startsWith('presence-incomplete-mismatch=') ||
          cause.startsWith('presence-deadline=') ||
          cause.startsWith('presence-mismatch=') ||
          cause.startsWith('presence-preparation-')
        )
          deps.warn(cause);
      }
    } catch {}
  }
}

async function capture(deps: CaptureDeps): Promise<Screen> {
  const observation =
    typeof deps.observation === 'number' &&
    Number.isSafeInteger(deps.observation) &&
    deps.observation > 0
      ? deps.observation
      : null;
  const mode = deps.platformPresence === true ? 'platform-presence' : 'ordinary';
  const now = deps.now ?? (() => performance.now());
  const started = now();
  const budgetEnd = deps.budgetMs === undefined ? undefined : started + deps.budgetMs;
  let presenceBudgetMs =
    deps.budgetMs === undefined
      ? NATIVE_PRESENCE_BUDGET_MS
      : Math.max(1, Math.min(NATIVE_PRESENCE_BUDGET_MS, Math.floor(deps.budgetMs)));
  let native: NativeObservation = {};
  let retryDeadline: number | undefined;
  let droppedRead: { nodes: number; causes: string[] } | undefined;
  let retryExpired = false;
  const read = deps.platformPresence === true ? 'read=presence' : 'read=ordinary';
  let nativeReads = 0;
  const readNative = () => {
    nativeReads++;
    return deps.native(presenceBudgetMs);
  };
  for (;;) {
    let runnerDown = false;
    const retryRefusal =
      retryDeadline !== undefined && retryablePresenceCapture(native)
        ? new NativeSnapshotIncomplete(native.nodes?.length ?? 0, [
            read,
            ...nativeIncompleteCauses(native),
            'retry-deadline',
          ])
        : droppedRead
          ? new NativeSnapshotIncomplete(droppedRead.nodes, [
              read,
              ...droppedRead.causes,
              'retry-deadline',
            ])
          : new NativeCaptureError();
    try {
      native = await measureTiming(deps.timing, now, 'native-total', () =>
        retryDeadline === undefined
          ? readNative()
          : withDeadline(
              performance.now() + Math.max(0, retryDeadline - now()),
              retryRefusal,
              readNative,
            ),
      );
      throwIfCancelled();
      if (deps.timing) observeNativeTiming(native.presenceCapture, deps.timing, now());
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error === retryRefusal && retryRefusal instanceof NativeSnapshotIncomplete) {
        reportPresenceDiagnostics(deps, native);
        throw retryRefusal.withReads(nativeReads, Math.round(now() - started));
      }
      if (error instanceof AppProcessGoneError) throw error;
      if (deps.pressGuardRead || deps.hideGuardRead) throw new NativeCaptureError();
      if (!deps.requirePrivateInputs) throw error;
      if (
        !(error instanceof HandlerError) ||
        error.code !== 'RN_FAST_RUNNER_DOWN' ||
        error.meta?.runnerRelaunch !== true
      )
        throw new NativeCaptureError();
      runnerDown = true;
    }
    if (deps.pressGuardRead || deps.hideGuardRead) break;
    const retryDropped =
      !runnerDown &&
      deps.requirePrivateInputs &&
      (deps.budgetMs === undefined || deps.droppedReread === true) &&
      deps.platformPresence !== true &&
      retryableDroppedCapture(native);
    if (retryDropped)
      droppedRead = { nodes: native.nodes!.length, causes: nativeIncompleteCauses(native) };
    if (
      !runnerDown &&
      (!deps.requirePrivateInputs ||
        !(
          retryableEmptyCapture(native) ||
          retryDropped ||
          (deps.platformPresence === true &&
            deps.budgetMs === undefined &&
            retryablePresenceCapture(native))
        ))
    )
      break;
    const at = now();
    retryDeadline ??= Math.min(at + SETTLE_DEFAULT_BUDGET_MS, started + CAPTURE_BUDGET_MS);
    // The margin leaves the caller's deadline time to report this refusal, not a missing target.
    if (retryDropped && budgetEnd !== undefined)
      retryDeadline = Math.min(retryDeadline, budgetEnd - WAIT_POLL_MS);
    const remaining = retryDeadline - at;
    if (!(remaining > 0)) {
      if (runnerDown) throw new NativeCaptureError();
      retryExpired = true;
      break;
    }
    await sleep(Math.min(WAIT_POLL_MS, remaining));
    const readBudget = Math.floor(retryDeadline - now());
    if (!(readBudget > 0)) {
      if (runnerDown) throw new NativeCaptureError();
      retryExpired = true;
      break;
    }
    presenceBudgetMs = Math.min(NATIVE_PRESENCE_BUDGET_MS, readBudget);
    if (retryDropped)
      observeTiming(deps.timing, {
        stage: 'native-reread',
        edge: 'point',
        outcome: 'ok',
        at: now(),
      });
  }
  // A read finishing after its scope ended publishes nothing more.
  throwIfCancelled();
  if (deps.warn) {
    try {
      for (const cause of presenceDiagnostics({ systemModal: native.systemModal }))
        deps.warn(cause);
    } catch {
      /* Diagnostics cannot change capture admission. */
    }
  }
  reportPresenceDiagnostics(deps, native);
  // The join would refuse the same snapshot; a React read first could outlast the caller's deadline.
  if (deps.droppedReread === true && retryExpired && retryableDroppedCapture(native))
    throw new NativeSnapshotIncomplete(
      native.nodes!.length,
      [read, ...nativeIncompleteCauses(native), 'retry-deadline'],
      nativeReads,
      Math.round(now() - started),
    );
  let react: ReactObservation = {};
  let reactWarning: string | undefined;
  let reactConnection: Screen['reactConnection'];
  try {
    react = await measureTiming(deps.timing, now, 'react-private', () => deps.react());
    if (react.reconnected === true) reactConnection = 'reconnected';
  } catch (error) {
    if (isAbort(error)) throw error;
    if (error instanceof ReactCaptureIncomplete && error.reason === 'disconnected')
      reactConnection = 'lost';
    if (error instanceof ReactCaptureIncomplete && error.reason === 'reconnected')
      reactConnection = 'reconnected';
    // The native snapshot carries privacy, so a missing digest only loses semantics.
    const detail = error instanceof ReactCaptureIncomplete ? ` (${error.detail})` : '';
    reactWarning = `interactive digest unavailable${detail}; React coverage is unknown`;
  }
  throwIfCancelled();
  const joinedAt = deps.timing ? now() : 0;
  observeTiming(deps.timing, { stage: 'join-private', edge: 'start', outcome: 'ok', at: joinedAt });
  let joined = false;
  try {
    const nodes = Array.isArray(native.nodes) ? native.nodes : [];
    const digest = Array.isArray(react.interactive) ? react.interactive : [];
    const captureCoverage: Coverage = {
      native: nativeCaptureCoverage(native),
      react: reactCaptureCoverage(react),
    };
    // Privacy comes from the native tree, so one not proven complete cannot be masked safely.
    if (
      (deps.requirePrivateInputs || deps.pressGuardRead || deps.hideGuardRead) &&
      captureCoverage.native !== 'complete'
    )
      throw new NativeSnapshotIncomplete(
        nodes.length,
        captureCoverage.native === 'unknown'
          ? [read, 'unattested']
          : [
              read,
              ...nativeIncompleteCauses(native),
              ...(retryExpired && retryableDroppedCapture(native) ? ['retry-deadline'] : []),
            ],
        nativeReads,
        Math.round(now() - started),
      );
    const hostEvidence = markDrawnWords(
      validateReactHostEvidence(
        react.hostEvidence,
        react.wordsOf,
        // Only the Android runner sends a scale.
        native.pointScale !== undefined,
      ),
      digest,
    );
    const nativePresence =
      captureCoverage.native === 'complete'
        ? validateNativePresence(
            native.presenceCapture,
            nodes,
            native.snapshotGeneration,
            deps.appId,
            presenceBudgetMs,
          )
        : undefined;
    if (deps.timing && isRecord(native.presenceCapture)) {
      observeTiming(deps.timing, {
        stage: 'native-presence-v2',
        edge: 'point',
        outcome: nativePresence ? 'ok' : 'unknown',
        at: now(),
        budgetMs: presenceBudgetMs,
        ...(typeof native.presenceCapture.appliedBudgetMs === 'number'
          ? { appliedBudgetMs: native.presenceCapture.appliedBudgetMs }
          : {}),
      });
    }
    const devError = deps.releaseApp ? undefined : devErrorOverlay(nodes);
    const screen = applyNativePrivateInputs(
      {
        ...join(
          nodes,
          digest,
          deps.releaseApp
            ? nodes[0]?.type === 'Alert'
              ? 'dialog'
              : 'app'
            : frontFromSurface(native.surface, nodes),
          {
            native: nativePresence
              ? 'complete'
              : captureCoverage.native === 'incomplete' || native.presenceCapture !== undefined
                ? 'incomplete'
                : 'unknown',
            react: reactCoverage(react, captureCoverage.react, hostEvidence),
          },
          hostEvidence,
          nativePresence ?? (native.presenceCapture !== undefined ? 'unknown' : undefined),
          captureCoverage.native,
          deps.releaseApp,
        ),
        ...(typeof native.pointScale === 'number' &&
        Number.isFinite(native.pointScale) &&
        native.pointScale > 0
          ? { pointScale: native.pointScale }
          : {}),
        ...(native.statusBarBottom !== undefined
          ? { statusBarBottom: native.statusBarBottom }
          : {}),
        captureCoverage,
        ...(deps.everyView === true ? { everyView: 'read' as const } : {}),
        ...(devError ? { devError } : {}),
        ...(react.renderError === true ? { renderError: true } : {}),
        ...(reactConnection ? { reactConnection } : {}),
      },
      nodes,
    );
    const elapsed = now() - started;
    const withinBudget =
      Number.isFinite(started) && started >= 0 && elapsed >= 0 && elapsed < CAPTURE_BUDGET_MS;
    if (
      withinBudget &&
      captureCoverage.native === 'complete' &&
      screen.front === 'app' &&
      (native.presenceCapture === undefined || nativePresence !== undefined) &&
      appAlertWindowValid(nodes, native.appAlertWindowIndex)
    )
      provenAppAlerts.add(screen);
    if (deps.hideGuardRead) {
      hideOverlays.set(screen, nativeDevOverlayObservation(native, 'android'));
      if (Number.isSafeInteger(native.focusedWindowId))
        hideWindows.set(screen, native.focusedWindowId as number);
    }
    if (!withinBudget) {
      screen.coverage!.native = 'incomplete';
      // Preserve screen/element identities: private observations are weak-map bound.
      for (const element of screen.elements) delete element.semantic;
    }
    const nativeCaptureCauses = [
      ...nativeIncompleteCauses(native),
      ...(nativePresence && withinBudget
        ? []
        : presenceCauses(
            native.presenceCapture,
            nodes,
            captureCoverage.native === 'complete',
            withinBudget,
            elapsed,
          )),
    ];
    if (!withinBudget && !nativeCaptureCauses.includes('capture-over-budget'))
      nativeCaptureCauses.push('capture-over-budget');
    if (nativeCaptureCauses.length > 0) screen.nativeCaptureCauses = nativeCaptureCauses;
    if (nodes[0]?.type === 'Alert' && isPermissionController(nodes[0].packageName))
      screen.permissionControllerFront = true;
    if (
      Number.isSafeInteger(native.appProcessIdentifier) &&
      (native.appProcessIdentifier as number) > 0
    )
      screen.appProcessIdentifier = native.appProcessIdentifier as number;
    if (
      typeof native.snapshotGeneration === 'number' &&
      Number.isSafeInteger(native.snapshotGeneration) &&
      native.snapshotGeneration >= 0
    )
      screen.nativeGeneration = native.snapshotGeneration;
    if (typeof native.keyboardVisible === 'boolean')
      screen.keyboardVisible = native.keyboardVisible;
    if (deps.warn) {
      const warn = deps.warn;
      const report = (quoted: string, line: number): void => {
        const outside = outsideViewport(nodes);
        const depth = (node: NativeNode) =>
          typeof node.depth === 'number' && Number.isSafeInteger(node.depth) && node.depth >= 0
            ? node.depth
            : null;
        const matches = nodes.flatMap((node, index) => {
          if (node.identifier !== quoted && node.label !== quoted) return [];
          const rect = node.rect;
          const frame =
            rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
              ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
              : null;
          return [
            {
              index,
              identifier: node.identifier === quoted,
              label: node.label === quoted,
              frame,
              depth: depth(node),
              hittable: typeof node.hittable === 'boolean' ? node.hittable : null,
              insideTrustedViewport:
                frame && clippingViewport(outside, index) ? !outside.has(index) : null,
            },
          ];
        });
        warn(
          `quoted-target=${JSON.stringify({
            line,
            matches,
            deepestCapturedDepth: nodes.reduce<number | null>((deepest, node) => {
              const d = depth(node);
              return d === null ? deepest : Math.max(deepest ?? 0, d);
            }, null),
          })}`,
        );
      };
      quotedTargetDiagnostics.set(screen, {
        report,
        count: (identifier) => nodes.filter((node) => node.identifier === identifier).length,
      });
    }
    if (deps.warn && captureCoverage.native === 'complete' && withinBudget) {
      const warn = deps.warn;
      captureDiagnostics.set(screen, () => {
        try {
          const truncated = diagnosticField(native, 'truncated');
          const dropped = diagnosticField(native, 'normalizationDroppedNodes');
          const verdict = diagnosticField(native.snapshotVerdict, 'state');
          warn(
            viewportDiagnostic(nodes, outsideViewport(nodes), {
              observation,
              mode,
              native: {
                acquisition: 'returned',
                coverage: captureCoverage.native,
                truncated: typeof truncated === 'boolean' ? truncated : null,
                normalizationDroppedNodes:
                  typeof dropped === 'number' && Number.isSafeInteger(dropped) && dropped >= 0
                    ? dropped
                    : null,
                verdict:
                  verdict === 'ok' || verdict === 'degraded' || verdict === 'failed'
                    ? verdict
                    : null,
                reasons: nativeIncompleteCauses(native).filter((cause) =>
                  cause.startsWith('reason='),
                ),
              },
              snapshot: privateSnapshotDiagnostics(diagnosticField(native, 'snapshotDiagnostics')),
              projection: joinedSnapshotDiagnostics(screen),
            }),
          );
        } catch {}
        try {
          const reasons = sensitivePixelsReasons(screen, nodes);
          if (reasons) warn(reasons);
        } catch {}
      });
    }
    joined = true;
    return screen;
  } finally {
    if (deps.timing) {
      const at = now();
      observeTiming(deps.timing, {
        stage: 'join-private',
        edge: 'end',
        outcome: joined ? 'ok' : 'failed',
        at,
        ms: at - joinedAt,
      });
    }
    if (reactWarning && deps.warn) {
      try {
        deps.warn(`${reactWarning}; observation=${observation} mode=${mode}`);
      } catch {}
    }
  }
}

function observeNativeTiming(capture: unknown, observer: TimingObserver, at: number): void {
  if (!isRecord(capture)) return;
  const outcome = capture.complete === true ? 'ok' : 'failed';
  if (typeof capture.startedUptimeMs === 'number' && typeof capture.endedUptimeMs === 'number')
    observeTiming(observer, {
      stage: 'native-production',
      edge: 'point',
      outcome,
      at,
      ms: capture.endedUptimeMs - capture.startedUptimeMs,
    });
  const diagnostics = isRecord(capture.diagnostics) ? capture.diagnostics : undefined;
  const phases = isRecord(diagnostics?.phaseMs) ? diagnostics.phaseMs : {};
  const samples = preparationSampleCount(diagnostics?.preparationSamples);
  const resets = preparationSampleCount(diagnostics?.preparationResets);
  for (const phase of PRESENCE_PHASES) {
    if (typeof phases[phase] === 'number')
      observeTiming(observer, {
        stage: `native-${phase}` as TimingStage,
        edge: 'point',
        outcome,
        at,
        ms: phases[phase],
        ...(phase === 'preparation' && samples !== undefined ? { count: samples } : {}),
        ...(phase === 'preparation' && resets !== undefined ? { resets } : {}),
      });
  }
}
