// ANDROID_TOAST_V1: Android absence checks inspect the app's active toast queue and window tokens,
// and privacy withholding observes toast words before screenshots are allowed.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import {
  ABSENCE_SETTLE_MS,
  WAIT_BUDGET_MS,
  runPlan,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import type { Ledger } from '../../../dist/qa/ledger.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest,
  classifyAndroidHealth,
  runAndroid,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import { clearRefMap } from '../../../dist/fast-runner-ref-map.js';
import { QA_READ_ONLY_CAPABILITY } from '../../../dist/runners/qa-native-policy.js';
import { parseEnvelope } from '../../helpers/result-helpers.js';
import { scriptedJudge } from './judgment-fixtures.ts';

const APP_ID = 'com.rndevagent.testapp';
const DEVICE_ID = 'emulator-5784';

beforeEach(() => {
  _setAndroidRunnerStateForTest({
    hostPort: 22089,
    devicePort: 22089,
    pid: process.pid,
    deviceId: DEVICE_ID,
    bundleId: APP_ID,
    startedAt: 'now',
  });
});

afterEach(() => {
  _setFetchForTest(globalThis.fetch);
  _setAndroidRunnerStateForTest(null);
  clearRefMap();
});

// Android's accessibility window list omits non-touchable TYPE_TOAST windows, so nodes carry only the app's page.
const boardReadyNodes = () => [
  {
    index: 0,
    depth: 0,
    type: 'Application',
    label: '',
    identifier: '',
    packageName: APP_ID,
    enabled: true,
    hittable: false,
    visibleToUser: true,
    clickable: false,
    scrollable: false,
    rect: { x: 0, y: 0, width: 1080, height: 2340 },
  },
  {
    index: 1,
    depth: 1,
    parentIndex: 0,
    type: 'Window',
    label: '',
    identifier: '',
    packageName: APP_ID,
    enabled: true,
    hittable: false,
    visibleToUser: true,
    clickable: false,
    scrollable: false,
    rect: { x: 0, y: 0, width: 1080, height: 2340 },
  },
  {
    index: 2,
    depth: 2,
    parentIndex: 1,
    type: 'android.widget.TextView',
    label: 'Board ready',
    identifier: '',
    packageName: APP_ID,
    enabled: true,
    hittable: true,
    visibleToUser: true,
    clickable: false,
    scrollable: false,
    rect: { x: 44, y: 165, width: 992, height: 82 },
  },
  {
    index: 3,
    depth: 2,
    parentIndex: 1,
    type: 'android.widget.Button',
    label: 'Back',
    identifier: 'back-out',
    packageName: APP_ID,
    enabled: true,
    hittable: true,
    visibleToUser: true,
    clickable: true,
    scrollable: false,
    rect: { x: 44, y: 275, width: 992, height: 121 },
  },
];

function harness(toastAt: (timeMs: number, readIndex: number) => unknown) {
  _setAndroidRunnerStateForTest({
    hostPort: 22089,
    devicePort: 22089,
    pid: process.pid,
    deviceId: DEVICE_ID,
    bundleId: APP_ID,
    startedAt: 'now',
  });
  clearRefMap();
  let time = 0;
  let generation = 0;
  let reads = 0;
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_ANDROID_COMMANDS,
        capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY],
      });
    assert.equal(JSON.parse(String(init?.body)).command, 'snapshot');
    generation += 1;
    reads += 1;
    const toast = toastAt(time, reads);
    return Response.json({
      ok: true,
      data: {
        nodes: boardReadyNodes(),
        truncated: false,
        normalizationDroppedNodes: 0,
        snapshotGeneration: generation,
        pointScale: 2.75,
        keyboardVisible: false,
        ...(toast !== undefined ? { toast } : {}),
      },
    });
  });

  const capture = async () => {
    time += 100;
    return captureScreen({
      appId: APP_ID,
      requirePrivateInputs: true,
      now: () => time,
      native: async () => {
        const result = parseEnvelope(
          await runAndroid({
            command: 'snapshot',
            deviceId: DEVICE_ID,
            bundleId: APP_ID,
            qaReadOnly: true,
          }),
        );
        assert.equal(result.ok, true, JSON.stringify(result));
        return { ...result.data, snapshotVerdict: result.meta.snapshotVerdict };
      },
      react: async () => ({
        digest: [
          {
            role: 'header',
            text: 'Board ready',
            capabilities: { press: false, fill: false },
          },
          {
            testID: 'back-out',
            role: 'button',
            label: 'Back',
            text: 'Back',
            capabilities: { press: true, fill: false },
          },
        ],
        hostEvidence: {
          hosts: [],
          complete: true,
          typography: {
            version: 1,
            complete: true,
            durationMs: 1,
            coordinateSpace: 'window-points',
            nodes: [],
          },
        },
      }),
    });
  };

  const deps: WalkerDeps = {
    platform: 'android',
    judge: scriptedJudge(() => assert.fail('an absence check never asks Jev')),
    captureScreen: () => capture(),
    async press() {
      return { ok: true, proven: false };
    },
    async fill() {
      return { ok: true, proven: true };
    },
    async scroll() {
      return { ok: true, proven: false };
    },
    async back() {
      return { ok: true, proven: false };
    },
    async dialog() {
      return { ok: true, proven: true };
    },
    async hideDevMenu() {
      return { ok: true, proven: true };
    },
    async screenshot(name) {
      return name;
    },
    now: () => time,
    async sleep(ms) {
      time += ms;
    },
    row: () => {},
  };

  return {
    deps,
    capture,
    clock: () => time,
    walk: async (markdown: string): Promise<Ledger> => {
      const parsed = parsePlan(markdown);
      assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
      return (await runPlan(parsed.blocks, deps)) as Ledger;
    },
  };
}

