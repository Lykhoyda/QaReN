import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const moduleUrl = (path: string) => new URL(`../../../dist/${path}.js`, import.meta.url).href;

type Pair = 'identity-only' | 'no-read-only' | 'matched' | 'cancelled';

// The real mainRequest, openSession and admission run; the device session, Metro discovery,
// bundle proof, driver probe, overlay phase and debugger socket are synthetic edges.
function check(t: TestContext, pair: Pair, plan: string, recordPrepare = false) {
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-hide-open-'));
  const runnerRoot = join(scratch, 'native-runners');
  mkdirSync(join(runnerRoot, 'qaren-android-runner'), { recursive: true });
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const shimDir = join(scratch, 'adb-shim');
  const adbLog = join(scratch, 'adb-calls');
  const sdk = join(scratch, 'android-sdk');
  mkdirSync(shimDir);
  mkdirSync(join(sdk, 'platform-tools'), { recursive: true });
  mkdirSync(join(sdk, 'emulator'));
  // Fail-fast: any adb or emulator launch, by PATH or through the SDK, is logged and refused.
  for (const shim of [
    join(shimDir, 'adb'),
    join(shimDir, 'emulator'),
    join(sdk, 'platform-tools', 'adb'),
    join(sdk, 'emulator', 'emulator'),
  ]) {
    writeFileSync(
      shim,
      `#!/bin/sh\nprintf '%s %s\\n' "$0" "$*" >> '${adbLog}'\necho 'refused by the test device shim' >&2\nexit 97\n`,
    );
    chmodSync(shim, 0o700);
  }
  const script = `
    import {mock} from 'node:test';
    import {writeSync} from 'node:fs';
    process.env.PATH = ${JSON.stringify(shimDir)} + ':' + process.env.PATH;
    process.env.ANDROID_HOME = ${JSON.stringify(sdk)};
    process.env.ANDROID_SDK_ROOT = ${JSON.stringify(sdk)};
    const event = (name) => writeSync(2, 'EVENT ' + name + '\\n');
    const deviceUrl = ${JSON.stringify(moduleUrl('handlers/device-session'))};
    const discoveryUrl = ${JSON.stringify(moduleUrl('cdp/discovery'))};
    const proofUrl = ${JSON.stringify(moduleUrl('qa/prove'))};
    const driverUrl = ${JSON.stringify(moduleUrl('runners/external-runner-detect'))};
    const overlaysUrl = ${JSON.stringify(moduleUrl('handlers/dev-settings'))};
    const {okResult} = await import(${JSON.stringify(moduleUrl('utils'))});
    const {HandlerError} = await import(${JSON.stringify(moduleUrl('qa/adapt'))});
    const client = await import(${JSON.stringify(moduleUrl('runners/qaren-android-runner-client'))});
    const protocol = await import(${JSON.stringify(moduleUrl('runners/protocol'))});
    const {QA_READ_ONLY_CAPABILITY} = await import(${JSON.stringify(moduleUrl('runners/qa-native-policy'))});
    const device = await import(deviceUrl);
    const discovery = await import(discoveryUrl);
    const proof = await import(proofUrl);
    const driver = await import(driverUrl);
    const overlays = await import(overlaysUrl);
    const pair = ${JSON.stringify(pair)};
    const runner = {schemaVersion: 1, hostPort: 22091, devicePort: 22091, pid: process.pid,
      deviceId: 'synthetic-android', bundleId: 'com.example.synthetic', startedAt: 'now',
      protocolVersion: protocol.RUNNER_PROTOCOL_VERSION, instanceId: 'instance-1', sessionId: 'session-1',
      claimEpoch: 3, capability: 'capability-1'};
    const keyboardCommands = pair === 'identity-only' ? [] : ['qaKeyboardState', 'qaKeyboardHide'];
    const capabilities = [...protocol.REQUIRED_ANDROID_FEATURES,
      ...(pair === 'no-read-only' ? [] : [QA_READ_ONLY_CAPABILITY]),
      ...(pair === 'identity-only' ? [] : ['QA_KEYBOARD_HIDE_V1'])];
    client._setFetchForTest(async (url, init) => {
      if (String(url).endsWith('/health')) {
        event('health');
        if (pair === 'cancelled') {
          process.kill(process.pid, 'SIGTERM');
          return new Promise(() => {});
        }
        return Response.json({ok: true, protocolVersion: protocol.RUNNER_PROTOCOL_VERSION,
          runnerVersion: protocol.getPluginVersion(),
          commands: [...protocol.REQUIRED_ANDROID_COMMANDS, ...keyboardCommands], capabilities,
          instanceId: runner.instanceId, sessionId: runner.sessionId, claimEpoch: runner.claimEpoch,
          deviceId: runner.deviceId, appId: runner.bundleId});
      }
      event('post ' + JSON.parse(String(init?.body)).command);
      return Response.json({ok: false, error: {code: 'UNEXPECTED', message: 'unexpected'}}, {status: 500});
    });
    mock.module(deviceUrl, {namedExports: {...device, createDeviceSnapshotHandler: () => async (args) => {
      if (args.action === 'open') {
        event('open');
        // Opening the session provisions this pair.
        client._setAndroidRunnerStateForTest(runner);
      } else if (args.action === 'close') {
        event('close');
        client._setAndroidRunnerStateForTest(null);
      } else {
        event(args.qaReadOnly ? 'qa-snapshot' : 'snapshot');
        return okResult({nodes: [], keyboardVisible: false});
      }
      return okResult({});
    }}});
    mock.module(discoveryUrl, {namedExports: {...discovery, waitForExactPortTargets: async () => {}}});
    mock.module(proofUrl, {namedExports: {...proof, prove: async () => {
      event('prove');
      return {ok: true, scriptURL: 'http://127.0.0.1:8081/index.bundle', appModules: 3};
    }}});
    mock.module(driverUrl, {namedExports: {...driver, androidForeignDriverMessage: async () => undefined}});
    mock.module(overlaysUrl, {namedExports: {...overlays, clearDevOverlays: async (options) => {
      event('overlay-phase');
      await options.observeDevOverlay().catch(() => undefined);
      throw new HandlerError('CORE_REFUSED', 'synthetic end after the opening');
    }}});
    const {CDPClient} = await import(${JSON.stringify(moduleUrl('cdp-client'))});
    CDPClient.prototype.connectExact = async () => {};
    CDPClient.prototype.evaluate = async () => ({value: true});
    CDPClient.prototype.disconnect = async () => {};
    const {mainRequest, openSession} = await import(${JSON.stringify(moduleUrl('qa/walk'))});
    const {parsePlan, preparePlan} = await import(${JSON.stringify(moduleUrl('qa/plan'))});
    const {ObservedPrivacy} = await import(${JSON.stringify(moduleUrl('qa/privacy'))});
    const {parsePublicRequest} = await import(${JSON.stringify(moduleUrl('qa/wire'))});
    const plan = ${JSON.stringify(plan)};
    const lease = 'synthetic-hide:0123456789abcdef0123456789abcdef';
    process.env.QAREN_DEVICE_LEASE = lease;
    const request = {runId: 'synthetic-hide-open', t0: Date.now(), walkBudgetMs: 8000, attachBudgetMs: 8000,
      plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'android',
      appId: 'com.example.synthetic', appRoot: ${JSON.stringify(scratch)}, runDir: ${JSON.stringify(scratch)}, lease,
      target: {deviceId: 'synthetic-android', deviceName: 'Synthetic Android', metroPort: 8081,
        metroUrlForDevice: 'http://127.0.0.1:8081', worktree: ${JSON.stringify(root)}, warmLane: true}};
    const decoded = parsePublicRequest(JSON.stringify({v: 1, runId: request.runId, seq: 1, type: 'request', payload: request}));
    // The first-views reader is the adb edge of the start gate.
    const firstViews = async () => {
      event('first-views');
      return 'loaded';
    };
    const prepare = async () => {
      event('prepare');
      return {status: 'deferred', ms: 0};
    };
    await mainRequest(decoded, new ObservedPrivacy(), process.ppid, undefined, (...args) =>
      ${recordPrepare ? 'openSession(...args, firstViews, undefined, undefined, undefined, undefined, prepare)' : 'openSession(...args, firstViews)'});
  `;
  const child = spawnSync(
    'bash',
    [
      join(root, 'scripts/qaren-sim-sandbox.sh'),
      process.execPath,
      '--experimental-test-module-mocks',
      '--input-type=module',
      '-e',
      script,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        QAREN_SANDBOX_DIR: join(scratch, 'sandbox'),
        QAREN_HOME: join(scratch, 'home'),
        TYPESAFE_API_KEY: '',
        // A runner root without gradlew, so the runner build before admission is deferred.
        QAREN_NATIVE_RUNNER_ROOT: runnerRoot,
      },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  const events = child.stderr
    .split('\n')
    .filter((line) => line.startsWith('EVENT '))
    .map((line) => line.slice('EVENT '.length));
  const rows = child.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const result = rows.find((row) => row.type === 'result')?.payload;
  let adbCalls = '';
  try {
    adbCalls = readFileSync(adbLog, 'utf8');
  } catch {
    adbCalls = '';
  }
  return { status: child.status, events, result, adbCalls, output: child.stderr + child.stdout };
}

const HIDE_PLAN = '1. Tap "qa-key-input"\n2. Hide the keyboard\n';

test('an identity-only pair refuses a Hide plan after the session opens, before any QA read or action', (t) => {
  const run = check(t, 'identity-only', HIDE_PLAN);
  assert.equal(run.status, 4, run.output);
  assert.equal(run.result?.verdict, 'REFUSED', run.output);
  assert.equal(run.result?.code, 'KEYBOARD_RUNNER_PAIR_REQUIRED', run.output);
  assert.deepEqual(run.events, ['first-views', 'open', 'prove', 'health', 'close'], run.output);
  assert.equal(run.adbCalls, '');
});

test('a pair without the read-only QA capability refuses with the pairing code, not a capture refusal', (t) => {
  const run = check(t, 'no-read-only', HIDE_PLAN);
  assert.equal(run.status, 4, run.output);
  assert.equal(run.result?.code, 'KEYBOARD_RUNNER_PAIR_REQUIRED', run.output);
  assert.deepEqual(run.events, ['first-views', 'open', 'prove', 'health', 'close'], run.output);
  assert.equal(run.adbCalls, '');
});

test('a matched pair is admitted once and the opening proceeds to its first QA read', (t) => {
  const run = check(t, 'matched', HIDE_PLAN);
  assert.equal(run.result?.message, 'synthetic end after the opening', run.output);
  assert.deepEqual(
    run.events,
    ['first-views', 'open', 'prove', 'health', 'overlay-phase', 'qa-snapshot', 'close'],
    run.output,
  );
  assert.equal(run.adbCalls, '');
});

test('a plan without Hide keeps its original opening on an identity-only pair', (t) => {
  const run = check(t, 'identity-only', '1. Tap "qa-key-input"\n');
  assert.equal(run.result?.message, 'synthetic end after the opening', run.output);
  assert.deepEqual(
    run.events,
    ['first-views', 'open', 'prove', 'overlay-phase', 'qa-snapshot', 'close'],
    run.output,
  );
  assert.equal(run.adbCalls, '');
});

test('a run cancelled during the Hide feature admission closes the session once and acts on nothing', (t) => {
  const run = check(t, 'cancelled', HIDE_PLAN);
  assert.equal(run.status, 4, run.output);
  assert.equal(run.result?.verdict, 'REFUSED', run.output);
  assert.equal(run.result?.code, 'RUN_CANCELLED', run.output);
  assert.deepEqual(run.events, ['first-views', 'open', 'prove', 'health', 'close'], run.output);
  assert.equal(run.adbCalls, '');
});

test('B1b: the dev path builds the runner before its first admission step', (t) => {
  const run = check(t, 'identity-only', '1. Tap "qa-key-input"\n', true);
  assert.equal(run.result?.message, 'synthetic end after the opening', run.output);
  assert.deepEqual(run.events.slice(0, 2), ['prepare', 'first-views'], run.output);
  assert.equal(run.events.filter((name) => name === 'prepare').length, 1, run.output);
  assert.equal(run.adbCalls, '');
});
