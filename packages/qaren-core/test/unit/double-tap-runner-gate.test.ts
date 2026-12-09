// DOUBLE_TAP_V1: a double tap reaches only a runner that sends both taps as one gesture.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  _setCapabilitiesForTest,
  _setFastRunnerStateForTest,
  _setFetchForTest,
  runIOS,
} from '../../dist/runners/qaren-ios-runner-client.js';
import { buildRunIOSArgs } from '../../dist/agent-device-wrapper.js';

const state = {
  schemaVersion: 1,
  pid: process.pid,
  port: 22661,
  deviceId: 'double-tap-device',
  bundleId: 'dev.fixture',
  startedAt: new Date(0).toISOString(),
  protocolVersion: 2,
} as never;

test('the double-tap press flag becomes doubleTap on the tap, beside a strict live hit', () => {
  assert.deepEqual(
    buildRunIOSArgs(['press', '10', '20', '--double-tap', '--require-live-hit'], 'dev.fixture'),
    {
      command: 'tap',
      x: 10,
      y: 20,
      requireLiveHit: true,
      doubleTap: true,
      bundleId: 'dev.fixture',
    },
  );
  assert.equal(
    'doubleTap' in buildRunIOSArgs(['press', '10', '20'], 'dev.fixture'),
    false,
    'a plain press never asks for a double tap',
  );
});

for (const capable of [false, true]) {
  test(`a double tap ${capable ? 'reaches' : 'never reaches'} a runner ${capable ? 'with' : 'without'} DOUBLE_TAP_V1`, async () => {
    _setFastRunnerStateForTest(state);
    _setCapabilitiesForTest(capable ? ['DOUBLE_TAP_V1'] : []);
    const bodies: Record<string, unknown>[] = [];
    _setFetchForTest(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ ok: true, v: 2, data: { message: 'tapped', taps: 2 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    try {
      const result = await runIOS({ command: 'tap', x: 10, y: 20, doubleTap: true });
      const envelope = JSON.parse(result.content[0]!.text);
      if (!capable) {
        assert.equal(envelope.code, 'RN_FAST_RUNNER_STALE');
        assert.equal(envelope.meta.mutation, 'none');
        assert.deepEqual(envelope.meta.missingFeatures, ['DOUBLE_TAP_V1']);
        assert.deepEqual(bodies, [], 'an older runner would send one tap, so nothing is posted');
        return;
      }
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].command, 'tap');
      assert.equal(bodies[0].doubleTap, true);
      assert.equal(envelope.data.taps, 2);
    } finally {
      _setFetchForTest(globalThis.fetch);
      _setFastRunnerStateForTest(null);
      _setCapabilitiesForTest([]);
    }
  });
}

test('a double tap on Android refuses before any runner request, since its runner would tap once', async () => {
  const { setActiveSessionInMemoryForTest, resetActiveSessionInMemoryForTest } =
    await import('../../dist/agent-device-wrapper.js');
  const { createDevicePressHandler } = await import('../../dist/handlers/device-interact.js');
  const android = await import('../../dist/runners/qaren-android-runner-client.js');
  const { QaDispatchContext } = await import('../../dist/domain/qa-dispatch.js');
  setActiveSessionInMemoryForTest({
    name: 'qa',
    platform: 'android',
    appId: 'qa.app',
    deviceId: 'qa-device',
  });
  const requests: string[] = [];
  android._setFetchForTest(async (url) => {
    requests.push(String(url));
    return Response.json({ ok: true, data: { tapped: true } });
  });
  try {
    const handler = createDevicePressHandler((() => ({ isConnected: false })) as never);
    const out = await handler({
      ref: '@e3',
      doubleTap: true,
      qaContext: new QaDispatchContext(Number.MAX_SAFE_INTEGER, () => 1),
    } as never);
    const envelope = JSON.parse(out.content[0]!.text);
    assert.equal(envelope.code, 'DOUBLE_TAP_UNSUPPORTED');
    assert.equal(envelope.meta.mutation, 'none');
    assert.deepEqual(requests, []);
  } finally {
    android._setFetchForTest(globalThis.fetch);
    resetActiveSessionInMemoryForTest();
  }
});
