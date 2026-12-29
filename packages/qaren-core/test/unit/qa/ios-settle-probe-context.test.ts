import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { createDeviceScrollHandler } from '../../../dist/handlers/device-interact.js';
import {
  buildAndroidProbes,
  buildIosProbes,
  waitForSettle,
} from '../../../dist/lifecycle/settle.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest as setAndroidFetch,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  _setCapabilitiesForTest,
  _setFastRunnerStateForTest,
  _setFetchForTest as setIosFetch,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
} from '../../../dist/runners/protocol.js';
import { InputPrivacyRefusal, RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { hashSnapshotNodes } from '../../../dist/lifecycle/settle-hash.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const failedProbe = () =>
  Response.json({
    ok: false,
    error: { code: 'ACTION_CONTEXT_CHANGED', message: 'snapshot unavailable', mutation: 'none' },
  });

beforeEach(() => {
  _setFastRunnerStateForTest({
    port: 22088,
    pid: process.pid,
    deviceId: 'sim',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  setActiveSessionInMemoryForTest({
    name: 'settle-test',
    platform: 'ios',
    deviceId: 'sim',
    appId: 'com.test',
    openedAt: 'now',
  });
  setIosFetch(async (url) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: 2,
        commands: REQUIRED_IOS_COMMANDS,
        capabilities: [...REQUIRED_IOS_FEATURES, 'QA_READ_ONLY_V1'],
      });
    return failedProbe();
  });
});

afterEach(() => {
  setIosFetch(globalThis.fetch);
  setAndroidFetch(globalThis.fetch);
  _setFastRunnerStateForTest(null);
  _setCapabilitiesForTest([]);
  _setAndroidRunnerStateForTest(null);
  resetActiveSessionInMemoryForTest();
});

async function failedIosSettle(context: QaDispatchContext) {
  let now = 0;
  return waitForSettle({
    platform: 'ios',
    capabilities: [],
    probes: {
      ...buildIosProbes('com.test', context),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  });
}

test('failed iOS settle probes time out without refusing an acknowledged dispatch', async () => {
  const context = new QaDispatchContext(10_000, () => 0);
  context.authorize();
  const outcome = await failedIosSettle(context);
  assert.equal(outcome.method, 'timeout');
  assert.equal(outcome.settled, false);
  assert.equal(outcome.hierarchyChanged, undefined);
  assert.equal(context.refusal, undefined);
  assert.equal(context.authorizations, 1);
  context.assertComplete();
});

for (const readable of [true, false]) {
  test(`after-capture ${readable ? 'passes' : 'refuses'} after an acknowledged tap with failed settle probes`, async () => {
    const after = screen([element('@saved', 'Saved')]);
    if (!readable) after.coverage = { native: 'incomplete', react: 'complete' };
    const f = walker(
      [screen([element('@save', 'Save')]), after],
      scriptedJudge(() => ({})),
    );
    let sends = 0;
    f.deps.press = async (_ref, context) => {
      context.authorize();
      sends++;
      await failedIosSettle(context);
      return { ok: true, proven: false };
    };
    const result = await runPlan(parsePlan('1. Tap "Save"').blocks!, f.deps);
    assert.equal(result.verdict, readable ? 'PASS' : 'FAIL');
    if (!readable) assert.match(result.failure!.seen, /SCREEN_EVIDENCE_INCOMPLETE/);
    assert.doesNotMatch(JSON.stringify(result), /ACTION_OUTCOME_UNCERTAIN/);
    assert.equal(sends, 1);
    assert.equal(f.captures(), 2);
  });
}

test('a refused iOS swipe response still raises ACTION_OUTCOME_UNCERTAIN', async () => {
  const f = walker(
    [screen([])],
    scriptedJudge(() => ({})),
  );
  let sends = 0;
  setIosFetch(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: 2,
        commands: REQUIRED_IOS_COMMANDS,
        capabilities: REQUIRED_IOS_FEATURES,
      });
    assert.equal(JSON.parse(String(init?.body)).command, 'drag');
    sends++;
    return Response.json({ ok: false, error: { code: 'DRAG_FAILED', message: 'drag refused' } });
  });
  const scroll = createDeviceScrollHandler();
  f.deps.scroll = async (direction, context) => {
    await scroll({ direction, qaContext: context });
    assert.fail('refused swipe must throw');
  };
  const result = await runPlan(parsePlan('1. Scroll down').blocks!, f.deps);
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.failure!.seen, /ACTION_OUTCOME_UNCERTAIN/);
  assert.equal(sends, 1);
  assert.equal(f.captures(), 1);
});

