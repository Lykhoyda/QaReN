import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import {
  clearDevOverlays,
  recoverDevOverlays,
  createDevSettingsHandler,
  WALK_DEV_SETTINGS,
} from '../../dist/handlers/dev-settings.js';
import { failResult, okResult, warnResult, type ToolResult } from '../../dist/utils.js';
import { createMockClient } from '../helpers/mock-cdp-client.js';
import { parseEnvelope } from '../helpers/result-helpers.js';
import { describeError } from '../../dist/qa/adapt.js';
import { CDPRequestTimeoutError, CDPTargetClosedError } from '../../dist/cdp/transport.js';
import { RunCancelledError, withCancellation } from '../../dist/domain/cancellation.js';
import { nativeDevOverlayObservation, type NativeObservation } from '../../dist/qa/capture.js';

function run(
  preferences?: Record<string, unknown>,
  menu?: Record<string, unknown>,
  platform?: 'ios' | 'android',
) {
  const calls: { awaitPromise?: boolean; value?: unknown }[] = [];
  const client = createMockClient({
    ...(platform
      ? {
          _connectedTarget: {
            id: 'page1',
            title: 'React Native (Hermes)',
            vm: 'Hermes',
            webSocketDebuggerUrl: 'ws://127.0.0.1:8081/debugger/page1',
            platform,
          },
        }
      : {}),
    evaluate: async (expression: string, awaitPromise?: boolean) => {
      try {
        const value = await runInNewContext(expression, {
          expo: { modules: { DevMenuPreferences: preferences, ExpoDevMenu: menu } },
        });
        calls.push({ awaitPromise, value });
        return { value };
      } catch (error) {
        return { error: String(error) };
      }
    },
  });
  const handler = createDevSettingsHandler(() => client, { settleAfterHide: async () => {} });
  return { calls, result: handler({ action: 'hideDevMenuFab' }) };
}

test('D1: a verified hidden floating button lets the walk proceed', async () => {
  const mutations: Record<string, unknown>[] = [];
  let stored: Record<string, unknown> = { showFloatingActionButton: true };
  const { calls, result } = run({
    setPreferencesAsync: async (preferences: Record<string, unknown>) => {
      stored = { ...preferences };
      mutations.push(stored);
    },
    getPreferencesAsync: async () => stored,
  });
  const env = parseEnvelope(await result);
  assert.equal(env.ok, true);
  assert.equal(env.data.executed, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].awaitPromise, true);
  assert.equal(calls[0].value, 'ok');
  assert.deepEqual(mutations, [
    {
      showFloatingActionButton: false,
      showsAtLaunch: false,
      motionGestureEnabled: false,
      touchGestureEnabled: false,
    },
  ]);
});

test('D2: an app without the dev-menu preferences module proceeds unchanged', async () => {
  const { calls, result } = run();
  const env = parseEnvelope(await result);
  assert.notEqual(env.code, 'DEV_MENU_HIDE_UNVERIFIED');
  assert.equal(env.data?.executed, false);
  assert.equal(calls[0].value, 'no_method_available');
});

for (const [name, preferences] of [
  [
    'an unconfirmed read-back',
    {
      setPreferencesAsync: async () => {},
      getPreferencesAsync: async () => ({ showFloatingActionButton: true }),
    },
  ],
  ['a missing read-back', { setPreferencesAsync: async () => {} }],
  [
    'a rejected preferences call',
    {
      setPreferencesAsync: async () => {
        throw new Error('setPreferencesAsync rejected');
      },
    },
  ],
] as [string, Record<string, unknown>][]) {
  test(`D3: ${name} reports the existing unverified dev-menu code`, async () => {
    const { calls, result } = run(preferences);
    const env = parseEnvelope(await result);
    assert.equal(env.ok, false);
    assert.equal(env.code, 'DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED');
    if (name !== 'a rejected preferences call') assert.equal(calls[0].value, 'unverified');
    assert.match(
      env.error ?? '',
      name === 'a rejected preferences call'
        ? /the preferences call failed/
        : /the preferences did not read back hidden/,
    );
  });
}

test('D4: the walk closes an open menu before changing preferences', () => {
  assert.deepEqual(
    [...WALK_DEV_SETTINGS],
    ['hideDevMenu', 'hideDevMenuFab', 'disableDevMenu', 'disableFastRefresh'],
  );
});

