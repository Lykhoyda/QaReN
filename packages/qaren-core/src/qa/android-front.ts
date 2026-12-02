import { promisify } from 'node:util';
import { execFile, isAbort, withDeadline } from '../domain/cancellation.js';
import {
  isPlayProtectPrompt,
  parseFocusedWindow,
  PLAY_STORE_PACKAGE,
  type FocusRead,
} from '../domain/play-protect-prompt.js';
import {
  classifyFront,
  frontNeedsHome,
  parseHomeActivity,
  type BackFront,
  type FrontWord,
  type HomeActivity,
} from '../domain/front-window.js';
import { resolveAndroidLifecycleTarget } from '../handlers/app-lifecycle.js';
import { androidAppProcess } from '../handlers/device-session.js';
import { FOCUS_COMMAND } from '../runners/play-protect-guard.js';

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
  process: androidAppProcess,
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
      const focus = await readFocus(serial, deps);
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
    });
  } catch (error) {
    if (error === timeout) return undefined;
    throw error;
  }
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