test('Android settle probes retain dispatch-context invalidation on host-port changes', async () => {
  const state = {
    schemaVersion: 1,
    hostPort: 23456,
    devicePort: 7100,
    pid: process.pid,
    startedAt: 'now',
    protocolVersion: 1,
  };
  _setAndroidRunnerStateForTest(state);
  setAndroidFetch(async () => assert.fail('changed host port must not receive a probe'));
  const context = new QaDispatchContext(10_000, () => 0);
  context.authorize();
  const probes = buildAndroidProbes('com.test', context);
  _setAndroidRunnerStateForTest({ ...state, hostPort: 29999 });
  assert.equal(await probes.snapshotHash(), null);
  assert.throws(() => context.assertComplete(), { code: 'ACTION_CONTEXT_CHANGED' });
  assert.equal(context.authorizations, 1);
});

const label = {
  depth: 0,
  index: 0,
  type: 'StaticText',
  label: 'Reminders',
  identifier: 'list',
  rect: { x: 21, y: 151, width: 360, height: 30 },
};

const health = (platform: 'ios' | 'android') =>
  Response.json({
    ok: true,
    protocolVersion: 2,
    commands: platform === 'ios' ? REQUIRED_IOS_COMMANDS : REQUIRED_ANDROID_COMMANDS,
    capabilities: [
      ...(platform === 'ios' ? REQUIRED_IOS_FEATURES : REQUIRED_ANDROID_FEATURES),
      'PLATFORM_PRESENCE_V2',
      'QA_READ_ONLY_V1',
    ],
  });