test('a visible Android text toast of the app fails an absence check instead of passing', async () => {
  for (const [toastText, queried] of [
    ['Tulip total', 'Tulip total'],
    ['Poppy \u2068total\u2069', 'Poppy total'],
  ] as const) {
    const run = harness(() => ({ state: 'shown', text: toastText }));
    const ledger = await run.walk(`1. Wait for "Board ready"\n✓ "${queried}" is not on screen\n`);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.step, 2);
    assert.equal(ledger.failure?.kind, 'step');
    assert.ok(
      JSON.stringify(ledger.failure?.seen).includes(
        `\\"${queried}\\" is still on screen in a toast after the check's ${WAIT_BUDGET_MS / 1000} s allowance`,
      ),
      JSON.stringify(ledger.failure),
    );
  }
});

test('an Android toast that fades within the allowance delays absence until it has left and settled', async () => {
  const run = harness((t) => {
    if (t <= 3_800) return { state: 'shown', text: 'Tulip total' };
    if (t <= 4_050) return { state: 'unreadable', reason: 'fading' };
    return { state: 'absent' };
  });
  const ledger = await run.walk('1. Wait for "Board ready"\n✓ "Tulip total" is not on screen\n');
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.ok(run.clock() >= 4_050 + ABSENCE_SETTLE_MS, `passed too early at ${run.clock()} ms`);

  const nonMatching = harness(() => ({ state: 'shown', text: 'Saved draft' }));
  const clear = await nonMatching.walk(
    '1. Wait for "Board ready"\n✓ "Tulip total" is not on screen\n',
  );
  assert.equal(clear.verdict, 'PASS', JSON.stringify(clear.failure));
});

test('unreadable, fading, queued, or line-clipped Android toasts end CHECK_UNSURE rather than passing', async () => {
  const cases: [unknown, RegExp][] = [
    [{ state: 'unreadable', reason: 'custom' }, /toast of the app was on screen whose words/],
    [{ state: 'unreadable', reason: 'fading' }, /toast window was still leaving the screen/],
    [
      { state: 'unreadable', reason: 'probe-unavailable' },
      /could not check whether the app was showing a toast/,
    ],
    [{ state: 'bogus' }, /could not check whether the app was showing a toast/],
    [{ state: 'pending', text: 'Tulip total' }, /queued a toast carrying it/],
    [
      { state: 'shown', text: 'Saved draft', queuedTexts: ['Tulip total'] },
      /queued a toast carrying it/,
    ],
    [
      { state: 'shown', text: 'Saved draft', queuedUnreadable: true },
      /toast of the app was on screen whose words/,
    ],
    [
      { state: 'shown', text: 'First line\nSecond line\nTulip total' },
      /after the second line break/,
    ],
  ];
  for (const [toast, expectedCause] of cases) {
    const run = harness((_t, read) => (read === 1 ? { state: 'absent' } : toast));
    const ledger = await run.walk('1. Wait for "Board ready"\n✓ "Tulip total" is not on screen\n');
    assert.equal(ledger.verdict, 'FAIL', JSON.stringify(toast));
    assert.equal(ledger.failure?.step, 2);
    assert.notEqual(ledger.failure?.kind, 'step');
    const seen = JSON.stringify(ledger.failure?.seen);
    assert.ok(seen.includes('CHECK_UNSURE: the absence of'), seen);
    assert.match(seen, expectedCause);
  }
});

test('an Android toast echoing a typed value latches screenshot withholding', async () => {
  const run = harness(() => ({ state: 'shown', text: 'Code typed-secret-42 rejected' }));
  const screen = await run.capture();
  const privacy = new ObservedPrivacy(['typed-secret-42']);
  assert.equal(privacy.canScreenshot(), true);
  privacy.observe(screen);
  assert.equal(privacy.canScreenshot(), false);
  assert.deepEqual(privacy.latched(), { reason: 'echo', source: 'typed' });
});

test('an Android runner without ANDROID_TOAST_V1 classifies as missing-features for rebuild', () => {
  const withoutToast = REQUIRED_ANDROID_FEATURES.filter(
    (feature) => feature !== 'ANDROID_TOAST_V1',
  );
  assert.deepEqual(
    classifyAndroidHealth({
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      commands: [...REQUIRED_ANDROID_COMMANDS],
      capabilities: [...withoutToast],
    }),
    {
      compatible: false,
      reason: 'missing-features',
      missing: ['ANDROID_TOAST_V1'],
    },
  );
});
