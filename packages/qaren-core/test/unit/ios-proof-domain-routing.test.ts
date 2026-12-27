import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { reapStaleFastRunner } from '../../dist/runners/qaren-ios-runner-client.js';

const IOS_UDID = 'B5E71CBD-D1F7-46C6-944C-28FF15F773B4';

test('an expired deadline skips grace and still settles runner cleanup', async () => {
  const controller = new AbortController();
  controller.abort(new Error('deadline'));
  const signals: string[] = [];
  let probes = 0;
  let killSettled = false;
  let cleared = false;
  await reapStaleFastRunner({
    signal: controller.signal,
    getState: () => ({
      pid: 123,
      port: 456,
      deviceId: IOS_UDID,
      processBirth: 'birth',
      instanceId: 'instance',
    }),
    probeProcessBirth: () => {
      probes += 1;
      return probes < 3 || !killSettled
        ? { status: 'present', birth: { pid: 123, token: 'birth' } }
        : { status: 'absent' };
    },
    sendSignal: (_pid, signal) => signals.push(signal),
    sleep: async (ms) => {
      if (ms === 50) killSettled = true;
      else await new Promise<void>(() => {});
    },
    clearState: () => {
      cleared = true;
    },
  });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(cleared, true);
});
