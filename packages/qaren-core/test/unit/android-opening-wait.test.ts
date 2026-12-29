// Source: checks on just booted Android 16 emulators ended as RN_ANDROID_RUNNER_DOWN after the runner's fixed
// 10 seconds, either because the app was still coming up or because Android's own dialog covered it. A check on
// an app that was paused in front ended the same way after the client's 35 seconds for one read.
import '../helpers/no-adb.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mock, test } from 'node:test';
import { throwIfCancelled } from '../../dist/domain/cancellation.js';
import { createDeviceSnapshotHandler } from '../../dist/handlers/device-session.js';
import { clearActiveSession } from '../../dist/agent-device-wrapper.js';
import {
  _resetAndroidFrontForTest,
  HOME_COMMAND,
  readAndroidOpeningFront,
} from '../../dist/qa/android-front.js';
import { adapt, HandlerError } from '../../dist/qa/adapt.js';
import { admit } from '../../dist/qa/admission.js';
import { parsePlan, preparePlan } from '../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../dist/qa/privacy.js';
import { createStop } from '../../dist/qa/stop.js';
import { openSession } from '../../dist/qa/walk.js';
import { FOCUS_COMMAND } from '../../dist/runners/play-protect-guard.js';
import {
  getPluginVersion,
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
} from '../../dist/runners/protocol.js';
import {
  _resetCapabilitiesForTest,
  _setAndroidRunnerStateForTest,
  _setFetchForTest,
  runAndroid,
} from '../../dist/runners/qaren-android-runner-client.js';
import { failResult, okResult } from '../../dist/utils.js';
import { inMock } from './qa/judgment-fixtures.ts';

const SERIAL = 'emulator-5560';
const APP = 'dev.qaren.testapp';
const HOME_PKG = 'com.google.android.apps.nexuslauncher';
const HOME_OUT = `priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\n${HOME_PKG}/.NexusLauncherActivity\n`;
const focus = (window: string) => `mCurrentFocus=Window{6854d5d u0 ${window}}`;
const LAUNCHER = focus(`${HOME_PKG}/${HOME_PKG}.NexusLauncherActivity`);
const APP_WINDOW = focus(`${APP}/${APP}.MainActivity`);
const STUCK_SYSTEM_UI = focus('Application Not Responding: com.android.systemui');
const OTHER_APP = focus('com.android.settings/com.android.settings.Settings');
const NO_WINDOW = 'mCurrentFocus=null';
const MINUTES = 60_000;
const RUNNER = {
  instanceId: 'runner-a',
  sessionId: 'session-a',
  claimEpoch: 1,
  deviceId: SERIAL,
  protocolVersion: RUNNER_PROTOCOL_VERSION,
  runnerVersion: getPluginVersion(),
};
const HEALTH = {
  ...RUNNER,
  ok: true,
  appId: APP,
  commands: [...REQUIRED_ANDROID_COMMANDS],
  capabilities: [...REQUIRED_ANDROID_FEATURES, 'QA_READ_ONLY_V1'],
};

interface Device {
  /** When the runner can first read the app, in ms after the opening's first try. */
  readableAt?: number;
  focus(ms: number): string;
  /** What one adb read of the focused window takes. */
  focusReadMs?: number;
  /** What asking adb for the device's launcher takes. */
  homeReadMs?: number;
  process?: () => Promise<boolean>;
  /** What the runner takes to say that it is healthy; the client gives each question a second. */
  healthMs?: (ms: number) => number;
  /** What is wrong with the runner; nothing unless it says so. */
  runner?: (ms: number) => 'gone' | 'drops-commands' | 'no-accessibility' | undefined;
  /** The app is paused in front from then on, or from the start. */
  pausedFrom?: number;
  /** The app is paused in front until then, so a read of its screen gets no answer. */
  pausedUntil?: number;
  reap?: () => Promise<void>;
  /** Opened by a walk of a named mock scenario, whose app the CLI has already launched. */
  mocked?: boolean;
}

/**
 * Opens the app on a scripted device whose clock only its own work moves. A read-only try goes through the
 * real runner client, so a runner that is gone fails it the way it does on a device.
 */