for (const resolver of [
  'turbo',
  'native',
  'bridge',
  'require',
  'missing',
  'methodless',
  'throws',
]) {
  test(`D5: turning hot reloading off through ${resolver} executes the setting or warns`, async () => {
    const calls: boolean[] = [];
    const settings = {
      setHotLoadingEnabled(enabled: boolean) {
        calls.push(enabled);
        if (resolver === 'throws') throw new Error('unsupported');
      },
    };
    const context = {
      ...(resolver === 'turbo' || resolver === 'throws' || resolver === 'methodless'
        ? { __turboModuleProxy: () => (resolver === 'methodless' ? {} : settings) }
        : {}),
      ...(resolver === 'native' ? { nativeModuleProxy: { DevSettings: settings } } : {}),
      ...(resolver === 'bridge'
        ? { __fbBatchedBridge: { getCallableModule: () => settings } }
        : {}),
      ...(resolver === 'require' ? { require: () => ({ DevSettings: settings }) } : {}),
    };
    const client = createMockClient({
      evaluate: async (expression: string) => ({ value: runInNewContext(expression, context) }),
    });
    const env = parseEnvelope(
      await createDevSettingsHandler(() => client)({ action: 'disableFastRefresh' }),
    );
    const unavailable = resolver === 'missing' || resolver === 'methodless';
    const ok = !unavailable && resolver !== 'throws';
    assert.deepEqual(calls, unavailable ? [] : [false]);
    assert.equal(env.ok, true);
    assert.equal(env.data.executed, ok);
    if (!ok) assert.ok(env.meta?.warning);
  });
}

type DevAction = (typeof WALK_DEV_SETTINGS)[number];

function nativeOverlay(surface: string): NativeObservation {
  const nodes = [{ ref: 'e0', index: 0, type: 'Application' }];
  return {
    surface,
    nodes,
    truncated: false,
    normalizationDroppedNodes: 0,
    snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
  };
}

type Overlay = ReturnType<typeof nativeDevOverlayObservation>;

function overlays(
  reads: Array<Overlay | Error> = [{ state: 'clear', front: 'app' }],
  settings: Partial<Record<DevAction, () => ToolResult>> = {},
  budgetMs = 2000,
  platform?: 'ios' | 'android',
) {
  const calls: string[] = [];
  const sleeps: number[] = [];
  const controller = new AbortController();
  let clock = Math.ceil(performance.now());
  const deps = {
    ...(platform ? { platform } : {}),
    deadline: clock + budgetMs,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    async devSettings({ action, timeoutMs }: { action: DevAction; timeoutMs?: number }) {
      assert.ok(timeoutMs! <= budgetMs);
      calls.push(action);
      return settings[action]?.() ?? okResult({ action, executed: true });
    },
    async observeDevOverlay(): Promise<Overlay> {
      calls.push('read');
      const result = reads.length > 1 ? reads.shift()! : reads[0];
      if (result instanceof Error) throw result;
      return result;
    },
    log: (message: string) => calls.push(`log ${message}`),
    async sleep(ms: number) {
      sleeps.push(ms);
      clock += ms;
    },
  };
  const run = (recover = false) =>
    withCancellation(controller.signal, () =>
      recover ? recoverDevOverlays(deps) : clearDevOverlays(deps),
    );
  return { calls, sleeps, deps, controller, run };
}

const clear: Overlay = { state: 'clear', front: 'app' };
const unknown: Overlay = { state: 'unknown', error: 'coverage_incomplete' };
const shown: Overlay = { state: 'shown', front: 'dev-fab' };

test('overlays: a failed read and incomplete evidence retry until complete app evidence', async () => {
  const fixture = overlays([new Error('private runner error'), unknown, clear]);
  assert.equal(parseEnvelope(await fixture.run()).ok, true);
  assert.equal(fixture.calls.filter((call) => call === 'read').length, 3);
  assert.deepEqual(fixture.sleeps, [250, 250]);
  assert.deepEqual(fixture.calls.slice(0, 4), [...WALK_DEV_SETTINGS]);
});

test('overlays: four incomplete reads do not exhaust the remaining startup budget', async () => {
  const fixture = overlays([unknown, unknown, unknown, unknown, clear]);
  assert.equal(parseEnvelope(await fixture.run()).ok, true);
  assert.equal(fixture.calls.filter((call) => call === 'read').length, 5);
});

