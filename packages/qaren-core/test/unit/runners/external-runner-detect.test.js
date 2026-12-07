import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectAndroidExternalRunner,
  probeAndroidExternalRunnerAdmission,
  probeAndroidForeignDriver,
} from '../../../dist/runners/external-runner-detect.js';

test('detectAndroidExternalRunner warns on competing uiautomator process', async () => {
  const fakeExec = async (_bin, _args, _opts) => ({
    stdout: 'shell        1234  1  uiautomator runtest upstream\n',
  });
  const warning = await detectAndroidExternalRunner(fakeExec, ['-s', 'emulator-5554']);
  assert.equal(warning.code, 'ANDROID_UIAUTOMATOR_COMPETITOR');
  assert.equal(warning.processLines.length, 1);
});

test('detectAndroidExternalRunner ignores our own runner package', async () => {
  const fakeExec = async () => ({
    stdout: 'u0_a123      2222  1  dev.lykhoyda.qaren.androidrunner\n',
  });
  const warning = await detectAndroidExternalRunner(fakeExec, ['-s', 'emulator-5554']);
  assert.equal(warning, null);
});

const PS_HEADER = 'USER PID PPID VSZ RSS WCHAN ADDR S NAME\n';
const OWN_PAIR_ROWS =
  'u0_a1 99 1 0 0 0 0 S dev.lykhoyda.qaren.androidrunner\n' +
  'u0_a1 98 1 0 0 0 0 S dev.lykhoyda.qaren.androidrunner.test\n';
const ps = (stdout) => async () => ({ stdout });

test('only the exact QaReN runner pair is excluded from the Android driver checks', async () => {
  const advisoryLookalike = 'u0_a2 77 1 0 0 0 0 S dev.lykhoyda.qaren.androidrunner.uiautomator';
  const strictLookalike = 'u0_a2 77 1 0 0 0 0 S dev.lykhoyda.qaren.androidrunner.instrument';

  assert.equal(await detectAndroidExternalRunner(ps(PS_HEADER + OWN_PAIR_ROWS)), null);
  const warning = await detectAndroidExternalRunner(
    ps(PS_HEADER + OWN_PAIR_ROWS + advisoryLookalike + '\n'),
  );
  assert.deepEqual(warning?.processLines, [advisoryLookalike]);

  assert.deepEqual(
    await probeAndroidExternalRunnerAdmission('emulator-5554', ps(PS_HEADER + OWN_PAIR_ROWS)),
    { status: 'clear' },
  );
  assert.deepEqual(
    await probeAndroidExternalRunnerAdmission(
      'emulator-5554',
      ps(PS_HEADER + OWN_PAIR_ROWS + strictLookalike + '\n'),
    ),
    { status: 'busy', matched: 'dev.lykhoyda.qaren.androidrunner.instrument' },
  );

  assert.deepEqual(
    await probeAndroidForeignDriver('emulator-5554', ps(PS_HEADER + OWN_PAIR_ROWS)),
    {
      status: 'clear',
    },
  );
  assert.deepEqual(
    await probeAndroidForeignDriver(
      'emulator-5554',
      ps(PS_HEADER + OWN_PAIR_ROWS + strictLookalike + '\n'),
    ),
    { status: 'unknown', reason: 'driver_identity_unproven' },
  );
});
