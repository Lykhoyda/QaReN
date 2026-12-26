import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { _setActiveSessionForTest } from '../../../dist/agent-device-wrapper.js';
import { establishRunner, repairRunner } from '../../../dist/domain/mock-world.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { clearRefMap, getCachedSignature } from '../../../dist/fast-runner-ref-map.js';
import { fetchFindCandidates } from '../../../dist/handlers/device-interact.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import { buildIosProbes, waitForSettle } from '../../../dist/lifecycle/settle.js';
import {
  captureScreen,
  NativeCaptureError,
  postAdmissionSnapshots,
} from '../../../dist/qa/capture.js';
import { unwrap } from '../../../dist/qa/adapt.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { createRunnerRecovery } from '../../../dist/qa/runner-recovery.js';
import { createTimingObserver, type TimingEvent } from '../../../dist/qa/timing.js';
import { okResult } from '../../../dist/utils.js';
import { inMock, mockWorld } from '../qa/judgment-fixtures.ts';
import { nativeCapture } from '../qa/platform-presence-fixtures.ts';
import {
  _setFastRunnerStateForTest,
  _setFetchForTest,
  ensureFastRunner,
  observeRunnerRelaunches,
  recoverDownFastRunner,
  getFastRunnerState,
  runIOS,
  resolveReadyTimeoutMs,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  getPluginVersion,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
} from '../../../dist/runners/protocol.js';
import { parseEnvelope } from '../../helpers/result-helpers.js';

const wedged = {
  schemaVersion: 1 as const,
  pid: 999_999_999,
  port: 22088,
  deviceId: 'fixture-ios',
  bundleId: 'dev.fixture',
  startedAt: 'now',
};
let healthReplies: ('down' | 'refused' | 'unauthorized' | 'missing-presence' | 'alive')[] = [];
let spawned: (EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  signalCode: NodeJS.Signals | null;
})[] = [];
let emptySnapshots = 0;
let launches = 0;
let failLaunch = false;
let launchDelayMs = 0;
let healthDelayMs = 0;
let blockSnapshots = false;
let keyboardRelayout = false;
let runnerInFront = false;
let presenceTimeouts = 0;
let presenceTimeoutCode = 'RUNNER_TIMEOUT';
let presenceTimeoutDelayMs = 0;
let recoveryStage: 'status' | 'resend' | undefined;
let snapshotRequests = 0;
let appProcessIdentifier = 41;
let commands: string[] = [];
let abortedRequests: string[] = [];
let launchEnv: NodeJS.ProcessEnv;
let timeoutKind: 'runner' | 'transport';
let capturePort: string;

