// QARE-1752: a settle read's reply becomes a screen the early Wait can judge. The replies are the recorded
// runner goldens. They are older than some fields the join needs, so each test adds exactly those: the process
// and nothing else on iOS; the package, depth and visibility of each node and the reply's completeness fields on
// Android. The Android half therefore proves the mapping, not the runner.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { buildAndroidProbes, buildIosProbes } from '../../../dist/lifecycle/settle.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { wordsAppeared } from '../../../dist/qa/press-retry.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { settleReadScreen } from '../../../dist/qa/walk.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest as setAndroidFetch,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  _setFastRunnerStateForTest,
  _setFetchForTest as setIosFetch,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
} from '../../../dist/runners/protocol.js';
import { failResult } from '../../../dist/utils.js';

const APP = 'dev.lykhoyda.rndevagent.fixture';
type Node = Record<string, unknown> & { label?: string };

const golden = (platform: 'ios' | 'android'): { nodes: Node[] } => {
  const url = new URL(`../../fixtures/goldens/${platform}/command-snapshot.json`, import.meta.url);
  const { data } = JSON.parse(readFileSync(url, 'utf8')).payload;
  return platform === 'ios'
    ? { ...data, appProcessIdentifier: 41 }
    : {
        ...data,
        truncated: false,
        normalizationDroppedNodes: 0,
        snapshotGeneration: 1,
        keyboardVisible: false,
        nodes: data.nodes.map((n: Node) => ({
          ...n,
          packageName: APP,
          depth: 0,
          visibleToUser: true,
        })),
      };
};

afterEach(() => {
  setIosFetch(globalThis.fetch);
  setAndroidFetch(globalThis.fetch);
  _setFastRunnerStateForTest(null);
  _setAndroidRunnerStateForTest(null);
  resetActiveSessionInMemoryForTest();
});

async function heard(
  platform: 'ios' | 'android',
  data: { nodes: Node[] },
): Promise<Screen | undefined> {
  const runner = { pid: process.pid, deviceId: 'sim', bundleId: APP, startedAt: 'now' };
  _setFastRunnerStateForTest({ ...runner, port: 22088 });
  _setAndroidRunnerStateForTest({
    ...runner,
    schemaVersion: 1,
    hostPort: 23456,
    devicePort: 7100,
    protocolVersion: 2,
  });
  setActiveSessionInMemoryForTest({
    name: 'settle-read',
    platform,
    deviceId: 'sim',
    appId: APP,
    openedAt: 'now',
  });
  const answer = async (url: unknown) =>
    Response.json(
      String(url).endsWith('/health')
        ? {
            ok: true,
            protocolVersion: 2,
            commands: platform === 'ios' ? REQUIRED_IOS_COMMANDS : REQUIRED_ANDROID_COMMANDS,
            capabilities: [
              ...(platform === 'ios' ? REQUIRED_IOS_FEATURES : REQUIRED_ANDROID_FEATURES),
              'PLATFORM_PRESENCE_V2',
              'QA_READ_ONLY_V1',
            ],
          }
        : { ok: true, v: 2, data },
    );
  setIosFetch(answer as typeof fetch);
  setAndroidFetch(answer as typeof fetch);
  let screen: Screen | undefined;
  let reads = 0;
  class Hearing extends QaDispatchContext {
    override async onSettleRead(read: unknown): Promise<void> {
      reads += 1;
      screen = await settleReadScreen(read as never, { appId: APP, releaseApp: false });
    }
  }
  const context = new Hearing(60_000, () => 0);
  context.authorize();
  const build = platform === 'ios' ? buildIosProbes : buildAndroidProbes;
  assert.equal(typeof (await build(APP, context).snapshotHash()), 'string');
  assert.equal(reads, 1);
  return screen;
}

for (const [platform, words] of [
  ['ios', 'bottom taps: 0'],
  ['android', 'count: 0'],
] as const)
  test(`AD1: a recorded ${platform} settle read is a complete app screen that shows new words`, async () => {
    const reply = golden(platform);
    const seen = (await heard(platform, reply))!;
    assert.equal(seen.front, 'app');
    assert.equal(seen.captureCoverage?.native, 'complete');
    if (platform === 'ios') assert.equal(seen.elements.length, 63);
    const before = (await heard(platform, {
      ...reply,
      nodes: reply.nodes.map((n) => (n.label === words ? { ...n, label: 'Old text' } : n)),
    }))!;
    const next = parsePlan(`1. Wait for "${words}" to appear`).blocks![0].items[0];
    assert.equal(wordsAppeared(next, before, seen), true);
    assert.equal(wordsAppeared(next, seen, seen), false);
  });

test('AD1: a settle read with the developer menu open is not the app', async () => {
  const reply = golden('ios');
  const nodes = reply.nodes.map((n) =>
    n.label === 'row 1'
      ? { ...n, label: 'Copy system info' }
      : n.label === 'row 2'
        ? { ...n, label: 'Open DevTools' }
        : n,
  );
  assert.equal((await heard('ios', { ...reply, nodes }))?.front, 'dev-menu');
});

test('AD1: a settle read with the Android keyboard open still shows new words', async () => {
  const reply = golden('android');
  // The keyboard node as test/fixtures/android-hidden-input/default-join-input.json records it, below the words.
  const keyboard = {
    ...reply.nodes[0],
    index: reply.nodes.length,
    type: 'Keyboard',
    depth: 1,
    parentIndex: 0,
    rect: { x: 0, y: 1933, width: 1280, height: 883 },
    hittable: false,
    packageName: 'com.google.android.inputmethod.latin',
  };
  const open = { ...reply, keyboardVisible: true, nodes: [...reply.nodes, keyboard] };
  const seen = (await heard('android', open))!;
  assert.equal(seen?.front, 'app');
  const before = (await heard('android', {
    ...open,
    nodes: open.nodes.map((n) => (n.label === 'count: 0' ? { ...n, label: 'Old text' } : n)),
  }))!;
  const next = parsePlan('1. Wait for "count: 0" to appear').blocks![0].items[0];
  assert.equal(wordsAppeared(next, before, seen), true);
});

test('AD1: a settle read with another app over this one is no screen', async () => {
  const reply = golden('android');
  const nodes = reply.nodes.map((n) =>
    n.label === 'count: 0' ? { ...n, packageName: 'com.example.other' } : n,
  );
  assert.equal(await heard('android', { ...reply, nodes }), undefined);
});

test('AD1: a failed settle read is no screen', async () => {
  const read = failResult('snapshot unavailable');
  assert.equal(await settleReadScreen(read, { appId: APP, releaseApp: false }), undefined);
});
