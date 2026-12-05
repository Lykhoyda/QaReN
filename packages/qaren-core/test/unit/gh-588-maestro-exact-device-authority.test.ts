import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseMaestroDispatch } from '../../dist/handlers/maestro-dispatch.js';
import {
  shouldRejectMaestroDeviceAuthority,
  verifyMaestroDeviceAuthority,
} from '../../dist/domain/maestro-device-authority.js';

const EXACT = '5C10B45B-2065-458B-B885-0F83F49747C8';
const FOREIGN = 'A7D2C7C9-A7DE-474D-95F2-7D2DF0EE44D3';

function runnerLog(found: string, wda = found): string {
  return [
    'Single device execution mode',
    `Using specified iOS device: ${found}`,
    `Building WDA for device ${wda} (team ID: )`,
    `Starting WDA on device ${wda} (port: 8447)`,
    'Flow execution completed: 1 passed, 0 failed, 0 skipped',
  ].join('\n');
}

function fakeRunnerDispatch() {
  const dispatch = chooseMaestroDispatch({
    platform: 'ios',
    whichAdb: () => '/usr/bin/adb',
    whichMaestro: () => '/usr/bin/maestro',
    maestroRunnerPath: () => '/fake/maestro-runner',
  });
  if ('error' in dispatch) throw new Error(dispatch.error);
  return dispatch;
}

test('exact active UDID is forwarded to maestro-runner before the flow', () => {
  const runner = fakeRunnerDispatch();
  assert.deepEqual(runner.buildArgs('ios', '/tmp/flow.yaml', undefined, EXACT), [
    '--platform',
    'ios',
    '--device',
    EXACT,
    'test',
    '/tmp/flow.yaml',
  ]);
});

test('actual pinned-device log verifies exact runner and WDA identity, not requested metadata', () => {
  const exact = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(EXACT),
    requireWdaProvenance: true,
  });
  assert.equal(exact.verified, true);
  assert.equal(exact.reportedDeviceId, EXACT);
  assert.equal(exact.reason, 'exact-runner-and-wda-match');

  const autoDetected = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(EXACT).replace('Using specified iOS device:', 'Found iOS device:'),
    requireWdaProvenance: true,
  });
  assert.equal(autoDetected.verified, true);
  assert.equal(autoDetected.reportedDeviceId, EXACT);

  const wrongRunner = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(FOREIGN),
    requireWdaProvenance: true,
  });
  assert.equal(wrongRunner.verified, false);
  assert.equal(wrongRunner.reportedDeviceId, FOREIGN);
  assert.equal(wrongRunner.reason, 'reported-device-mismatch');

  const wrongWda = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(EXACT, FOREIGN),
    requireWdaProvenance: true,
  });
  assert.equal(wrongWda.verified, false);
  assert.equal(wrongWda.reason, 'wda-device-mismatch');
});

test('structured report identity fills the direct receipt only when exact and unambiguous', () => {
  const exact = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: [
      `Building WDA for device ${EXACT} (team ID: )`,
      `Starting WDA on device ${EXACT} (port: 8447)`,
    ].join('\n'),
    directReportDeviceIds: [EXACT],
    requireWdaProvenance: true,
  });
  assert.equal(exact.verified, true);
  assert.equal(exact.reportedDeviceId, EXACT);
  assert.deepEqual(exact.observedDeviceIds, [EXACT]);

  const ambiguous = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(EXACT),
    directReportDeviceIds: [EXACT, FOREIGN],
    requireWdaProvenance: true,
  });
  assert.equal(ambiguous.verified, false);
  assert.equal(ambiguous.reportedDeviceId, null);
  assert.equal(ambiguous.reason, 'reported-device-ambiguous');
  assert.deepEqual(new Set(ambiguous.observedDeviceIds), new Set([EXACT, FOREIGN]));

  const missing = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: `Starting WDA on device ${EXACT} (port: 8447)`,
    directReportDeviceIds: [],
    requireWdaProvenance: true,
  });
  assert.equal(missing.verified, false);
  assert.equal(missing.reportedDeviceId, null);
  assert.equal(missing.reason, 'reported-device-missing');
});