beforeEach((t) => {
  healthReplies = [];
  spawned = [];
  emptySnapshots = 0;
  launches = 0;
  failLaunch = false;
  launchDelayMs = 0;
  healthDelayMs = 0;
  blockSnapshots = false;
  keyboardRelayout = false;
  runnerInFront = false;
  presenceTimeouts = 0;
  presenceTimeoutCode = 'RUNNER_TIMEOUT';
  presenceTimeoutDelayMs = 0;
  recoveryStage = undefined;
  snapshotRequests = 0;
  appProcessIdentifier = 41;
  commands = [];
  abortedRequests = [];
  launchEnv = {};
  timeoutKind = 'runner';
  capturePort = '22089';
  for (const [key, value] of Object.entries({
    QAREN_DEVICE_LEASE: 'fixture:abcdefghijklmnop',
    RN_RUNNER_BUILD: 'local',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const exists = fs.existsSync;
  t.mock.method(
    fs,
    'existsSync',
    (path) =>
      String(path).endsWith('.xcodeproj') ||
      String(path).endsWith('/Build/Products') ||
      exists(path),
  );
  const readDir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (path, options) =>
    String(path).endsWith('/Build/Products') ? ['fixture.xctestrun'] : readDir(path, options),
  );
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (path, options) => {
    if (/runner-state|\/tmp\/rn-.*-runner-state\.json/.test(String(path)))
      throw Object.assign(new Error('fixture has no persisted runner'), { code: 'ENOENT' });
    return lstat(path, options);
  });
  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(fs, 'unlinkSync', () => {});
  t.mock.method(fs, 'rmSync', () => {});
  t.mock.method(childProcess, 'spawn', (_command, args, options) => {
    launches++;
    assert.equal(_command, 'xcodebuild');
    assert.equal(args[0], 'test-without-building');
    assert.ok(args.includes('platform=iOS Simulator,id=fixture-ios'));
    launchEnv = options.env;
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      exitCode: null,
      signalCode: null as NodeJS.Signals | null,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => assert.fail('fixture runner must never be signalled'),
    });
    spawned.push(child);
    const ready = () => {
      if (failLaunch) {
        child.signalCode = 'SIGKILL';
        child.emit('error', new Error('fixture launch failed'));
      } else child.stdout.write('RN_FAST_RUNNER_LISTENER_READY\nRN_FAST_RUNNER_PORT=22089\n');
    };
    if (launchDelayMs > 0) setTimeout(ready, launchDelayMs);
    else queueMicrotask(ready);
    return child;
  });
  syncBuiltinESMExports();
  _setFastRunnerStateForTest(wedged);
  _setFetchForTest(async (url, init) => {
    const endpoint = new URL(String(url)).pathname;
    init?.signal?.addEventListener('abort', () => abortedRequests.push(endpoint), { once: true });
    if (endpoint === '/health') {
      if (healthDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, healthDelayMs));
      const health = healthReplies.shift() ?? 'alive';
      if (health === 'down') return Response.json({ ok: false });
      if (health === 'refused')
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      if (health === 'unauthorized')
        return Response.json(
          { ok: false, error: { code: 'RUNNER_OWNERSHIP_MISMATCH' } },
          { status: 401 },
        );
      return Response.json({
        ok: true,
        protocolVersion: 2,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_IOS_COMMANDS,
        capabilities: [
          ...REQUIRED_IOS_FEATURES,
          'QA_READ_ONLY_V1',
          ...(health === 'alive' ? ['PLATFORM_PRESENCE_V2'] : []),
        ],
        instanceId: launchEnv.RN_RUNNER_INSTANCE_ID,
        sessionId: launchEnv.RN_RUNNER_SESSION_ID,
        claimEpoch: Number(launchEnv.RN_RUNNER_CLAIM_EPOCH),
        deviceId: 'fixture-ios',
        appId: 'dev.fixture',
      });
    }
    const request = JSON.parse(String(init?.body));
    assert.equal(request.advisorySnapshot, undefined);
    commands.push(request.command);
    if (request.command === 'tap' && keyboardRelayout) {
      keyboardRelayout = false;
      return Response.json({ ok: false, error: { code: 'KEYBOARD_RELAYOUT_REQUIRED' } });
    }
    if (request.command === 'snapshot' && runnerInFront) {
      const node = { index: 0, type: 'Application', label: 'AgentDeviceRunner', depth: 0 };
      const rect = { x: 0, y: 0, width: 390, height: 844 };
      return Response.json({ ok: true, data: { nodes: [{ ...node, rect }], truncated: false } });
    }
    if (request.command === 'snapshot' && request.interactiveOnly === false) {
      return Response.json({ ok: true, data: nativeCapture() });
    }
    if (request.command === 'status' && recoveryStage) {
      if (recoveryStage === 'status') await new Promise(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return Response.json({
        ok: true,
        data: { commandId: request.commandId, state: 'completed' },
      });
    }
    if (request.command === 'snapshot' && (request.platformPresence || request.qaReadOnly)) {
      snapshotRequests++;
      if (recoveryStage && snapshotRequests === 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, recoveryStage === 'status' ? 4_000 : 1_000),
        );
        throw new Error('connection reset');
      }
      if (blockSnapshots) await new Promise(() => {});
      if (request.platformPresence && presenceTimeouts > 0) {
        presenceTimeouts--;
        if (presenceTimeoutDelayMs > 0)
          await new Promise((resolve) => setTimeout(resolve, presenceTimeoutDelayMs));
        return Response.json(
          {
            ok: false,
            error: {
              code: presenceTimeoutCode,
              message: 'main thread execution timed out',
              mutation: 'possible',
            },
          },
          { status: 500 },
        );
      }
      assert.equal(new URL(String(url)).port, capturePort);
      const data = { ...nativeCapture(), appProcessIdentifier };
      if (emptySnapshots > 0) {
        emptySnapshots--;
        data.nodes = [];
      }
      return Response.json({ ok: true, data });
    }
    if (timeoutKind === 'transport') throw new DOMException('fixture timeout', 'AbortError');
    return Response.json({
      ok: false,
      error: {
        code: request.command === 'type' ? 'MAIN_THREAD_TIMEOUT' : 'RUNNER_TIMEOUT',
        message: 'main thread execution timed out',
      },
    });
  });
});

afterEach((t) => {
  _setFastRunnerStateForTest(null);
  _setFetchForTest(globalThis.fetch);
  t.mock.restoreAll();
  syncBuiltinESMExports();
});

for (const kind of ['runner', 'transport'] as const) {
  test(`an advisory settle ${kind} timeout preserves the reader until a real command times out`, async (t) => {
    timeoutKind = kind;
    capturePort = '22088';
    let readerAlive = true;
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      assert.equal(signal, 0, 'no process may be signalled by the fixture');
      if (pid === 999_999_999 && readerAlive) return true;
      return kill(pid, signal);
    });
    const initial = getFastRunnerState();
    const context = new QaDispatchContext(10_000, () => 0);
    context.authorize();
    const probes = buildIosProbes('dev.fixture', context);
    assert.equal(await probes.snapshotHash(), null);
    assert.equal(launches, 0);
    assert.equal(getFastRunnerState(), initial);
    let now = 0;
    const outcome = await waitForSettle({
      platform: 'ios',
      capabilities: [],
      probes: {
        ...probes,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    assert.equal(outcome.method, 'timeout');
    assert.equal(outcome.settled, false);
    assert.equal(context.refusal, undefined);
    context.assertComplete();
    assert.equal(launches, 0);
    assert.equal(getFastRunnerState(), initial);
    const capture = parseEnvelope(
      await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
    );
    assert.equal(capture.ok, true, JSON.stringify(capture));
    assert.equal(launches, 0);
    assert.equal(getFastRunnerState(), initial);

    readerAlive = false;
    const command = parseEnvelope(await runIOS({ command: 'snapshot' }));
    assert.equal(command.code, 'RUNNER_TIMEOUT');
    assert.equal(command.meta.runnerTimeoutRecovery.reaped, true);
    assert.equal(launches, 1);
    assert.equal(getFastRunnerState()?.port, 22089);
  });
}

test('a verified type timeout relaunches the reaped reader before the next presence capture', async () => {
  const result = parseEnvelope(
    await runIOS({
      command: 'type',
      text: 'exact',
      _verifyExactReadback: async () => ({ matches: true }),
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.data.verification, 'exact-readback');
  assert.equal(result.meta.runnerTimeoutRecovery.runnerPostMortem.provenance, 'adopted');
  assert.equal(launchEnv.RN_RUNNER_ATTACH_ONLY, '1');
  assert.equal(launchEnv.TEST_RUNNER_RN_RUNNER_ATTACH_ONLY, '1');
  assert.equal(launchEnv.TEST_RUNNER_RN_RUNNER_APP_ID, 'dev.fixture');
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
});

test('an unverified type timeout keeps its verdict and restores presence capture', async () => {
  const result = parseEnvelope(await runIOS({ command: 'type', text: 'exact' }));
  assert.equal(result.code, 'RUNNER_TIMEOUT');
  assert.equal(launches, 1);
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(launches, 1);
});

test('a non-type timeout keeps its verdict and restores presence capture', async () => {
  const result = parseEnvelope(await runIOS({ command: 'drag', x: 50, y: 100, x2: 50, y2: 50 }));
  assert.equal(result.code, 'RUNNER_TIMEOUT');
  assert.equal(launches, 1);
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(launches, 1);
});

function aliveReader(t: TestContext) {
  const kill = process.kill;
  return t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0, 'no process may be signalled by the fixture');
    return pid === 999_999_999 || kill(pid, signal);
  });
}

