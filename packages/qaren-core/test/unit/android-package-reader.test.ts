// Invariant: adb starts a server and, unless ANDROID_SERIAL names a device, may read a phone the run does
// not own. So the installed-app list is read only while no device session is open, only for a page that
// nothing else can place and that can be an Android app's, and never for a run on an iOS simulator.
import '../helpers/private-tmp.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../dist/agent-device-wrapper.js';
import {
  clearPackageProbeCache,
  discover,
  discoverExactPort,
  inferPlatforms,
} from '../../dist/cdp/discovery.js';
import { startFakeCDP } from '../helpers/fake-cdp-server.js';
import { refusesAnotherFolder, standIn } from '../helpers/stand-in.ts';

const bin = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-adb-')));
const adbCalls = join(bin, 'calls');
standIn(
  join(bin, 'adb'),
  [adbCalls],
  `echo "$*" >> '${adbCalls}'\nprintf 'package:com.android.settings\\npackage:com.example.shop\\n'`,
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

// Rule for this repository's tests: a stand-in writes only into its own folder.
test('the stand-in adb refuses to write into another folder', (t) => {
  refusesAnotherFolder(t, join(bin, 'adb'), ['devices'], adbCalls);
});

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

test('pages placed by their name, or that no Android app can have, leave adb alone', (t) => {
  standInAdb(t);
  const summary = inferPlatforms(
    [
      { id: '1', description: 'com.example.shop', deviceName: 'iPhone 17 Pro' },
      { id: '2', description: 'com.example.shop', deviceName: 'sdk_gphone64_arm64 - 16 - API 36' },
      { id: '3', description: 'com.example.shop', deviceName: 'qa-lane' },
      { id: '4', description: 'React Native Bridgeless', deviceName: 'Office Phone' },
      { id: '5', description: 'com.my-app.shop', deviceName: 'Office Phone' },
      { id: '6', description: 'com.my-app.other', deviceName: 'Office Phone' },
    ] as never,
    {
      readIOS: () => new Set(['com.my-app.shop']),
      readIOSDeviceNames: () => new Set(['qa-lane']),
    },
  );
  assert.deepEqual(
    summary.targets.map(({ confidence }) => confidence),
    ['probed', 'probed', 'probed', 'defaulted', 'probed', 'defaulted'],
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

test('a run on an iOS simulator is placed by its name alone, not by an app list', async (t) => {
  standInAdb(t);
  // Another simulator, which has the same app, is the only one simctl lists.
  const simulators = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-simctl-')));
  t.after(() => rmSync(simulators, { recursive: true, force: true }));
  const booted = { devices: { iOS: [{ udid: 'SIM-2', name: 'other-lane', state: 'Booted' }] } };
  standIn(
    join(simulators, 'xcrun'),
    [],
    `case "$*" in
  "simctl list devices booted -j") echo '${JSON.stringify(booted)}' ;;
  "simctl listapps SIM-2") printf '{\\n    "com.example.shop" =     {\\n' ;;
  *) exit 1 ;;
esac`,
  );
  process.env.PATH = `${simulators}:${process.env.PATH}`;
  // The general search looks at Metro's usual ports too, where another run's Metro may answer.
  const ports = process.env.RN_CDP_DISCOVERY_PORTS;
  process.env.RN_CDP_DISCOVERY_PORTS = '';
  t.after(() => {
    if (ports === undefined) delete process.env.RN_CDP_DISCOVERY_PORTS;
    else process.env.RN_CDP_DISCOVERY_PORTS = ports;
  });
  const metro = await startFakeCDP(0, {
    targets: [
      {
        id: 'page-1',
        title: 'com.example.shop (qa-lane)',
        appId: 'com.example.shop',
        description: 'React Native Bridgeless [C++ connection]',
        deviceName: 'qa-lane',
        vm: 'Hermes',
      },
    ],
  });
  t.after(() => metro.close());
  const app = { platform: 'ios', bundleId: 'com.example.shop' };

  for (const search of [discoverExactPort, discover]) {
    const onSimulator = await search(metro.port, { ...app, deviceName: 'qa-lane' });
    assert.equal(onSimulator.errorCode, 'PLATFORM_TARGET_NOT_FOUND', search.name);
    assert.equal(onSimulator.candidates?.[0]?.platformInference, 'defaulted', search.name);
  }
  assert.equal(adbAsked(), '');

  // Without a simulator to hold it to, only the app lists can place the page, and both have the app.
  const anyDevice = await discoverExactPort(metro.port, app);
  assert.equal(adbAsked(), 'shell pm list packages\n');
  assert.equal(anyDevice.candidates?.[0]?.platformInference, 'ambiguous');
});