test('overlays: complete chrome at deadline refuses as NOT_HIDDEN', async () => {
  const fixture = overlays([shown], {}, 500);
  const env = parseEnvelope(await fixture.run());
  assert.equal(env.code, 'DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN');
  assert.match(env.error, /front=dev-fab/);
  assert.equal(fixture.calls.filter((call) => call === 'read').length, 2);
});

test('overlays: shown then unknown at deadline reports the latest evidence', async () => {
  const fixture = overlays([shown, unknown], {}, 500);
  const env = parseEnvelope(await fixture.run());
  assert.equal(env.code, 'DEV_MENU_HIDE_UNVERIFIED_READ_FAILED');
  assert.match(env.error, /last_error=coverage_incomplete/);
  assert.doesNotMatch(env.error, /front=dev/);
});

test('overlays: permanent failed reads expose only their class and stop at the deadline', async () => {
  const fixture = overlays([new Error('private runner error')], {}, 620);
  const env = parseEnvelope(await fixture.run());
  assert.equal(env.code, 'DEV_MENU_HIDE_UNVERIFIED_READ_FAILED');
  assert.match(env.error, /reads=3; evaluations=1; elapsed_ms=620; last_error=other/);
  assert.doesNotMatch(env.error, /private runner error/);
  assert.deepEqual(fixture.sleeps, [250, 250, 120]);
});

test('overlays: fading chrome is retried and still needs complete clear evidence', async () => {
  assert.equal(parseEnvelope(await overlays([shown, shown, clear]).run()).ok, true);
});

for (const [surface, changes, state] of [
  ['app', {}, 'clear'],
  ['expo_dev_menu', {}, 'shown'],
  ['react_native_dev_menu', {}, 'shown'],
  ['app', { truncated: true }, 'unknown'],
  ['app', { snapshotVerdict: undefined }, 'unknown'],
  ['unknown', {}, 'clear'],
  ['unrecognized', {}, 'clear'],
  ['dev_client_picker', {}, 'clear'],
] as const) {
  test(`observation: ${surface} with ${JSON.stringify(changes)} is ${state}`, () => {
    assert.equal(
      nativeDevOverlayObservation({ ...nativeOverlay(surface), ...changes }).state,
      state,
    );
  });
}

for (const subreason of ['EVALUATE_TIMEOUT', 'EVALUATE_FAILED'] as const) {
  test(`overlays: three failing FAB evaluations preserve ${subreason}`, async () => {
    const fixture = overlays([clear], {
      hideDevMenuFab: () =>
        failResult('private evaluation detail', `DEV_MENU_HIDE_UNVERIFIED_${subreason}`),
    });
    const env = parseEnvelope(await fixture.run());
    assert.equal(env.code, `DEV_MENU_HIDE_UNVERIFIED_${subreason}`);
    assert.doesNotMatch(env.error, /private evaluation detail/);
    assert.equal(fixture.calls.filter((call) => call === 'hideDevMenuFab').length, 3);
    assert.ok(!fixture.calls.includes('read'));
  });
}

test('overlays: transient FAB evaluation failure retries before native proof', async () => {
  let attempt = 0;
  const fixture = overlays([clear], {
    hideDevMenuFab: () =>
      attempt++ === 0
        ? failResult('timeout', 'DEV_MENU_HIDE_UNVERIFIED_EVALUATE_TIMEOUT')
        : okResult({ executed: true }),
  });
  assert.equal(parseEnvelope(await fixture.run()).ok, true);
  assert.equal(attempt, 2);
});

test('overlays: an unavailable preferences module still requires native proof', async () => {
  const fixture = overlays([clear], {
    hideDevMenuFab: () => warnResult({ executed: false }, 'no module'),
  });
  assert.equal(parseEnvelope(await fixture.run()).ok, true);
  assert.equal(fixture.calls.at(-1), 'read');
});

test('overlays: cancellation blocks the next action', async () => {
  const fixture = overlays();
  fixture.deps.devSettings = async ({ action }) => {
    fixture.calls.push(action);
    fixture.controller.abort(new RunCancelledError());
    return okResult({ executed: true });
  };
  await assert.rejects(fixture.run(), /RUN_CANCELLED/);
  assert.deepEqual(fixture.calls, ['hideDevMenu']);
});

