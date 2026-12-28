// Source: the request to continue an Android check on the app the previous check left running, with its
// in-memory state. On Android, turning Fast Refresh off reloads the JavaScript in the same process, and so does any
// bundle the kept app asks this run's new Metro for.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { clearDevOverlays, recoverDevOverlays } from '../../../dist/handlers/dev-settings.js';
import { keptAppReload } from '../../../dist/qa/admission.js';
import { okResult } from '../../../dist/utils.js';

for (const recovery of [false, true]) {
  test(`${
    recovery ? 'recovery' : 'admission'
  } leaves Fast Refresh alone only on a kept Android app`, async () => {
    for (const keptRuntime of [undefined, true] as const) {
      const sent: string[] = [];
      const deps = {
        platform: 'android' as const,
        deadline: performance.now() + 60_000,
        devSettings: async ({ action }: { action: string }) => {
          sent.push(action);
          return okResult({ executed: true });
        },
        observeDevOverlay: async () => ({ state: 'clear', front: 'app' }) as const,
        log() {},
        ...(keptRuntime ? { keptRuntime } : {}),
      };
      await (recovery ? recoverDevOverlays(deps) : clearDevOverlays(deps));
      assert.equal(sent.includes('disableFastRefresh'), !keptRuntime, JSON.stringify(sent));
      assert.ok(sent.includes('hideDevMenuFab'), JSON.stringify(sent));
    }
  });
}

