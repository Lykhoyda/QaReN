import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runnerInstallRefusal,
  runnerStartRefusal,
} from '../../../dist/domain/runner-start-refusal.js';

const CODED = [
  'RUNNER_COMMANDS_STALE',
  'RUNNER_PROTOCOL_MISMATCH',
  'RUNNER_OWNERSHIP_MISMATCH',
  'RUNNER_INSTALL_BLOCKED',
  'ANDROID_RUNNER_MIGRATION_BLOCKED',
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

test('an install refusal names only a blocked install, a blocked migration or an unanswered Play Protect prompt', () => {
  const blocked = 'RUNNER_INSTALL_BLOCKED: fixture';
  assert.deepEqual(runnerInstallRefusal(blocked), {
    code: 'RUNNER_INSTALL_BLOCKED',
    text: blocked,
  });
  const migration = 'ANDROID_RUNNER_MIGRATION_BLOCKED: fixture';
  assert.deepEqual(runnerInstallRefusal(migration), {
    code: 'ANDROID_RUNNER_MIGRATION_BLOCKED',
    text: migration,
  });
  assert.deepEqual(runnerInstallRefusal('ANDROID_PLAY_PROTECT_PROMPT: a prompt'), {
    code: 'ANDROID_PLAY_PROTECT_PROMPT',
    text: 'a prompt',
  });
  for (const code of [
    'RUNNER_COMMANDS_STALE',
    'RUNNER_PROTOCOL_MISMATCH',
    'RUNNER_OWNERSHIP_MISMATCH',
  ])
    assert.equal(runnerInstallRefusal(`${code}: fixture`), undefined);
});
