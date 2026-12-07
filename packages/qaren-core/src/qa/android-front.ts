import { promisify } from 'node:util';
import { execFile, isAbort, withDeadline } from '../domain/cancellation.js';
import {
  enterPlayProtectWindow,
  isPlayProtectPrompt,
  parseFocusedWindow,
  PLAY_STORE_PACKAGE,
  PlayProtectPromptError,
  reservePlayProtectPress,
  type FocusRead,
  type PlayProtectWindow,
} from '../domain/play-protect-prompt.js';
import type { AndroidRecoveryCut } from '../domain/android-front-operation.js';
import {
  classifyFront,
  confirmRestoredAndroidHome,
  frontNeedsHome,
  parseHomeActivity,
  type BackFront,
  type FrontWord,
  type HomeActivity,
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

const FRONT_REFUSALS = {
  launcher: 'ANDROID_WALK_LAUNCHER_IN_FRONT',
  'other-app': 'ANDROID_WALK_OTHER_APP_IN_FRONT',
  'system-dialog': 'ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT',
} as const satisfies Record<FrontWord, string>;

export interface AndroidFailureFront {
  clause: string;
  refusal: { code: string; message: string };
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
  let named = classifyFront(focus, appId, undefined);
  if (named.front === 'unknown' && frontNeedsHome(focus, appId))
    named = classifyFront(focus, appId, await homeActivity(serial, deps));
  if (named.front === 'app' || named.front === 'unknown') return undefined;
  const prompt = isPlayProtectPrompt(focus);
  const owner = prompt ? ` (${PLAY_STORE_PACKAGE})` : '';
  return {
    clause: `; front: ${named.front}${owner}`,
    refusal: {
      code: prompt ? 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT' : FRONT_REFUSALS[named.front],
      message: `front: ${named.front}${owner}${prompt ? '; reason: play-protect-prompt' : ''}`,
    },
  };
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
 * One recovery for a walk item: decline the exact optional Play Protect submission prompt once through
 * the active runner, then prove on a fresh focus read that the app is in front again. With no prompt in
 * front, a recorded front stop on the app itself still spends the item's one recovery without a decline.
 */
export async function recoverAndroidFront(
  serial: string,
  appId: string,
  request: {
    marker: boolean;
    stale: boolean;
    budgetMs: number;
    cut(): AndroidRecoveryCut | undefined;
  },
  deps: AndroidRecoveryDeps = RECOVERY_DEPS,
): Promise<AndroidFrontRecovery> {
  const deadline = performance.now() + request.budgetMs;
  const held = async (
    reason: AndroidFrontHold,
    focus: FocusRead,
  ): Promise<AndroidFrontRecovery> => {
    const front = await nameFront(focus, serial, appId, deps);
    return { kind: 'held', reason, ...(front ? { front } : {}) };
  };
  const focus = await readFocus(serial, deps);
  const prompt = isPlayProtectPrompt(focus);
  const onApp = (read: FocusRead) => classifyFront(read, appId, undefined).front === 'app';
  if (!prompt && !(request.marker && (request.stale || onApp(focus))))
    return { kind: 'not-applicable' };
  const cut = request.cut();
  if (request.stale) return held('runner-stale', focus);
  if (!cut) return held('repeated', focus);
  if (!prompt) return { kind: 'restored', declined: false };
  let window: PlayProtectWindow;
  try {
    window = enterPlayProtectWindow(serial, focus.token);
    reservePlayProtectPress(window);
  } catch (error) {
    if (error instanceof PlayProtectPromptError) return held(error.reason, focus);
    throw error;
  }
  const budget = Math.floor(deadline - performance.now());
  const reply =
    budget > 0 ? await deps.decline(serial, appId, focus.token, budget) : 'budget-exhausted';
  // Only a reply proving no press reopens the window: a lost or unconfirmed one keeps it spent.
  if (reply === 'moved' || reply === 'runner-stale' || reply === 'budget-exhausted')
    window.attempted = undefined;
  else window.attempted = reply === 'closed' ? 'not-closed' : 'press-refused';
  if (reply !== 'closed' && reply !== 'moved')
    return held(reply === 'authority-changed' ? 'unproven' : reply, focus);
  const after = await readFocus(serial, deps);
  if (onApp(after)) return { kind: 'restored', declined: reply === 'closed' };
  return held(reply === 'moved' ? 'moved' : 'app-not-restored', after);
}

export type AndroidOpenAdmission =
  | { kind: 'not-applicable' }
  | { kind: 'restored'; launched: boolean }
  | { kind: 'held'; reason: AndroidFrontHold };

/**
 * The app's opening: the same single decline before the launch. A restored app needs no launch; a
 * decline that leaves the device's exact home activity in front gets the one launch at that edge.
 */
export async function admitAndroidOpen(
  serial: string,
  appId: string,
  budgetMs: number,
  launch: () => Promise<void>,
  deps: AndroidRecoveryDeps = RECOVERY_DEPS,
): Promise<AndroidOpenAdmission> {
  const deadline = performance.now() + budgetMs;
  const recovery = await recoverAndroidFront(
    serial,
    appId,
    { marker: false, stale: false, budgetMs, cut: () => 'restartable' },
    deps,
  );
  if (recovery.kind === 'not-applicable') return recovery;
  if (recovery.kind === 'restored') return { kind: 'restored', launched: false };
  if (recovery.reason !== 'app-not-restored') return { kind: 'held', reason: recovery.reason };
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
  return launched ? { kind: 'restored', launched } : { kind: 'held', reason: 'app-not-restored' };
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