test('a kept Android app that asked this run’s Metro for any bundle is refused as reloaded', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-kept-app-'));
  try {
    const counted = join(scratch, 'metro.bundle-requests');
    writeFileSync(counted, '0\n');
    assert.equal(keptAppReload(counted), undefined);
    writeFileSync(counted, '1\n');
    assert.equal(keptAppReload(counted)?.reason, 'app_reloaded');
    assert.match(keptAppReload(counted)!.message, /before step 1.*\(app_reloaded\)$/);
    rmSync(counted);
    assert.equal(keptAppReload(counted)?.reason, 'app_reload_unknown');
    assert.equal(keptAppReload(undefined)?.reason, 'app_reload_unknown');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// Opens a session on a kept app whose pid is 41, up to its first overlay check, in a process of its own where the
// shell script `adb` answers every process read. Returns how that ended and each call to the snapshot handler, which
// is QaReN's own with `realOpen` and otherwise a stand-in that opens at once. With `mocked` it is a first check in a
// mocked scenario instead, whose own process reads all answer 41.
function openKept(
  t: TestContext,
  adb: string,
  { realOpen = false, mocked = false } = {},
): {
  error: { message: string; code?: string; meta?: unknown };
  sent: { action: string; attachOnly?: boolean; qaReadOnly?: boolean }[];
} {
  const root = fileURLToPath(new URL('../../../../../', import.meta.url));
  const moduleUrl = (path: string) => new URL(`../../../dist/${path}.js`, import.meta.url).href;
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-kept-open-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const counted = join(scratch, 'metro.bundle-requests');
  writeFileSync(counted, '0\n');
  const bin = join(scratch, 'sandbox/bin');
  mkdirSync(bin, { recursive: true });
  // The sandbox keeps a tool that is already there.
  writeFileSync(join(bin, 'adb'), `#!/bin/sh\n${adb}\n`);
  chmodSync(join(bin, 'adb'), 0o755);
  const script = `
    import {mock} from 'node:test';
    const discoveryUrl = ${JSON.stringify(moduleUrl('cdp/discovery'))};
    const proofUrl = ${JSON.stringify(moduleUrl('qa/prove'))};
    const driverUrl = ${JSON.stringify(moduleUrl('runners/external-runner-detect'))};
    const overlaysUrl = ${JSON.stringify(moduleUrl('handlers/dev-settings'))};
    const {okResult} = await import(${JSON.stringify(moduleUrl('utils'))});
    const {HandlerError} = await import(${JSON.stringify(moduleUrl('qa/adapt'))});
    const discovery = await import(discoveryUrl);
    const proof = await import(proofUrl);
    const driver = await import(driverUrl);
    const overlays = await import(overlaysUrl);
    let settings;
    mock.module(discoveryUrl, {namedExports: {...discovery, waitForExactPortTargets: async () => {}}});
    mock.module(proofUrl, {namedExports: {...proof, prove: async () => ({ok: true, scriptURL: 'http://127.0.0.1:8081/index.bundle', appModules: 3})}});
    mock.module(driverUrl, {namedExports: {...driver, androidForeignDriverMessage: async () => undefined}});
    mock.module(overlaysUrl, {namedExports: {...overlays,
      createDevSettingsHandler: (_client, dependencies) => { settings = dependencies; return async () => okResult({}); },
      clearDevOverlays: async () => {
        await settings.probeForegroundSurface();
        throw new HandlerError('CORE_REFUSED', 'synthetic stop after the hide-menu probe');
      }}});
    const {CDPClient} = await import(${JSON.stringify(moduleUrl('cdp-client'))});
    CDPClient.prototype.connectExact = async () => {};
    CDPClient.prototype.evaluate = async () => ({value: true});
    CDPClient.prototype.disconnect = async () => {};
    CDPClient.prototype.resetHelpersForContinuedRun = async () => true;
    const {openSession} = await import(${JSON.stringify(moduleUrl('qa/walk'))});
    const {MockSession} = await import(${JSON.stringify(moduleUrl('qa/mock-scenario'))});
    const {withMockWorld} = await import(${JSON.stringify(moduleUrl('domain/mock-world'))});
    const {ObservedPrivacy} = await import(${JSON.stringify(moduleUrl('qa/privacy'))});
    const sent = [];
    const {createDeviceSnapshotHandler} = await import(${JSON.stringify(moduleUrl('handlers/device-session'))});
    const handle = ${realOpen} ? createDeviceSnapshotHandler() : async () => okResult({nodes: []});
    const snapshots = () => async (args) => { sent.push(args); return handle(args); };
    const scenario = {v: 1, name: 'synthetic', nonce: '0123456789abcdef0123456789abcdef'};
    const request = {runId: 'synthetic-kept', t0: Date.now(), walkBudgetMs: 8000, attachBudgetMs: 8000, platform: 'android', appId: 'com.example.synthetic', ...(${mocked} ? {mockScenario: scenario} : {continued: {pid: 41, bundleRequests: ${JSON.stringify(counted)}}}), target: {deviceId: 'synthetic-android', deviceName: 'Synthetic Android', metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: ${JSON.stringify(root)}}};
    const open = () => openSession(request, () => {}, () => {}, () => {}, new ObservedPrivacy(), undefined, () => {}, undefined, async () => 'loaded', snapshots, undefined, ${mocked} ? async () => 41 : undefined, undefined, async () => ({status: 'deferred', ms: 0}));
    const error = await (${mocked} ? withMockWorld(new MockSession(scenario), open) : open()).then(() => { throw new Error('the session must not open'); }, (reason) => reason);
    process.stdout.write('OPENED ' + JSON.stringify({error: {message: error.message, code: error.code, meta: error.meta}, sent}) + '\\n');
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
      env: { ...process.env, QAREN_SANDBOX_DIR: join(scratch, 'sandbox'), TYPESAFE_API_KEY: '' },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  const opened = /^OPENED (.*)$/m.exec(child.stdout)?.[1];
  assert.ok(child.status === 0 && opened, child.stderr + child.stdout);
  return JSON.parse(opened);
}

const PAST_ADMISSION = 'synthetic stop after the hide-menu probe';

// A runner snapshot that is not read-only starts the app's launcher activity when the app is not in front. On a
// kept app every snapshot from the session open through the overlay checks must only read.
test('a continued Android session opens attach-only and every snapshot through the overlays only reads', (t) => {
  const { error, sent } = openKept(t, 'echo 41');
  assert.equal(error.message, PAST_ADMISSION);
  const opened = sent.filter(({ action }) => action === 'open');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].attachOnly, true);
  const reads = sent.filter(({ action }) => action === 'snapshot');
  assert.ok(reads.length >= 1, JSON.stringify(sent));
  for (const args of reads) assert.equal(args.qaReadOnly, true, JSON.stringify(args));
});

// Source: the report that a continued check refused a healthy Android app because a process it had just forked was
// listed beside it, and that the refusal did not say what QaReN could not read.
test('a kept Android app is admitted beside a process it forked, and refused by its real cause otherwise', (t) => {
  assert.equal(openKept(t, 'echo 41 57').error.message, PAST_ADMISSION);
  for (const [adb, reason, message] of [
    ['echo 57 60', 'app_process_changed', /expected pid 41, found 57$/],
    ['exit 1', 'app_not_running', /expected pid 41, found none$/],
    [
      'echo "error: device offline" >&2; exit 1',
      'app_identity_unknown',
      /which process runs the kept app .*: the app's processes could not be read$/,
    ],
  ] as const) {
    const { error, sent } = openKept(t, adb);
    assert.equal(error.code, 'CONTINUATION_UNPROVEN', JSON.stringify(error));
    assert.deepEqual(error.meta, { continuation: reason });
    assert.match(error.message, message);
    assert.equal(sent.at(-1)?.action, 'close', JSON.stringify(sent));
  }
});

// Source: the device check that dropped its emulator's adb connection while the session opened on a kept app that was
// running. QaReN answered that the app was not running, and that the check had continued. An app that did end there is
// lost as well, and a mocked first check, which opens on a running app too, keeps its own answer.
test('a kept Android app lost while the session opens is refused by what the open could read', (t) => {
  for (const [adb, reason, message] of [
    [
      'echo "error: device offline" >&2; exit 1',
      'app_identity_unknown',
      /which process runs the kept app .*: the app's processes could not be read$/,
    ],
    ['exit 1', 'app_not_running', /\(app_not_running\): expected pid 41, found none$/],
  ] as const) {
    const { error, sent } = openKept(t, adb, { realOpen: true });
    assert.equal(error.code, 'CONTINUATION_UNPROVEN', JSON.stringify(error));
    assert.deepEqual(error.meta, { continuation: reason });
    assert.match(error.message, message);
    assert.equal(sent[0]?.action, 'open', JSON.stringify(sent));
  }
  assert.deepEqual(openKept(t, 'exit 1', { realOpen: true, mocked: true }).error, {
    code: 'NOT_CONNECTED',
    message:
      'attachOnly=true but com.example.synthetic is not running on android. Launch it manually or drop attachOnly.',
  });
});

// A run with a secret input masks every refusal sentence, so the CLI tells app_reloaded from app_reload_unknown and
// app_process_changed by a closed word the refusal carries beside it.
test('a continued run’s refusal carries its closed reason when strict inputs mask the sentence', () => {
  const locate = (rel: string) => new URL(rel, import.meta.url).href;
  for (const reason of [
    'app_not_running',
    'app_process_changed',
    'app_identity_unknown',
    'app_reloaded',
    'app_reload_unknown',
  ]) {
    const script = `
      import { mainRequest } from ${JSON.stringify(locate('../../../dist/qa/walk.js'))};
      import { ObservedPrivacy } from ${JSON.stringify(locate('../../../dist/qa/privacy.js'))};
      import { RunInputs, withInputs } from ${JSON.stringify(locate('../../../dist/qa/inputs.js'))};
      import { HandlerError } from ${JSON.stringify(locate('../../../dist/qa/adapt.js'))};
      import { parsePublicRequest } from ${JSON.stringify(locate('../../../dist/qa/wire.js'))};
      import { parsePlan, preparePlan } from ${JSON.stringify(locate('../../../dist/qa/plan.js'))};
      const lease = 'synthetic-lease';
      process.env.QAREN_DEVICE_LEASE = lease;
      const plan = '1. Fill "password-input" with input PASSWORD';
      const request = { runId: 'syn-kept-reason', t0: Date.now(), walkBudgetMs: 10000, attachBudgetMs: 10000,
        plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'android', appId: 'dev.qaren.kept', appRoot: '/nonexistent-qaren-fixture',
        runDir: '/nonexistent-qaren-fixture', lease, continued: { pid: 41, bundleRequests: '/nonexistent-qaren-fixture/metro.bundle-requests' },
        target: { deviceId: 'synthetic', deviceName: 'Synthetic', metroPort: 8081,
          metroUrlForDevice: 'http://127.0.0.1:8081', worktree: '/nonexistent-qaren-fixture' } };
      const decoded = parsePublicRequest(JSON.stringify({ v: 1, runId: request.runId, seq: 1, type: 'request', payload: request }));
      const privacy = new ObservedPrivacy();
      const inputs = new RunInputs({ PASSWORD: 'synthetic-secret-7731' }, ['PASSWORD'], privacy);
      if (!inputs.hasStrictInputs) throw new Error('the fixture input must be strict');
      await withInputs(inputs, () => mainRequest(decoded, privacy, process.ppid, undefined, async () => {
        throw new HandlerError('CONTINUATION_UNPROVEN', 'the kept app asked for synthetic-secret-7731 (${reason})', { continuation: ${JSON.stringify(reason)} });
      }));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(child.status, 4, child.stderr + child.stdout);
    const result = JSON.parse(child.stdout.trim().split('\n').at(-1)!).payload;
    assert.equal(result.code, 'CONTINUATION_UNPROVEN');
    assert.equal(result.message, '[private output withheld]');
    assert.equal(result.continuation, reason);
    assert.doesNotMatch(child.stdout, /synthetic-secret-7731/);
  }
});