test('a presence capture main-thread timeout contains the wedged reader', async (t) => {
  aliveReader(t);
  presenceTimeouts = 1;
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.code, 'RN_FAST_RUNNER_DOWN', JSON.stringify(capture));
  assert.equal(
    capture.error,
    'Platform presence capture unavailable: main thread execution timed out; runner timeout containment attempted.',
  );
  assert.equal(capture.meta.capture, 'unknown');
  assert.equal(capture.meta.runnerRelaunch, true);
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
});

test('a separate presence capture succeeds after its timeout is contained', async (t) => {
  aliveReader(t);
  presenceTimeouts = 1;
  const refused = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'RN_FAST_RUNNER_DOWN');
  assert.equal(refused.meta.runnerRelaunch, true);
  assert.equal(getFastRunnerState()?.port, 22089);
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(snapshotRequests, 2);
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
});

test('a presence main-thread timeout message triggers containment without RUNNER_TIMEOUT', async (t) => {
  aliveReader(t);
  presenceTimeouts = 1;
  presenceTimeoutCode = 'MAIN_THREAD_TIMEOUT';
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.ok, false);
  assert.equal(capture.code, 'RN_FAST_RUNNER_DOWN');
  assert.equal(capture.meta.capture, 'unknown');
  assert.equal(capture.meta.runnerRelaunch, true);
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
});

test('an advisory presence timeout preserves the reader without containment', async (t) => {
  aliveReader(t);
  presenceTimeouts = 1;
  const initial = getFastRunnerState();
  const capture = parseEnvelope(
    await runIOS({
      command: 'snapshot',
      platformPresence: true,
      presenceBudgetMs: 20_000,
      advisorySnapshot: true,
    }),
  );
  assert.equal(capture.ok, false);
  assert.equal(capture.code, 'RN_FAST_RUNNER_DOWN');
  assert.match(capture.error, /no recovery attempted/);
  assert.equal(capture.meta.runnerRelaunch, undefined);
  assert.equal(launches, 0);
  assert.equal(getFastRunnerState(), initial);
});

test('an advisory snapshot marker cannot disable mutation timeout recovery', async () => {
  const result = parseEnvelope(
    await runIOS({ command: 'tap', x: 50, y: 50, advisorySnapshot: true }),
  );
  assert.equal(result.code, 'RUNNER_TIMEOUT');
  assert.equal(result.meta.runnerTimeoutRecovery.reaped, true);
  assert.equal(launches, 1);
});

test('a failed relaunch is attempted once and leaves presence capture refused', async () => {
  failLaunch = true;
  const result = parseEnvelope(
    await runIOS({
      command: 'type',
      text: 'exact',
      _verifyExactReadback: async () => ({ matches: true }),
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(launches, 1);
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.code, 'RN_FAST_RUNNER_DOWN');
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState(), null);
});

test('an already absent reader is not relaunched by containment', async () => {
  const result = parseEnvelope(
    await runIOS({
      command: 'type',
      text: 'exact',
      _verifyExactReadback: async () => {
        _setFastRunnerStateForTest(null);
        return { matches: true };
      },
    }),
  );
  assert.equal(result.meta.runnerTimeoutRecovery.reapDisposition, 'already-absent');
  assert.equal(launches, 0);
});

test('containment preserves a reader replaced during independent readback', async () => {
  const replacement = {
    pid: process.pid,
    port: 22090,
    deviceId: 'fixture-ios',
    bundleId: 'dev.fixture',
    startedAt: 'later',
  };
  const result = parseEnvelope(
    await runIOS({
      command: 'type',
      text: 'exact',
      _verifyExactReadback: async () => {
        _setFastRunnerStateForTest(replacement);
        return { matches: true };
      },
    }),
  );
  assert.equal(result.meta.runnerTimeoutRecovery.reapDisposition, 'replacement-preserved');
  assert.equal(getFastRunnerState()?.port, 22090);
  assert.equal(launches, 0);
});

test('concurrent timeouts share one reap and relaunch', async () => {
  const results = await Promise.all([
    runIOS({ command: 'verifyInput', text: 'exact' }),
    runIOS({ command: 'verifyInput', text: 'exact' }),
  ]);
  for (const result of results) assert.equal(parseEnvelope(result).code, 'RUNNER_TIMEOUT');
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
});

test('ensureFastRunner reuses a healthy reader without launching', async () => {
  _setFastRunnerStateForTest({
    pid: process.pid,
    port: 22089,
    deviceId: 'fixture-ios',
    bundleId: 'dev.fixture',
    startedAt: 'now',
  });
  await ensureFastRunner('fixture-ios', 'dev.fixture');
  assert.equal(launches, 0);
  assert.equal(getFastRunnerState()?.port, 22089);
});

test('ensureFastRunner replaces a wedged reader whose process exits before reaping', async (t) => {
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === 999_999_999 && signal === 0) return true;
    assert.equal(signal, 0, 'no process may be signalled by the fixture');
    return kill(pid, signal);
  });
  _setFetchForTest(async () => Response.json({ ok: false }));
  await ensureFastRunner('fixture-ios', 'dev.fixture');
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
});

