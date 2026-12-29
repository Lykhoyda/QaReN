import { promisify } from 'node:util';
import { execFile, isAbort, withDeadline } from '../domain/cancellation.js';
import { mockWorldLost } from '../domain/mock-world.js';
import {
  enterPlayProtectWindow,
  getPlayProtectPhase,
  isPlayProtectAutoDeclineEnabled,
  isPlayProtectPrompt,
  parseFocusedWindow,
  PLAY_STORE_PACKAGE,
  PlayProtectPromptError,
  recordPlayProtectOutcome,
  reservePlayProtectPress,
  type FocusRead,
  type PlayProtectOutcome,
  type PlayProtectWindow,
} from '../domain/play-protect-prompt.js';
import type { AndroidRecoveryCut } from '../domain/android-front-operation.js';
import {
  classifyFront,
  confirmRestoredAndroidHome,
  frontNeedsHome,
  frontReason,
  judgeOpeningFront,
  parseHomeActivity,
  type BackFront,
  type FrontRead,
  type FrontWord,
  type HomeActivity,
  type OpeningStep,
} from '../domain/front-window.js';
import { resolveAndroidLifecycleTarget } from '../handlers/app-lifecycle.js';
import { androidAppProcess } from '../handlers/device-session.js';
import { FOCUS_COMMAND } from '../runners/play-protect-guard.js';
import {
  getAndroidRunnerState,
  sendActiveAndroidPlayProtectDecline,
} from '../runners/qaren-android-runner-client.js';
import type { AndroidFrontHold, AndroidFrontRecovery } from './walker.js';

const execFileAsync = promisify(execFile);

// The package manager's answer for the HOME intent; read on the device, so only that answer crosses adb.
export const HOME_COMMAND =
  'cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME';

export interface AndroidFrontDeps {
  shell(serial: string, command: string): Promise<string>;
  process(appId: string, serial: string): Promise<boolean>;
  log(line: string): void;
}

async function adbShell(serial: string, command: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'adb',
    [...resolveAndroidLifecycleTarget(serial), 'shell', command],
    { timeout: 5_000, encoding: 'utf8' },
  );
  return String(stdout);
}

const DEFAULT_DEPS: AndroidFrontDeps = {
  shell: adbShell,
  process: (appId, serial) => androidAppProcess(appId, serial),
  log: (line) => process.stderr.write(`qaren-core: back-front: ${line}\n`),
};

// The home activity, read once per device for the life of this run (one device session).
const homes = new Map<string, Promise<HomeActivity | undefined>>();

export function _resetAndroidFrontForTest(): void {
  homes.clear();
}

function homeActivity(serial: string, deps: AndroidFrontDeps): Promise<HomeActivity | undefined> {
  let home = homes.get(serial);
  if (!home) {
    home = deps.shell(serial, HOME_COMMAND).then(parseHomeActivity, (error: unknown) => {
      if (isAbort(error)) {
        homes.delete(serial);
        throw error;
      }
      return undefined;
    });
    homes.set(serial, home);
  }
  return home;
}

async function readFocus(serial: string, deps: AndroidFrontDeps): Promise<FocusRead> {
  try {
    return parseFocusedWindow(await deps.shell(serial, FOCUS_COMMAND));
  } catch (error) {
    if (isAbort(error)) throw error;
    return { state: 'unreadable' };
  }
}

export type AndroidFrontRefusalCode =
  | 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT'
  | 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT'
  | 'ANDROID_WALK_LAUNCHER_IN_FRONT'
  | 'ANDROID_WALK_OTHER_APP_IN_FRONT'
  | 'ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT';

const FRONT_REFUSALS = {
  launcher: 'ANDROID_WALK_LAUNCHER_IN_FRONT',
  'other-app': 'ANDROID_WALK_OTHER_APP_IN_FRONT',
  'system-dialog': 'ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT',
} as const satisfies Record<FrontWord, AndroidFrontRefusalCode>;

export interface AndroidFailureFront {
  clause: string;
  refusal: { code: AndroidFrontRefusalCode; message: string };
}

/** An opening's refusal in full: only the launcher in front leaves open what became of the app. */
export function openingRefusalMessage(
  { code, message }: AndroidFailureFront['refusal'],
  waitedMs: number,
  appAlive?: boolean,
): string {
  if (code !== FRONT_REFUSALS.launcher) return message;
  const app = appAlive === undefined ? 'unknown' : appAlive ? 'running' : 'not running';
  return `${message}; app: ${app}; ${openingWaited(waitedMs)}`;
}

