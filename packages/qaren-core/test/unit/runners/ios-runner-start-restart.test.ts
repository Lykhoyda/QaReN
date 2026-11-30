import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ensureRunnerForCommand } from '../../../dist/agent-device-wrapper.js';
import { withCancellation } from '../../../dist/domain/cancellation.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import type { EnsureRunnerResult } from '../../../dist/agent-device-wrapper.js';
import type {
  FastRunnerLivenessDetail,
  FastRunnerStartOptions,
  RunnerStartReport,
} from '../../../dist/runners/qaren-ios-runner-client.js';

// AI-523: when QaReN's iOS runner start misses a stage window, QaReN waits a bounded time for
// the interrupted xcodebuild to exit and only then starts it once more, inside the open's
// deadline. Otherwise, and when the second start also misses, it refuses with
// RN_FAST_RUNNER_START_TIMEOUT naming each start's slow stage and the times it measured.

const DEAD: FastRunnerLivenessDetail = { liveness: 'dead' };
const ALIVE: FastRunnerLivenessDetail = { liveness: 'alive' };
const MISSED_XCTEST: RunnerStartReport = { stage: 'xctest', waitedMs: 30_000, restart: true };

function fixture(
  probes: FastRunnerLivenessDetail[],
  starts: (RunnerStartReport | undefined)[],
  opts: { exits?: () => boolean; clock?: number[]; readyDeadline?: number } = {},
) {
  const calls: (FastRunnerStartOptions | undefined)[] = [];
  const waits: number[] = [];
  let launches = 0;
  const clock = [...(opts.clock ?? [])];
  const deps = {
    probe: async () => probes.shift() ?? DEAD,
    ensure: async (_device: string, _bundle: string, o?: FastRunnerStartOptions) => {
      calls.push(o);
      launches += 1;
      return starts.shift();
    },
    launchCount: () => launches,
    prebuilt: () => true,
    adopt: () => {},
    awaitSpawnExit: async (graceMs: number) => {
      waits.push(graceMs);
      return opts.exits?.() ?? true;
    },
    now: () => (clock.length > 1 ? clock.shift()! : (clock[0] ?? 0)),
    readyDeadline: opts.readyDeadline,
  };
  return { deps, calls, waits };
}

function assertStartTimeout(result: EnsureRunnerResult, tail: string) {
  assert.ok(!result.ok, JSON.stringify(result));
  assert.equal(result.code, 'RN_FAST_RUNNER_START_TIMEOUT');
  assert.equal(result.settled, false);
  assert.ok(result.message.endsWith(tail), result.message);
}

test('E1 a missed first window: wait up to 30 s for its exit, then one restart that is ready', async () => {
  const { deps, calls, waits } = fixture([DEAD, DEAD, ALIVE], [MISSED_XCTEST, undefined]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.ok && /first-start retry/.test(result.note ?? ''));
  assert.deepEqual(waits, [30_000], 'the settle bound, not 5 s');
  assert.deepEqual(
    calls,
    [{ restartable: true }, {}],
    'only the first start may be ended early for the restart',
  );
});

test('E2 the interrupted start has not exited after the wait: no second start, refused by name', async () => {
  // Clock: the wait is sized at 0, starts at 0 and ends at 30 000.
  const { deps, calls } = fixture([DEAD, DEAD], [MISSED_XCTEST], {
    exits: () => false,
    clock: [0, 0, 30_000],
  });
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(calls.length, 1, 'never two drivers');
  assert.deepEqual(result, {
    ok: false,
    code: 'RN_FAST_RUNNER_START_TIMEOUT',
    settled: false,
    message:
      "QaReN's own iOS runner did not finish starting; the app and the plan are not the cause. " +
      "Start 1: XCTest had not started the runner's test after 30.0 s. " +
      'QaReN did not start it again: the interrupted start had not exited 30.0 s after its interrupt.',
  });
});

