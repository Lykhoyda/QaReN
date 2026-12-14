import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReadRole } from '../../../dist/qa/fixture/read-role.js';

const snapshot = { command: 'snapshot', appBundleId: 'com.rndevagent.testapp', qaReadOnly: true };

for (const role of ['after-press', 'after-blur'] as const) {
  test(`${role}: only the selected item's first eligible snapshot carries a tag`, async () => {
    const reads = new ReadRole();
    const line = role === 'after-press' ? 13 : 16;
    reads.select({ role, line });
    for (const [at, support] of [
      [line - 1, false],
      [line, true],
    ] as const) {
      reads.enter(1, at, support);
      reads.completed(role);
      await reads.capture(role, async () => assert.equal(reads.tag(snapshot), undefined));
    }
    reads.enter(2, line, false);
    await reads.capture(role, async () => assert.equal(reads.tag(snapshot), undefined));
    reads.completed(role);
    assert.equal(reads.tag(snapshot), undefined);
    await reads.capture(role, async () => {
      await Promise.resolve();
      assert.equal(reads.tag({ ...snapshot, command: 'isWindowUpdating' }), undefined);
      assert.equal(reads.tag({ ...snapshot, qaReadOnly: false }), undefined);
      assert.deepEqual(reads.tag(snapshot), { qaReadRole: role, qaReadLine: line });
      assert.equal(reads.tag(snapshot), undefined);
    });
    reads.completed(role);
    await reads.capture(role, async () => assert.equal(reads.tag(snapshot), undefined));
  });
}

test('a wrong target cannot transfer its tag to a later capture', async () => {
  const reads = new ReadRole();
  reads.select({ role: 'after-press', line: 13 });
  reads.enter(1, 13, false);
  reads.completed('after-press');
  await reads.capture('after-press', async () =>
    assert.equal(reads.tag({ ...snapshot, appBundleId: 'com.example.fixture' }), undefined),
  );
  await reads.capture('after-press', async () => assert.equal(reads.tag(snapshot), undefined));
});

test('capturing does not postpone the caller or lend a lost parent read to support work or a retry', async () => {
  const reads = new ReadRole();
  reads.select({ role: 'after-press', line: 13 });
  reads.enter(2, 13, false);
  reads.completed('after-press');
  const order: string[] = [];
  await reads.block(async () => {
    reads.enter(3, 13, true);
    reads.completed('after-press');
    const capture = reads.capture('after-press', async () => reads.tag(snapshot));
    const observed = capture.then((tag) => {
      order.push('support');
      assert.equal(tag, undefined);
    });
    queueMicrotask(() => order.push('next'));
    await observed;
  });
  assert.equal(reads.item()?.operation, 2);
  const capture = reads.capture('after-press', async () => {
    throw new Error('reader ended before sending');
  });
  const failure = capture.catch((error) => {
    order.push('lost');
    throw error;
  });
  queueMicrotask(() => order.push('retry'));
  await assert.rejects(failure, /reader ended before sending/);
  assert.deepEqual(order, ['support', 'next', 'lost', 'retry']);
  reads.completed('after-press');
  await reads.capture('after-press', async () => assert.equal(reads.tag(snapshot), undefined));
});