export function openingWaited(waitedMs: number): string {
  return `waited ${Math.round(waitedMs / 1_000)} s`;
}

// An advisory observation on a failure already decided by the walker. Neither an app
// window nor an unreadable focus is a foreign front. This never obtains a UI hierarchy.
export async function readAndroidFailureFront(
  serial: string,
  appId: string,
  budgetMs = 1_000,
  deps: AndroidFrontDeps = DEFAULT_DEPS,
): Promise<AndroidFailureFront | undefined> {
  if (!(budgetMs > 0)) return undefined;
  const timeout = new Error('Android failure focus read expired');
  try {
    return await withDeadline(performance.now() + Math.min(1_000, budgetMs), timeout, async () => {
      return nameFront(await readFocus(serial, deps), serial, appId, deps);
    });
  } catch (error) {
    if (error === timeout) return undefined;
    throw error;
  }
}

async function nameFront(
  focus: FocusRead,
  serial: string,
  appId: string,
  deps: AndroidFrontDeps,
): Promise<AndroidFailureFront | undefined> {
  return describeFront(await classifyFocus(focus, serial, appId, deps), focus, serial);
}

async function classifyFocus(
  focus: FocusRead,
  serial: string,
  appId: string,
  deps: AndroidFrontDeps,
): Promise<FrontRead> {
  const named = classifyFront(focus, appId, undefined);
  return named.front === 'unknown' && frontNeedsHome(focus, appId)
    ? classifyFront(focus, appId, await homeActivity(serial, deps))
    : named;
}

function describeFront(
  named: FrontRead,
  focus: FocusRead,
  serial: string,
): AndroidFailureFront | undefined {
  if (named.front === 'app' || named.front === 'unknown') return undefined;
  if (named.notResponding !== undefined) {
    const message = `front: ${named.front}${frontReason(named)}`;
    return {
      clause: `; ${message}`,
      refusal: { code: 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT', message },
    };
  }
  const prompt = isPlayProtectPrompt(focus);
  if (prompt) recordPromptRead(serial, focus.token);
  const owner = prompt ? ` (${PLAY_STORE_PACKAGE})` : '';
  const policy = prompt && !isPlayProtectAutoDeclineEnabled() ? '; auto-decline: disabled' : '';
  return {
    clause: `; front: ${named.front}${owner}${policy}`,
    refusal: {
      code: prompt ? 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT' : FRONT_REFUSALS[named.front],
      message: `front: ${named.front}${owner}${prompt ? '; reason: play-protect-prompt' : ''}${policy}`,
    },
  };
}

// A just booted device can take seconds for one adb read, so the opening allows more than the walk's one second.
const OPENING_READ_MS = 5_000;

export interface AndroidOpeningFront {
  step: OpeningStep;
  front: FrontRead['front'];
  // Read only with the launcher in front; undefined also when the read failed or ran out of time.
  appAlive?: boolean;
  named?: AndroidFailureFront;
}

/**
 * What is in front while the runner cannot read the app that was just launched, and what the opening does
 * about it. Read-only; undefined when the deadline has passed before the first read.
 */
export async function readAndroidOpeningFront(
  serial: string,
  appId: string,
  deadline: number,
  deps: AndroidFrontDeps = DEFAULT_DEPS,
): Promise<AndroidOpeningFront | undefined> {
  if (!(performance.now() < deadline)) return undefined;
  const expired = new Error('Android opening read expired');
  const within = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await withDeadline(
        Math.min(deadline, performance.now() + OPENING_READ_MS),
        expired,
        read,
      );
    } catch (error) {
      if (error === expired) return undefined;
      throw error;
    }
  };
  const focus = await within(() => readFocus(serial, deps));
  // Telling the launcher from another app can take a second adb read, which gets its own time.
  const seen =
    focus &&
    (await within(async () => {
      const read = await classifyFocus(focus, serial, appId, deps);
      return { read, named: describeFront(read, focus, serial) };
    }));
  const read: BackFront = seen?.read ?? { front: 'unknown' };
  const appAlive =
    read.front === 'launcher'
      ? await within(() =>
          deps.process(appId, serial).catch((error: unknown) => {
            if (isAbort(error)) throw error;
            return undefined;
          }),
        )
      : undefined;
  return {
    step: judgeOpeningFront({ ...read, appAlive }),
    front: read.front,
    ...(appAlive === undefined ? {} : { appAlive }),
    ...(seen?.named ? { named: seen.named } : {}),
  };
}

