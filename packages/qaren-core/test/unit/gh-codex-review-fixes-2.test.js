import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, buildFiber } from './helpers/inject-harness.js';

test('__hostKind recognizes the Android TextInput host name', () => {
  const sb = createSandbox({ fiberRoot: buildFiber({ name: 'App', children: [] }) });
  assert.equal(sb.__QAREN.__hostKind(buildFiber({ hostType: 'AndroidTextInput' })), 'textinput');
});
