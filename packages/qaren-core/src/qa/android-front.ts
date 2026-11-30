import { promisify } from 'node:util';
import { execFile, isAbort } from '../domain/cancellation.js';
import { parseFocusedWindow, type FocusRead } from '../domain/play-protect-prompt.js';
import {
  classifyFront,
  frontNeedsHome,
  parseHomeActivity,
  type BackFront,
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
  let focus: FocusRead;
  try {
    focus = parseFocusedWindow(await deps.shell(serial, FOCUS_COMMAND));
  } catch (error) {
    if (isAbort(error)) throw error;
    focus = { state: 'unreadable' };
  }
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