function recordPromptRead(serial: string, token: string): void {
  const phase = getPlayProtectPhase();
  const disabled = !isPlayProtectAutoDeclineEnabled();
  recordPlayProtectOutcome(
    serial,
    token,
    {
      phase,
      pressed: false,
      outcome: disabled ? 'left_to_operator' : 'unresolved',
      reason: disabled ? 'auto_decline_disabled' : 'not_recovered',
    },
    { onlyIfAbsent: true },
  );
}

export interface AndroidRecoveryDeps extends AndroidFrontDeps {
  decline(
    serial: string,
    appId: string,
    token: string,
    budgetMs: number,
  ): ReturnType<typeof sendActiveAndroidPlayProtectDecline>;
}

const RECOVERY_DEPS: AndroidRecoveryDeps = {
  ...DEFAULT_DEPS,
  decline: (serial, appId, token, budgetMs) =>
    sendActiveAndroidPlayProtectDecline(serial, appId, getAndroidRunnerState(), token, budgetMs),
};

/**
 * Recovery requires a fresh read of the app in front, even after an enabled decline. A recorded
 * front stop on the app itself still spends the item's one recovery without a decline.
 */
export async function recoverAndroidFront(
  serial: string,
  appId: string,
  request: AndroidRecoveryRequest,
  deps: AndroidRecoveryDeps = RECOVERY_DEPS,
): Promise<AndroidFrontRecovery> {
  return (await recoverAndroidFrontInternal(serial, appId, request, deps)).recovery;
}

interface AndroidRecoveryRequest {
  marker: boolean;
  stale: boolean;
  budgetMs: number;
  cut(): AndroidRecoveryCut | undefined;
}

async function recoverAndroidFrontInternal(
  serial: string,
  appId: string,
  request: AndroidRecoveryRequest,
  deps: AndroidRecoveryDeps,
): Promise<{ recovery: AndroidFrontRecovery; token?: string }> {
  const phase = getPlayProtectPhase();
  const deadline = performance.now() + request.budgetMs;
  const focus = await readFocus(serial, deps);
  const token = isPlayProtectPrompt(focus) ? focus.token : undefined;
  const result = (recovery: AndroidFrontRecovery) => ({ recovery, token });
  const held = async (reason: AndroidFrontHold, read: FocusRead) => {
    const front = await nameFront(read, serial, appId, deps);
    return result({ kind: 'held', reason, ...(front ? { front } : {}) });
  };
  const record = (
    outcome: PlayProtectOutcome['outcome'],
    pressed: boolean,
    reason?: PlayProtectOutcome['reason'],
  ) => {
    if (token !== undefined)
      recordPlayProtectOutcome(serial, token, {
        phase,
        pressed,
        outcome,
        ...(reason ? { reason } : {}),
      });
  };
  const onApp = (read: FocusRead) => classifyFront(read, appId, undefined).front === 'app';
  if (token === undefined && !(request.marker && (request.stale || onApp(focus))))
    return result({ kind: 'not-applicable' });
  if (token !== undefined && !isPlayProtectAutoDeclineEnabled()) {
    record('left_to_operator', false, 'auto_decline_disabled');
    if (request.stale) return held('runner-stale', focus);
    if (request.cut() === 'restartable') return held('app-not-restored', focus);
    return result({ kind: 'not-applicable' });
  }
  const cut = request.cut();
  if (request.stale) {
    record('unresolved', false, 'runner_stale');
    return held('runner-stale', focus);
  }
  if (!cut) {
    record('unresolved', false, 'repeated');
    return held('repeated', focus);
  }
  if (token === undefined) return result({ kind: 'restored', declined: false });
  let window: PlayProtectWindow;
  try {
    window = enterPlayProtectWindow(serial, token, phase);
    reservePlayProtectPress(window);
  } catch (error) {
    if (error instanceof PlayProtectPromptError && error.reason !== 'auto-decline-disabled')
      return held(error.reason, focus);
    throw error;
  }
  const budget = Math.floor(deadline - performance.now());
  const reply =
    budget > 0
      ? await deps.decline(serial, appId, token, budget).catch((error: unknown) => {
          if (!mockWorldLost()) record('unresolved', true, 'press_refused');
          throw error;
        })
      : 'budget-exhausted';
  // Only a reply proving no press reopens the window: a lost or unconfirmed one keeps it spent.
  if (reply === 'moved' || reply === 'runner-stale' || reply === 'budget-exhausted')
    window.attempted = undefined;
  else window.attempted = reply === 'closed' ? 'not-closed' : 'press-refused';
  if (reply !== 'closed' && reply !== 'moved') {
    const reason = {
      'runner-stale': 'runner_stale',
      'budget-exhausted': 'budget_exhausted',
      unproven: 'unproven',
      repeated: 'repeated',
      'authority-changed': 'unproven',
      'press-refused': 'press_refused',
      'not-closed': 'not_closed',
    } satisfies Record<typeof reply, PlayProtectOutcome['reason']>;
    record(
      'unresolved',
      reply === 'authority-changed' || reply === 'press-refused' || reply === 'not-closed',
      reason[reply],
    );
    return held(reply === 'authority-changed' ? 'unproven' : reply, focus);
  }
  const pressed = reply === 'closed';
  record('unresolved', pressed, pressed ? 'app_not_restored' : 'moved');
  const after = await readFocus(serial, deps);
  if (onApp(after)) {
    record(pressed ? 'declined' : 'cleared', pressed, pressed ? undefined : 'moved');
    return result({ kind: 'restored', declined: pressed });
  }
  return held(pressed ? 'app-not-restored' : 'moved', after);
}

