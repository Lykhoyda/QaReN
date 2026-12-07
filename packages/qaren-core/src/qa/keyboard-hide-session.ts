import { isAbort, withDeadline } from '../domain/cancellation.js';
import {
  HIDE_MESSAGES,
  KEYBOARD_HIDE_UNAVAILABLE,
  KEYBOARD_RUNNER_PAIR_REQUIRED,
} from '../domain/keyboard-hide.js';
import {
  admitAndroidKeyboard,
  androidKeyboardAuthorityCurrent,
  androidKeyboardHide,
  androidKeyboardState,
  type AndroidKeyboardAuthority,
} from '../runners/qaren-android-runner-client.js';
import { authoredAndroidBlur, type HelperWorld } from './android-ime.js';
import type { KeyboardHideAdapter } from './keyboard-hide.js';
import type { Block } from './plan.js';
import type { Screen } from './screen.js';

export function planHasKeyboardHide(blocks: readonly Block[]): boolean {
  return blocks.some((block) => block.items.some((item) => item.kind === 'keyboard-hide'));
}

// The plan's feature admission, once the session is open and before its first QA read of the app.
type PlannedRefusalCode = typeof KEYBOARD_RUNNER_PAIR_REQUIRED | typeof KEYBOARD_HIDE_UNAVAILABLE;

export async function admitPlannedKeyboardHide(
  appId: string,
  deviceId: string,
  budgetMs: number,
): Promise<{ code: PlannedRefusalCode; message: string } | undefined> {
  let code: PlannedRefusalCode;
  try {
    const admission = await withDeadline(
      performance.now() + Math.max(1, budgetMs),
      new Error('the keyboard feature admission deadline passed'),
      () => admitAndroidKeyboard(appId, deviceId),
    );
    if (admission.ok) return undefined;
    // Before any line, a runner that is not this session's own is unavailable, not a changed app context.
    code =
      admission.code === KEYBOARD_RUNNER_PAIR_REQUIRED ? admission.code : KEYBOARD_HIDE_UNAVAILABLE;
  } catch (error) {
    if (isAbort(error)) throw error;
    code = KEYBOARD_HIDE_UNAVAILABLE;
  }
  return { code, message: HIDE_MESSAGES[code] };
}

export interface AndroidKeyboardHideSession {
  appId: string;
  deviceId: string;
  // An installed release build has no runtime route.
  installed: boolean;
  helperWorld: HelperWorld;
  // The helper world generation a complete React capture of this screen was read in.
  runtimeWorld(screen: Screen): number | undefined;
  appProcess(appId: string, deviceId: string): Promise<number | undefined>;
  track<T>(operation: () => Promise<T>): Promise<T>;
}

// The session's Hide adapter: every read and send is bounded by the budget the line hands it.
export function androidKeyboardHideAdapter(
  session: AndroidKeyboardHideSession,
): KeyboardHideAdapter<AndroidKeyboardAuthority> {
  const { appId, deviceId, track } = session;
  const bounded = <T>(budgetMs: number, operation: () => Promise<T>): Promise<T> =>
    track(() =>
      withDeadline(
        performance.now() + budgetMs,
        new Error('the keyboard read deadline passed'),
        operation,
      ),
    );
  return {
    admit: (budgetMs) => bounded(budgetMs, () => admitAndroidKeyboard(appId, deviceId)),
    appProcess: (budgetMs) => bounded(budgetMs, () => session.appProcess(appId, deviceId)),
    state: (authority, budgetMs) => track(() => androidKeyboardState(authority, budgetMs)),
    runtimeWorld: (screen) => (session.installed ? undefined : session.runtimeWorld(screen)),
    blur: (request) => {
      const deadline = performance.now() + request.budgetMs;
      return track(() =>
        authoredAndroidBlur(session.helperWorld, {
          generation: request.generation,
          context: request.context,
          evidence: request.evidence,
          remainingMs: () => Math.floor(deadline - performance.now()),
          preSend: request.preSend,
          authorityCurrent: () => androidKeyboardAuthorityCurrent(request.authority),
        }),
      );
    },
    native: (request) => track(() => androidKeyboardHide(request)),
  };
}
