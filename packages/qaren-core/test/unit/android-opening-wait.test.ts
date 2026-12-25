// Source: checks on just booted Android 16 emulators ended as RN_ANDROID_RUNNER_DOWN after the runner's fixed
// 10 seconds, either because the app was still coming up or because Android's own dialog covered it.
import '../helpers/no-adb.ts';
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { throwIfCancelled } from '../../dist/domain/cancellation.js';
import { createDeviceSnapshotHandler } from '../../dist/handlers/device-session.js';
import { clearActiveSession } from '../../dist/agent-device-wrapper.js';
import {
  _resetAndroidFrontForTest,
  HOME_COMMAND,
  readAndroidOpeningFront,
} from '../../dist/qa/android-front.js';
import { FOCUS_COMMAND } from '../../dist/runners/play-protect-guard.js';
import { failResult, okResult } from '../../dist/utils.js';

const SERIAL = 'emulator-5560';
const APP = 'dev.qaren.testapp';
const HOME_PKG = 'com.google.android.apps.nexuslauncher';
const HOME_OUT = `priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\n${HOME_PKG}/.NexusLauncherActivity\n`;
const focus = (window: string) => `mCurrentFocus=Window{6854d5d u0 ${window}}`;
const LAUNCHER = focus(`${HOME_PKG}/${HOME_PKG}.NexusLauncherActivity`);
const APP_WINDOW = focus(`${APP}/${APP}.MainActivity`);
const STUCK_SYSTEM_UI = focus('Application Not Responding: com.android.systemui');
const NO_WINDOW = 'mCurrentFocus=null';
const MINUTES = 60_000;

interface Device {
  /** When the runner can first read the app, in ms after the opening's first try. */
  readableAt?: number;
  focus(ms: number): string;
  /** What one adb read of the focused window takes. */
  focusReadMs?: number;
  process?: () => Promise<boolean>;
  /** Replaces the runner's answer to one try. */
  answer?: (tries: number) => ReturnType<typeof failResult> | undefined;
  reap?: () => Promise<void>;
}

/** Opens the app on a scripted device whose clock only its own work moves. */
async function open(device: Device, openWithinMs: number) {
  let clock = 1_000;
  const start = clock;
  const now = Object.getOwnPropertyDescriptor(performance, 'now');
  const write = process.stderr.write;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => clock });
  mock.timers.enable({ apis: ['setTimeout'] });
  process.stderr.write = (() => true) as typeof process.stderr.write;
  _resetAndroidFrontForTest();
  const calls: string[] = [];
  const work = async (ms: number, done: () => boolean = () => false): Promise<boolean> => {
    for (let spent = 0; !done(); spent += 100) {
      if (spent >= ms) return false;
      clock += 100;
      mock.timers.tick(100);
      await new Promise((resolve) => setImmediate(resolve));
      throwIfCancelled();
    }
    return true;
  };
  let tries = 0;
  const handler = createDeviceSnapshotHandler({
    startAndroidRunner: async () => {},
    admitAndroidOpen: async () => ({ kind: 'not-applicable' }),
    launchAndroidApp: async () => void calls.push('launch'),
    // The runner's own waits: 10 s after starting the app, 2 s when it may only read.
    probeAndroidUi: async (_serial, appId, readOnly) => {
      calls.push(readOnly ? 'read' : 'start');
      const answer = device.answer?.(++tries);
      if (answer) return answer;
      const readable = () => clock - start >= (device.readableAt ?? Infinity);
      if (await work(readOnly ? 2_000 : 10_000, readable)) return okResult({ nodes: [] });
      return readOnly
        ? failResult('QA read requires the unchanged foreground target; no recovery attempted', {
            code: 'ACTION_CONTEXT_CHANGED',
          })
        : failResult(`Package ${appId} did not foreground within 10000ms`, {
            code: 'RUNNER_ERROR',
          });
    },
    readAndroidOpeningFront: (serial, appId, deadline) =>
      readAndroidOpeningFront(serial, appId, deadline, {
        shell: async (_serial, command) => {
          if (command === HOME_COMMAND) return HOME_OUT;
          assert.equal(command, FOCUS_COMMAND);
          await work(device.focusReadMs ?? 300);
          return device.focus(clock - start);
        },
        process: device.process ?? (async () => true),
        log: () => {},
      }),
    pauseAndroidOpening: async (ms) => void (await work(ms)),
    reapAndroidRunner: async () => {
      calls.push('reap');
      await device.reap?.();
    },
  });
  try {
    const result = await handler({
      action: 'open',
      platform: 'android',
      deviceId: SERIAL,
      appId: APP,
      openDeadline: start + openWithinMs,
    });
    const body = JSON.parse(result.content[0]!.text) as {
      ok: boolean;
      code?: string;
      error?: string;
      meta?: Record<string, unknown>;
    };
    return { body, calls, tookMs: clock - start };
  } finally {
    clearActiveSession();
    process.stderr.write = write;
    mock.timers.reset();
    if (now) Object.defineProperty(performance, 'now', now);
    else Reflect.deleteProperty(performance, 'now');
  }
}

