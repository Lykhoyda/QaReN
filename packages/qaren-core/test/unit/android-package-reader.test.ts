// Invariant: adb without a serial may read a phone the run does not own, so the installed-app
// list is read only while no device session is open.
import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../dist/agent-device-wrapper.js';
import { clearPackageProbeCache, inferPlatforms } from '../../dist/cdp/discovery.js';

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

test('the Android app list is read only while no device session is open', (t) => {
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
    resetActiveSessionInMemoryForTest();
    clearPackageProbeCache();
  });

  setActiveSessionInMemoryForTest({
    name: 'open',
    platform: 'android',
    deviceId: 'emulator-5554',
    openedAt: '2026-01-01T00:00:00.000Z',
  } as never);
  assert.equal(inferShop().packages, 'null');
  assert.equal(existsSync(adbCalls), false);

  resetActiveSessionInMemoryForTest();
  const read = inferShop();
  assert.equal(read.packages, 'nonempty');
  assert.equal(read.target.platform, 'android');
  assert.equal(readFileSync(adbCalls, 'utf8'), 'shell pm list packages\n');
});
