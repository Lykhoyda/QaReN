import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  ensureRunnerForCommand,
  RUNNER_HEALTH_SETTLE_MS,
} from '../../../dist/agent-device-wrapper.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import type { EnsureRunnerDeps } from '../../../dist/agent-device-wrapper.js';
import type { FastRunnerLivenessDetail } from '../../../dist/runners/qaren-ios-runner-client.js';

// AI-523: the iOS runner can print its ready line and then miss its first /health requests on a
// loaded host. QaReN asks again for a bounded settle; if the runner still does not answer, QaReN
// stops that runner, starts it once more inside the start deadline and settles that start the
// same way. Only a runner the call itself launched is waited out or stopped, and a 4xx (another
// credential) is never restarted.

const DEAD: FastRunnerLivenessDetail = { liveness: 'dead' };
const ALIVE: FastRunnerLivenessDetail = { liveness: 'alive' };
const MISS: FastRunnerLivenessDetail = {
  liveness: 'stale',
  staleReason: 'health',
  healthDetail: 'abort',
};
// The production probe's /health timeout: a request that does not answer costs this much.
const PROBE_TIMEOUT_MS = 2_000;

// Each start's /health readings, in order; the last repeats. A stopped runner reads dead.
function fixture(
  starts: FastRunnerLivenessDetail[][],
  opts: { readyDeadline?: number; launches?: boolean } = {},
) {
  const events: string[] = [];
  let t = 0;
  let launches = 0;
  let ensures = 0;
  let stopped = false;
  const read = (): FastRunnerLivenessDetail => {
    if (ensures === 0 || stopped) return DEAD;
    const readings = starts[ensures - 1] ?? [DEAD];
    return readings.length > 1 ? readings.shift()! : readings[0]!;
  };
  const deps: EnsureRunnerDeps = {
    probe: async () => {
      const next = read();
      events.push(`probe:${next.liveness}`);
      if (next.liveness === 'stale') t += PROBE_TIMEOUT_MS;
      return next;
    },
    ensure: async () => {
      events.push('ensure');
      ensures += 1;
      stopped = false;
      if (opts.launches ?? true) launches += 1;
    },
    launchCount: () => launches,
    prebuilt: () => true,
    adopt: () => {},
    awaitSpawnExit: async () => {
      events.push('awaitSpawnExit');
      return true;
    },
    reap: async () => {
      events.push('reap');
      stopped = true;
    },
    sleep: async (ms: number) => {
      t += ms;
    },
    now: () => t,
    ...(opts.readyDeadline !== undefined ? { readyDeadline: opts.readyDeadline } : {}),
  };
  return { deps, events, elapsed: () => t };
}

const count = (events: string[], name: string) => events.filter((e) => e === name).length;

