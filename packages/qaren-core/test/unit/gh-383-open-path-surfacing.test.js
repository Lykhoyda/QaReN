// GH #383 (Task 8 carry-forwards): RUNNER_PROTOCOL_MISMATCH and the transparent
// upgrade note must surface on EVERY entry path, not just runNative. The
// These source-text invariants ensure the default open path and its injectable
// test seam preserve the same upgrade behavior.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createDeviceSnapshotHandler } from '../../dist/handlers/device-session.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sessionSrc = readFileSync(resolve(__dirname, '../../src/handlers/device-session.ts'), 'utf8');
const wrapperSrc = readFileSync(resolve(__dirname, '../../src/agent-device-wrapper.ts'), 'utf8');

test('gh-383: iOS open path propagates ready.code (RUNNER_PROTOCOL_MISMATCH) instead of hard-coding RN_FAST_RUNNER_DOWN', () => {
  assert.match(sessionSrc, /failResult\(ready\.message, ready\.code \?\? 'RN_FAST_RUNNER_DOWN'\)/);
  assert.ok(
    !sessionSrc.includes("failResult(ready.message, 'RN_FAST_RUNNER_DOWN')"),
    'the hard-coded RN_FAST_RUNNER_DOWN mapping must be gone',
  );
});

test('gh-383: open success carries the upgrade note (iOS ready.note, Android pending note) via attachMetaNote', () => {
  assert.match(sessionSrc, /upgradeNote = ready\.note/);
  assert.match(sessionSrc, /upgradeNote = consumePendingAndroidUpgradeNote\(\)/);
  assert.match(sessionSrc, /upgradeNote \? attachMetaNote\(result, upgradeNote\) : result/);
});

test('gh-383: Android note is consumed immediately after startAndroidRunner succeeds (never left pending)', () => {
  // GH #418: the default dependency still enables the one allowed open-path
  // rebuild, and the caller consumes the note immediately after that dependency.
  assert.match(
    sessionSrc,
    /startAndroidRunner\(deviceId, appId, undefined, \{ allowArtifactRebuild: true \}\)/,
  );
  assert.match(
    sessionSrc,
    /await startAndroidRunnerFn\(deviceId, appId\);\s*\n\s*upgradeNote = consumePendingAndroidUpgradeNote\(\);/,
  );
});

test('gh-383: Android open reports a typed runner start refusal with its own code', async () => {
  for (const code of [
    'RUNNER_COMMANDS_STALE',
    'RUNNER_PROTOCOL_MISMATCH',
    'RUNNER_OWNERSHIP_MISMATCH',
  ]) {
    const open = createDeviceSnapshotHandler({
      startAndroidRunner: async () => {
        throw new Error(`${code}: fixture`);
      },
      reapAndroidRunner: async () => {},
    });
    const result = await open({
      action: 'open',
      platform: 'android',
      deviceId: 'emulator-5554',
      appId: 'com.example',
    });
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.ok, false);
    assert.equal(body.code, code);
    assert.equal(body.error, `${code}: fixture`);
  }
});

test('gh-383: runNative Android pre-flight failure consumes (discards) the pending upgrade note', () => {
  const preflight = wrapperSrc.slice(
    wrapperSrc.indexOf('await startAndroidRunner(serial, appId);'),
    wrapperSrc.indexOf('qaren-android-runner did not start'),
  );
  assert.ok(preflight.length > 0, 'pre-flight catch must be locatable');
  assert.ok(
    preflight.includes('consumePendingAndroidUpgradeNote();'),
    'the failed-start path must discard the pending note so it cannot attach to a later result',
  );
});