function clock(t: TestContext) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  return {
    now: () => now,
    async advance(ms: number) {
      now += ms;
      t.mock.timers.tick(ms);
      await nextTurn();
    },
  };
}

function privateCapture(
  now: () => number,
  onRead: () => void,
  platformPresence = true,
  snapshot = runIOS,
) {
  return captureScreen({
    requirePrivateInputs: true,
    appId: 'com.test',
    now,
    native: async (presenceBudgetMs) => {
      onRead();
      const { data, meta } = unwrap<Record<string, unknown>>(
        await snapshot({
          command: 'snapshot',
          qaReadOnly: true,
          ...(platformPresence ? { platformPresence: true, presenceBudgetMs } : {}),
        }),
      );
      return { ...data, snapshotVerdict: meta?.snapshotVerdict };
    },
    react: async () => ({}),
  });
}

test('relaunch waits for alive readiness with platform presence after the listener marker', async (t) => {
  const time = clock(t);
  healthReplies = ['down', 'missing-presence', 'alive'];
  let finished = false;
  const type = runIOS({ command: 'type', text: 'exact' }).then((result) => {
    finished = true;
    return parseEnvelope(result);
  });
  await nextTurn();
  assert.equal(launches, 1);
  assert.equal(finished, false);
  await time.advance(500);
  assert.equal(finished, false, 'alive without PLATFORM_PRESENCE_V2 is insufficient');
  await time.advance(500);
  assert.equal((await type).code, 'RUNNER_TIMEOUT');
  assert.equal(finished, true);
  assert.equal((await type).meta.runnerTimeoutRecovery.relaunch.outcome, 'ready');
});

test(
  'private capture during reap and relaunch succeeds on its second read',
  { timeout: 5_000 },
  async (t) => {
    const time = clock(t);
    healthReplies = ['down', 'alive'];
    const type = runIOS({ command: 'type', text: 'exact' });
    await nextTurn();
    assert.equal(launches, 1);
    let reads = 0;
    const capture = privateCapture(time.now, () => reads++).catch((error: Error) => error);
    await nextTurn();
    assert.equal(reads, 1);
    await time.advance(500);
    assert.equal(parseEnvelope(await type).code, 'RUNNER_TIMEOUT');
    const screen = await capture;
    assert.ok(!(screen instanceof Error), String(screen));
    assert.equal(screen.captureCoverage?.native, 'complete');
    assert.equal(reads, 2);
    assert.equal(launches, 1);
  },
);

test('failed relaunch private capture keeps its refusal after the existing settle budget', async (t) => {
  const time = clock(t);
  failLaunch = true;
  await runIOS({ command: 'type', text: 'exact' });
  let reads = 0;
  let finished = false;
  const capture = privateCapture(time.now, () => reads++).catch((error: Error) => {
    finished = true;
    return error;
  });
  await nextTurn();
  for (let poll = 0; poll < 11; poll++) await time.advance(500);
  assert.equal(finished, false);
  await time.advance(499);
  assert.equal(finished, false);
  await time.advance(1);
  const error = await capture;
  assert.ok(error instanceof NativeCaptureError);
  assert.equal(error.code, 'NATIVE_CAPTURE_UNAVAILABLE');
  assert.equal(reads, 12);
  assert.equal(launches, 1);
});

test('post-relaunch readiness uses only the remaining READY timeout', async (t) => {
  const time = clock(t);
  const readyTimeout = resolveReadyTimeoutMs();
  launchDelayMs = readyTimeout - 1_000;
  healthReplies = ['down', 'down', 'alive'];
  let finished = false;
  const type = runIOS({ command: 'type', text: 'exact' }).then((result) => {
    finished = true;
    return parseEnvelope(result);
  });
  await nextTurn();
  await time.advance(launchDelayMs);
  assert.equal(finished, false);
  await time.advance(500);
  assert.equal(finished, false);
  await time.advance(499);
  assert.equal(finished, false);
  await time.advance(1);
  assert.equal((await type).code, 'RUNNER_TIMEOUT');
  assert.equal(time.now(), readyTimeout);
  assert.deepEqual(healthReplies, ['alive'], 'no probe starts after the existing deadline');
});

test(
  'private capture also retries a runner down immediately after relaunch completes',
  { timeout: 5_000 },
  async (t) => {
    const time = clock(t);
    await runIOS({ command: 'type', text: 'exact' });
    healthReplies = ['down', 'alive'];
    let reads = 0;
    const capture = privateCapture(time.now, () => reads++);
    await nextTurn();
    assert.equal(reads, 1);
    await time.advance(500);
    assert.equal((await capture).captureCoverage?.native, 'complete');
    assert.equal(reads, 2);
    healthReplies = ['down'];
    await assert.rejects(
      privateCapture(time.now, () => reads++),
      NativeCaptureError,
    );
    assert.equal(reads, 3);
  },
);