test("an app that draws after the runner's 10 seconds is read again, never started again", async () => {
  // 13.5 s is the slowest first screen measured on a just booted emulator.
  for (const window of [APP_WINDOW, NO_WINDOW]) {
    const { body, calls } = await open({ readableAt: 13_500, focus: () => window }, 2 * MINUTES);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.deepEqual(calls.slice(0, 2), ['launch', 'start']);
    assert.ok(calls.length > 2, 'the first try alone cannot have read the app');
    assert.deepEqual(new Set(calls.slice(2)), new Set(['read']));
  }
});

test('a running app left behind the launcher is brought to the front again', async () => {
  const { body, calls } = await open({ readableAt: 15_000, focus: () => LAUNCHER }, 2 * MINUTES);
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.deepEqual(calls, ['launch', 'start', 'start']);
});

test("Android's own dialog ends the opening with its name, also when adb needs seconds to answer", async () => {
  const { body, calls } = await open(
    { focus: () => STUCK_SYSTEM_UI, focusReadMs: 3_000 },
    2 * MINUTES,
  );
  assert.equal(body.code, 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT');
  assert.equal(body.error, 'front: system-dialog; reason: not-responding; process: system-ui');
  assert.deepEqual(calls, ['launch', 'start', 'reap']);
});

test('a dialog that comes up during the wait is named too', async () => {
  const { body, calls } = await open(
    { focus: (ms) => (ms < 20_000 ? APP_WINDOW : STUCK_SYSTEM_UI) },
    2 * MINUTES,
  );
  assert.equal(body.code, 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT');
  assert.equal(calls.filter((call) => call === 'start').length, 1);
  assert.equal(calls.at(-1), 'reap');
});

test('an app that ended behind the launcher is not started again', async () => {
  const { body, calls } = await open(
    { focus: () => LAUNCHER, process: async () => false },
    2 * MINUTES,
  );
  assert.equal(body.code, 'ANDROID_WALK_LAUNCHER_IN_FRONT');
  assert.match(body.error!, /^front: launcher; app: not running; waited 1\d s$/);
  assert.deepEqual(calls, ['launch', 'start', 'reap']);
});

test('an app whose process cannot be read is waited for, not started again', async () => {
  const { body, calls } = await open(
    {
      focus: () => LAUNCHER,
      process: async () => {
        throw new Error("the app's process could not be read");
      },
    },
    2 * MINUTES,
  );
  assert.equal(body.code, 'ANDROID_WALK_LAUNCHER_IN_FRONT');
  assert.match(body.error!, /app: unknown/);
  assert.equal(calls.filter((call) => call === 'start').length, 1);
});

test('the wait ends after 60 seconds with what was in front, not with the runner as the cause', async () => {
  for (const [window, code, error] of [
    [
      APP_WINDOW,
      'ANDROID_APP_NOT_READY',
      /^the app was opened, but QaReN could not read its screen; front: app; waited (59|60|61) s$/,
    ],
    [LAUNCHER, 'ANDROID_WALK_LAUNCHER_IN_FRONT', /^front: launcher; app: running; waited 60 s$/],
  ] as const) {
    const { body, calls, tookMs } = await open({ focus: () => window }, 5 * MINUTES);
    assert.equal(body.code, code);
    assert.match(body.error!, error);
    assert.ok(tookMs >= 58_000 && tookMs <= 65_000, `took ${tookMs} ms`);
    assert.equal(calls.filter((call) => call === 'reap').length, 1);
  }
});

test('with less time left the wait ends 10 seconds before the opening does', async () => {
  const { body, tookMs } = await open({ focus: () => APP_WINDOW }, 40_000);
  assert.equal(body.code, 'ANDROID_APP_NOT_READY');
  assert.ok(tookMs >= 20_000 && tookMs <= 30_000, `took ${tookMs} ms`);
});

test('without time for a second try the first refusal still asks the walk what is in front', async () => {
  const { body, calls } = await open({ focus: () => APP_WINDOW }, 15_000);
  assert.equal(body.code, 'RN_ANDROID_RUNNER_DOWN');
  assert.equal(body.meta?.androidUiReadRefused, true);
  assert.deepEqual(calls, ['launch', 'start', 'reap']);
});

test('a runner that breaks during the wait is still reported as the runner', async () => {
  const { body, calls } = await open(
    {
      focus: () => APP_WINDOW,
      answer: (tries) =>
        tries === 1
          ? undefined
          : failResult(
              'qaren-android-runner is not reachable: fetch failed',
              'RN_ANDROID_RUNNER_DOWN',
            ),
    },
    2 * MINUTES,
  );
  assert.equal(body.code, 'RN_ANDROID_RUNNER_DOWN');
  assert.match(body.error!, /not reachable/);
  assert.deepEqual(calls, ['launch', 'start', 'read', 'reap']);
});

test('a runner that cannot be stopped afterwards keeps both causes', async () => {
  const { body } = await open(
    {
      focus: () => STUCK_SYSTEM_UI,
      reap: async () => {
        throw new Error('RUNNER_CLEANUP_UNCONFIRMED: Android runner resources remain');
      },
    },
    2 * MINUTES,
  );
  assert.equal(body.code, 'RN_ANDROID_RUNNER_DOWN');
  assert.match(body.error!, /reason: not-responding.*RUNNER_CLEANUP_UNCONFIRMED/);
});
