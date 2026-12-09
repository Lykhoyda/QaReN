import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearActiveSession, ensureRunnerForCommand } from '../../../dist/agent-device-wrapper.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import {
  IosRunnerSigningError,
  buildPhysicalRunner,
  buildRunnerPhysicalEnv,
  physicalDerivedDataPath,
  resolvePhysicalRunnerStartPlan,
  runnerHttpHost,
  signingFailureCause,
} from '../../../dist/runners/ios-physical-runner.js';
import {
  _setFastRunnerStateForTest,
  _setFetchForTest,
  fastHealthCheck,
  runIOS,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import { runnerStartRefusal } from '../../../dist/domain/runner-start-refusal.js';
import type { XcodebuildExit } from '../../../dist/runners/ios-physical-runner.js';
import type { FastRunnerStartOptions } from '../../../dist/runners/qaren-ios-runner-client.js';

const physical = {
  hardwareUdid: '00008130-0000000000000001',
  coredeviceId: '11111111-2222-3333-4444-555555555555',
  tunnelAddress: 'fd00::1',
  teamId: 'ABCDE12345',
  runnerBundleId: 'dev.qaren.runner.abcde12345',
  appPid: 36623,
};
const dd = '/runner/build/DerivedData-device-abcde12345';
const ONLY = 'QarenIosRunnerUITests/RunnerTests/testRunner';

test('the phone start plan builds for its team, then launches on the hardware id', () => {
  const plan = resolvePhysicalRunnerStartPlan({
    projectPath: '/runner/QarenIosRunner.xcodeproj',
    scheme: 'QarenIosRunner',
    derivedDataPath: dd,
    onlyTesting: ONLY,
    hasBuiltTestProduct: false,
    physical,
  });
  assert.deepEqual(plan, [
    {
      action: 'build-for-testing',
      args: [
        'build-for-testing',
        '-project',
        '/runner/QarenIosRunner.xcodeproj',
        '-scheme',
        'QarenIosRunner',
        '-destination',
        'generic/platform=iOS',
        '-derivedDataPath',
        dd,
        'DEVELOPMENT_TEAM=ABCDE12345',
        'RN_FAST_RUNNER_APP_BUNDLE_ID=dev.qaren.runner.abcde12345',
        '-allowProvisioningUpdates',
      ],
    },
    {
      action: 'test-without-building',
      args: [
        'test-without-building',
        '-project',
        '/runner/QarenIosRunner.xcodeproj',
        '-scheme',
        'QarenIosRunner',
        '-destination',
        'id=00008130-0000000000000001',
        '-derivedDataPath',
        dd,
        `-only-testing:${ONLY}`,
      ],
    },
  ]);
  const built = resolvePhysicalRunnerStartPlan({
    projectPath: '/runner/QarenIosRunner.xcodeproj',
    scheme: 'QarenIosRunner',
    derivedDataPath: dd,
    onlyTesting: ONLY,
    hasBuiltTestProduct: true,
    physical,
  });
  assert.deepEqual(
    built.map((step) => step.action),
    ['test-without-building'],
  );
});

test('each team keeps its own DerivedData', () => {
  assert.equal(
    physicalDerivedDataPath('/runner', 'ABCDE12345'),
    join('/runner', 'build', 'DerivedData-device-abcde12345'),
  );
});

test('the phone runner env carries the bind address, app pid and physical flag, each also for XCTest', () => {
  assert.deepEqual(buildRunnerPhysicalEnv(physical), {
    RN_FAST_RUNNER_BIND_ADDRESS: 'fd00::1',
    TEST_RUNNER_RN_FAST_RUNNER_BIND_ADDRESS: 'fd00::1',
    RN_RUNNER_APP_PID: '36623',
    TEST_RUNNER_RN_RUNNER_APP_PID: '36623',
    RN_RUNNER_PHYSICAL: '1',
    TEST_RUNNER_RN_RUNNER_PHYSICAL: '1',
  });
});

test('the runner host brackets IPv6, keeps IPv4 plain and leaves a simulator on loopback', () => {
  assert.equal(runnerHttpHost(undefined), '127.0.0.1');
  assert.equal(runnerHttpHost({ tunnelAddress: 'fd00::1' }), '[fd00::1]');
  assert.equal(runnerHttpHost({ tunnelAddress: '10.0.0.7' }), '10.0.0.7');
});

function builder(exits: XcodebuildExit[]) {
  const runs: string[][] = [];
  const removed: string[] = [];
  const build = buildPhysicalRunner({
    args: ['build-for-testing', '-project', 'p'],
    derivedDataPath: dd,
    teamId: physical.teamId,
    run: async (args) => {
      runs.push(args);
      return exits.shift() ?? assert.fail('no further xcodebuild run expected');
    },
    removeProducts: (dir) => removed.push(dir),
  });
  return { build, runs, removed };
}

const missingProfile =
  'error: Build input file cannot be found: /Users/x/Library/Developer/Xcode/UserData/Provisioning Profiles/abc.mobileprovision';

function signing(cause: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof IosRunnerSigningError);
    assert.equal(error.signingCause, cause);
    assert.match(error.message, /^IOS_RUNNER_SIGNING_FAILED: /);
    assert.match(error.message, /ABCDE12345/);
    assert.doesNotMatch(error.message, /\/Users\/|mobileprovision|error:/);
    return true;
  };
}