test('overlays: authority errors are never treated as uncertain reads', async () => {
  const { SessionAuthorityError } = await import('../../dist/domain/authority-error.js');
  const authority = new SessionAuthorityError('SESSION_OWNER_LOST', 'owner gone');
  const fixture = overlays([authority]);
  await assert.rejects(fixture.run(), (error) => error === authority);
});

test('recovery: complete clear evidence and a no-op hide stay a no-op', async () => {
  const fixture = overlays([clear], {
    hideDevMenu: () => okResult({ executed: false }),
  });
  assert.equal(parseEnvelope(await fixture.run(true)).data.executed, false);
  assert.deepEqual(fixture.calls, ['read', 'hideDevMenu']);
});

test('recovery: unknown evidence re-proves clearance after hiding', async () => {
  const fixture = overlays([unknown, clear]);
  assert.equal(parseEnvelope(await fixture.run(true)).ok, true);
  assert.equal(fixture.calls.filter((call) => call === 'hideDevMenu').length, 1);
  assert.equal(fixture.calls.at(-1), 'read');
});

test('Android: Fast Refresh reload is marked and proven; recovery never repeats it', async () => {
  for (const recover of [false, true]) {
    const fixture = overlays(recover ? [shown, clear] : [clear]);
    const deps = {
      ...fixture.deps,
      fastRefreshReload: {
        async mark() {
          fixture.calls.push('mark');
        },
        async settled() {
          fixture.calls.push('settled');
          return true;
        },
      },
    };
    assert.equal(
      parseEnvelope(await (recover ? recoverDevOverlays(deps) : clearDevOverlays(deps))).ok,
      true,
    );
    if (recover) {
      assert.ok(!fixture.calls.includes('disableFastRefresh'));
      assert.ok(!fixture.calls.includes('mark'));
    } else {
      const mark = fixture.calls.indexOf('mark');
      assert.deepEqual(fixture.calls.slice(mark, mark + 3), [
        'mark',
        'disableFastRefresh',
        'settled',
      ]);
    }
  }
});

test('Android: an unproven reload aborts before native proof', async () => {
  const fixture = overlays();
  await assert.rejects(
    clearDevOverlays({
      ...fixture.deps,
      fastRefreshReload: {
        async mark() {},
        async settled() {
          throw new Error('reload unproven');
        },
      },
    }),
    /reload unproven/,
  );
  assert.ok(!fixture.calls.includes('read'));
});

// The app under Android's Fast Refresh setting: the reload it starts can drop the reply to the setting itself.
function unansweredSetting(
  lost: Error,
  settled: () => Promise<boolean>,
  platform?: 'ios',
  budgetMs = 2000,
) {
  const fixture = overlays([clear], {}, budgetMs, platform ?? 'android');
  const answered = fixture.deps.devSettings;
  const deps = {
    ...fixture.deps,
    async devSettings(args: { action: DevAction; timeoutMs?: number }) {
      const result = await answered(args);
      if (args.action === 'disableFastRefresh') throw lost;
      return result;
    },
    ...(platform
      ? {}
      : {
          fastRefreshReload: {
            async mark() {
              fixture.calls.push('mark');
            },
            async settled() {
              fixture.calls.push('settled');
              return settled();
            },
          },
        }),
  };
  return { calls: fixture.calls, run: () => clearDevOverlays(deps) };
}

for (const lost of [
  new CDPRequestTimeoutError('no reply'),
  new CDPTargetClosedError('WebSocket closed'),
  new Error('WebSocket closed'),
]) {
  test(`Android: the reload is still proven when the setting that starts it ends with ${lost.constructor.name}`, async () => {
    const fixture = unansweredSetting(lost, async () => true);
    assert.equal(parseEnvelope(await fixture.run()).ok, true);
    const mark = fixture.calls.indexOf('mark');
    assert.deepEqual(
      fixture.calls.slice(mark).filter((call) => !call.startsWith('log ')),
      ['mark', 'disableFastRefresh', 'settled', 'read'],
    );
    assert.ok(!fixture.calls.includes('log disableFastRefresh: failed'));
  });
}

test('Android: an unanswered setting whose reload cannot be proven refuses before native proof', async () => {
  const fixture = unansweredSetting(new CDPRequestTimeoutError('no reply'), async () => {
    throw new Error('reload unproven');
  });
  await assert.rejects(fixture.run(), /reload unproven/);
  assert.ok(!fixture.calls.includes('read'));
});