// The runner answers every snapshot with one label; `settle` returns what the settle asked, hashed and decided.
function answering(platform: 'ios' | 'android') {
  const requests: Record<string, unknown>[] = [];
  const answer = async (url: unknown, init?: { body?: unknown }) => {
    if (String(url).endsWith('/health')) return health(platform);
    const { commandId: _random, ...body } = JSON.parse(String(init?.body));
    requests.push(body);
    return Response.json({ ok: true, data: { nodes: [label] } });
  };
  setIosFetch(answer as typeof fetch);
  setAndroidFetch(answer as typeof fetch);
  if (platform === 'android')
    _setAndroidRunnerStateForTest({
      schemaVersion: 1,
      hostPort: 23456,
      devicePort: 7100,
      pid: process.pid,
      deviceId: 'sim',
      bundleId: 'com.test',
      startedAt: 'now',
      protocolVersion: 2,
    });
  const build = platform === 'ios' ? buildIosProbes : buildAndroidProbes;
  return async (context: QaDispatchContext) => {
    requests.length = 0;
    context.authorize();
    let now = 0;
    const hashes: (string | null)[] = [];
    const probes = build('com.test', context);
    const outcome = await waitForSettle({
      platform,
      capabilities: [],
      initialSnapshotHash: 'before',
      probes: {
        ...probes,
        snapshotHash: async () => {
          const hash = await probes.snapshotHash();
          hashes.push(hash);
          return hash;
        },
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    context.assertComplete();
    return { requests: [...requests], hashes, outcome };
  };
}

class Listening extends QaDispatchContext {
  readonly heard: string[] = [];
  override async onSettleRead(read: unknown): Promise<void> {
    this.heard.push(JSON.stringify(read));
  }
}

// QARE-1752: hearing the settle reads adds no device read and cannot change the settle.
for (const platform of ['ios', 'android'] as const) {
  test(`S1: ${platform} settle asks and decides the same whether its reads are heard, ignored or fail in the hearer`, async () => {
    const settle = answering(platform);
    const plain = await settle(new QaDispatchContext(10_000, () => 0));
    assert.ok(plain.requests.length >= 2);
    assert.ok(plain.hashes.every((hash) => typeof hash === 'string'));
    assert.equal(plain.outcome.hierarchyChanged, true);

    const listening = new Listening(10_000, () => 0);
    assert.deepEqual(await settle(listening), plain);
    assert.equal(listening.heard.length, plain.requests.length);
    assert.ok(listening.heard.every((read) => read.includes(label.label)));

    let calls = 0;
    class Failing extends QaDispatchContext {
      override async onSettleRead(): Promise<void> {
        calls += 1;
        throw new Error('conversion failed');
      }
    }
    assert.deepEqual(await settle(new Failing(10_000, () => 0)), plain);
    assert.equal(calls, plain.requests.length);
  });

  test(`S2: ${platform} settle stops on a privacy refusal raised while a read is heard`, async () => {
    const settle = answering(platform);
    class Refusing extends QaDispatchContext {
      override async onSettleRead(): Promise<void> {
        hashSnapshotNodes([{ ...label, ref: '@e0', identifier: 'SentinelValue' }]);
      }
    }
    await withInputs(new RunInputs({ PASSWORD: 'SentinelValue' }, ['PASSWORD']), () =>
      assert.rejects(settle(new Refusing(10_000, () => 0)), InputPrivacyRefusal),
    );
  });
}

// An Android screen on a virtual clock, with the timing of a real emulator run: the settle starts 348 ms after the
// send and a reading takes 300 ms and shows the screen as it was when it began. As on the device, a wait for a
// window update notices only one that comes while it runs.
async function androidSettle(
  watched: boolean,
  message?: { drawn: number; gone: number },
  redrawEvery?: number,
) {
  answering('android');
  let now = 348;
  let reads = 0;
  const app = (text: string) => ({ ...label, label: text, packageName: 'com.test' });
  setAndroidFetch((async (url: unknown, init?: { body?: unknown }) => {
    if (String(url).endsWith('/health')) return health('android');
    const body = JSON.parse(String(init?.body)) as { command: string; timeoutMs?: number };
    if (body.command === 'snapshot') {
      reads += 1;
      const open = message !== undefined && now >= message.drawn && now < message.gone;
      now += 300;
      return Response.json({ ok: true, data: { nodes: [app(open ? 'Reminder set' : 'Home')] } });
    }
    const end = now + body.timeoutMs!;
    const updates = message ? [message.drawn, message.gone] : [];
    if (redrawEvery && now >= 498) updates.push(now + redrawEvery);
    const next = updates.filter((at) => at >= now && at < end).sort((a, b) => a - b)[0];
    now = next ?? end;
    return Response.json({ ok: true, data: { updating: next !== undefined } });
  }) as typeof fetch);
  class Watching extends Listening {
    override get settleReadsWatched(): boolean {
      return watched;
    }
  }
  const context = new Watching(10_000, () => 0);
  context.authorize();
  const outcome = await waitForSettle({
    platform: 'android',
    capabilities: ['WINDOW_UPDATE'],
    initialSnapshotHash: hashSnapshotNodes([app('Home')]),
    probes: {
      ...buildAndroidProbes('com.test', context),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  });
  context.assertComplete();
  return { outcome, reads, heard: context.heard.some((read) => read.includes('Reminder set')) };
}

for (const stays of [930, 2_000]) {
  test(`S3: a message of ${stays} ms that Android draws during the first settle reading is still read`, async () => {
    const { outcome, heard } = await androidSettle(true, { drawn: 600, gone: 600 + stays });
    assert.equal(outcome.method, 'window-gate');
    assert.equal(heard, true);
    assert.equal(outcome.hierarchyChanged, true);
  });
}

test('S4: a watched Android Tap without effect takes at most four more readings, another Tap none', async () => {
  const quiet = await androidSettle(true);
  assert.equal(quiet.outcome.hierarchyChanged, false);
  assert.equal(quiet.reads, 4);
  assert.equal((await androidSettle(true, undefined, 50)).reads, 5);
  assert.equal((await androidSettle(false)).reads, 1);
  assert.equal((await androidSettle(false, undefined, 50)).reads, 2);
});