test(
  'private presence capture re-reads after its own main-thread timeout is contained',
  { timeout: 5_000 },
  async (t) => {
    const time = clock(t);
    aliveReader(t);
    presenceTimeouts = 1;
    let reads = 0;
    const capture = privateCapture(time.now, () => reads++).catch((error: Error) => error);
    await nextTurn();
    assert.equal(reads, 1);
    await time.advance(500);
    const screen = await capture;
    assert.ok(!(screen instanceof Error), String(screen));
    assert.equal(screen.captureCoverage?.native, 'complete');
    assert.equal(reads, 2);
    assert.equal(launches, 1);
  },
);

test('a 30-second presence timeout refuses this capture and permits the next capture', async (t) => {
  const time = clock(t);
  aliveReader(t);
  presenceTimeouts = 1;
  presenceTimeoutDelayMs = 30_000;
  let reads = 0;
  const capture = privateCapture(time.now, () => reads++).catch((error: Error) => error);
  await nextTurn();
  assert.equal(reads, 1);
  await time.advance(30_000);
  assert.ok((await capture) instanceof NativeCaptureError);
  assert.equal(reads, 1, 'the expired capture must not re-read');
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
  const next = await privateCapture(time.now, () => reads++);
  assert.equal(next.captureCoverage?.native, 'complete');
  assert.equal(reads, 2);
  assert.equal(launches, 1);
});

test(
  'an empty read retains relaunch retry eligibility through the private capture',
  { timeout: 5_000 },
  async (t) => {
    const time = clock(t);
    await runIOS({ command: 'type', text: 'exact' });
    emptySnapshots = 1;
    healthReplies = ['alive', 'down', 'alive'];
    let reads = 0;
    const capture = privateCapture(time.now, () => reads++).catch((error: Error) => error);
    await nextTurn();
    await time.advance(500);
    await time.advance(500);
    const screen = await capture;
    assert.ok(!(screen instanceof Error), String(screen));
    assert.equal(screen.captureCoverage?.native, 'complete');
    assert.equal(reads, 3);
  },
);

for (const platformPresence of [true, false]) {
  for (const slowStage of ['health', 'snapshot', 'status', 'resend'] as const) {
    if (platformPresence && (slowStage === 'status' || slowStage === 'resend')) continue;
    test(`${platformPresence ? 'presence' : 'ordinary'} relaunch recovery bounds slow ${slowStage} reads by the settle budget`, async (t) => {
      const time = clock(t);
      await runIOS({ command: 'type', text: 'exact' });
      healthReplies = ['down'];
      let reads = 0;
      let finished = false;
      const capture = privateCapture(time.now, () => reads++, platformPresence).catch(
        (error: Error) => {
          finished = true;
          return error;
        },
      );
      await nextTurn();
      assert.equal(reads, 1);
      commands = [];
      if (slowStage === 'health') {
        healthDelayMs = 2_000;
        healthReplies = ['down', 'down', 'down'];
      } else {
        healthDelayMs = slowStage === 'snapshot' ? 1_500 : 0;
        blockSnapshots = true;
        if (slowStage === 'status' || slowStage === 'resend') recoveryStage = slowStage;
      }
      for (let tick = 0; tick < 11; tick++) await time.advance(500);
      assert.equal(finished, false);
      await time.advance(499);
      assert.equal(finished, false);
      await time.advance(1);
      assert.ok((await capture) instanceof NativeCaptureError);
      assert.equal(time.now(), 6_000);
      assert.ok(abortedRequests.includes(slowStage === 'health' ? '/health' : '/command'));
      if (slowStage === 'status') assert.deepEqual(commands, ['snapshot', 'status']);
      if (slowStage === 'resend') assert.deepEqual(commands, ['snapshot', 'status', 'snapshot']);
      assert.equal(launches, 1);
    });
  }
}

test('ordinary private relaunch recovery admits a successful re-read', async (t) => {
  const time = clock(t);
  await runIOS({ command: 'type', text: 'exact' });
  healthReplies = ['down', 'alive'];
  let reads = 0;
  const capture = privateCapture(time.now, () => reads++, false);
  await nextTurn();
  await time.advance(500);
  assert.equal((await capture).captureCoverage?.native, 'complete');
  assert.equal(reads, 2);
  assert.equal(launches, 1);
});

for (const platformPresence of [true, false]) {
  for (const recoveredProcess of [41, 77]) {
    test(`${platformPresence ? 'presence' : 'ordinary'} recovered capture preserves post-admission process tracking for PID ${recoveredProcess}`, async (t) => {
      const time = clock(t);
      let baseline = true;
      const snapshots = postAdmissionSnapshots(async (args: Parameters<typeof runIOS>[0]) => {
        if (baseline) {
          baseline = false;
          return okResult({ appProcessIdentifier: 41, nodes: [] });
        }
        return runIOS(args);
      }, 'com.test');
      await snapshots.snapshot({ command: 'snapshot', qaReadOnly: true });
      snapshots.admit();
      await runIOS({ command: 'type', text: 'exact' });
      assert.equal(snapshots.interrupted(), false);
      appProcessIdentifier = recoveredProcess;
      healthReplies = ['down', 'alive'];
      let reads = 0;
      const capture = privateCapture(time.now, () => reads++, platformPresence, snapshots.snapshot);
      await nextTurn();
      assert.equal(reads, 1);
      assert.equal(
        snapshots.events().some((event) => event.counted),
        false,
        'transient absence is not a process change',
      );
      await time.advance(500);
      assert.equal((await capture).captureCoverage?.native, 'complete');
      assert.equal(reads, 2);
      assert.equal(snapshots.interrupted(), recoveredProcess !== 41);
    });
  }
}

