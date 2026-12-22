import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeviceBufferManager, makeDeviceKey } from '../../dist/ring-buffer.js';

// ── Key helper ──

test('makeDeviceKey: combines port and targetId', () => {
  assert.equal(makeDeviceKey(8081, 'page1'), '8081-page1');
});

test('makeDeviceKey: uses sentinels for null/undefined', () => {
  assert.equal(makeDeviceKey(null, null), 'noport-notarget');
  assert.equal(makeDeviceKey(undefined, undefined), 'noport-notarget');
  assert.equal(makeDeviceKey(8081, null), '8081-notarget');
  assert.equal(makeDeviceKey(null, 'page1'), 'noport-page1');
});

// ── Basic push + getLast ──

test('DeviceBufferManager: pushes to the correct device bucket', () => {
  const mgr = new DeviceBufferManager({ capacityPerDevice: 10 });
  mgr.push('ios-1', { value: 'a' });
  mgr.push('ios-1', { value: 'b' });
  mgr.push('android-1', { value: 'x' });

  assert.deepEqual(
    mgr.getLast('ios-1', 10).map((e) => e.value),
    ['a', 'b'],
  );
  assert.deepEqual(
    mgr.getLast('android-1', 10).map((e) => e.value),
    ['x'],
  );
});

test('DeviceBufferManager: getLast on unknown device returns empty array (not error)', () => {
  const mgr = new DeviceBufferManager({ capacityPerDevice: 10 });
  assert.deepEqual(mgr.getLast('never-seen', 10), []);
});

test('DeviceBufferManager: per-device capacity overflow evicts oldest within THAT device only', () => {
  const mgr = new DeviceBufferManager({ capacityPerDevice: 3 });
  for (let i = 0; i < 5; i++) mgr.push('dev-a', { i });
  mgr.push('dev-b', { x: 1 });

  assert.deepEqual(
    mgr.getLast('dev-a', 10).map((e) => e.i),
    [2, 3, 4],
  );
  assert.deepEqual(mgr.getLast('dev-b', 10), [{ x: 1 }], 'dev-b unaffected by dev-a overflow');
});

// ── maxDevices eviction ──

test('DeviceBufferManager: evicts oldest device (by last-push) when maxDevices reached', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const mgr = new DeviceBufferManager({ capacityPerDevice: 10, maxDevices: 3 });

  for (const x of [1, 2, 3]) {
    mgr.push(`d${x}`, { x });
    t.mock.timers.tick(1);
  }
  mgr.push('d4', { x: 4 });

  assert.deepEqual(
    ['d1', 'd2', 'd3', 'd4'].map((key) => mgr.size(key)),
    [0, 1, 1, 1],
    'only d1, the oldest last-push, is evicted',
  );
});

test('DeviceBufferManager: recently-pushed device survives eviction even if old', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const mgr = new DeviceBufferManager({ capacityPerDevice: 10, maxDevices: 3 });

  for (const x of [1, 2, 3]) {
    mgr.push(`d${x}`, { x });
    t.mock.timers.tick(1);
  }

  // Re-push d1 → now d2 is the oldest by last-push
  mgr.push('d1', { x: 11 });
  mgr.push('d4', { x: 4 });

  assert.deepEqual(
    mgr.getLast('d1', 10).map((e) => e.x),
    [1, 11],
    'd1 survived because of re-push',
  );
  assert.deepEqual(mgr.getLast('d2', 10), [], 'd2 evicted as new-oldest');
});

// ── getByKey ──

test('DeviceBufferManager: getByKey with indexKey scoped to one device', () => {
  const mgr = new DeviceBufferManager({
    capacityPerDevice: 10,
    indexKey: (e) => e.id,
  });
  mgr.push('d1', { id: 'req-1', url: '/users' });
  mgr.push('d2', { id: 'req-2', url: '/posts' });

  assert.equal(mgr.getByKey('d1', 'req-1')?.url, '/users');
  assert.equal(mgr.getByKey('d1', 'req-2'), undefined, "d1 does not see d2's req");
  assert.equal(mgr.getByKey('d2', 'req-2')?.url, '/posts');
});

// ── Regression: the original stale-logs-across-devices bug ──

test('DeviceBufferManager: switching device no longer leaks stale entries into the new device view', () => {
  const mgr = new DeviceBufferManager({
    capacityPerDevice: 10,
    indexKey: (e) => e.id,
  });

  // Simulate iOS session
  const iosKey = makeDeviceKey(8081, 'ios-target-1');
  mgr.push(iosKey, {
    id: 'req-old',
    method: 'GET',
    url: '/stale',
    timestamp: '2026-04-01T00:00:00Z',
  });

  // Switch to Android — different key
  const androidKey = makeDeviceKey(8081, 'android-target-1');
  mgr.push(androidKey, {
    id: 'req-new',
    method: 'GET',
    url: '/fresh',
    timestamp: '2026-04-20T00:00:00Z',
  });

  assert.deepEqual(
    mgr.getLast(androidKey, 10).map((e) => e.url),
    ['/fresh'],
    'android view contains ONLY android traffic',
  );
  assert.equal(
    mgr.getByKey(androidKey, 'req-old'),
    undefined,
    'iOS request id is invisible from android device scope',
  );
});
