// The interim moved-Fill rule: the wrapper's refusal of an exact input it can no longer rebind is a
// binding lost before any send, so the walker ends an iOS step Fill as moved with nothing typed.
// This file reaches the production dispatch path, which blows the wrapper's test-seam fuse for its process.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { _setActiveSessionForTest, runNative } = await import('../../dist/agent-device-wrapper.js');
const { clearRefMap } = await import('../../dist/fast-runner-ref-map.js');
const { QaDispatchContext } = await import('../../dist/domain/qa-dispatch.js');

test('an exact input that no longer rebinds loses the binding before any send', async () => {
  _setActiveSessionForTest({ platform: 'ios', deviceId: 'TEST-DEVICE', appId: 'com.test' });
  clearRefMap();
  const context = new QaDispatchContext(10, () => 1);
  try {
    await assert.rejects(
      runNative(['fill', '@e3', 'value'], { qaContext: context, exactTarget: { inputRef: '@e3' } }),
      (error: Error) => error.message === 'ACTION_CONTEXT_CHANGED',
    );
    assert.equal(context.bindingLostBeforeSend, 'no-input-at-edge');
    assert.equal(context.authorizations, 0);
  } finally {
    _setActiveSessionForTest(null);
  }
});