test('relaunch outcomes emit only fixed vocabulary and duration through the slot wire', async () => {
  const { createWriter } = await import('../../../dist/qa/wire.js');
  const { RunInputs, withInputs } = await import('../../../dist/qa/inputs.js');
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'fixture');
  observeRunnerRelaunches({
    now: () => 10,
    observe: (event) => writer.diagnostic({ kind: 'metric', ...event }),
  });
  failLaunch = true;
  await withInputs(new RunInputs({ PASSWORD: 'private-fixture-value' }, ['PASSWORD']), () =>
    runIOS({ command: 'type', text: 'private-fixture-value' }),
  );
  const events = lines.map((line) => JSON.parse(line).payload);
  assert.equal(events.length, 2);
  assert.equal(events[0].relaunch, 'attempted');
  assert.equal(events[1].relaunch, 'failed');
  assert.equal(events[1].stage, 'relaunch');
  assert.equal(events[1].reapDisposition, 'reaped');
  assert.equal(typeof events[1].ms, 'number');
  for (const event of events)
    assert.deepEqual(
      Object.keys(event).sort(),
      [
        'at',
        'edge',
        'kind',
        'outcome',
        'reapDisposition',
        'relaunch',
        'stage',
        ...(event.ms === undefined ? [] : ['ms']),
      ].sort(),
    );
  assert.ok(!lines.join('').includes('private-fixture-value'));
});

test('a vanished reader leaves a post-mortem of host state and marker counts, never output text', async () => {
  const secret = 'PRIVATE-runner-output';
  const events: TimingEvent[] = [];
  const qaTiming = { now: () => 0, observe: createTimingObserver((e) => events.push(e)) };
  const postMortem = () => {
    const row = events.find((e) => e.stage === 'runner-post-mortem');
    return Object.fromEntries(
      Object.entries(row ?? {}).filter(([key]) => /^(hostChild|exit|marker)/.test(key)),
    );
  };
  const markers = {
    markerReady: 1,
    markerWaiting: 1,
    markerWaitResult: 0,
    markerListenerFailed: 0,
    markerSendFailed: 2,
    markerIssueContained: 1,
    markerTestIssue: 1,
    markerTestFailed: 1,
  };
  await withInputs(new RunInputs({ OTP: secret }, ['OTP'], undefined, ['OTP']), async () => {
    await ensureFastRunner('fixture-ios', 'dev.fixture');
    const child = spawned.at(-1)!;
    child.stderr.write(
      `x RN_FAST_RUNNER_WAITING\nRN_FAST_RUNNER_SEND_FAILED=${secret}\nRN_FAST_RU`,
    );
    child.stderr.write(`NNER_SEND_FAILED=${secret}\nx RN_FAST_RUNNER_ISSUE_CONTAINED=0\n`);
    child.stdout.write(
      `/x/QarenIosRunnerTests+Interaction.swift:320: error: -[QaReN.QarenIosRunnerTests testCommand] : Failed to get matching snapshot: ${secret}\n` +
        `Test Case '-[QaReN.QarenIosRunnerTests testCommand]' failed (73.554 seconds).\n`,
    );
    await nextTurn();
    healthReplies = ['refused'];
    await assert.rejects(
      runIOS({ command: 'snapshot', qaReadOnly: true, qaTiming }),
      /ACTION_CONTEXT_CHANGED/,
    );
    assert.deepEqual(postMortem(), { hostChild: 'alive', ...markers });

    events.length = 0;
    child.signalCode = 'SIGKILL';
    child.emit('exit', null, 'SIGKILL');
    await assert.rejects(
      runIOS({ command: 'snapshot', qaReadOnly: true, qaTiming }),
      /ACTION_CONTEXT_CHANGED/,
    );
    assert.equal(
      events.find((e) => e.stage === 'native-readiness' && e.edge === 'end')?.readinessReason,
      'dead',
    );
    assert.deepEqual(postMortem(), { hostChild: 'exited', exitSignal: 'SIGKILL', ...markers });
  });
  assert.ok(!JSON.stringify(events).includes(secret));
});

// AI-515: a QA step that sent nothing asks the runner; a dead one gets one attach-only start.
test('I1 a dead reader is relaunched attach-only once and answers relaunched', async () => {
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'relaunched');
  assert.equal(launches, 1);
  assert.equal(launchEnv.RN_RUNNER_ATTACH_ONLY, '1');
  assert.equal(getFastRunnerState()?.port, 22089);
});

test('I2 a probe without permission never launches', async () => {
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', false), 'down');
  assert.equal(launches, 0);
});

test('I3 a healthy reader is alive and is not relaunched', async () => {
  _setFastRunnerStateForTest({
    pid: process.pid,
    port: 22089,
    deviceId: 'fixture-ios',
    bundleId: 'dev.fixture',
    startedAt: 'now',
  });
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'alive');
  assert.equal(launches, 0);
});

test('I4 a relaunch that fails is down after exactly one launch', async () => {
  failLaunch = true;
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'down');
  assert.equal(launches, 1);
});

