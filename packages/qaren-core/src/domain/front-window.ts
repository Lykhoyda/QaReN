/**
 * What is in front of an Android device once the app's own window has left it, as one closed word,
 * and what a planned Back that ended there means. Pure: the adb reads are qa/android-front.ts.
 * Nothing here keeps a window title or any text; a package is kept only when it is the device's own
 * resolved home activity.
 */
import { isPlayProtectPrompt, type FocusRead } from './play-protect-prompt.js';

export type FrontWord = 'launcher' | 'system-dialog' | 'other-app';

// The device's home activity, as the package manager resolves the HOME intent.
export interface HomeActivity {
  packageName: string;
  // The class's simple name, as parseFocusedWindow reports a focused activity.
  activity: string;
}

// `app`: the app's window has focus; `unknown`: nothing a word can be proven for.
export type FrontRead =
  | { front: 'app' }
  | { front: 'unknown' }
  | { front: FrontWord; homePackage?: string; notResponding?: NotRespondingProcess };

// Whose process Android's own "isn't responding" dialog is about; the process name itself is not kept.
export type NotRespondingProcess = 'app-under-test' | 'system-ui' | 'other';

export type BackFront = FrontRead & { appAlive?: boolean };

export const BACK_LEFT_APP = 'back-left-app';
export const BACK_LEFT_APP_WORDS =
  'Back left the app: its window was no longer in front afterwards';
export const BACK_LEFT_APP_NEXT =
  "Back on this screen closes the app. Close it with its own control in the plan, or fix the app's Back handling.";

// From Android 10, permission prompts are windows of one of these, with or without Google's services. The
// package installer that shows them on older versions is not counted.
const PERMISSION_CONTROLLERS = [
  'com.google.android.permissioncontroller',
  'com.android.permissioncontroller',
];

export const isPermissionController = (packageName: string | undefined): boolean =>
  packageName !== undefined && PERMISSION_CONTROLLERS.includes(packageName);

// Owners whose focused activity is the system's own dialog (Android's own and the permission
// controllers, as the runner's system dialog owners); the Play Protect prompt is matched by activity.
const SYSTEM_WINDOW_OWNERS = new Set([
  'android',
  'com.android.systemui',
  ...PERMISSION_CONTROLLERS,
]);

// `cmd package resolve-activity --brief` for the HOME intent ends with `<package>/<class>`. A device
// with no default home resolves to the system's chooser, which proves no home activity.
export function parseHomeActivity(output: string): HomeActivity | undefined {
  const last = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  const component = last === undefined ? null : /^([A-Za-z][\w.]*)\/([\w.$]+)$/.exec(last);
  if (!component || component[1] === 'android') return undefined;
  const cls = component[2];
  return { packageName: component[1], activity: cls.slice(cls.lastIndexOf('.') + 1) };
}

/** Canonical full Android component for the intentional-open launch edge. */
function canonicalComponent(output: string): string | undefined {
  const match = /^([A-Za-z][\w.]*)\/([\w.$]+)$/.exec(output);
  if (!match || match[1] === 'android') return undefined;
  const [, owner, className] = match;
  const fullClass = className.startsWith('.') ? owner + className : className;
  return fullClass.includes('.') ? owner + '/' + fullClass : undefined;
}

export async function confirmRestoredAndroidHome(
  resolvedHome: string,
  readFocus: () => Promise<string>,
  launchIfCurrent: () => Promise<boolean>,
): Promise<boolean> {
  const last = resolvedHome
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  const home = last && canonicalComponent(last);
  if (!home) return false;
  const focus = /^\s*mCurrentFocus=Window\{[0-9a-f]{1,32} u\d+ ([^}]+)\}\s*$/.exec(
    await readFocus(),
  );
  if (!focus || canonicalComponent(focus[1]) !== home) return false;
  return launchIfCurrent();
}

// Only a foreign window with a component needs the home activity to be told apart.
export function frontNeedsHome(focus: FocusRead, appId: string): boolean {
  return focus.state === 'window' && focus.packageName !== undefined && focus.packageName !== appId;
}

/**
 * One focus line read after the app's window left: the app itself, the device's launcher (with its
 * package only when the focused activity is the resolved home activity), a system dialog, another
 * app, or unknown. Any other window without a component than Android's own "isn't responding" dialog,
 * and any foreign window while the home activity is unresolved, prove no word.
 */
export function classifyFront(
  focus: FocusRead,
  appId: string,
  home: HomeActivity | undefined,
): FrontRead {
  if (focus.state !== 'window') return { front: 'unknown' };
  if (focus.notResponding !== undefined)
    return {
      front: 'system-dialog',
      notResponding: notRespondingProcess(focus.notResponding, appId),
    };
  if (focus.packageName === undefined) return { front: 'unknown' };
  if (focus.packageName === appId) return { front: 'app' };
  if (isPlayProtectPrompt(focus) || SYSTEM_WINDOW_OWNERS.has(focus.packageName))
    return { front: 'system-dialog' };
  if (home === undefined) return { front: 'unknown' };
  if (focus.packageName !== home.packageName) return { front: 'other-app' };
  return focus.activity === home.activity
    ? { front: 'launcher', homePackage: home.packageName }
    : { front: 'launcher' };
}

function notRespondingProcess(name: string, appId: string): NotRespondingProcess {
  // An app's further processes are named `<package>:<name>`.
  if (name.split(':')[0] === appId) return 'app-under-test';
  return name === 'com.android.systemui' ? 'system-ui' : 'other';
}

export type OpeningStep = 'stop' | 'bring-forward' | 'read-again';

/**
 * What an Android opening does next while the runner cannot read the app's screen. A window that waits
 * for a person ends it, and so does an app that ended behind the launcher. The app is started again only
 * from the launcher with its process proven alive: with the app in front, or nothing proven, it may still
 * be drawing, and a second start could reset the screen it is on.
 */
export function judgeOpeningFront(read: BackFront): OpeningStep {
  if (read.front === 'system-dialog' || read.front === 'other-app') return 'stop';
  if (read.front !== 'launcher' || read.appAlive === undefined) return 'read-again';
  return read.appAlive ? 'bring-forward' : 'stop';
}

export function frontReason(read: FrontRead): string {
  return 'notResponding' in read && read.notResponding !== undefined
    ? `; reason: not-responding; process: ${read.notResponding}`
    : '';
}

export type BackVerdict =
  | { kind: 'left'; seen: string }
  | { kind: 'named'; clause: string }
  | { kind: 'unchanged' };

/**
 * A planned Back whose dispatch context was lost afterwards. The home activity in front with the
 * app's process alive is a known outcome: Back left the app. Any other proven word is only added to
 * the uncertain step; the app in front, or nothing proven, keeps today's step unchanged.
 */
export function judgeBackFront(read: BackFront | undefined): BackVerdict {
  if (read === undefined || read.front === 'app' || read.front === 'unknown')
    return { kind: 'unchanged' };
  const named = `; front: ${read.front}${read.homePackage ? ` (${read.homePackage})` : ''}${frontReason(read)}`;
  if (read.front === 'launcher' && read.homePackage !== undefined && read.appAlive === true)
    return { kind: 'left', seen: `${BACK_LEFT_APP_WORDS}${named}` };
  return { kind: 'named', clause: named };
}