test('H1 a ready runner that misses its first health check and then answers is kept', async () => {
  // The getsafe run: READY after 6.9 s, the next /health timed out.
  const { deps, events } = fixture([[MISS, MISS, ALIVE]]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.deepEqual(result, { ok: true });
  assert.equal(count(events, 'ensure'), 1, 'no restart');
  assert.equal(count(events, 'reap'), 0, 'an answering runner is not stopped');
});

test('H2 a runner that never answers within the settle is stopped and started once more', async () => {
  const { deps, events } = fixture([[MISS], [ALIVE]]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.ok && /after one restart/.test(result.note ?? ''), JSON.stringify(result));
  assert.deepEqual(
    events.filter((e) => !e.startsWith('probe')),
    ['ensure', 'reap', 'awaitSpawnExit', 'ensure'],
    'the unhealthy runner is stopped and its driver seen gone before the one restart',
  );
});

test('H3 the settle before the stop is bounded by RUNNER_HEALTH_SETTLE_MS', async () => {
  const { deps, events, elapsed } = fixture([[MISS]]);
  let reapedAt = -1;
  const reap = deps.reap!;
  deps.reap = async () => {
    reapedAt = elapsed();
    await reap();
  };
  await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(count(events, 'reap'), 1, 'one stop only');
  // The first miss costs one probe timeout; the settle then ends within one more probe.
  assert.ok(reapedAt > PROBE_TIMEOUT_MS + RUNNER_HEALTH_SETTLE_MS - 1, String(reapedAt));
  assert.ok(reapedAt <= 2 * PROBE_TIMEOUT_MS + RUNNER_HEALTH_SETTLE_MS, String(reapedAt));
});

test('H4 both starts miss their health checks: one restart, refused with the start ladder code', async () => {
  const { deps, events } = fixture([[MISS], [MISS]]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(count(events, 'ensure'), 2, 'exactly one restart');
  assert.equal(count(events, 'reap'), 1, 'the restart is left for the caller to stop');
  assert.ok(!result.ok);
  assert.equal(result.code, 'RN_FAST_RUNNER_START_TIMEOUT');
  assert.equal(result.settled, undefined, 'nothing is left starting; the caller may stop it');
  assert.match(
    result.message,
    /^QaReN's own iOS runner did not finish starting; the app and the plan are not the cause\. Start 1: it reported ready, then did not answer its health check \(abort\) for \d+\.\d s\. Start 2: it reported ready, then did not answer its health check \(abort\) for \d+\.\d s\.$/,
  );
});

test('H5 with no room for a restart the settle keeps to the deadline and nothing starts again', async () => {
  const { deps, events, elapsed } = fixture([[MISS]], {
    readyDeadline: 8_000,
  });
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(count(events, 'ensure'), 1);
  assert.equal(count(events, 'awaitSpawnExit'), 0);
  assert.ok(elapsed() <= 8_000 + PROBE_TIMEOUT_MS, String(elapsed()));
  assert.ok(!result.ok);
  assert.equal(result.code, 'RN_FAST_RUNNER_START_TIMEOUT');
  assert.ok(
    result.message.endsWith("No time was left in this run's attach budget to start it again."),
    result.message,
  );
});

test('H6 a 4xx answer is another credential and is neither waited out nor restarted', async () => {
  const forbidden: FastRunnerLivenessDetail = {
    liveness: 'stale',
    staleReason: 'health',
    healthDetail: 'http-4xx',
  };
  const { deps, events } = fixture([[forbidden]]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.ok(!result.ok);
  assert.match(result.message, /its readiness read stale \(health, http-4xx\)\. Re-run\.$/);
  assert.deepEqual(
    events.filter((e) => !e.startsWith('probe')),
    ['ensure'],
  );
});

test('H7 a runner this call did not launch is not waited out or stopped', async () => {
  const { deps, events } = fixture([[MISS]], { launches: false });
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.ok(!result.ok);
  assert.match(result.message, /its readiness read stale \(health, abort\)\. Re-run\.$/);
  assert.deepEqual(
    events.filter((e) => !e.startsWith('probe')),
    ['ensure'],
  );
});

test('H10 a runner that dies during the settle is restarted once and never logged as answering', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { deps, events } = fixture([[MISS, DEAD], [ALIVE]]);
  const result = await ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(
    events.filter((e) => !e.startsWith('probe')),
    ['ensure', 'awaitSpawnExit', 'ensure'],
  );
  const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(!lines.some((line) => /answered its health check/.test(line)), lines.join('\n'));
  assert.ok(
    lines.some((line) => /readiness read dead .* after a health miss/.test(line)),
    lines.join('\n'),
  );
});

test('H8 a cancel during the settle never stops or restarts the runner', async () => {
  const { deps, events } = fixture([[MISS]]);
  deps.sleep = async () => {
    throw new DOMException('cancelled', 'AbortError');
  };
  await assert.rejects(ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps), {
    name: 'AbortError',
  });
  assert.deepEqual(
    events.filter((e) => !e.startsWith('probe')),
    ['ensure'],
  );
});

test('H9 open refuses an unrecovered health miss with the start ladder code and stops the runner', async () => {
  const { deps } = fixture([[MISS], [MISS]]);
  let stops = 0;
  const handler = createDeviceSnapshotHandler({
    isAppRunning: async () => true,
    ensureIosRunner: (device, app, o) => ensureRunnerForCommand(device, app, { ...o, ...deps }),
    stopIosRunner: async () => {
      stops += 1;
    },
  });
  const result = await handler({
    action: 'open',
    platform: 'ios',
    deviceId: randomUUID().toUpperCase(),
    appId: 'com.example.app',
    attachOnly: true,
  });
  const body = JSON.parse(result.content[0]!.text) as { ok: boolean; code?: string };
  assert.equal(body.ok, false);
  assert.equal(body.code, 'RN_FAST_RUNNER_START_TIMEOUT');
  assert.equal(stops, 1, 'the unhealthy restart is stopped before the refusal');
});
