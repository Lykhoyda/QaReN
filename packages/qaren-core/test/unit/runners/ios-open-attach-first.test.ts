import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test, type TestContext } from 'node:test';
import {
  clearActiveSession,
  ensureRunnerForCommand,
  resetActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { RunCancelledError, withCancellation } from '../../../dist/domain/cancellation.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import type { EnsureRunnerDeps, EnsureRunnerResult } from '../../../dist/agent-device-wrapper.js';
import type {
  FastRunnerLivenessDetail,
  FastRunnerStartOptions,
  RunnerStartReport,
} from '../../../dist/runners/qaren-ios-runner-client.js';

// Intent: a run's first iOS session open keeps the app in front. QaReN starts its runner attach-only
// when the app is running and two ready windows remain before the start deadline, and falls back to
// one full start.

const DEAD: FastRunnerLivenessDetail = { liveness: 'dead' };
const ALIVE: FastRunnerLivenessDetail = { liveness: 'alive' };
const MISS: FastRunnerLivenessDetail = {
  liveness: 'stale',
  staleReason: 'health',
  healthDetail: 'abort',
};
const STALE_ARTIFACT: FastRunnerLivenessDetail = {
  liveness: 'stale',
  staleReason: 'missing-commands',
  missingCommands: ['x'],
};

afterEach(() => clearActiveSession());

function ladder(
  probes: FastRunnerLivenessDetail[],
  extra: EnsureRunnerDeps = {},
  opts: {
    starts?: (RunnerStartReport | undefined)[];
    exits?: boolean;
    launches?: boolean;
    clock?: number[];
  } = {},
) {
  const calls: (FastRunnerStartOptions | undefined)[] = [];
  const events: string[] = [];
  const starts = [...(opts.starts ?? [])];
  const clock = [...(opts.clock ?? [0])];
  let launches = 0;
  const deps: EnsureRunnerDeps = {
    probe: async () => probes.shift() ?? DEAD,
    ensure: async (_device, _bundle, o) => {
      calls.push(o);
      events.push('ensure');
      if (opts.launches ?? true) launches += 1;
      return starts.shift();
    },
    launchCount: () => launches,
    prebuilt: () => true,
    adopt: () => {},
    awaitSpawnExit: async () => {
      events.push('awaitSpawnExit');
      return opts.exits ?? true;
    },
    reap: async () => {
      events.push('reap');
    },
    sleep: async () => {},
    now: () => (clock.length > 1 ? clock.shift()! : clock[0]!),
    ...extra,
  };
  return { deps, calls, events, modes: () => calls.map((c) => c?.attachOnly) };
}

// Each start's /health readings, in order; the last repeats. A stopped runner reads dead.
function healthLadder(starts: FastRunnerLivenessDetail[][]) {
  let ensures = 0;
  let stopped = false;
  let t = 0;
  const base = ladder([]);
  const { ensure, reap } = base.deps;
  const deps: EnsureRunnerDeps = {
    ...base.deps,
    attachFirst: true,
    probe: async () => {
      if (ensures === 0 || stopped) return DEAD;
      const readings = starts[ensures - 1] ?? [DEAD];
      const next = readings.length > 1 ? readings.shift()! : readings[0]!;
      // The production probe's /health timeout.
      if (next.liveness === 'stale') t += 2_000;
      return next;
    },
    ensure: async (device, bundle, o) => {
      ensures += 1;
      stopped = false;
      return ensure!(device, bundle, o);
    },
    reap: async () => {
      stopped = true;
      await reap!();
    },
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  };
  return { ...base, deps };
}

function rebuildSeams(): EnsureRunnerDeps {
  return {
    allowArtifactRebuild: true,
    acquireBuildLock: () => true,
    releaseBuildLock: () => {},
    invalidateArtifact: () => {},
    rebuildBudget: { alreadyRebuiltFor: () => false, recordRebuild: () => {} },
    pluginVersion: '9.9.9',
    markPrebuiltStale: () => {},
  };
}

const start = (deps: EnsureRunnerDeps): Promise<EnsureRunnerResult> =>
  ensureRunnerForCommand('SIM-UDID', 'com.example.app', deps);

test('R1 the first start is attach-only and a ready runner is reported as attached', async () => {
  const { deps, modes } = ladder([DEAD, ALIVE], { attachFirst: true });
  const result = await start(deps);
  assert.deepEqual(modes(), [true]);
  assert.deepEqual(result, { ok: true, attachFirst: 'attached' });
});

test('R2 an attach-only start that ends early gets one full start', async () => {
  const { deps, modes, events } = ladder([DEAD, DEAD, ALIVE], { attachFirst: true });
  const result = await start(deps);
  assert.deepEqual(modes(), [true, undefined]);
  assert.deepEqual(events, ['ensure', 'awaitSpawnExit', 'ensure']);
  assert.deepEqual(result, {
    ok: true,
    attachFirst: 'full-retry',
    note: 'runner ready after one full start (its attach-only first start was not ready)',
  });
});

test('R3 an interrupted attach-only start not seen to exit gets no second start', async () => {
  const { deps, modes } = ladder(
    [DEAD, DEAD],
    { attachFirst: true },
    { starts: [{ stage: 'xctest', waitedMs: 30_000, restart: true }], exits: false },
  );
  const result = await start(deps);
  assert.deepEqual(modes(), [true]);
  assert.ok(!result.ok, JSON.stringify(result));
  assert.equal(result.code, 'RN_FAST_RUNNER_START_TIMEOUT');
  assert.equal(result.settled, false);
});

test('R4 when both starts fail there is no third, and the refusal says a retry ran', async () => {
  const { deps, modes } = ladder([DEAD, DEAD, DEAD], { attachFirst: true });
  const result = await start(deps);
  assert.deepEqual(modes(), [true, undefined]);
  assert.ok(!result.ok, JSON.stringify(result));
  assert.ok(result.message.includes('one internal retry included'), result.message);
  assert.ok(!('attachFirst' in result));
});

test('R11 an attach-only start that ends with under one window left gets no second start', async () => {
  const { deps, modes, events } = ladder(
    [DEAD, DEAD],
    { attachFirst: true, readyDeadline: 90_000 },
    {
      starts: [
        { stage: 'listener', testStartMs: 60_000, waitedMs: 88_000, restart: true, ended: true },
      ],
      clock: [88_000],
    },
  );
  const result = await start(deps);
  assert.deepEqual(modes(), [true]);
  assert.deepEqual(events, ['ensure'], 'no exit wait');
  assert.ok(!result.ok, JSON.stringify(result));
  assert.equal(result.code, 'RN_FAST_RUNNER_START_TIMEOUT');
  assert.equal(result.settled, false);
  assert.ok(!('attachFirst' in result));
});

test('R12 an attach-only runner that never answers its health check is stopped, then started in full', async () => {
  const { deps, modes, events } = healthLadder([[MISS], [ALIVE]]);
  const result = await start(deps);
  assert.deepEqual(events, ['ensure', 'reap', 'awaitSpawnExit', 'ensure']);
  assert.deepEqual(modes(), [true, undefined]);
  assert.deepEqual(result, {
    ok: true,
    attachFirst: 'full-retry',
    note: 'runner ready after one restart (its first start did not answer its health check)',
  });
});

test('R13 an attach-only runner that misses one health check and then answers is attached', async () => {
  const { deps, modes, events } = healthLadder([[MISS, MISS, ALIVE]]);
  const result = await start(deps);
  assert.deepEqual(modes(), [true]);
  assert.deepEqual(events, ['ensure'], 'not stopped');
  assert.deepEqual(result, { ok: true, attachFirst: 'attached' });
});

test('R14 a rebuild after an attach-only start is a full start and reports no outcome', async () => {
  const { deps, calls } = ladder([DEAD, STALE_ARTIFACT, ALIVE], {
    ...rebuildSeams(),
    attachFirst: true,
  });
  const result = await start(deps);
  assert.deepEqual(calls, [{ attachOnly: true, restartable: true }, { forceLocalBuild: true }]);
  assert.ok(result.ok, JSON.stringify(result));
  assert.match(result.note ?? '', /^runner artifact rebuilt/);
  assert.ok(!('attachFirst' in result));
});

test('R15 a runner replaced for its protocol is still attached, with its upgrade note', async () => {
  const { deps, modes } = ladder([{ liveness: 'stale', staleReason: 'version-skew' }, ALIVE], {
    attachFirst: true,
  });
  const result = await start(deps);
  assert.deepEqual(modes(), [true]);
  assert.deepEqual(result, {
    ok: true,
    note: 'runner upgraded (protocol/version mismatch)',
    attachFirst: 'attached',
  });
});

test('G1 a strict attach-only caller keeps attach-only on both starts and gets no outcome', async () => {
  const { deps, modes } = ladder([DEAD, DEAD, ALIVE], { attachOnly: true, attachFirst: true });
  const result = await start(deps);
  assert.deepEqual(modes(), [true, true]);
  assert.deepEqual(result, {
    ok: true,
    note: 'runner ready after one first-start retry (fresh-simulator XCTest bootstrap)',
  });
});

test('G2 a runner this call did not launch is never reported as attached', async () => {
  const { deps } = ladder([DEAD, ALIVE], { attachFirst: true }, { launches: false });
  assert.deepEqual(await start(deps), { ok: true });
});

test('G7 a rebuild before any start ignores attachFirst', async () => {
  const { deps, calls } = ladder([STALE_ARTIFACT, ALIVE], { ...rebuildSeams(), attachFirst: true });
  const result = await start(deps);
  assert.deepEqual(calls, [{ forceLocalBuild: true }]);
  assert.ok(result.ok, JSON.stringify(result));
  assert.match(result.note ?? '', /^runner artifact rebuilt/);
  assert.ok(!('attachFirst' in result));
});

const APP = 'com.rndevagent.testapp';
type OpenArgs = Parameters<ReturnType<typeof createDeviceSnapshotHandler>>[0];

function iosOpenNotes(t: TestContext): () => string[] {
  const written: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  });
  return () =>
    written
      .join('')
      .split('\n')
      .filter((line) => line.startsWith('qaren-core: ios-open'));
}

