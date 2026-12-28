import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { execFile, isAbort, sleep, throwIfCancelled } from '../domain/cancellation.js';
import { failureText, runnerInstallBlock } from '../domain/android-runner-build.js';
import { mockWorldLost } from '../domain/mock-world.js';
import { QaDispatchError } from '../domain/qa-dispatch.js';
import {
  clearPlayProtectWindowsForTest,
  DECLINE_LABELS,
  declineTarget,
  enterPlayProtectWindow,
  isPlayProtectAutoDeclineEnabled,
  isPlayProtectPrompt,
  labelCentre,
  MAX_OUTCOMES,
  parseFocusedWindow,
  parseUiDump,
  PlayProtectPromptError,
  recordPlayProtectOutcome,
  reservePlayProtectPress,
  type Bounds,
  type FocusRead,
  type PlayProtectOutcome,
  type PlayProtectWindow,
} from '../domain/play-protect-prompt.js';

const execFileAsync = promisify(execFile);

// Read on the device, so only the focus line crosses adb. A full `dumpsys window` prints the focus saved
// at the last not-responding report before the live one; `displays` holds only the live line from Android 10,
// `windows` before that.
export const FOCUS_COMMAND =
  'dumpsys window displays | grep -m1 mCurrentFocus || dumpsys window windows | grep -m1 mCurrentFocus';
// The active window only, in shell-only storage that is removed at once; never logged.
const DUMP_PATH = '/data/local/tmp/qaren-play-protect.xml';

// A device without toybox `timeout` still dumps; only the device-side bound is lost.
const BOUNDED = 't=; command -v timeout >/dev/null 2>&1 && t="timeout 8";';

export function dumpCommand(path = DUMP_PATH): string {
  return `${BOUNDED} rm -f ${path}; $t uiautomator dump ${path} >/dev/null 2>&1 && cat ${path}; rm -f ${path}`;
}

// The forms uiautomator may write the decline label in.
const DECLINE_FORMS = [
  ...new Set(
    DECLINE_LABELS.flatMap((label) => [
      label,
      label.replaceAll("'", '&apos;'),
      label.replaceAll('’', '&#8217;'),
    ]),
  ),
];

/**
 * One shell command on the device. Just before the tap it checks again that the same prompt window
 * is focused, reads the window once more, and finds exactly one "Don't send" label, at the place the
 * decision was made from; it then taps the centre of that label. Otherwise it presses nothing and
 * prints `moved`.
 */
export function pressCommand(token: string, label: Bounds, path = DUMP_PATH): string {
  const numbers = [label.left, label.top, label.right, label.bottom];
  if (
    !/^[0-9a-f]+$/.test(token) ||
    !numbers.every((n) => Number.isSafeInteger(n) && n >= 0) ||
    label.right <= label.left ||
    label.bottom <= label.top
  )
    throw new Error('play protect press: invalid window token or label');
  const forms = DECLINE_FORMS.map((form) => `-e "text=\\"${form}\\""`).join(' ');
  const at = `bounds=\\"[${label.left},${label.top}][${label.right},${label.bottom}]\\"`;
  return [
    `p() { case "$(${FOCUS_COMMAND})" in *"{${token} "*"com.android.vending/"*"PlayProtectDialogsActivity}"*) return 0;; esac; return 1; };`,
    `if p; then ${BOUNDED} rm -f ${path}; $t uiautomator dump ${path} >/dev/null 2>&1;`,
    `a=$(tr '>' '\\n' < ${path} 2>/dev/null | grep -c -F ${forms});`,
    `n=$(tr '>' '\\n' < ${path} 2>/dev/null | grep -F ${forms} | grep -c -F "${at}");`,
    `rm -f ${path};`,
    `if [ "$a" = 1 ] && [ "$n" = 1 ] && p; then input tap $(( (${label.left} + ${label.right}) / 2 )) $(( (${label.top} + ${label.bottom}) / 2 )); echo qaren-press=$?; else echo qaren-press=moved; fi;`,
    `else echo qaren-press=moved; fi`,
  ].join(' ');
}

const DEFAULT_TIMING = { pollMs: 1_000, settleMs: 400, decideMs: 10_000, closeMs: 3_000 };
let timing = DEFAULT_TIMING;

