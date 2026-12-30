// Source: a continued simulator check called a failed session-open process read a stopped app.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withMockWorld } from '../../../dist/domain/mock-world.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import { MockSession } from '../../../dist/qa/mock-scenario.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { openSession } from '../../../dist/qa/walk.js';
import { startFakeCDP } from '../../helpers/fake-cdp-server.js';

const appId = 'com.rndevagent.testapp';
const deviceName = 'iPhone 16';
const deviceId = randomUUID().toUpperCase();
const unread = `echo 'An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=22)' >&2
exit 22`;
const row = (pid: number | '-') =>
  `printf 'PID\\tStatus\\tLabel\\n${pid}\\t0\\tUIKitApplication:${appId}[0x1a2b][512]\\n'`;

test('a continued iOS open distinguishes an unread process list from an absent app', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-kept-ios-'));
  const cdp = await startFakeCDP(0, {
    targets: [{ id: 'app', title: appId, appId, description: appId, deviceName, vm: 'Hermes' }],
  });
  t.after(() => cdp.close());
  cdp.setResponse('Runtime.evaluate', ({ expression }: { expression: string }) => ({
    result: expression.includes('__DEV__')
      ? { type: 'string', value: 'true' }
      : { type: 'boolean', value: true },
  }));
  const path = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => {
    process.env.PATH = path;
  });
  const scenario = { v: 1, name: 'empty', nonce: '0123456789abcdef0123456789abcdef' } as const;
  const open = async (answer: string, mocked = false) => {
    writeFileSync(
      join(dir, 'xcrun'),
      `#!/bin/sh
[ "$*" = "simctl spawn ${deviceId} launchctl list" ] || exit 0
${answer}
`,
      { mode: 0o700 },
    );
    const starts: (boolean | undefined)[] = [];
    const handler = createDeviceSnapshotHandler({
      ensureIosRunner: async (_device, _app, options) => {
        starts.push(options?.attachOnly);
        return { ok: false, message: 'runner did not become ready' };
      },
      stopIosRunner: async () => {},
    });
    let close: (() => Promise<void>) | undefined;
    const session = () =>
      openSession(
        {
          platform: 'ios',
          appId,
          appRoot: dir,
          runDir: dir,
          runId: 'kept-ios',
          t0: Date.now(),
          walkBudgetMs: 10_000,
          attachBudgetMs: 8_000,
          lease: 'kept-ios:0123456789abcdef0123456789abcdef',
          plan: '1. Wait for "Home"',
          target: {
            deviceId,
            deviceName,
            metroPort: cdp.port,
            metroUrlForDevice: `http://127.0.0.1:${cdp.port}`,
            worktree: dir,
          },
          ...(mocked
            ? { appSource: 'mock' as const, mockScenario: scenario }
            : { continued: { pid: process.pid } }),
        },
        () => {},
        () => {},
        (cleanup) => {
          close = cleanup;
        },
        new ObservedPrivacy(),
        undefined,
        () => {},
        undefined,
        undefined,
        () => handler,
        async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
        // Keep the concurrent app watch independent: only the session open reads through xcrun.
        async () => process.pid,
        undefined,
        undefined,
        () => ({
          state: () => 'unavailable',
          ready: async () => false,
          read: async () => 'failed',
          stop() {},
        }),
      );
    const error = await (mocked ? withMockWorld(new MockSession(scenario), session) : session())
      .then(
        () => assert.fail('unexpected open'),
        (error) => error,
      )
      .finally(() => close?.());
    assert.deepEqual(starts, answer === row(process.pid) ? [true] : []);
    return error;
  };

  const failed = await open(unread);
  assert.equal(failed.code, 'CONTINUATION_UNPROVEN', failed.message);
  assert.deepEqual(failed.meta, { continuation: 'app_identity_unknown' });
  assert.match(failed.message, /the app's processes could not be read/);
  assert.doesNotMatch(failed.message, /not running|NSPOSIXErrorDomain/);

  const ended = await open(row('-'));
  assert.equal(ended.code, 'CONTINUATION_UNPROVEN');
  assert.deepEqual(ended.meta, { continuation: 'app_not_running' });
  assert.match(ended.message, /found none/);

  const mocked = await open(unread, true);
  assert.equal(mocked.code, 'NOT_CONNECTED');
  assert.match(mocked.message, /the app's processes could not be read/);

  // Once the app is proven alive a runner failure must stay a runner failure.
  assert.equal((await open(row(process.pid))).code, 'RN_FAST_RUNNER_DOWN');
});