// An app whose first setting requests are lost: the marked bundle keeps running until one is answered.
function lostSetting(lostRequests: number, last: () => ToolResult) {
  const fixture = overlays([clear], {}, 60_000, 'android');
  const waits: Array<number | undefined> = [];
  let sent = 0;
  const answered = fixture.deps.devSettings;
  return {
    calls: fixture.calls,
    waits,
    run: () =>
      clearDevOverlays({
        ...fixture.deps,
        async devSettings(args: { action: DevAction; timeoutMs?: number }) {
          const result = await answered(args);
          if (args.action !== 'disableFastRefresh') return result;
          if (++sent <= lostRequests) throw new CDPRequestTimeoutError('no reply');
          return last();
        },
        fastRefreshReload: {
          async mark() {
            fixture.calls.push('mark');
          },
          async settled(lostAfterMs) {
            waits.push(lostAfterMs);
            fixture.calls.push('settled');
            return sent > lostRequests;
          },
        },
      }),
  };
}

test('Android: a setting lost while the app keeps running is sent once more, and its reload is proven', async () => {
  const fixture = lostSetting(1, () => okResult({ executed: true }));
  assert.equal(parseEnvelope(await fixture.run()).ok, true);
  assert.deepEqual(
    fixture.calls.slice(fixture.calls.indexOf('mark')).filter((call) => !call.startsWith('log ')),
    ['mark', 'disableFastRefresh', 'settled', 'mark', 'disableFastRefresh', 'settled', 'read'],
  );
  assert.deepEqual(fixture.waits, [5_000, undefined], 'an answered setting gets the whole budget');
});

test('Android: a setting lost twice refuses at once and says the app never reloaded', async () => {
  const fixture = lostSetting(2, () => okResult({ executed: true }));
  const env = parseEnvelope(await fixture.run());
  assert.equal(env.ok, false);
  assert.equal(env.code, 'CDP_NOT_CONNECTED');
  assert.match(env.error, /^the app never took the Fast Refresh setting: .* without reloading$/);
  assert.equal(fixture.calls.filter((call) => call === 'disableFastRefresh').length, 2);
  assert.ok(!fixture.calls.includes('read'));
});

test('Android: a setting the app answers with an error is not sent again', async () => {
  const fixture = lostSetting(0, () => failResult('Dev settings error: refused'));
  assert.equal(parseEnvelope(await fixture.run()).ok, true);
  assert.equal(fixture.calls.filter((call) => call === 'disableFastRefresh').length, 1);
  assert.deepEqual(fixture.calls.slice(-2), ['log disableFastRefresh: failed', 'read']);
});

for (const pending of ['mark', 'setting'] as const) {
  test(`Android: the startup deadline passing while the ${pending} waits for its answer does not blame the dev menu`, async () => {
    const fixture = overlays([clear], {}, 40, 'android');
    const answered = fixture.deps.devSettings;
    const never = <T>() => new Promise<T>(() => {});
    const env = parseEnvelope(
      await clearDevOverlays({
        ...fixture.deps,
        devSettings: (args: { action: DevAction; timeoutMs?: number }) =>
          args.action === 'disableFastRefresh' ? never<ToolResult>() : answered(args),
        fastRefreshReload: {
          mark: () => (pending === 'mark' ? never<void>() : Promise.resolve()),
          settled: async () => true,
        },
      }),
    );
    assert.equal(env.code, 'CDP_NOT_CONNECTED');
    assert.match(
      env.error,
      pending === 'mark'
        ? /could not be marked before Fast Refresh was turned off/
        : /Fast Refresh reload was not proven finished .*the app did not answer the setting/,
    );
    assert.ok(!fixture.calls.includes('read'));
  });
}

test('iOS: an unanswered setting reloads nothing, so clearance continues', async () => {
  const fixture = unansweredSetting(
    new CDPRequestTimeoutError('no reply'),
    async () => true,
    'ios',
  );
  assert.equal(parseEnvelope(await fixture.run()).ok, true);
  assert.deepEqual(fixture.calls.slice(-2), ['log disableFastRefresh: failed', 'read']);
});