export type AndroidOpenAdmission =
  | { kind: 'not-applicable' }
  | { kind: 'restored'; launched: boolean }
  | { kind: 'held'; reason: AndroidFrontHold };

/**
 * A restored app needs no launch. Only a decline that leaves the exact home activity in front
 * permits a recovery launch, so manual mode never launches over a held prompt.
 */
export async function admitAndroidOpen(
  serial: string,
  appId: string,
  budgetMs: number,
  // Undefined when the caller may not launch the app: a prompt is still answered, nothing is started.
  launch: (() => Promise<void>) | undefined,
  deps: AndroidRecoveryDeps = RECOVERY_DEPS,
): Promise<AndroidOpenAdmission> {
  const deadline = performance.now() + budgetMs;
  const { recovery, token } = await recoverAndroidFrontInternal(
    serial,
    appId,
    { marker: false, stale: false, budgetMs, cut: () => 'restartable' },
    deps,
  );
  if (recovery.kind === 'not-applicable') return recovery;
  if (recovery.kind === 'restored') return { kind: 'restored', launched: false };
  if (!launch || recovery.reason !== 'app-not-restored' || !isPlayProtectAutoDeclineEnabled())
    return { kind: 'held', reason: recovery.reason };
  const read = (command: string) =>
    deps.shell(serial, command).catch((error: unknown) => {
      if (isAbort(error)) throw error;
      return '';
    });
  // A private lookup: a failed answer here never enters the run's home memo.
  const home = await read(HOME_COMMAND);
  const launched = await confirmRestoredAndroidHome(
    home,
    () => read(FOCUS_COMMAND),
    async () => {
      if (!(performance.now() < deadline)) return false;
      await launch();
      return true;
    },
  );
  if (!launched) return { kind: 'held', reason: 'app-not-restored' };
  if (token !== undefined)
    recordPlayProtectOutcome(serial, token, {
      phase: getPlayProtectPhase(),
      pressed: true,
      outcome: 'declined',
    });
  return { kind: 'restored', launched };
}

/**
 * After a planned Back lost its dispatch context: one focus line, the device's resolved home activity,
 * and, only when that home activity is in front, whether the app's process is alive. Read-only; a read
 * that fails proves nothing and is never retried here. Logs closed words only, never a package.
 */
export async function readAndroidFrontAfterBack(
  serial: string,
  appId: string,
  deps: AndroidFrontDeps = DEFAULT_DEPS,
): Promise<BackFront> {
  const focus = await readFocus(serial, deps);
  if (isPlayProtectPrompt(focus)) recordPromptRead(serial, focus.token);
  const foreign = frontNeedsHome(focus, appId);
  const home = foreign ? await homeActivity(serial, deps) : undefined;
  const read: BackFront = classifyFront(focus, appId, home);
  if (read.front === 'launcher' && read.homePackage !== undefined) {
    try {
      read.appAlive = await deps.process(appId, serial);
    } catch (error) {
      if (isAbort(error)) throw error;
    }
  }
  deps.log(
    `front=${read.front} focus=${focus.state} home=${!foreign ? 'unread' : home ? 'resolved' : 'unresolved'} app=${read.appAlive === undefined ? 'unread' : read.appAlive ? 'alive' : 'gone'}`,
  );
  return read;
}
