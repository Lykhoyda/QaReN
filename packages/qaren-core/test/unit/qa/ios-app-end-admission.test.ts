// An iOS app whose process ends while QaReN attaches is noticed within seconds, started again once,
// and named as the cause when that does not help.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AdmissionSteps } from '../../../dist/qa/admission.js';
import { HandlerError } from '../../../dist/qa/adapt.js';
import { interruptible, sleep } from '../../../dist/domain/cancellation.js';
import {
  ATTACH_MS,
  NORMAL,
  READY_MS,
  end,
  namesTheEndedApp,
  proven,
  refused,
  secondsSince,
  simulator,
  type App,
} from '../../helpers/ios-attach-simulator.ts';

test('an app that ends after its page was seen is started again once and then proven', async (t) => {
  const run = simulator(t, { events: { 3_000: end } });
  proven(await run.settle());
  assert.equal(run.app.sent.length, 1);
  assert.ok(secondsSince(3_000, run.app.sent[0]) <= 5, `restart sent at ${run.app.sent[0]} ms`);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['relaunch'],
  );
  // The first look that missed the process, at most one 500 ms interval after it ended.
  assert.ok(run.restarts[0].endedAtMs >= 3_000 && run.restarts[0].endedAtMs <= 3_500);
  assert.ok(run.elapsed() <= 15_000, `proven after ${run.elapsed()} ms`);
});