for (const answered of [true, false]) {
  test(`Android: a reload still unproven at the startup deadline is named as the cause, setting ${answered ? 'answered' : 'unanswered'}`, async () => {
    const never = () => new Promise<boolean>(() => {});
    const fixture = answered
      ? overlays([clear], {}, 40, 'android')
      : unansweredSetting(new CDPRequestTimeoutError('no reply'), never, undefined, 40);
    const run =
      'deps' in fixture
        ? () =>
            clearDevOverlays({
              ...fixture.deps,
              fastRefreshReload: { mark: async () => {}, settled: never },
            })
        : fixture.run;
    const env = parseEnvelope(await run());
    assert.equal(env.ok, false);
    assert.equal(env.code, 'CDP_NOT_CONNECTED');
    assert.match(env.error, /Fast Refresh reload was not proven finished/);
    assert.equal(/did not answer/.test(env.error), !answered);
    assert.ok(!fixture.calls.includes('read'));
  });
}

test('observation: a complete permission dialog is clear for overlay admission', async () => {
  const observation = nativeDevOverlayObservation({
    ...nativeOverlay('unknown'),
    nodes: [{ ref: 'e0', index: 0, type: 'Alert', packageName: 'com.apple.springboard' }],
  });
  assert.deepEqual(observation, { state: 'clear', front: 'dialog' });
  assert.equal(parseEnvelope(await overlays([observation]).run()).ok, true);
});

test('observation: keyboard and known foreign surfaces do not become dev chrome', () => {
  for (const type of ['Keyboard', 'Application'])
    assert.equal(
      nativeDevOverlayObservation({
        ...nativeOverlay('unknown'),
        nodes: [{ ref: 'e0', index: 0, type, packageName: 'com.android.permissioncontroller' }],
      }).state,
      'clear',
    );
});

test('overlays: a proven app exit is terminal and never retried as unknown', async () => {
  const { AppProcessGoneError } = await import('../../dist/domain/app-process.js');
  const gone = new AppProcessGoneError();
  const fixture = overlays([gone]);
  await assert.rejects(fixture.run(), (error) => error === gone);
  assert.equal(fixture.calls.filter((call) => call === 'read').length, 1);
  assert.deepEqual(fixture.sleeps, []);
});

for (const subreason of ['EVALUATE_TIMEOUT', 'EVALUATE_FAILED'] as const) {
  test(`overlays: deadline between FAB attempts preserves ${subreason}`, async () => {
    const fixture = overlays(
      [clear],
      {
        hideDevMenuFab: () => failResult('opaque', `DEV_MENU_HIDE_UNVERIFIED_${subreason}`),
      },
      200,
    );
    const env = parseEnvelope(await fixture.run());
    assert.equal(env.code, `DEV_MENU_HIDE_UNVERIFIED_${subreason}`);
    assert.equal(fixture.calls.filter((call) => call === 'hideDevMenuFab').length, 1);
  });
}

test('recovery: a failed menu hide is returned unchanged', async () => {
  const failed = failResult('menu close failed', 'DEV_MENU_HIDE_FAILED');
  const fixture = overlays([shown], { hideDevMenu: () => failed });
  assert.equal(await fixture.run(true), failed);
});

test('overlays: proven startup app exit preserves its public refusal code and next step', async () => {
  const { AppProcessGoneError } = await import('../../dist/domain/app-process.js');
  const fixture = overlays([new AppProcessGoneError()]);
  try {
    await fixture.run();
    assert.fail('app exit cannot admit the walk');
  } catch (error) {
    const result = describeError(error);
    assert.equal(result.code, 'APP_PROCESS_CHANGED');
    assert.match(result.message, /inspect the crash report and re-run the plan/);
  }
});

test('H11: Android calls ExpoDevMenu.setToolsButtonVisible(false) when DevMenuPreferences is absent', async () => {
  const received: unknown[] = [];
  const { calls, result } = run(
    undefined,
    {
      setToolsButtonVisible: async (visible: unknown) => {
        received.push(visible);
      },
    },
    'android',
  );
  const env = parseEnvelope(await result);
  assert.deepEqual(received, [false]);
  assert.equal(env.ok, true);
  assert.equal(env.data?.executed, true);
  assert.equal(env.data?.outcome, 'requested');
  assert.equal(calls[0]?.value, 'requested');

  // Throwing setToolsButtonVisible reports DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED.
  const throwing = run(
    undefined,
    {
      setToolsButtonVisible: async () => {
        throw new Error('setToolsButtonVisible failed');
      },
    },
    'android',
  );
  const failedEnv = parseEnvelope(await throwing.result);
  assert.equal(failedEnv.ok, false);
  assert.equal(failedEnv.code, 'DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED');

  // iOS control: never calls setToolsButtonVisible.
  const iosReceived: unknown[] = [];
  const ios = run(
    undefined,
    {
      setToolsButtonVisible: async (visible: unknown) => {
        iosReceived.push(visible);
      },
    },
    'ios',
  );
  const iosEnv = parseEnvelope(await ios.result);
  assert.deepEqual(iosReceived, []);
  assert.equal(iosEnv.ok, true);
  assert.equal(iosEnv.data?.executed, false);

  // Default run() alone stays executed: false.
  const plain = parseEnvelope(await run().result);
  assert.equal(plain.ok, true);
  assert.equal(plain.data?.executed, false);
});

