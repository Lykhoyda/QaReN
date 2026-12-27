import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, buildFiber, INJECTED_HELPERS } from './helpers/inject-harness.js';

test('harness: createSandbox exposes __QAREN and reads the tree', () => {
  const root = buildFiber({
    name: 'App',
    children: [{ name: 'Pressable', props: { testID: 'x', onPress() {} } }],
  });
  const s = createSandbox({ fiberRoot: root });
  assert.ok(s.__QAREN, 'sandbox exposes __QAREN');
  const r = JSON.parse(s.__QAREN.getTree({ interactiveOnly: true }));
  assert.equal(r.interactive[0].testID, 'x');
});

test('harness: buildFiber supports text and hostType nodes', () => {
  assert.equal(buildFiber({ text: 'hello' }).memoizedProps, 'hello');
  assert.equal(buildFiber({ hostType: 'RCTText' }).type, 'RCTText');
  assert.equal(typeof INJECTED_HELPERS, 'string');
});
