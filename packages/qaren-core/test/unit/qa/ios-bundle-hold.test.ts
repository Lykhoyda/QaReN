// On iOS QaReN opens the debugger only once the app has run its bundle, because opening it earlier can
// crash the app. The hold is bounded, and it applies only where Metro reports that the bundle has run.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registersItsBundle } from '../../../dist/qa/ios-bundle-hold.js';
import { CDPHandshakeTimeoutError } from '../../../dist/cdp/connect.js';
import { sleep } from '../../../dist/domain/cancellation.js';
import { CLI, EXPO, HELD_APP, appFolder } from '../../helpers/app-folder.ts';
import { end, proven, secondsSince, simulator } from '../../helpers/ios-attach-simulator.ts';

const NEVER = Infinity;

test('no debugger connects before the app has run its bundle', async (t) => {
  const run = simulator(t, {
    hold: true,
    first: {
      pageAfterMs: 2_000,
      requestAfterMs: 3_000,
      builtAfterMs: 9_000,
      bundleAfterMs: 12_000,
    },
  });
  proven(await run.settle());
  assert.equal(run.app.tried.length, 1);
  assert.ok(run.app.tried[0] >= 12_000 && run.app.tried[0] <= 13_000, `${run.app.tried} ms`);
  assert.deepEqual(
    run.log.map((line) => line.replace(/ at \d+ ms/, '')),
    [
      'ios start: holding the debugger until the app has loaded its bundle',
      'ios start: the hold ended: loaded',
    ],
  );
});

test('a build longer than one listing window keeps holding and starts nothing again', async (t) => {
  const run = simulator(t, {
    hold: true,
    first: {
      pageAfterMs: 2_000,
      requestAfterMs: 3_000,
      builtAfterMs: 80_000,
      bundleAfterMs: 85_000,
    },
  });
  proven(await run.settle());
  assert.ok(run.app.tried[0] >= 85_000, `connected at ${run.app.tried[0]} ms`);
  assert.deepEqual(run.app.sent, []);
});

test('the hold ends without the registration when nothing more can come', async (t) => {
  const page = { pageAfterMs: 2_000, registeredAfterMs: NEVER };
  for (const [name, first, connectsAt] of [
    [
      'a failed build, at once',
      { ...page, requestAfterMs: 3_000, builtAfterMs: NEVER, buildFailedAfterMs: 10_000 },
      10_000,
    ],
    [
      'no bundle request, 30 s after the page was listed',
      { ...page, requestAfterMs: NEVER, builtAfterMs: NEVER },
      32_000,
    ],
    [
      'no registration line, 30 s after the build',
      { ...page, requestAfterMs: 3_000, builtAfterMs: 8_000, bundleAfterMs: 9_000 },
      38_000,
    ],
    [
      'a build that never ends, after the attach budget',
      { ...page, requestAfterMs: 3_000, builtAfterMs: NEVER },
      122_000,
    ],
  ] as const)
    await t.test(name, async (t) => {
      const run = simulator(t, { hold: true, first });
      await run.settle();
      const late = run.app.tried[0] - connectsAt;
      assert.ok(late >= 0 && late <= 1_000, `connected at ${run.app.tried[0]} ms`);
    });
});

test('an app that ends during the hold is started again and held until its own bundle has run', async (t) => {
  const run = simulator(t, {
    hold: true,
    first: { pageAfterMs: 2_000, requestAfterMs: 3_000, builtAfterMs: NEVER },
    next: {
      pageAfterMs: 2_000,
      requestAfterMs: 3_000,
      builtAfterMs: 35_000,
      bundleAfterMs: 40_000,
    },
    events: { 10_000: end },
  });
  proven(await run.settle());
  assert.equal(run.app.sent.length, 1);
  assert.ok(secondsSince(10_000, run.app.sent[0]) <= 5, `restart sent at ${run.app.sent[0]} ms`);
  assert.equal(run.app.tried.length, 1);
  assert.ok(run.app.tried[0] >= run.app.sent[0] + 40_000, `connected at ${run.app.tried[0]} ms`);
});