test('a clean build runs xcodebuild once', async () => {
  const { build, runs, removed } = builder([{ code: 0, output: '' }]);
  await build;
  assert.equal(runs.length, 1);
  assert.deepEqual(removed, []);
});

test('a missing provisioning input earns one rebuild from clean products', async () => {
  const { build, runs, removed } = builder([
    { code: 65, output: missingProfile },
    { code: 0, output: '' },
  ]);
  await build;
  assert.equal(runs.length, 2);
  assert.deepEqual(removed, [join(dd, 'Build', 'Products')]);
});

test('a second failure after the rebuild refuses as a signing failure, with no third run', async () => {
  const { build, runs, removed } = builder([
    { code: 65, output: missingProfile },
    { code: 65, output: missingProfile },
  ]);
  await assert.rejects(build, signing('profile'));
  assert.equal(runs.length, 2);
  assert.equal(removed.length, 1);
});

for (const [cause, output] of [
  ['account', 'error: No Account for Team "ABCDE12345". Add a new account in Accounts settings'],
  ['profile', "error: No profiles for 'dev.qaren.runner.abcde12345' were found"],
  [
    'device',
    'error: Your team has no devices from which to generate a provisioning profile. No profiles for x',
  ],
] as const)
  test(`a ${cause} signing failure refuses without a rebuild`, async () => {
    const { build, runs, removed } = builder([{ code: 65, output }]);
    await assert.rejects(build, signing(cause));
    assert.equal(runs.length, 1);
    assert.deepEqual(removed, []);
  });

test('the three signing causes give three different next steps', () => {
  const messages = (['account', 'device', 'profile'] as const).map(
    (cause) => new IosRunnerSigningError(cause, physical.teamId).message,
  );
  assert.equal(new Set(messages).size, 3);
  assert.match(messages[0], /Settings > Accounts/);
  assert.match(messages[1], /Register the iPhone/);
  assert.match(messages[2], /provisioning profile/);
  assert.equal(signingFailureCause('BUILD FAILED'), undefined);
});

test('another build failure is not a signing refusal and carries no xcodebuild text', async () => {
  const { build, runs } = builder([{ code: 65, output: 'error: /Users/x/secret.swift:1: oops' }]);
  await assert.rejects(build, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof IosRunnerSigningError));
    assert.doesNotMatch(error.message, /secret|\/Users\//);
    return true;
  });
  assert.equal(runs.length, 1);
});

test('a signing refusal keeps its code through the open path', () => {
  const message = new IosRunnerSigningError('account', physical.teamId).message;
  assert.equal(runnerStartRefusal(message)?.code, 'IOS_RUNNER_SIGNING_FAILED');
});

test('health and commands reach a phone runner at its bracketed tunnel address', async (t) => {
  const urls: string[] = [];
  _setFetchForTest((async (url: string) => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data: { x: 1, y: 1 } }),
    };
  }) as unknown as typeof fetch);
  t.after(() => {
    _setFetchForTest(globalThis.fetch);
    _setFastRunnerStateForTest(null);
  });
  const state = {
    schemaVersion: 1 as const,
    port: 12345,
    pid: 99999,
    deviceId: physical.hardwareUdid,
    bundleId: 'com.example.app',
    startedAt: '2026-12-01T00:00:00.000Z',
    protocolVersion: 1,
  };
  _setFastRunnerStateForTest({ ...state, physical });
  await fastHealthCheck();
  await runIOS({ command: 'tap', x: 1, y: 1, bundleId: 'com.example.app' });
  // The count of command requests per tap is not this test's concern; their host is.
  assert.equal(urls[0], 'http://[fd00::1]:12345/health');
  assert.ok(urls.length > 1);
  for (const url of urls.slice(1)) assert.equal(url, 'http://[fd00::1]:12345/command');

  urls.length = 0;
  _setFastRunnerStateForTest({ ...state, deviceId: '00000000-0000-0000-0000-000000000000' });
  await fastHealthCheck();
  assert.deepEqual(urls, ['http://127.0.0.1:12345/health']);
});

