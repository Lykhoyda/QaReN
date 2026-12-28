// ANDROID_TOAST_V1: Android absence checks inspect the app's active toast queue, fail closed on missing toast data,
// do not treat a leaving toast as the effect of another step, and withhold media on echoed secrets.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { absenceEvidence } from '../../../dist/qa/evidence.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { screenSignature } from '../../../dist/qa/screen.js';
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
const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const moduleUrl = (path: string) => new URL(`../../../dist/${path}.js`, import.meta.url).href;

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

test('an Android toast that leaves within the allowance delays absence across the full 1 s settle window', async () => {
  const run = harness((t) =>
    t <= 3_800 ? { state: 'shown', text: 'Tulip total' } : { state: 'absent' },
  );
  const ledger = await run.walk('1. Wait for "Board ready"\n✓ "Tulip total" is not on screen\n');
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.ok(run.clock() >= 3_800 + ABSENCE_SETTLE_MS, `passed too early at ${run.clock()} ms`);

  const nonMatching = harness(() => ({ state: 'shown', text: 'Saved draft' }));
  const clear = await nonMatching.walk(
    '1. Wait for "Board ready"\n✓ "Tulip total" is not on screen\n',
  );
  assert.equal(clear.verdict, 'PASS', JSON.stringify(clear.failure));
});

