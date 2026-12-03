import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runnerInstallRefusal,
  runnerStartRefusal,
} from '../../../dist/domain/runner-start-refusal.js';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../../../src');
const read = (path: string): string => readFileSync(resolve(src, path), 'utf8');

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

test('an install refusal names only a blocked install or an unanswered Play Protect prompt', () => {
  const blocked = 'RUNNER_INSTALL_BLOCKED: fixture';
  assert.deepEqual(runnerInstallRefusal(blocked), {
    code: 'RUNNER_INSTALL_BLOCKED',
    text: blocked,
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

test('start sites read refusal codes from the domain, never a hand-written prefix check', () => {
  const pins: [string, RegExp][] = [
    ['agent-device-wrapper.ts', /msg\.startsWith\([^)]*\)?|playProtectRefusalText\(/],
    ['handlers/device-session.ts', /msg\.startsWith\([^)]*\)?|playProtectRefusalText\(/],
    [
      'runners/qaren-android-runner-client.ts',
      /\bm\.startsWith\((?!'RUNNER_PROTOCOL_MISMATCH'\))[^)]*\)?|playProtectRefusalText\(/,
    ],
  ];
  for (const [path, pattern] of pins) {
    const hit = read(path).match(pattern);
    assert.equal(
      hit?.[0],
      undefined,
      `${path} maps a refusal by hand; use runner-start-refusal.ts`,
    );
  }
});
