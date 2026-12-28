import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSimctlBootedAll } from '../../dist/handlers/device-screenshot-raw.js';

const json = (arr) =>
  JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-0': arr } });

test('parseSimctlBootedAll: returns ALL booted udids, skips shutdown + partial entries', () => {
  const out = parseSimctlBootedAll(
    json([
      { udid: 'A', name: 'iPhone 15', state: 'Booted' },
      { udid: 'B', name: 'iPad', state: 'Shutdown' },
      { name: 'NoUdid', state: 'Booted' },
      { udid: 'C', name: 'iPhone 17', state: 'Booted' },
    ]),
  );
  assert.deepEqual(out, ['A', 'C']);
});
test('parseSimctlBootedAll: bad JSON → []', () => {
  assert.deepEqual(parseSimctlBootedAll('not json'), []);
});