test('a runner start that refuses signing becomes IOS_RUNNER_SIGNING_FAILED, and the start carries the phone', async () => {
  const calls: (FastRunnerStartOptions | undefined)[] = [];
  const result = await ensureRunnerForCommand(physical.hardwareUdid, 'com.example.app', {
    physical,
    attachOnly: true,
    probe: async () => ({ liveness: 'dead' }),
    ensure: async (_device, _bundle, options) => {
      calls.push(options);
      throw new IosRunnerSigningError('device', physical.teamId);
    },
    launchCount: () => 0,
    prebuilt: () => true,
    adopt: () => {},
  });
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.code, 'IOS_RUNNER_SIGNING_FAILED');
  assert.match(result.message, /Register the iPhone in team ABCDE12345/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.physical, physical);
  assert.equal(calls[0]?.attachOnly, true);
});

function physicalOpen() {
  const seen: { runner: Record<string, unknown>[]; simulator: string[]; stops: number } = {
    runner: [],
    simulator: [],
    stops: 0,
  };
  const simulator = (name: string) => async () => {
    seen.simulator.push(name);
    throw new Error(`${name} ran for a physical iPhone`);
  };
  const handler = createDeviceSnapshotHandler({
    isAppRunning: simulator('isAppRunning'),
    launchIosApp: simulator('launchIosApp'),
    ensureSingleIosRunner: simulator('ensureSingleRunner'),
    suppressIosAutocorrect: simulator('suppressIOSAutocorrect'),
    ensureIosRunner: async (_device, _app, deps) => {
      seen.runner.push({ ...deps });
      return { ok: true };
    },
    stopIosRunner: async () => {
      seen.stops += 1;
    },
    terminateIosRunnerHost: async () => {},
  });
  return { handler, seen };
}

test('a phone open starts its runner attach-only and runs no simulator command', async (t) => {
  const env = {
    legacy: process.env.RN_DEVICE_KILL_LEGACY,
    guard: process.env.RN_IOS_FOREIGN_GUARD,
  };
  delete process.env.RN_DEVICE_KILL_LEGACY;
  process.env.RN_IOS_FOREIGN_GUARD = '0';
  t.after(() => {
    clearActiveSession();
    if (env.legacy === undefined) delete process.env.RN_DEVICE_KILL_LEGACY;
    else process.env.RN_DEVICE_KILL_LEGACY = env.legacy;
    if (env.guard === undefined) delete process.env.RN_IOS_FOREIGN_GUARD;
    else process.env.RN_IOS_FOREIGN_GUARD = env.guard;
  });
  const { handler, seen } = physicalOpen();
  const result = await handler({
    action: 'open',
    platform: 'ios',
    deviceId: physical.hardwareUdid,
    appId: 'com.example.app',
    attachOnly: true,
    iosPhysical: physical,
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.deepEqual(seen.simulator, []);
  assert.equal(seen.runner.length, 1);
  assert.equal(seen.runner[0].attachOnly, true);
  assert.deepEqual(seen.runner[0].physical, physical);
});

for (const [name, extra] of [
  ['another device', { deviceId: '00008130-0000000000000002' }],
  ['a launching open', { attachOnly: false }],
] as const)
  test(`a phone open for ${name} is refused before anything starts`, async () => {
    const { handler, seen } = physicalOpen();
    const result = await handler({
      action: 'open',
      platform: 'ios',
      deviceId: physical.hardwareUdid,
      appId: 'com.example.app',
      attachOnly: true,
      iosPhysical: physical,
      ...extra,
    });
    assert.equal(result.isError, true);
    const body = JSON.parse(result.content[0]!.text) as { code?: string };
    assert.equal(body.code, 'DEVICE_AUTHORITY_MISMATCH');
    assert.deepEqual(seen.simulator, []);
    assert.deepEqual(seen.runner, []);
  });
