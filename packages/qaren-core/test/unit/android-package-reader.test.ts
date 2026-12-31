// Invariant: adb without a serial starts a server and may read a phone the run does not own, so the
// installed-app list is read only while no device session is open, only for a page nothing else can
// place, and never for a run on an iOS simulator.
import '../helpers/private-tmp.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../dist/agent-device-wrapper.js';
import {
  clearPackageProbeCache,
  discoverExactPort,
  inferPlatforms,
} from '../../dist/cdp/discovery.js';

const bin = mkdtempSync(join(tmpdir(), 'qaren-adb-'));
const adbCalls = join(bin, 'calls');
writeFileSync(
  join(bin, 'adb'),
  `#!/bin/sh\necho "$*" >> '${adbCalls}'\nprintf 'package:com.android.settings\\npackage:com.example.shop\\n'\n`,
  { mode: 0o755 },
);

function inferShop() {
  const target = { id: '1', description: 'com.example.shop', deviceName: 'Office Phone' };
  const summary = inferPlatforms([target] as never, {
    readIOS: () => null,
    readIOSDeviceNames: () => null,
  });
  return { target: target as { platform?: string }, packages: summary.readers.androidPackages };
}

// Only the stand-in adb is on PATH: xcrun is missing, as when simctl cannot answer.
function standInAdb(t: TestContext) {
  const path = process.env.PATH;
  process.env.PATH = `${bin}:/bin`;
  rmSync(adbCalls, { force: true });
  clearPackageProbeCache();
  t.after(() => {
    process.env.PATH = path;
    resetActiveSessionInMemoryForTest();
    clearPackageProbeCache();
  });
}
const adbAsked = () => (existsSync(adbCalls) ? readFileSync(adbCalls, 'utf8') : '');

test('the Android app list is read only while no device session is open', (t) => {
  standInAdb(t);

  setActiveSessionInMemoryForTest({
    name: 'open',
    platform: 'android',
    deviceId: 'emulator-5554',
    openedAt: '2026-01-01T00:00:00.000Z',
  } as never);
  assert.equal(inferShop().packages, 'null');
  assert.equal(adbAsked(), '');

  resetActiveSessionInMemoryForTest();
  const read = inferShop();
  assert.equal(read.packages, 'nonempty');
  assert.equal(read.target.platform, 'android');
  assert.equal(adbAsked(), 'shell pm list packages\n');
});

// An iOS check started an adb server and read an attached phone's app list for a page that named its iPhone.
test('pages placed by their name, or without an app id, leave adb alone', (t) => {
  standInAdb(t);
  const summary = inferPlatforms(
    [
      { id: '1', description: 'com.example.shop', deviceName: 'iPhone 17 Pro' },
      { id: '2', description: 'com.example.shop', deviceName: 'sdk_gphone64_arm64 - 16 - API 36' },
      { id: '3', description: 'com.example.shop', deviceName: 'qa-lane' },
      { id: '4', description: 'React Native Bridgeless', deviceName: 'Office Phone' },
    ] as never,
    { readIOS: () => null, readIOSDeviceNames: () => new Set(['qa-lane']) },
  );
  assert.deepEqual(
    summary.targets.map(({ confidence }) => confidence),
    ['probed', 'probed', 'probed', 'defaulted'],
  );
  assert.equal(summary.readers.androidPackages, 'not_consumed');
  assert.equal(adbAsked(), '');
});

test('a page only the app lists can place still asks adb, and an app on both sides stays ambiguous', (t) => {
  standInAdb(t);
  const targets = ['com.example.shop', 'com.android.settings', 'com.example.other'].map(
    (description, index) => ({ id: `${index}`, description, deviceName: `Phone ${index}` }),
  ) as { platform?: string; ambiguousPlatform?: boolean }[];
  inferPlatforms(targets as never, {
    readIOS: () => new Set(['com.example.shop']),
    readIOSDeviceNames: () => null,
  });
  assert.equal(targets[0]!.ambiguousPlatform, true);
  assert.equal(targets[1]!.platform, 'android');
  assert.equal(targets[2]!.platform, 'ios');
  assert.equal(adbAsked(), 'shell pm list packages\n');
});

test('a run on an iOS simulator reads no Android app list, whatever the page is called', async (t) => {
  standInAdb(t);
  const metro = createServer((_request, response) => {
    response.end(
      JSON.stringify([
        {
          id: 'page-1',
          title: 'com.example.shop (qa-lane)',
          appId: 'com.example.shop',
          description: 'React Native Bridgeless [C++ connection]',
          deviceName: 'qa-lane',
          vm: 'Hermes',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page-1`,
        },
      ]),
    );
  });
  metro.listen(0, '127.0.0.1');
  await once(metro, 'listening');
  t.after(() => metro.close());
  const { port } = metro.address() as AddressInfo;

  const onSimulator = await discoverExactPort(port, {
    platform: 'ios',
    bundleId: 'com.example.shop',
    deviceName: 'qa-lane',
  });
  assert.equal(adbAsked(), '');
  // The same evidence as on a computer without adb, which the walk retries.
  assert.equal(onSimulator.errorCode, 'PLATFORM_TARGET_NOT_FOUND');
  assert.equal(onSimulator.inference?.readers.androidPackages, 'null');
  assert.equal(onSimulator.inference?.targets[0]?.confidence, 'defaulted');

  // Without a simulator to hold it to, the page can still be an Android phone's.
  const anyDevice = await discoverExactPort(port, {
    platform: 'ios',
    bundleId: 'com.example.shop',
  });
  assert.equal(adbAsked(), 'shell pm list packages\n');
  assert.equal(anyDevice.candidates?.[0]?.platform, 'android');
});