async function open(
  device: Device,
  openWithinMs: number,
  through?: (handler: ReturnType<typeof createDeviceSnapshotHandler>) => Promise<unknown>,
) {
  let clock = 1_000;
  const start = clock;
  const now = Object.getOwnPropertyDescriptor(performance, 'now');
  const write = process.stderr.write;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => clock });
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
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
  const readable = () => clock - start >= (device.readableAt ?? Infinity);
  const paused = () =>
    clock - start >= (device.pausedFrom ?? 0) && clock - start < (device.pausedUntil ?? 0);
  let snapshotGeneration = 0;
  _setAndroidRunnerStateForTest({
    ...RUNNER,
    schemaVersion: 1,
    hostPort: 28889,
    devicePort: 22089,
    pid: 1,
    startedAt: '',
    bundleId: APP,
  });
  let over = false;
  _setFetchForTest(async (url, init) => {
    const health = String(url).endsWith('/health');
    const fault = device.runner?.(clock - start);
    if (fault === 'gone' || (fault === 'drops-commands' && !health)) {
      // The client waits on timers between its tries, so time has to pass after the refused connection.
      work(1_000).catch(() => {});
      throw new TypeError('fetch failed');
    }
    if (health) {
      await work(device.healthMs?.(clock - start) ?? 0);
      init!.signal!.throwIfAborted();
      return Response.json(HEALTH);
    }
    await work(Infinity, () => over || !paused() || init!.signal!.aborted);
    init!.signal!.throwIfAborted();
    const error =
      fault === 'no-accessibility'
        ? { code: 'ACCESSIBILITY_UNAVAILABLE', message: 'UiAutomation is not connected' }
        : (await work(2_000, readable))
          ? undefined
          : {
              code: 'ACTION_CONTEXT_CHANGED',
              message: 'QA read requires the unchanged foreground target; no recovery attempted',
            };
    return Response.json(
      error
        ? { ok: false, error }
        : { ok: true, data: { nodes: [], snapshotGeneration: ++snapshotGeneration } },
    );
  });
  const handler = createDeviceSnapshotHandler({
    startAndroidRunner: async () => {},
    admitAndroidOpen: async () => ({ kind: 'not-applicable' }),
    launchAndroidApp: async () => void calls.push('launch'),
    isAppRunning: async () => true,
    // The runner's own waits: 10 s after starting the app, 2 s when it may only read.
    probeAndroidUi: async (deviceId, appId, readOnly) => {
      calls.push(readOnly ? 'read' : 'start');
      if (readOnly || paused())
        return runAndroid({
          command: 'snapshot',
          deviceId,
          bundleId: appId,
          interactiveOnly: false,
          qaReadOnly: true,
        });
      return (await work(10_000, readable))
        ? okResult({ nodes: [] })
        : failResult(`Package ${appId} did not foreground within 10000ms`, {
            code: 'RUNNER_ERROR',
          });
    },
    readAndroidOpeningFront: (serial, appId, deadline) =>
      readAndroidOpeningFront(serial, appId, deadline, {
        shell: async (_serial, command) => {
          if (command === HOME_COMMAND) {
            await work(device.homeReadMs ?? 0);
            return HOME_OUT;
          }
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
    const opened = () =>
      handler({
        action: 'open',
        platform: 'android',
        deviceId: SERIAL,
        appId: APP,
        attachOnly: device.mocked,
        openDeadline: start + openWithinMs,
      });
    if (through) {
      const refusal = await through(handler).then(
        () => assert.fail('the opening was not refused'),
        (error: unknown) => error,
      );
      assert.ok(refusal instanceof HandlerError, String(refusal));
      const { code, message } = refusal;
      return { body: { ok: false, code, error: message }, calls, tookMs: clock - start };
    }
    const result = await (device.mocked ? inMock(opened) : opened());
    const body = JSON.parse(result.content[0]!.text) as {
      ok: boolean;
      code?: string;
      error?: string;
      meta?: Record<string, unknown>;
    };
    return { body, calls, tookMs: clock - start };
  } finally {
    over = true;
    clearActiveSession();
    _setAndroidRunnerStateForTest(null);
    _setFetchForTest(globalThis.fetch);
    _resetCapabilitiesForTest();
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

// Each of the two adb reads takes 3 of its 5 seconds, so they fail only if they share one limit.
test('a slow device still tells the launcher and another app apart', async () => {
  const slow = { focusReadMs: 3_000, homeReadMs: 3_000 };
  const back = await open({ ...slow, readableAt: 18_000, focus: () => LAUNCHER }, 2 * MINUTES);
  assert.equal(back.body.ok, true, JSON.stringify(back.body));
  assert.deepEqual(back.calls, ['launch', 'start', 'start']);
  const other = await open({ ...slow, focus: () => OTHER_APP }, 2 * MINUTES);
  assert.equal(other.body.code, 'ANDROID_WALK_OTHER_APP_IN_FRONT');
  assert.deepEqual(other.calls, ['launch', 'start', 'reap']);
});

test('an app paused in front for longer than one read may take is read once it goes on', async () => {
  const { body, calls } = await open(
    { readableAt: 45_000, pausedUntil: 45_000, focus: () => APP_WINDOW },
    5 * MINUTES,
  );
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.deepEqual(new Set(calls.slice(2)), new Set(['read']));
});

test('an app that stays paused in front ends the wait at its limit, and the runner is not the cause', async () => {
  const { body, tookMs } = await open(
    { pausedUntil: Infinity, focus: () => APP_WINDOW },
    5 * MINUTES,
  );
  assert.equal(body.code, 'ANDROID_APP_NOT_READY');
  assert.match(body.error!, /front: app; waited 6\d s$/);
  assert.ok(tookMs >= 58_000 && tookMs <= 65_000, `took ${tookMs} ms`);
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

// Source: a mocked walk may only attach. The CLI launched its app with the scenario, and a start from here
// would open it without one.
test('a mocked walk waits for its app and names what is in front, but never starts the app', async () => {
  const slow = await open({ mocked: true, readableAt: 15_000, focus: () => LAUNCHER }, 2 * MINUTES);
  assert.equal(slow.body.ok, true, JSON.stringify(slow.body));
  assert.ok(slow.calls.length > 1, 'the first try alone cannot have read the app');
  assert.deepEqual(new Set(slow.calls), new Set(['read']));
  for (const [window, code] of [
    [LAUNCHER, 'ANDROID_WALK_LAUNCHER_IN_FRONT'],
    [APP_WINDOW, 'ANDROID_APP_NOT_READY'],
  ] as const) {
    const { body, calls, tookMs } = await open({ mocked: true, focus: () => window }, 5 * MINUTES);
    assert.equal(body.code, code);
    assert.ok(tookMs >= 58_000 && tookMs <= 65_000, `took ${tookMs} ms`);
    assert.deepEqual(new Set(calls), new Set(['read', 'reap']), code);
  }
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

/** What a check says after this refusal of its opening, with this window in front when it looks. */
function checked(refusal: { code?: string; error?: string; meta?: unknown }, window: string) {
  const from = (names: string, path: string) =>
    `import { ${names} } from ${JSON.stringify(new URL(`../../dist/${path}`, import.meta.url).href)};`;
  const script = `
    ${from('mainRequest', 'qa/walk.js')}
    ${from('HandlerError', 'qa/adapt.js')}
    ${from('ObservedPrivacy', 'qa/privacy.js')}
    ${from('parsePublicRequest', 'qa/wire.js')}
    ${from('parsePlan, preparePlan', 'qa/plan.js')}
    ${from('readAndroidFailureFront', 'qa/android-front.js')}
    const lease = 'synthetic-lease';
    process.env.QAREN_DEVICE_LEASE = lease;
    const plan = '1. Go back';
    const none = '/nonexistent-qaren-fixture';
    const payload = { runId: 'syn-unread-opening', t0: Date.now(), walkBudgetMs: 10000, attachBudgetMs: 10000,
      plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'android', appId: '${APP}',
      appRoot: none, runDir: none, lease, target: { deviceId: '${SERIAL}', deviceName: 'Synthetic',
        metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: none } };
    const request = parsePublicRequest(JSON.stringify({ v: 1, runId: payload.runId, seq: 1, type: 'request', payload }));
    const { code, error, meta } = ${JSON.stringify(refusal)};
    await mainRequest(request, new ObservedPrivacy(), process.ppid, undefined, async () => {
      throw new HandlerError(code, error, meta);
    }, (serial, appId, budget) => readAndroidFailureFront(serial, appId, budget, {
      shell: async (_serial, command) => command === ${JSON.stringify(HOME_COMMAND)} ? ${JSON.stringify(HOME_OUT)} : ${JSON.stringify(window)},
      process: async () => true, log: () => {} }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(child.status, 4, child.stderr + child.stdout);
  const { code, message } = JSON.parse(child.stdout.trim().split('\n').at(-1)!).payload;
  return { code, message };
}

test('without time to look at the window the check looks once more, and the runner is never the cause', async () => {
  const firstTry = await open({ focus: () => APP_WINDOW }, 15_000);
  // 200 ms are left for a look that takes 300.
  const cutLook = await open({ focus: () => APP_WINDOW }, 20_200);
  for (const { calls } of [firstTry, cutLook]) assert.deepEqual(calls, ['launch', 'start', 'reap']);
  // The retry ends at 25 s, and the runner's answer after 30 s leaves no time for the look at the window.
  const lateAnswer = await open(
    {
      focus: () => APP_WINDOW,
      pausedFrom: 11_000,
      pausedUntil: Infinity,
      healthMs: (ms) => (ms < 25_000 ? 0 : ms < 29_000 ? 1_200 : 900),
    },
    40_000,
  );
  assert.deepEqual(lateAnswer.calls, ['launch', 'start', 'read', 'reap']);
  for (const [opening, waited] of [
    [firstTry, 10],
    [cutLook, 10],
    [lateAnswer, 31],
  ] as const) {
    assert.deepEqual(checked(opening.body, STUCK_SYSTEM_UI), {
      code: 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT',
      message: 'front: system-dialog; reason: not-responding; process: system-ui',
    });
    assert.deepEqual(checked(opening.body, LAUNCHER), {
      code: 'ANDROID_WALK_LAUNCHER_IN_FRONT',
      message: `front: launcher; app: unknown; waited ${waited} s`,
    });
    assert.deepEqual(checked(opening.body, APP_WINDOW), {
      code: 'ANDROID_APP_NOT_READY',
      message: `the app was opened, but QaReN could not read its screen; front: unknown; waited ${waited} s`,
    });
  }
});

test('an app that never answers its first read keeps the whole attach budget on both routes', async () => {
  const stuck = { pausedUntil: Infinity, focus: () => APP_WINDOW };
  const budgetMs = 25_000;
  const target = { deviceId: SERIAL, deviceName: 'Synthetic', metroPort: 8081 };
  const installed = await open(stuck, budgetMs, (handler) => {
    const plan = '1. Go back';
    const none = '/nonexistent-qaren-fixture';
    return openSession(
      {
        runId: 'syn-installed-opening',
        t0: Date.now(),
        walkBudgetMs: 5 * MINUTES,
        attachBudgetMs: budgetMs,
        plan,
        prepared: preparePlan(plan, parsePlan(plan).blocks!),
        platform: 'android',
        appId: APP,
        appRoot: none,
        runDir: none,
        lease: 'synthetic-lease',
        target: { ...target, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: none },
        appSource: 'installed',
      },
      () => {},
      () => {},
      () => {},
      new ObservedPrivacy(),
      undefined,
      () => {},
      undefined,
      undefined,
      () => async (args) => (args.action === 'close' ? okResult({}) : handler(args)),
      undefined,
      async () => 41,
      async () => undefined,
      async () => ({ status: 'deferred', ms: 0 }),
    );
  });
  assert.equal(installed.body.code, 'INSTALLED_APP_OPEN_TIMEOUT');
  assert.match(installed.body.error!, /within 25 s; it stopped in stage session-open$/);
  const development = await open(stuck, budgetMs, (handler) =>
    admit(
      {
        metroPort: target.metroPort,
        readinessMs: 30_000,
        attachBudgetMs: budgetMs,
        remainingMs: () => 5 * MINUTES,
        attach: async () => {},
        foreignDriver: async () => undefined,
        open: async (openDeadline) =>
          void (await adapt(handler)({
            action: 'open',
            platform: 'android',
            deviceId: SERIAL,
            appId: APP,
            openDeadline,
          })),
        prove: async () => assert.fail('the app was never read'),
        close: async () => {},
        load: () => 1,
      },
      createStop(),
    ),
  );
  assert.equal(development.body.code, 'CDP_NOT_CONNECTED');
  assert.match(development.body.error!, /observed open/);
  for (const { calls, tookMs } of [installed, development]) {
    assert.ok(tookMs >= 25_000 && tookMs < 27_000, `took ${tookMs} ms`);
    assert.deepEqual(calls, ['launch', 'start', 'reap']);
  }
});

test('a runner that is gone or drops the read during the wait is named, not the app', async () => {
  for (const [fault, error] of [
    ['gone', /QaReN's Android runner stopped answering while the app was coming up$/],
    ['drops-commands', /qaren-android-runner is not reachable/],
  ] as const) {
    const { body, calls } = await open(
      { focus: () => APP_WINDOW, runner: (ms) => (ms < 10_000 ? undefined : fault) },
      2 * MINUTES,
    );
    assert.equal(body.code, 'RN_ANDROID_RUNNER_DOWN', fault);
    assert.match(body.error!, error);
    assert.equal(body.meta?.androidUiReadRefused, undefined, fault);
    assert.deepEqual(calls, ['launch', 'start', 'read', 'reap'], fault);
  }
});

test('a runner that still answers is waited with, also when it is slow to', async () => {
  for (const fault of ['no-accessibility', 'gone'] as const) {
    const { body, calls } = await open(
      {
        readableAt: 20_000,
        focus: () => APP_WINDOW,
        // It cannot read the app, or it answers nothing, for the 3 seconds after the first read-only try.
        runner: (ms) => (ms >= 11_000 && ms < 14_000 ? fault : undefined),
      },
      2 * MINUTES,
    );
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.ok(calls.filter((call) => call === 'read').length > 1, fault);
    assert.equal(calls.includes('reap'), false, fault);
  }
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

test("a check with a private input still names Android's dialog and whose process is stuck", () => {
  const secret = 'synthetic-secret-7731';
  const from = (names: string, path: string) =>
    `import { ${names} } from ${JSON.stringify(new URL(`../../dist/${path}`, import.meta.url).href)};`;
  const script = `
    ${from('mainRequest', 'qa/walk.js')}
    ${from('ObservedPrivacy', 'qa/privacy.js')}
    ${from('RunInputs, withInputs', 'qa/inputs.js')}
    ${from('adapt', 'qa/adapt.js')}
    ${from('parsePublicRequest', 'qa/wire.js')}
    ${from('parsePlan, preparePlan', 'qa/plan.js')}
    ${from('readAndroidOpeningFront', 'qa/android-front.js')}
    ${from('createDeviceSnapshotHandler', 'handlers/device-session.js')}
    ${from('failResult', 'utils.js')}
    const lease = 'synthetic-lease';
    process.env.QAREN_DEVICE_LEASE = lease;
    const plan = '1. Fill "password-input" with input PASSWORD';
    const none = '/nonexistent-qaren-fixture';
    const payload = { runId: 'syn-private-opening', t0: Date.now(), walkBudgetMs: 10000, attachBudgetMs: 10000,
      plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'android', appId: '${APP}',
      appRoot: none, runDir: none, lease, target: { deviceId: '${SERIAL}', deviceName: 'Synthetic',
        metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: none } };
    const request = parsePublicRequest(JSON.stringify({ v: 1, runId: payload.runId, seq: 1, type: 'request', payload }));
    const privacy = new ObservedPrivacy();
    const open = adapt(createDeviceSnapshotHandler({
      startAndroidRunner: async () => {},
      admitAndroidOpen: async () => ({ kind: 'not-applicable' }),
      launchAndroidApp: async () => {},
      probeAndroidUi: async () => failResult('Package ${APP} did not foreground within 10000ms', { code: 'RUNNER_ERROR' }),
      readAndroidOpeningFront: (serial, appId, deadline) => readAndroidOpeningFront(serial, appId, deadline, {
        shell: async () => '${focus(`Application Not Responding: ${APP}`)}', process: async () => true, log: () => {} }),
      reapAndroidRunner: async () => {},
    }));
    await withInputs(new RunInputs({ PASSWORD: '${secret}' }, ['PASSWORD'], privacy), () =>
      mainRequest(request, privacy, process.ppid, undefined, async () => {
        await open({ action: 'open', platform: 'android', deviceId: '${SERIAL}', appId: '${APP}',
          openDeadline: performance.now() + 120000 });
      }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(child.status, 4, child.stderr + child.stdout);
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1)!).payload;
  assert.equal(result.code, 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT');
  assert.equal(
    result.message,
    'front: system-dialog; reason: not-responding; process: app-under-test',
  );
  assert.equal(child.stdout.includes(secret), false);
});