export function _setPlayProtectTimingForTest(next?: Partial<typeof DEFAULT_TIMING>): void {
  timing = { ...DEFAULT_TIMING, ...next };
}

export function _resetPlayProtectForTest(): void {
  clearPlayProtectWindowsForTest();
  timing = DEFAULT_TIMING;
}

const log = (line: string) => process.stderr.write(`qaren-core: play-protect: ${line}\n`);

type Phase = 'look' | 'install';

/**
 * The Android runner cannot read the screen until it is installed. While it installs, the guard may
 * decline the optional Play Protect prompt once per window, up to MAX_PROMPTS per device. With
 * auto-decline disabled, it watches focus only. A prompt refuses the run only if it blocks install.
 */
export class PlayProtectGuard {
  constructor(private readonly serial: string) {}

  // A failed read returns nothing: an empty focus line is unreadable, an empty dump unproven, and an
  // empty press result unconfirmed.
  private async adb(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
    try {
      const { stdout } = await execFileAsync('adb', ['-s', this.serial, ...args], {
        timeout: timeoutMs,
        encoding: 'utf8',
        ...(signal ? { signal } : {}),
      });
      return String(stdout);
    } catch (error) {
      throwIfCancelled(signal);
      if (isAbort(error)) throw error;
      return '';
    }
  }

  private async focus(signal?: AbortSignal): Promise<FocusRead> {
    return parseFocusedWindow(await this.adb(['shell', FOCUS_COMMAND], 5_000, signal));
  }

  // With no install to unblock, manual mode needs no preliminary focus read.
  async check(signal?: AbortSignal): Promise<void> {
    if (!isPlayProtectAutoDeclineEnabled()) return;
    try {
      await this.look('look', () => false, signal);
    } catch (error) {
      if (!(error instanceof PlayProtectPromptError)) throw error;
      log(`left prompt reason=${error.reason}`);
    }
  }

  private async look(phase: Phase, settled: () => boolean, signal?: AbortSignal): Promise<void> {
    const focus = await this.focus(signal);
    if (!isPlayProtectPrompt(focus)) return;
    try {
      await this.answer(focus.token, phase, settled, signal);
    } catch (error) {
      this.record(focus.token, 'unresolved', false, 'not_recovered', { onlyIfAbsent: true });
      throw error;
    }
  }

  private record(
    token: string,
    outcome: PlayProtectOutcome['outcome'],
    pressed: boolean,
    reason?: PlayProtectOutcome['reason'],
    opts?: { onlyIfAbsent?: boolean },
  ): void {
    recordPlayProtectOutcome(
      this.serial,
      token,
      {
        phase: 'install',
        pressed,
        outcome,
        ...(reason ? { reason } : {}),
      },
      opts,
    );
  }

  private async answer(
    token: string,
    phase: Phase,
    settled: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const window = enterPlayProtectWindow(this.serial, token, 'install');
    const started = performance.now();
    // A settled install no longer needs a press, but its result cannot prove the prompt moved.
    const stopIfSettled = () => {
      if (!settled()) return false;
      this.record(token, 'unresolved', false, 'not_recovered', { onlyIfAbsent: true });
      return true;
    };
    let last: string = 'unread';
    for (;;) {
      throwIfCancelled(signal);
      if (stopIfSettled()) return;
      // No new read starts once the window is spent; one read in flight may finish after it.
      if (performance.now() - started >= timing.decideMs) {
        log(`unproven reason=${last}`);
        this.record(token, 'unresolved', false, 'unproven');
        throw new PlayProtectPromptError('unproven');
      }
      const xml = await this.adb(['exec-out', dumpCommand()], 10_000, signal);
      const decision = declineTarget(parseUiDump(xml));
      const now = await this.focus(signal);
      // A focus read that fails proves nothing: read again inside the same window.
      if (now.state === 'unreadable') {
        last = 'focus-unreadable';
        await sleep(timing.settleMs, signal);
        continue;
      }
      // The prompt went away on its own: nothing was pressed and nothing is owed.
      if (!isPlayProtectPrompt(now) || now.token !== token) {
        this.record(token, 'cleared', false, 'moved');
        return;
      }
      last = decision.kind === 'unproven' ? decision.reason : 'unsettled';
      if (decision.kind === 'press') {
        if (stopIfSettled()) return;
        // `moved`: the device's own read just before the press disagreed; read again.
        if (await this.press(window, token, decision.label, phase, started, signal)) return;
      }
      await sleep(timing.settleMs, signal);
    }
  }