const ANDROID_SERIAL = 'emulator-5556';

test('an Android pinned-device receipt is direct evidence, not a missing-report refusal', () => {
  const pinned = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'android',
    requestedDeviceId: ANDROID_SERIAL,
    output: [
      'Single device execution mode',
      `Connecting to Android device: ${ANDROID_SERIAL}`,
      'Flow execution completed: 1 passed, 0 failed, 0 skipped',
    ].join('\n'),
  });
  assert.equal(pinned.verified, true);
  assert.equal(pinned.reportedDeviceId, ANDROID_SERIAL);
  assert.equal(pinned.reason, 'exact-runner-match');

  const foreign = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'android',
    requestedDeviceId: ANDROID_SERIAL,
    output: 'Connecting to Android device: emulator-5554',
  });
  assert.equal(foreign.verified, false);
  assert.equal(foreign.reason, 'reported-device-mismatch');
});

test('a warm WDA that never re-narrates its target is degraded, not refused', () => {
  const warm = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: `Using specified iOS device: ${EXACT}`,
    requireWdaProvenance: true,
  });
  assert.equal(warm.verified, true);
  assert.equal(warm.reason, 'exact-runner-match');
  assert.equal(warm.wdaProvenance, 'unavailable');

  const spelled = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: [
      `Using specified iOS device: ${EXACT}`,
      `Building WebDriverAgent for device ${EXACT}`,
    ].join('\n'),
    requireWdaProvenance: true,
  });
  assert.equal(spelled.verified, true);
  assert.equal(spelled.wdaProvenance, 'exact-match');

  const foreignWarm = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: [
      `Using specified iOS device: ${EXACT}`,
      `Building WebDriverAgent for device ${FOREIGN}`,
    ].join('\n'),
    requireWdaProvenance: true,
  });
  assert.equal(foreignWarm.verified, false);
  assert.equal(foreignWarm.reason, 'wda-device-mismatch');
});

test('UDID letter case never splits one device into ambiguous or foreign identities', () => {
  const mixedCase = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(EXACT.toLowerCase(), EXACT),
    directReportDeviceIds: [EXACT.toLowerCase()],
    requireWdaProvenance: true,
  });
  assert.equal(mixedCase.verified, true);
  assert.equal(mixedCase.reason, 'exact-runner-and-wda-match');
  assert.equal(mixedCase.observedDeviceIds.length, 1);

  const stillForeign = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(FOREIGN.toLowerCase()),
    requireWdaProvenance: true,
  });
  assert.equal(stillForeign.verified, false);
  assert.equal(stillForeign.reason, 'reported-device-mismatch');
});

test('a weak-only report identity refuses with its own diagnosable reason', () => {
  const modelName = 'iPhone-16-Pro';

  const weak = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: 'Flow execution completed: 1 passed, 0 failed, 0 skipped',
    directReportDeviceIds: [modelName],
    directReportIdentityStrength: 'weak',
    requireWdaProvenance: true,
  });
  assert.equal(weak.verified, false);
  assert.equal(weak.reason, 'reported-device-weak-identity');
  assert.equal(weak.reportedDeviceId, modelName);
  assert.equal(shouldRejectMaestroDeviceAuthority(weak), true);

  const strongForeign = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: 'Flow execution completed: 1 passed, 0 failed, 0 skipped',
    directReportDeviceIds: [FOREIGN],
    directReportIdentityStrength: 'strong',
    requireWdaProvenance: true,
  });
  assert.equal(strongForeign.reason, 'reported-device-mismatch');
  assert.equal(shouldRejectMaestroDeviceAuthority(strongForeign), true);
});

test('a weak identity that DOES match the request is not downgraded to the weak reason', () => {
  const weakButExact = verifyMaestroDeviceAuthority({
    runner: 'maestro-runner',
    platform: 'ios',
    requestedDeviceId: EXACT,
    output: runnerLog(EXACT),
    directReportDeviceIds: [EXACT],
    directReportIdentityStrength: 'weak',
    requireWdaProvenance: true,
  });
  assert.equal(weakButExact.verified, true);
  assert.equal(weakButExact.reason, 'exact-runner-and-wda-match');
});