test('I5 a reader answering for another identity is left alone: not down, never relaunched', async () => {
  _setFastRunnerStateForTest({
    pid: process.pid,
    port: 22089,
    deviceId: 'fixture-ios',
    bundleId: 'dev.fixture',
    startedAt: 'now',
    instanceId: 'other',
    sessionId: 'other',
    claimEpoch: 1,
  });
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'alive');
  assert.equal(launches, 0);
});

test('I5b a reader refusing this run credential is left alone: not down, never relaunched', async () => {
  const tracked = {
    pid: process.pid,
    port: 22089,
    deviceId: 'fixture-ios',
    bundleId: 'dev.fixture',
    startedAt: 'now',
  };
  _setFastRunnerStateForTest(tracked);
  healthReplies = ['unauthorized'];
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'alive');
  assert.equal(launches, 0);
  assert.equal(getFastRunnerState()?.pid, tracked.pid);
});

test("I6 a step that waited on a containment's relaunch answers relaunched without a launch of its own", async () => {
  launchDelayMs = 50;
  const typed = runIOS({
    command: 'type',
    text: 'exact',
    _verifyExactReadback: async () => ({ matches: true }),
  });
  while (launches === 0) await nextTurn();
  const asked = recoverDownFastRunner('fixture-ios', 'dev.fixture', false);
  assert.equal(parseEnvelope(await typed).ok, true);
  assert.equal(await asked, 'relaunched');
  assert.equal(launches, 1);
  assert.equal(getFastRunnerState()?.port, 22089);
});

async function captureRefs(port: '22088' | '22089') {
  capturePort = port;
  const capture = parseEnvelope(
    await runIOS({ command: 'snapshot', platformPresence: true, presenceBudgetMs: 20_000 }),
  );
  assert.equal(capture.meta?.snapshotVerdict?.refMapUpdated, true, JSON.stringify(capture));
}

async function captureBeforeContainment(t: TestContext) {
  const probe = aliveReader(t);
  try {
    await captureRefs('22088');
  } finally {
    probe.mock.restore();
  }
}

async function completeContainment(t: TestContext) {
  await captureBeforeContainment(t);
  const timedOut = parseEnvelope(await runIOS({ command: 'snapshot' }));
  assert.equal(timedOut.meta?.runnerTimeoutRecovery?.relaunch?.outcome, 'ready');
  assert.equal(launches, 1);
}

test('I7 a finished containment is adopted when the old runner produced the refs', async (t) => {
  await completeContainment(t);
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'relaunched');
  assert.equal(launches, 1);
});

test('I8 a finished containment is adopted only once per replacement', async (t) => {
  await completeContainment(t);
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'relaunched');
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'alive');
  assert.equal(launches, 1);
});

test('I9 a finished containment is not adopted once the replacement feeds the ref map', async (t) => {
  await completeContainment(t);
  await captureRefs('22089');
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'alive');
  assert.equal(launches, 1);
});

test('I10 a live replacement whose containment readiness timed out is not adopted', async (t) => {
  await captureBeforeContainment(t);
  const time = clock(t);
  healthReplies = ['missing-presence', 'missing-presence'];
  const timedOut = runIOS({ command: 'snapshot' });
  await nextTurn();
  assert.equal(launches, 1);
  await time.advance(resolveReadyTimeoutMs());
  const result = parseEnvelope(await timedOut);
  assert.equal(result.meta?.runnerTimeoutRecovery?.relaunch?.outcome, 'timeout');
  healthReplies = ['alive'];
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', true), 'alive');
  assert.equal(launches, 1);
});

test('I11 an explicit restart is counted once even before refs are refreshed', async (t) => {
  await captureBeforeContainment(t);
  const recorded: [number | undefined, number | undefined][] = [];
  const recovery = createRunnerRecovery({
    appProcess: async () => 41,
    runner: (relaunch) => recoverDownFastRunner('fixture-ios', 'dev.fixture', relaunch),
    relaunched: (from, to) => recorded.push([from, to]),
  });
  assert.equal(await recovery.recover(), 'relaunched');
  assert.equal(await recovery.recover(), 'alive');
  assert.equal(recovery.relaunches, 1);
  assert.deepEqual(recorded, [[41, 41]]);
  assert.equal(launches, 1);
});

test('I12 a finished containment is not adopted before any snapshot writes refs', async () => {
  clearRefMap();
  const timedOut = parseEnvelope(await runIOS({ command: 'snapshot' }));
  assert.equal(timedOut.meta?.runnerTimeoutRecovery?.relaunch?.outcome, 'ready');
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', false), 'alive');
  assert.equal(launches, 1);
});

test('I13 a keyboard target refresh associates the refs with the old runner', async () => {
  clearRefMap();
  keyboardRelayout = true;
  const tap = parseEnvelope(await runIOS({ command: 'tap', _targetRef: '@e1', x: 20, y: 30 }));
  assert.equal(tap.code, 'STALE_REF', JSON.stringify(tap));
  assert.deepEqual(commands, ['tap', 'snapshot']);
  assert.equal(getCachedSignature('@e1')?.identifier, 'save');
  const timedOut = parseEnvelope(await runIOS({ command: 'snapshot' }));
  assert.equal(timedOut.meta?.runnerTimeoutRecovery?.relaunch?.outcome, 'ready');
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', false), 'relaunched');
  assert.equal(await recoverDownFastRunner('fixture-ios', 'dev.fixture', false), 'alive');
  assert.equal(launches, 1);
});

// A named mock walk may restart its runner once per repair and twice in all, and only for the app it
// confirmed: a start the app is not proven for could leave a result about another app.
const repairDown = () =>
  repairRunner(() => recoverDownFastRunner('fixture-ios', 'dev.fixture', true), true);