test('the registration of the app before the session open does not end the hold after it', async (t) => {
  let again = 0;
  const run = simulator(t, {
    hold: true,
    steps: (app) => ({
      open: async () => {
        app.end();
        await sleep(2_000);
        app.start({ pageAfterMs: 1_000, requestAfterMs: 1_000, bundleAfterMs: 20_000 });
        again = Date.now();
        await sleep(3_000);
      },
    }),
  });
  proven(await run.settle());
  assert.equal(run.app.tried.length, 2);
  assert.ok(run.app.tried[1] >= again + 20_000, `connected at ${run.app.tried[1]} ms`);
  assert.deepEqual(
    run.restarts.map(({ by }) => by),
    ['session-open'],
  );
});

test('the start after an idle relaunch is held again and gets its own attach budget', async (t) => {
  const run = simulator(t, {
    hold: true,
    first: { pageAfterMs: 2_000 },
    next: {
      pageAfterMs: 2_000,
      requestAfterMs: 3_000,
      builtAfterMs: 90_000,
      registeredAfterMs: 100_000,
      bundleAfterMs: 150_000,
    },
  });
  proven(await run.settle());
  assert.equal(run.app.sent.length, 1);
  const again = run.app.tried.find((at) => at > run.app.sent[0])!;
  assert.ok(again >= run.app.sent[0] + 100_000, `connected at ${again} ms`);
  assert.deepEqual(run.restarts, []);
});

test('the start after a relaunch for a debugger that never answered gets its own attach budget', async (t) => {
  const run = simulator(t, {
    hold: true,
    next: {
      pageAfterMs: 2_000,
      requestAfterMs: 3_000,
      builtAfterMs: 110_000,
      bundleAfterMs: 115_000,
    },
    steps: (app) => ({
      attach: async () => {
        app.tried.push(Date.now());
        if (app.sent.length === 0) throw new CDPHandshakeTimeoutError('no answer');
      },
    }),
  });
  proven(await run.settle());
  assert.equal(run.app.sent.length, 1);
  const again = run.app.tried.find((at) => at > run.app.sent[0])!;
  assert.ok(again >= run.app.sent[0] + 115_000, `connected at ${again} ms`);
  assert.deepEqual(run.restarts, []);
});

test('an unknown registration count holds nothing', async (t) => {
  const run = simulator(t, { hold: true, unreadable: ['registered'] });
  proven(await run.settle());
  assert.ok(run.app.tried[0] <= 3_000, `connected at ${run.app.tried[0]} ms`);
});

test('only an app whose Metro prints the registration line is held', () => {
  for (const [name, change, held] of [
    ['the public Test App', {}, true],
    [
      'the oldest pair',
      { 'react-native': '0.83.0', [`${EXPO} > metro`]: '0.83.2', [`${CLI} > metro`]: '0.83.2' },
      true,
    ],
    ['React Native 0.82', { 'react-native': '0.82.1' }, false],
    [
      'Metro 0.83.1 beside React Native 0.83',
      { 'react-native': '0.83.0', [`${EXPO} > metro`]: '0.83.1' },
      false,
    ],
    [
      "an older Metro that only React Native's own tool uses",
      { [`${CLI} > metro`]: '0.83.1' },
      false,
    ],
    ['an older Metro of the app itself', { metro: '0.82.5' }, false],
    ['a Metro without a version', { [`${EXPO} > metro`]: undefined }, false],
  ] as const)
    assert.equal(registersItsBundle(appFolder({ ...HELD_APP, ...change })), held, name);

  const { [`${EXPO} > metro`]: _metro, ...withoutExpoMetro } = HELD_APP;
  assert.equal(registersItsBundle(appFolder(withoutExpoMetro)), false, "Expo's Metro is not there");
  assert.equal(registersItsBundle(appFolder({})), false, 'an app without its packages');
});