  private async press(
    window: PlayProtectWindow,
    token: string,
    label: Bounds,
    phase: Phase,
    started: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const at = labelCentre(label);
    // Built before anything is sent: a bad label is a fault, never a press that might have happened.
    const command = pressCommand(token, label);
    if (mockWorldLost()) throw new QaDispatchError('MOCK_SCENARIO_LOST');
    reservePlayProtectPress(window);
    const out = await this.adb(['shell', command], 15_000, signal).catch((error: unknown) => {
      this.record(token, 'unresolved', true, 'press_refused');
      throw error;
    });
    const result = /qaren-press=(\S+)/.exec(out)?.[1];
    if (result === 'moved') {
      window.attempted = undefined;
      return false;
    }
    // Sent, possibly: an unconfirmed press counts as made, so this window is never pressed again.
    // This window's place among the prompt windows met in this run.
    const n = window.ordinal;
    if (result !== '0') {
      log(`press unconfirmed prompt=${n} at=${at.x},${at.y} during=${phase}`);
      this.record(token, 'unresolved', true, 'press_refused');
      throw new PlayProtectPromptError('press-refused');
    }
    window.attempted = 'not-closed';
    this.record(token, 'unresolved', true, 'not_closed');
    log(`pressed prompt=${n} at=${at.x},${at.y} during=${phase}`);
    const deadline = performance.now() + timing.closeMs;
    for (;;) {
      const now = await this.focus(signal);
      if (now.state !== 'unreadable' && !(isPlayProtectPrompt(now) && now.token === token)) {
        this.record(token, 'declined', true);
        log(`declined prompt=${n} ms=${Math.round(performance.now() - started)}`);
        return true;
      }
      if (performance.now() >= deadline) throw new PlayProtectPromptError('not-closed');
      await sleep(Math.min(250, timing.closeMs), signal);
    }
  }

  /**
   * With default handling, refuse an unanswerable prompt without waiting out the install timeout.
   * With manual handling, leave the install running within its own deadline.
   */
  async during<T>(install: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const manual = !isPlayProtectAutoDeclineEnabled();
    const seen = new Set<string>();
    const observe = (focus: FocusRead) => {
      if (!isPlayProtectPrompt(focus) || seen.has(focus.token) || seen.size >= MAX_OUTCOMES) return;
      seen.add(focus.token);
      this.record(focus.token, 'left_to_operator', false, 'auto_decline_disabled');
      log('left to operator during=install');
    };
    const cleared = () => {
      for (const token of seen)
        this.record(token, 'left_to_operator', false, 'cleared_during_install');
    };
    const stop = new AbortController();
    const combined = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    let settled = false;
    const running = install(combined).finally(() => {
      settled = true;
    });
    const done = running.catch(() => undefined);
    while (!settled) {
      await Promise.race([done, delay(timing.pollMs, undefined, { ref: false })]);
      if (settled) break;
      try {
        if (manual) observe(await this.focus(signal));
        else await this.look('install', () => settled, signal);
      } catch (error) {
        // The install ended on its own meanwhile: the prompt held nothing, so it is left as before.
        if (settled && error instanceof PlayProtectPromptError) {
          log(`left prompt reason=${error.reason}`);
          break;
        }
        // Whatever ended the watch also ends the install it was watching.
        stop.abort(error);
        await done;
        throw error;
      }
    }
    if (!manual) return running;
    try {
      const result = await running;
      cleared();
      return result;
    } catch (error) {
      throwIfCancelled(signal);
      if (isAbort(error)) throw error;
      const now = await this.focus(signal);
      if (now.state !== 'unreadable' && !isPlayProtectPrompt(now)) {
        cleared();
        throw error;
      }
      observe(now);
      // Package replacement still needs the original adb error, even if a prompt is in front.
      if (runnerInstallBlock(failureText(error)) !== undefined) throw error;
      if (seen.size > 0) throw new PlayProtectPromptError('auto-decline-disabled');
      throw error;
    }
  }
}