test('H12: Android admission refuses with DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD after 10 s of shown dev-fab reads when no hide method exists', async () => {
  const fixture = overlays(
    [shown],
    { hideDevMenuFab: () => warnResult({ action: 'hideDevMenuFab', executed: false }, 'none') },
    60_000,
    'android',
  );
  const env = parseEnvelope(await fixture.run());
  assert.equal(env.ok, false);
  assert.equal(env.code, 'DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD');
  assert.match(env.error ?? '', /front=dev-fab/);
  assert.equal(
    fixture.sleeps.reduce((sum, ms) => sum + ms, 0),
    10_000,
  );
});

test('H13: Android early refusal requires three consecutive complete dev-fab reads spanning at least 10 s', async () => {
  const unavailable = {
    hideDevMenuFab: () => warnResult({ action: 'hideDevMenuFab', executed: false }, 'none'),
  };

  // (i) [shown, shown, clear] admits as ok.
  const cleared = overlays([shown, shown, clear], unavailable, 60_000, 'android');
  assert.equal(parseEnvelope(await cleared.run()).ok, true);

  // (ii) [shown, unknown, shown...] resets at unknown and sleeps 10 000 ms from the read after unknown.
  const reset = overlays([shown, unknown, shown], unavailable, 60_000, 'android');
  const resetEnv = parseEnvelope(await reset.run());
  assert.equal(resetEnv.code, 'DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD');
  const sleepsAfterReset = reset.sleeps.slice(2).reduce((sum, ms) => sum + ms, 0);
  assert.equal(sleepsAfterReset, 10_000);

  // (iii) Slow reads (11 000 ms per observeDevOverlay): refuses on the third read, not the second.
  const slow = overlays([shown], unavailable, 60_000, 'android');
  const baseObserve = slow.deps.observeDevOverlay;
  slow.deps.observeDevOverlay = async () => {
    slow.deps.advance(11_000);
    return baseObserve();
  };
  const slowEnv = parseEnvelope(await slow.run());
  assert.equal(slowEnv.code, 'DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD');
  assert.equal(slow.calls.filter((call) => call === 'read').length, 3);
});

test('H14: executed Android hide, iOS, and unspecified platform keep NOT_HIDDEN at the deadline', async () => {
  const unavailable = {
    hideDevMenuFab: () => warnResult({ action: 'hideDevMenuFab', executed: false }, 'none'),
  };
  const executedAndroid = overlays(
    [shown],
    {
      hideDevMenuFab: () =>
        okResult({ action: 'hideDevMenuFab', executed: true, outcome: 'requested' }),
    },
    60_000,
    'android',
  );
  const iosUnavailable = overlays([shown], unavailable, 60_000, 'ios');
  const noPlatformUnavailable = overlays([shown], unavailable, 60_000);

  for (const fixture of [executedAndroid, iosUnavailable, noPlatformUnavailable]) {
    const env = parseEnvelope(await fixture.run());
    assert.equal(env.code, 'DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN');
    assert.equal(
      fixture.sleeps.reduce((sum, ms) => sum + ms, 0),
      60_000,
    );
  }
});

test('H15: mid-walk Android recovery keeps NOT_HIDDEN at the 15 000 ms deadline', async () => {
  const fixture = overlays(
    [shown],
    { hideDevMenuFab: () => warnResult({ action: 'hideDevMenuFab', executed: false }, 'none') },
    15_000,
    'android',
  );
  const env = parseEnvelope(await fixture.run(true));
  assert.equal(env.code, 'DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN');
  assert.equal(
    fixture.sleeps.reduce((sum, ms) => sum + ms, 0),
    15_000,
  );
});