test('E3 a start that kept its time until the deadline is not waited on or started again', async () => {
  const kept: RunnerStartReport = {
    stage: 'listener',
    testStartMs: 41_000,
    waitedMs: 95_000,
    restart: false,
  };
  const { deps, calls, waits } = fixture([DEAD, DEAD], [kept]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
  assertStartTimeout(
    result,
    "Start 1: XCTest started the runner's test after 41.0 s and its listener was not ready 54.0 s later. " +
      "No time was left in this run's attach budget to start it again.",
  );
});

test('E4 both starts miss: the refusal names both stages and their times', async () => {
  const second: RunnerStartReport = {
    stage: 'listener',
    testStartMs: 12_000,
    waitedMs: 42_000,
    restart: false,
  };
  const { deps, calls } = fixture([DEAD, DEAD, DEAD], [MISSED_XCTEST, second]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(calls.length, 2, 'exactly one restart');
  assertStartTimeout(
    result,
    "Start 1: XCTest had not started the runner's test after 30.0 s. " +
      "Start 2: XCTest started the runner's test after 12.0 s and its listener was not ready 30.0 s later.",
  );
});

test('E5 the start deadline reaches both starts, and the wait leaves the second start a window', async () => {
  // Clock: the wait is sized at 46 000 (40 s left, so 10 s of wait), runs 50 000 to 50 000; 36 s remain.
  const { deps, calls, waits } = fixture([DEAD, DEAD, ALIVE], [MISSED_XCTEST, undefined], {
    readyDeadline: 86_000,
    clock: [46_000, 50_000, 50_000, 50_000],
  });
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(calls, [
    { readyDeadline: 86_000, restartable: true },
    { readyDeadline: 86_000 },
  ]);
  assert.deepEqual(waits, [10_000], 'the wait ends one window before the start deadline');
});

test('E7 no time left for the wait: refused at once, nothing waited on', async () => {
  const { deps, calls, waits } = fixture([DEAD, DEAD], [MISSED_XCTEST], {
    readyDeadline: 86_000,
    clock: [86_000],
  });
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
  assertStartTimeout(result, "No time was left in this run's attach budget to start it again.");
});

test('E12 a start that ended by itself with less than a window left is not started again', async () => {
  const ended: RunnerStartReport = {
    stage: 'xctest',
    waitedMs: 88_000,
    restart: true,
    ended: true,
  };
  const { deps, calls, waits } = fixture([DEAD, DEAD], [ended], {
    readyDeadline: 90_000,
    clock: [88_000],
  });
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(calls.length, 1, 'no second start with 2 s left');
  assert.deepEqual(waits, []);
  assertStartTimeout(
    result,
    "Start 1: XCTest had not started the runner's test after 88.0 s, when its xcodebuild ended. " +
      "No time was left in this run's attach budget to start it again.",
  );
});

test('E8 control: a start that ended early, before any window (driver exit, listener failure), keeps its one retry', async () => {
  const { deps, calls } = fixture([DEAD, DEAD, ALIVE], [undefined, undefined]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
});

test('E11 a cancel during the wait for the exit never reaches a second start', async () => {
  const controller = new AbortController();
  const reason = new Error('synthetic run stop');
  reason.name = 'AbortError';
  const { deps, calls } = fixture([DEAD, DEAD, ALIVE], [MISSED_XCTEST, undefined], {
    exits: () => {
      controller.abort(reason);
      return true;
    },
  });
  await assert.rejects(
    withCancellation(controller.signal, () =>
      ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps),
    ),
    (error: unknown) => error === reason,
  );
  assert.equal(calls.length, 1, 'no second start after the cancel');
});

function openHandler(ready: EnsureRunnerResult, stopThrows = true) {
  const seen: { stops: number; deps?: Parameters<typeof ensureRunnerForCommand>[2] } = { stops: 0 };
  const handler = createDeviceSnapshotHandler({
    isAppRunning: async () => true,
    ensureIosRunner: async (_device, _app, deps) => {
      seen.deps = deps;
      return ready;
    },
    stopIosRunner: async () => {
      seen.stops += 1;
      if (stopThrows)
        throw new Error('RUNNER_ADOPTION_REQUIRED: iOS runner initialization has not settled');
    },
  });
  return { handler, seen };
}

const openArgs = (extra: Record<string, unknown> = {}) => ({
  action: 'open' as const,
  platform: 'ios',
  deviceId: randomUUID().toUpperCase(),
  appId: 'com.example.app',
  attachOnly: true,
  ...extra,
});

test('D1 an unsettled start is not waited on again: the refusal stays RN_FAST_RUNNER_START_TIMEOUT', async () => {
  const { handler, seen } = openHandler({
    ok: false,
    code: 'RN_FAST_RUNNER_START_TIMEOUT',
    message:
      "QaReN's own iOS runner did not finish starting; the app and the plan are not the cause.",
    settled: false,
  });
  const result = await handler(openArgs());
  const body = JSON.parse(result.content[0]!.text) as { code?: string; error?: string };
  assert.equal(seen.stops, 0, 'no second 30 s wait and no RUNNER_ADOPTION_REQUIRED');
  assert.equal(body.code, 'RN_FAST_RUNNER_START_TIMEOUT');
  assert.ok(!/RUNNER_ADOPTION_REQUIRED/.test(body.error ?? ''), body.error);
});

test('D2 the open hands its runner start a deadline 15 s before its own', async () => {
  const { handler, seen } = openHandler({ ok: false, message: 'synthetic', settled: false });
  const openDeadline = performance.now() + 100_000;
  await handler(openArgs({ openDeadline }));
  assert.equal(seen.deps?.readyDeadline, openDeadline - 15_000);
});

test('D4 a tight open deadline still gives the start the window it has today', async () => {
  // 25 s to the open deadline: the start keeps all of it rather than 10 s.
  const { handler, seen } = openHandler({ ok: false, message: 'synthetic', settled: false });
  const openDeadline = performance.now() + 25_000;
  await handler(openArgs({ openDeadline }));
  assert.equal(seen.deps?.readyDeadline, openDeadline);
});

test('D3 control: a settled start failure still stops the runner as before', async () => {
  const { handler, seen } = openHandler({ ok: false, message: 'synthetic start failure' }, false);
  const result = await handler(openArgs());
  const body = JSON.parse(result.content[0]!.text) as { code?: string };
  assert.equal(seen.stops, 1);
  assert.equal(body.code, 'RN_FAST_RUNNER_DOWN');
});