test('unreadable, missing, queued, or line-clipped Android toasts end CHECK_UNSURE rather than passing', async () => {
  const cases: [unknown, RegExp][] = [
    [{ state: 'unreadable', reason: 'custom' }, /toast of the app was on screen whose words/],
    [
      { state: 'unreadable', reason: 'probe-unavailable' },
      /could not check whether the app was showing a toast/,
    ],
    [undefined, /could not check whether the app was showing a toast/],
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

test('a leaving Android toast does not count as the effect of a no-op Tap or non-absence caller', async () => {
  const run = harness((_t, read) =>
    read <= 2 ? { state: 'shown', text: 'Earlier toast' } : { state: 'absent' },
  );
  const withToast = await run.capture();
  const withoutToast = await run.capture();
  const afterLeaving = await run.capture();
  assert.equal(screenSignature(withToast), screenSignature(afterLeaving));
  assert.deepEqual(absenceEvidence(withToast, 'Earlier toast'), { verdict: 'absent' });
  assert.deepEqual(
    absenceEvidence(withToast, 'Earlier toast', undefined, 'required', 'android', true),
    { verdict: 'present', via: 'toast' },
  );
  assert.equal(withoutToast.toast?.state, 'shown');

  const tapRun = harness((_t, read) =>
    read <= 2 ? { state: 'shown', text: 'Earlier toast' } : { state: 'absent' },
  );
  const ledger = await tapRun.walk(
    '1. Wait for "Board ready"\n2. Tap "back-out"\n3. Wait for "Menu ready"\n',
  );
  assert.equal(ledger.verdict, 'FAIL');
  const tapRow = ledger.steps.find((step) => step.line === 2);
  assert.ok(tapRow);
  const seen = JSON.stringify(ledger.failure?.seen ?? []);
  assert.ok(!seen.includes('Earlier toast'), seen);
});

test('openSession maps Android runner toast replies and fails closed when a snapshot omits toast', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-android-toast-session-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = `
    import vm from 'node:vm';
    import {mock} from 'node:test';
    const {createSandbox} = await import(${JSON.stringify(new URL('../helpers/inject-harness.js', import.meta.url).href)});
    const {okResult} = await import(${JSON.stringify(moduleUrl('utils'))});
    const edge = async (url, exports) => {
      const real = await import(url);
      mock.module(url, {namedExports: {...real, ...exports}});
    };
    await edge(${JSON.stringify(moduleUrl('cdp/discovery'))}, {waitForExactPortTargets: async () => {}});
    await edge(${JSON.stringify(moduleUrl('qa/prove'))}, {
      prove: async () => ({ok: true, scriptURL: 'http://127.0.0.1:8081/index.bundle', appModules: 3})});
    await edge(${JSON.stringify(moduleUrl('handlers/dev-settings'))}, {clearDevOverlays: async () => okResult({})});
    const measure = {measureInWindow: (cb) => cb(20, 80, 400, 60)};
    const rawText = {tag: 6, type: null, memoizedProps: 'Board ready', stateNode: null, return: null, child: null, sibling: null};
    const rctText = {tag: 5, type: 'RCTText', memoizedProps: {}, stateNode: measure, return: null, child: rawText, sibling: null};
    rawText.return = rctText;
    const fiberRoot = {tag: 5, type: 'RCTView', memoizedProps: {testID: 'note-screen'}, stateNode: measure, return: null, child: rctText, sibling: null};
    rctText.return = fiberRoot;
    const sandbox = createSandbox();
    const roots = new Set([{current: fiberRoot}]);
    sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      renderers: new Map([[1, {}]]),
      getFiberRoots: (id) => (id === 1 ? roots : new Set()),
    };
    const {CDPClient} = await import(${JSON.stringify(moduleUrl('cdp-client'))});
    CDPClient.prototype.connectExact = async function () {
      Object.defineProperty(this, 'isConnected', {value: true, configurable: true});
    };
    CDPClient.prototype.evaluate = async () => ({value: true});
    CDPClient.prototype.disconnect = async () => {};
    CDPClient.prototype.withPrivateHelperWorld = async (operation) => operation(async (expression) => {
      const value = vm.runInContext(expression, sandbox);
      return JSON.parse(JSON.stringify(value));
    });
    const {openSession} = await import(${JSON.stringify(moduleUrl('qa/walk'))});
    const {parsePlan, preparePlan} = await import(${JSON.stringify(moduleUrl('qa/plan'))});
    const {runPlan} = await import(${JSON.stringify(moduleUrl('qa/walker'))});
    const {ObservedPrivacy} = await import(${JSON.stringify(moduleUrl('qa/privacy'))});
    const plan = '1. Wait for "note-screen"\\n✓ "Tulip total" is not on screen\\n';
    const parsed = parsePlan(plan);
    const rect = {x: 0, y: 0, width: 1080, height: 2340};
    const nodes = [
      {ref: 'e0', index: 0, parentIndex: -1, depth: 0, type: 'Application', packageName: 'com.example.synthetic', rect},
      {ref: 'e1', index: 1, parentIndex: 0, depth: 1, type: 'Window', packageName: 'com.example.synthetic', rect},
      {ref: 'e2', index: 2, parentIndex: 1, depth: 2, type: 'android.widget.TextView', identifier: 'note-screen', label: 'Board ready', packageName: 'com.example.synthetic', visibleToUser: true, hittable: true, enabled: true, rect: {x: 20, y: 80, width: 400, height: 60}},
    ];
    let currentExtra = {};
    let now = Date.now();
    const session = await openSession(
      {runId: 'synthetic-toast', t0: now, walkBudgetMs: 60_000, attachBudgetMs: 8_000, plan,
        prepared: preparePlan(plan, parsed.blocks), platform: 'android', appId: 'com.example.synthetic',
        appRoot: ${JSON.stringify(scratch)}, runDir: ${JSON.stringify(scratch)},
        lease: 'synthetic-toast:0123456789abcdef0123456789abcdef',
        target: {deviceId: 'synthetic-android', deviceName: 'Synthetic Android', metroPort: 8081,
          metroUrlForDevice: 'http://127.0.0.1:8081', worktree: ${JSON.stringify(repoRoot)}, warmLane: true}},
      () => {}, () => {}, () => {}, new ObservedPrivacy(), undefined, () => {}, undefined,
      async () => 'loaded',
      () => async () => okResult(
        {nodes, pointScale: 2.75, truncated: false, normalizationDroppedNodes: 0, keyboardVisible: false, ...currentExtra},
        {meta: {snapshotVerdict: {state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: []}}}),
      undefined, async () => 41, async () => undefined, async () => ({status: 'deferred', ms: 0}));
    const realCapture = session.deps.captureScreen;
    session.deps.now = () => now;
    session.deps.sleep = async (ms) => { now += ms; };
    session.deps.screenshot = async () => undefined;
    session.deps.captureScreen = async (opts) => {
      now += 100;
      return realCapture(opts);
    };
    const runCase = async (extra) => {
      currentExtra = extra;
      const ledger = await runPlan(parsed.blocks, session.deps);
      return {verdict: ledger.verdict, seen: ledger.failure?.seen ?? []};
    };
    const omitted = await runCase({});
    const shown = await runCase({toast: {state: 'shown', text: 'Tulip total'}});
    const absent = await runCase({toast: {state: 'absent'}});
    await session.close();
    console.log('OUT ' + JSON.stringify({omitted, shown, absent}));
    process.exit(0);
  `;
  const child = spawnSync(
    'bash',
    [
      join(repoRoot, 'scripts/qaren-sim-sandbox.sh'),
      process.execPath,
      '--experimental-test-module-mocks',
      '--input-type=module',
      '-e',
      script,
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        QAREN_SANDBOX_DIR: join(scratch, 'sandbox'),
        QAREN_HOME: join(scratch, 'home'),
        QAREN_DEVICE_LEASE: 'synthetic-toast:0123456789abcdef0123456789abcdef',
        TYPESAFE_API_KEY: '',
      },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  const out = /^OUT (.*)$/m.exec(child.stdout)?.[1];
  assert.ok(out, child.stderr + child.stdout);
  const { omitted, shown, absent } = JSON.parse(out);
  assert.equal(omitted.verdict, 'FAIL');
  assert.match(
    JSON.stringify(omitted.seen),
    /CHECK_UNSURE.*could not check whether the app was showing a toast/,
  );
  assert.equal(shown.verdict, 'FAIL');
  assert.match(JSON.stringify(shown.seen), /still on screen in a toast/);
  assert.equal(absent.verdict, 'PASS');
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
