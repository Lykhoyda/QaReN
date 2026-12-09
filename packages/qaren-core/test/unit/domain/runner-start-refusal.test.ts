import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runnerDeviceRefusal,
  runnerStartRefusal,
} from '../../../dist/domain/runner-start-refusal.js';

const CODED = [
  'RUNNER_COMMANDS_STALE',
  'RUNNER_PROTOCOL_MISMATCH',
  'RUNNER_OWNERSHIP_MISMATCH',
  'RUNNER_INSTALL_BLOCKED',
];

test('a runner start refusal keeps its own code and its whole message', () => {
  for (const code of CODED) {
    const message = `${code}: fixture; runner cleanup also failed: x`;
    assert.deepEqual(runnerStartRefusal(message), { code, text: message });
  }
  assert.deepEqual(runnerStartRefusal('ANDROID_PLAY_PROTECT_PROMPT: a prompt'), {
    code: 'ANDROID_PLAY_PROTECT_PROMPT',
    text: 'a prompt',
  });
  assert.equal(runnerStartRefusal('adb: device offline'), undefined);
  assert.equal(runnerStartRefusal('saw RUNNER_INSTALL_BLOCKED later'), undefined);
});

test('a device refusal names a blocked install, an unanswered Play Protect prompt or a low-memory kill', () => {
  const blocked = 'RUNNER_INSTALL_BLOCKED: fixture';
  assert.deepEqual(runnerDeviceRefusal(blocked), {
    code: 'RUNNER_INSTALL_BLOCKED',
    text: blocked,
  });
  assert.deepEqual(runnerDeviceRefusal('ANDROID_PLAY_PROTECT_PROMPT: a prompt'), {
    code: 'ANDROID_PLAY_PROTECT_PROMPT',
    text: 'a prompt',
  });
  assert.deepEqual(runnerDeviceRefusal('ANDROID_DEVICE_LOW_MEMORY: the device ran out'), {
    code: 'ANDROID_DEVICE_LOW_MEMORY',
    text: 'the device ran out',
  });
  assert.equal(runnerDeviceRefusal('saw ANDROID_DEVICE_LOW_MEMORY: later'), undefined);
  for (const code of [
    'RUNNER_COMMANDS_STALE',
    'RUNNER_PROTOCOL_MISMATCH',
    'RUNNER_OWNERSHIP_MISMATCH',
  ])
    assert.equal(runnerDeviceRefusal(`${code}: fixture`), undefined);
});