test('an app that ends again is refused within seconds and never started a second time', async (t) => {
  const run = simulator(t, { events: { 3_000: end, 8_000: end } });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.code, 'CDP_NOT_CONNECTED');
  assert.equal(error.meta.relaunches, 1);
  assert.equal(run.app.sent.length, 1);
  assert.equal(run.restarts.length, 1);
  assert.ok(secondsSince(8_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

test('another driver on the simulator blocks the restart within seconds', async (t) => {
  const run = simulator(t, {
    events: {
      3_000: (app) => {
        app.driver = 'a Maestro flow drives this simulator';
        app.end();
      },
    },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.code, 'BUSY_FOREIGN_FLOW');
  assert.equal(error.meta.relaunchBlocked, 'driver_busy');
  assert.equal(error.meta.relaunchFailed, false);
  assert.match(error.message, /a Maestro flow drives this simulator/);
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
  assert.ok(secondsSince(3_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

// The manifest check takes 3 s here, so something else can change before the restart is sent.
const slowManifest = (): Partial<AdmissionSteps> => ({
  manifest: async () => {
    await sleep(3_000);
    return { ms: 2_900, attempts: 2 };
  },
});

test('a driver that appears during the manifest check still blocks the restart', async (t) => {
  const run = simulator(t, {
    steps: slowManifest,
    events: { 3_000: end, 5_000: (app) => void (app.driver = 'a Maestro flow') },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.code, 'BUSY_FOREIGN_FLOW');
  assert.equal(error.meta.relaunchBlocked, 'driver_busy');
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
});

test('an app that something else starts during the manifest check is kept and counted', async (t) => {
  const run = simulator(t, {
    steps: slowManifest,
    events: { 3_000: end, 5_000: (app) => app.start() },
  });
  proven(await run.settle());
  assert.deepEqual(run.app.sent, []);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['outside'],
  );
});

test('without 30 s of walk left an ended app is refused at once', async (t) => {
  const run = simulator(t, {
    first: { pageAfterMs: 2_000 },
    walkMs: 45_000,
    events: { 20_000: end },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.meta.relaunches, 0);
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
  assert.ok(secondsSince(20_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

test('a kept app that ends is refused at once and never started again', async (t) => {
  const run = simulator(t, { events: { 3_000: end }, steps: () => ({ relaunch: undefined }) });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.meta.relaunches, 0);
  assert.deepEqual(run.restarts, []);
  assert.ok(secondsSince(3_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

// The baseline showed the open starting an ended app again by itself.
const openRestarts =
  (takesMs: number, startsAfterMs: number) =>
  (app: App): Partial<AdmissionSteps> => ({
    open: async () => {
      app.opened++;
      await sleep(startsAfterMs);
      if (app.pid === undefined) app.start();
      await sleep(takesMs - startsAfterMs);
    },
  });

test('an app that ends while the session opens is counted, connected again and proven', async (t) => {
  const run = simulator(t, { steps: openRestarts(5_000, 3_000), events: { 6_500: end } });
  proven(await run.settle());
  assert.equal(run.app.opened, 1);
  assert.deepEqual(run.app.sent, []);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['session-open'],
  );
  assert.ok(run.restarts[0].endedAtMs >= 6_500 && run.restarts[0].endedAtMs <= 7_000);
  assert.equal(run.app.connected.length, 2);
});

test('an open that swaps the process between two looks is counted too', async (t) => {
  const run = simulator(t, {
    steps: (app) => ({
      open: async () => {
        app.opened++;
        app.end();
        app.start();
      },
    }),
  });
  proven(await run.settle());
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['session-open'],
  );
  assert.equal(run.app.connected.length, 2);
});

test('an app that ends while the session opens and stays gone is refused', async (t) => {
  const run = simulator(t, {
    steps: () => ({ open: () => sleep(3_000) }),
    events: { 6_500: end },
  });
  namesTheEndedApp(await run.settle());
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
  assert.ok(secondsSince(6_500, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

test('an open that fails because the app ended names the app and not the runner', async (t) => {
  const run = simulator(t, {
    steps: () => ({
      open: async () => {
        await sleep(2_000);
        throw new HandlerError('RN_FAST_RUNNER_DOWN', 'the runner lost its app');
      },
    }),
    events: { 6_500: end },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.code, 'CDP_NOT_CONNECTED');
  assert.doesNotMatch(error.message, /runner/);
  assert.deepEqual(run.restarts, []);
});

test('a second end during the open interrupts it', async (t) => {
  const run = simulator(t, {
    steps: openRestarts(60_000, 3_000),
    events: { 6_500: end, 12_000: end },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.meta.relaunches, 1);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['session-open'],
  );
  assert.ok(secondsSince(12_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

// Device QA ended the app 0.2 s after the open had started it again, between two looks at the process.
for (const [name, launchesAfterMs] of [
  ['the first end was seen', 3_000],
  ['no look came between the two ends', 0],
] as const)
  test(`an app that ends as soon as the open has started it again has ended twice: ${name}`, async (t) => {
    let endedAt = 0;
    const run = simulator(t, {
      steps: (app, watch) => ({
        open: async () => {
          app.end();
          await sleep(launchesAfterMs);
          app.start();
          const pid = app.pid!;
          app.end();
          endedAt = Date.now();
          await watch.launched(pid);
          await sleep(4_000);
        },
      }),
    });
    const error = namesTheEndedApp(await run.settle());
    assert.match(error.message, /ended again after its one restart/);
    assert.equal(error.meta.relaunches, 1);
    assert.deepEqual(
      run.restarts.map(({ by, pid }) => [by, pid]),
      [['session-open', 4_001]],
    );
    assert.ok(secondsSince(endedAt, run.elapsed()) <= 2, `refused at ${run.elapsed()} ms`);
  });

test('a kept app that ends while the session opens interrupts the open', async (t) => {
  const run = simulator(t, {
    steps: () => ({ relaunch: undefined, open: () => sleep(60_000) }),
    events: { 6_500: end },
  });
  namesTheEndedApp(await run.settle());
  assert.deepEqual(run.restarts, []);
  assert.ok(secondsSince(6_500, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

test('an app that ends after the session opened is refused without a restart', async (t) => {
  const run = simulator(t, {
    steps: () => ({ prove: () => interruptible(() => new Promise(() => undefined)) }),
    events: { 9_000: end },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(run.app.opened, 1);
  assert.equal(error.meta.relaunches, 0);
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
  assert.ok(secondsSince(9_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

test('an app that never showed a page and ended gets the same one restart', async (t) => {
  const run = simulator(t, { first: {}, events: { 10_000: end, 14_000: end } });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.meta.relaunches, 1);
  assert.equal(run.app.sent.length, 1);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['relaunch'],
  );
});

// The watch cannot read the process here, so the relaunch for a missing page finds the dead app.
test('the relaunch for a missing page counts a dead app it starts again', async (t) => {
  const run = simulator(t, {
    first: {},
    events: {
      500: (app) => void (app.readable = false),
      10_000: end,
      34_000: (app) => void (app.readable = true),
      40_000: end,
    },
    next: { pageAfterMs: 20_000 },
  });
  const firstPid = run.app.pid;
  const error = namesTheEndedApp(await run.settle());
  assert.equal(run.app.sent.length, 1);
  assert.ok(run.app.sent[0] >= READY_MS);
  assert.deepEqual(
    run.restarts.map(({ by, pid }) => [by, pid]),
    [['relaunch', firstPid]],
  );
  assert.equal(error.meta.relaunches, 1);
});

// Metro answers slower than the dev client waits, which opens the 90 s patient window.
const patientManifest = (app: App): Partial<AdmissionSteps> => ({
  bundleRequested: async () => false,
  manifest: async (_deadline, retry) => {
    if (app.sent.length === 0 && app.endedAt.length === 0) {
      retry.observe({ ms: 10_000, outcome: 'timeout' });
      await sleep(10_000);
    }
    return { ms: 100, attempts: 2 };
  },
});

test('an app that ends in the patient window gets a full attach budget after its restart', async (t) => {
  const run = simulator(t, {
    first: {},
    next: {},
    steps: patientManifest,
    events: { 35_000: end },
  });
  const error = refused(await run.settle());
  assert.equal(run.app.sent.length, 1);
  assert.equal(run.restarts.length, 1);
  assert.equal(error.meta.liveness, 'alive');
  assert.equal(error.meta.bundleRequest, 'not_received');
  const after = run.elapsed() - run.app.sent[0];
  assert.ok(
    after >= ATTACH_MS && after <= ATTACH_MS + READY_MS + 1_000,
    `refused after ${after} ms`,
  );
  assert.match(error.message, /had ended once while QaReN was attaching/);
});

test('a new process id between two looks is an ended app that something else started', async (t) => {
  const run = simulator(t, {
    events: {
      3_000: (app) => {
        app.end();
        app.start();
      },
    },
  });
  proven(await run.settle());
  assert.deepEqual(run.app.sent, []);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['outside'],
  );
});

test('an ordinary relaunch whose app ended during its manifest check is the one restart', async (t) => {
  const run = simulator(t, {
    first: {},
    next: { pageAfterMs: 20_000 },
    steps: (app) => ({ ...slowManifest(), bundleRequested: async () => app.sent.length > 0 }),
    events: { 31_000: end, 40_000: end },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(run.app.sent.length, 1);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['relaunch'],
  );
  assert.ok(run.restarts[0].endedAtMs >= 31_000 && run.restarts[0].endedAtMs <= 31_500);
  assert.ok(secondsSince(40_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
  assert.equal(error.meta.relaunches, 1);
});

test('an idle relaunch whose app ended during its manifest check is the one restart', async (t) => {
  const run = simulator(t, {
    first: { pageAfterMs: 2_000 },
    steps: slowManifest,
    events: { 64_000: end },
  });
  proven(await run.settle());
  assert.equal(run.app.sent.length, 1);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['relaunch'],
  );
});

test('an app that ends in an idle relaunch after its restart is refused', async (t) => {
  const run = simulator(t, {
    next: { pageAfterMs: 2_000 },
    steps: slowManifest,
    events: { 3_000: end, 69_500: end },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(run.app.sent.length, 1);
  assert.equal(run.restarts.length, 1);
  assert.ok(secondsSince(69_500, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
  assert.equal(error.meta.relaunchFailed, false);
});

test('the idle relaunch still works after a restart for an ended app', async (t) => {
  const run = simulator(t, {
    steps: (app) => ({
      relaunch: async () => {
        app.sent.push(1);
        app.start(app.sent.length === 1 ? { pageAfterMs: 2_000 } : NORMAL);
      },
    }),
    events: { 3_000: end },
  });
  proven(await run.settle());
  assert.equal(run.app.sent.length, 2);
  assert.equal(run.restarts.length, 1);
});

test('a restart that fails is refused as such and is not recorded as a restart', async (t) => {
  const run = simulator(t, {
    steps: () => ({
      relaunch: async () => {
        throw new Error('simctl launch failed');
      },
    }),
    events: { 3_000: end },
  });
  const error = namesTheEndedApp(await run.settle());
  assert.equal(error.meta.relaunchFailed, true);
  assert.deepEqual(run.restarts, []);
  assert.match(error.message, /simctl launch failed/);
  assert.ok(secondsSince(3_000, run.elapsed()) <= 5, `refused after ${run.elapsed()} ms`);
});

test('a live app with a slow page is never started again by the watch', async (t) => {
  const run = simulator(t, { first: { pageAfterMs: 2_000, bundleAfterMs: 55_000 } });
  proven(await run.settle());
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
});

test('process reads that fail never claim an end', async (t) => {
  const run = simulator(t, {
    first: { pageAfterMs: 2_000, bundleAfterMs: 55_000 },
    events: { 500: (app) => void (app.readable = false) },
  });
  proven(await run.settle());
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
});

test('an end is confirmed only once the process can be read again', async (t) => {
  const run = simulator(t, {
    events: {
      3_000: (app) => {
        app.readable = false;
        app.end();
      },
      9_000: (app) => void (app.readable = true),
    },
  });
  proven(await run.settle());
  assert.ok(run.app.sent[0] >= 9_000 && run.app.sent[0] <= 12_500, `sent at ${run.app.sent[0]}`);
  assert.ok(run.restarts[0].endedAtMs <= 3_500);
});

test('a cancellation during the restart wins over the ended app', async (t) => {
  const run = simulator(t, {
    steps: slowManifest,
    events: { 3_000: end, 5_000: () => run.stop.begin() },
  });
  const outcome = await run.settle();
  assert.equal(outcome.proven, false);
  if (!outcome.proven) assert.equal(outcome.error.code, 'RUN_CANCELLED');
  assert.deepEqual([run.app.sent, run.restarts], [[], []]);
});