const typeUntilTimeout = async () =>
  parseEnvelope(
    await runIOS({
      command: 'type',
      text: 'exact',
      _verifyExactReadback: async () => ({ matches: true }),
    }),
  );

test('M1 a mock walk spends two runner starts over every repair, dead ones included; an ordinary walk keeps its own rules', async () => {
  const repairs = async () => {
    const seen = [];
    seen.push([await repairDown(), launches]);
    _setFastRunnerStateForTest(wedged);
    failLaunch = true;
    seen.push([(await typeUntilTimeout()).ok, launches]);
    seen.push([await repairDown(), launches]);
    return seen;
  };
  const world = mockWorld();
  assert.deepEqual(await inMock(repairs, world), [
    ['relaunched', 1],
    [true, 2],
    [undefined, 2],
  ]);
  assert.equal(world.starts, 2);
  launches = 0;
  failLaunch = false;
  _setFastRunnerStateForTest(wedged);
  assert.deepEqual(await repairs(), [
    ['relaunched', 1],
    [true, 2],
    ['down', 3],
  ]);
});

test('M2 with no start left a mock containment stops the wedged runner and starts none', async () => {
  const typed = await inMock(typeUntilTimeout, { ...mockWorld(), starts: 2 });
  assert.equal(typed.ok, true);
  assert.equal(typed.meta.runnerTimeoutRecovery.relaunch.outcome, 'failed');
  assert.deepEqual([launches, getFastRunnerState()], [0, null]);
});

test('M3 no runner starts for a mock app that is gone or unproven, and one lost during a start ends the walk', async () => {
  for (const [change, answer] of [
    [{ alive: false }, 'mock app lost'],
    [{ readable: false }, undefined],
  ] as const) {
    const world = Object.assign(mockWorld(), change);
    const said = await inMock(repairDown, world).catch((error: Error) => error.message);
    assert.deepEqual([said, launches, world.starts], [answer, 0, 0]);
  }
  // The app goes away between its last proof and the spawn.
  const leaving = mockWorld();
  let proofs = 0;
  const prove = leaving.prove;
  leaving.prove = async () => {
    const identity = await prove();
    leaving.alive = ++proofs < 2;
    return identity;
  };
  await assert.rejects(inMock(repairDown, leaving), { message: 'mock app lost' });
  assert.deepEqual([launches, leaving.starts], [0, 0]);

  for (failLaunch of [false, true]) {
    const world = mockWorld();
    launches = 0;
    launchDelayMs = 20;
    _setFastRunnerStateForTest(null);
    const repair = inMock(repairDown, world);
    while (launches === 0) await nextTurn();
    world.alive = false;
    await assert.rejects(repair, { message: 'mock app lost' });
    assert.equal(launches, 1);
  }
});

test('M4 opening the session, a runner that answers and one a containment already replaced cost a mock walk nothing', async (t) => {
  const world = Object.assign(mockWorld(), { starts: 1 });
  await inMock(async () => {
    await completeContainment(t);
    assert.equal(world.starts, 2);
    const recovery = createRunnerRecovery({
      appProcess: async () => 41,
      runner: async (relaunch) =>
        relaunch
          ? ((await repairDown()) ?? 'down')
          : recoverDownFastRunner('fixture-ios', 'dev.fixture', false),
      relaunched: () => undefined,
      limit: Infinity,
    });
    assert.deepEqual([await recovery.recover(), await recovery.recover()], ['relaunched', 'alive']);
    _setFastRunnerStateForTest(null);
    // Nothing starts, so nothing is spent, however often the walk asks.
    assert.deepEqual([await recovery.recover(), await recovery.recover()], ['down', 'down']);
    assert.deepEqual([launches, world.starts], [1, 2]);
    world.starts = 1;
    assert.equal(await recovery.recover(), 'relaunched');
    _setFastRunnerStateForTest(null);
    await establishRunner(() => ensureFastRunner('fixture-ios', 'dev.fixture'));
    assert.deepEqual([launches, world.starts], [3, 2]);
  }, world);
});

for (const [caller, read] of [
  [
    'a screen read',
    async () => parseEnvelope(await createDeviceSnapshotHandler()({ action: 'snapshot' })).ok,
  ],
  ['an element lookup', async () => (await fetchFindCandidates('Save')).ok],
] as const)
  test(`M5 ${caller} that finds the runner's own app in front starts a mock walk's last runner once`, async (t) => {
    aliveReader(t);
    runnerInFront = true;
    failLaunch = true;
    const appList = Object.assign(() => assert.fail('the app list is read with a promise'), {
      [promisify.custom]: async (...command: [string, string[]]) => {
        assert.deepEqual(command.flat().slice(0, 4), ['xcrun', 'simctl', 'spawn', 'fixture-ios']);
        return { stdout: '41\t0\tUIKitApplication:dev.fixture[1]', stderr: '' };
      },
    });
    const { execFile } = childProcess;
    childProcess.execFile = appList as unknown as typeof execFile;
    syncBuiltinESMExports();
    t.after(() => {
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
      _setActiveSessionForTest(null);
    });
    const session = { name: 'mock', platform: 'ios', deviceId: 'fixture-ios' } as const;
    _setActiveSessionForTest({ ...session, appId: 'dev.fixture', openedAt: 'now' });
    const world = Object.assign(mockWorld(), { starts: 1 });
    assert.equal(await inMock(read, world), false);
    assert.deepEqual([launches, world.starts], [1, 2]);
  });