async function openIos(
  t: TestContext,
  o: {
    ready: EnsureRunnerResult;
    running?: () => Promise<boolean>;
    args?: Partial<OpenArgs>;
  },
) {
  resetActiveSessionInMemoryForTest();
  const previous = {
    RN_DEVICE_KILL_LEGACY: process.env.RN_DEVICE_KILL_LEGACY,
    RN_IOS_FOREIGN_GUARD: process.env.RN_IOS_FOREIGN_GUARD,
  };
  process.env.RN_DEVICE_KILL_LEGACY = '0';
  process.env.RN_IOS_FOREIGN_GUARD = '0';
  const deviceId = randomUUID().toUpperCase();
  const reads: unknown[][] = [];
  const launches: unknown[][] = [];
  const launched: number[] = [];
  const starts: EnsureRunnerDeps[] = [];
  let stops = 0;
  const notes = iosOpenNotes(t);
  const handler = createDeviceSnapshotHandler({
    isAppRunning: async (...read) => {
      reads.push(read);
      return (o.running ?? (async () => true))();
    },
    ensureIosRunner: async (_device, _app, deps) => {
      starts.push(deps ?? {});
      return o.ready;
    },
    launchIosApp: async (...launch) => {
      launches.push(launch);
      return { stdout: `${APP}: 91987\n` };
    },
    stopIosRunner: async () => {
      stops += 1;
    },
    bindRunner: async () => {},
    suppressIosAutocorrect: async () => ({ warnings: [], skipped: true, meta: { timings_ms: {} } }),
  });
  try {
    const result = await handler({
      action: 'open',
      platform: 'ios',
      deviceId,
      appId: APP,
      attachOnly: false,
      attachFirst: true,
      openDeadline: performance.now() + 120_000,
      iosAppLaunched: async (pid) => void launched.push(pid),
      ...o.args,
    });
    assert.equal(starts.length, 1, 'one call to the start ladder');
    return {
      envelope: JSON.parse(result.content[0].text) as { ok: boolean; code?: string },
      deviceId,
      reads,
      launches,
      launched,
      start: starts[0]!,
      stops,
      notes: notes(),
    };
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

for (const [name, args] of [
  ['time for two windows', {}],
  ['no deadline', { openDeadline: undefined }],
] as const) {
  test(`R5 app running, ${name}: attach-first is asked for and an attached runner skips the launch`, async (t) => {
    const seen = await openIos(t, { ready: { ok: true, attachFirst: 'attached' }, args });
    assert.equal(seen.start.attachFirst, true);
    assert.equal(seen.start.attachOnly, false);
    assert.deepEqual([seen.launches, seen.launched], [[], []]);
    assert.deepEqual(seen.notes, ['qaren-core: ios-open start=attach-only']);
    assert.equal(seen.envelope.ok, true);
  });
}

test('R6 the ladder fell back: the app is launched as after any full start, and its process reported', async (t) => {
  const seen = await openIos(t, { ready: { ok: true, attachFirst: 'full-retry' } });
  assert.deepEqual(seen.launches, [[seen.deviceId, APP]]);
  assert.deepEqual(seen.launched, [91987]);
  assert.deepEqual(seen.notes, ['qaren-core: ios-open start=full reason=attach-only-not-ready']);
});

test('R7 a full start distinguishes an absent app from a failed process read', async (t) => {
  for (const [reason, running] of [
    ['app-not-running', async () => false],
    [
      'app-processes-unread',
      async () => {
        throw new Error(
          'An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=22)',
        );
      },
    ],
  ] as const) {
    const seen = await openIos(t, { ready: { ok: true }, running });
    assert.deepEqual(seen.reads, [['ios', APP, seen.deviceId]]);
    assert.equal(seen.start.attachFirst, undefined);
    assert.deepEqual(seen.launches, [[seen.deviceId, APP]]);
    assert.deepEqual(seen.notes, [`qaren-core: ios-open start=full reason=${reason}`]);
    assert.equal(seen.envelope.ok, true);
  }
});

test('R8 fewer than two windows before the start deadline: a full start with no app read', async (t) => {
  const openDeadline = performance.now() + 50_000;
  const seen = await openIos(t, { ready: { ok: true }, args: { openDeadline } });
  assert.equal(seen.start.attachFirst, undefined);
  assert.equal(seen.start.readyDeadline, openDeadline - 15_000);
  assert.deepEqual(seen.reads, []);
  assert.equal(seen.launches.length, 1);
  assert.deepEqual(seen.notes, ['qaren-core: ios-open start=full reason=short-deadline']);
});

test('R9 the ladder reports no outcome: the app is launched', async (t) => {
  const seen = await openIos(t, {
    ready: { ok: true, note: 'runner artifact rebuilt (missing commands: x)' },
  });
  assert.equal(seen.launches.length, 1);
  assert.deepEqual(seen.notes, ['qaren-core: ios-open start=full reason=other']);
});

test('R16 the app read used up the room for two windows: a full start', async (t) => {
  // 76 s less the open's 15 s tail leaves 61 s: room before the 2 s read, none after it.
  const seen = await openIos(t, {
    ready: { ok: true },
    running: () => new Promise((resolve) => setTimeout(resolve, 2_000, true)),
    args: { openDeadline: performance.now() + 76_000 },
  });
  assert.equal(seen.reads.length, 1);
  assert.equal(seen.start.attachFirst, undefined);
  assert.equal(seen.launches.length, 1);
  assert.deepEqual(seen.notes, ['qaren-core: ios-open start=full reason=short-deadline']);
});

test('R17 a failed open that tried attach-first says so and keeps the refusal and the stop', async (t) => {
  const seen = await openIos(t, { ready: { ok: false, message: 'synthetic start failure' } });
  assert.deepEqual(seen.notes, ['qaren-core: ios-open start=failed after=attach-first']);
  assert.equal(seen.stops, 1);
  assert.equal(seen.envelope.code, 'RN_FAST_RUNNER_DOWN');
  assert.deepEqual(seen.launches, []);
});

test('G3 a failed open that did not try attach-first writes no note', async (t) => {
  const seen = await openIos(t, {
    ready: { ok: false, message: 'synthetic start failure' },
    running: async () => false,
  });
  assert.deepEqual(seen.notes, []);
  assert.equal(seen.stops, 1);
  assert.equal(seen.envelope.code, 'RN_FAST_RUNNER_DOWN');
  assert.deepEqual(seen.launches, []);
});

test('G4 a strict attach-only open ignores attachFirst', async (t) => {
  const seen = await openIos(t, { ready: { ok: true }, args: { attachOnly: true } });
  assert.equal(seen.start.attachFirst, undefined);
  assert.equal(seen.start.attachOnly, true);
  assert.deepEqual(seen.launches, []);
  assert.deepEqual(seen.notes, []);
});

test('G5 an Android open ignores attachFirst', async (t) => {
  resetActiveSessionInMemoryForTest();
  const controller = new AbortController();
  const calls: string[] = [];
  const notes = iosOpenNotes(t);
  const handler = createDeviceSnapshotHandler({
    isAppRunning: async () => {
      calls.push('app-read');
      return true;
    },
    ensureIosRunner: async () => {
      calls.push('ios-runner');
      return { ok: true };
    },
    startAndroidRunner: async () => {
      calls.push('runner');
    },
    launchAndroidApp: async () => {
      calls.push('launch');
      controller.abort(new RunCancelledError());
    },
    reapAndroidRunner: async () => {
      calls.push('cleanup');
    },
    probeAndroidUi: async () => {
      throw new Error('later probe');
    },
    bindRunner: async () => {
      calls.push('bind');
    },
  });
  await assert.rejects(
    withCancellation(controller.signal, () =>
      handler({
        action: 'open',
        platform: 'android',
        appId: 'com.example.app',
        deviceId: 'device',
        attachFirst: true,
      }),
    ),
    { code: 'RUN_CANCELLED' },
  );
  assert.deepEqual(calls, ['runner', 'launch', 'cleanup']);
  assert.deepEqual(notes(), []);
});
