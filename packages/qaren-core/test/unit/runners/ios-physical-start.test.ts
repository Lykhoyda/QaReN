import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

// The phone runner's start through startFastRunner: a fake xcodebuild records each launch's
// arguments and environment, and writes the build products a real build would leave.

const root = mkdtempSync(join(process.cwd(), '.ios-physical-start-'));
const savedEnv = { ...process.env };
process.env.QAREN_NATIVE_RUNNER_ROOT = root;
process.env.QAREN_HOME = join(root, 'home');
process.env.QAREN_DEVICE_LEASE = `physical-start:${'e'.repeat(32)}`;
process.env.RN_RUNNER_BUILD = 'local';
delete process.env.RN_FAST_RUNNER_READY_TIMEOUT_MS;
const runnerRoot = join(root, 'qaren-ios-runner');
const projectPath = join(runnerRoot, 'QarenIosRunner', 'QarenIosRunner.xcodeproj');
mkdirSync(projectPath, { recursive: true });
const derivedData = join(runnerRoot, 'build', 'DerivedData-device-abcde12345');
const products = join(derivedData, 'Build', 'Products');

const runner = await import('../../../dist/runners/qaren-ios-runner-client.js');
const { IosRunnerSigningError } = await import('../../../dist/runners/ios-physical-runner.js');
const stateFiles = await import('../../../dist/util/secure-state-file.js');

const physical = {
  hardwareUdid: '00008130-0000000000000001',
  coredeviceId: '11111111-2222-3333-4444-555555555555',
  tunnelAddress: 'fd00::1',
  teamId: 'ABCDE12345',
  runnerBundleId: 'dev.qaren.runner.abcde12345',
  appPid: 36623,
};
const app = 'com.example.installed';
const READY = 'RN_FAST_RUNNER_LISTENER_READY\nRN_FAST_RUNNER_PORT=22089\n';

test.after(() => {
  runner._setFastRunnerStateForTest(null);
  process.env = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

interface Launch {
  args: string[];
  env: Record<string, string | undefined>;
  child: ReturnType<typeof driver>;
}

function driver() {
  return Object.assign(new EventEmitter(), {
    pid: process.pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: () => true,
  });
}

// Each build-for-testing answers with the next scripted output and exit code; code 0 leaves products.
function harness(t: TestContext, builds: { code: number; output: string }[]) {
  const launches: Launch[] = [];
  t.mock.method(
    childProcess,
    'spawn',
    (command: string, args: string[], options: { env?: Record<string, string> }) => {
      assert.equal(command, 'xcodebuild');
      const child = driver();
      launches.push({ args, env: options.env ?? {}, child });
      if (args[0] === 'build-for-testing') {
        const build = builds.shift() ?? assert.fail('no further build expected');
        setImmediate(() => {
          if (build.code === 0) {
            mkdirSync(products, { recursive: true });
            writeFileSync(join(products, 'QarenIosRunner_iphoneos.xctestrun'), '');
          }
          child.stderr.write(build.output);
          child.exitCode = build.code;
          child.emit('exit', build.code, null);
          child.emit('close', build.code, null);
        });
      }
      return child;
    },
  );
  syncBuiltinESMExports();
  t.mock.method(console, 'error', () => {});
  stateFiles.writeJsonStateFileAtomic(runner.iosStatePath(physical.hardwareUdid), {});
  t.after(() => {
    for (const { child } of launches)
      if (child.exitCode === null) {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      }
    runner._setFastRunnerStateForTest(null);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(derivedData, { recursive: true, force: true });
  });
  const launched = async () => {
    for (let turn = 0; turn < 200; turn++) {
      if (launches.at(-1)?.args[0] === 'test-without-building') return launches.at(-1)!;
      await nextTurn();
    }
    return assert.fail('the start reached no launch');
  };
  return { launches, launched };
}

const buildArgs = [
  'build-for-testing',
  '-project',
  projectPath,
  '-scheme',
  'QarenIosRunner',
  '-destination',
  'generic/platform=iOS',
  '-derivedDataPath',
  derivedData,
  'DEVELOPMENT_TEAM=ABCDE12345',
  'RN_FAST_RUNNER_APP_BUNDLE_ID=dev.qaren.runner.abcde12345',
  '-allowProvisioningUpdates',
];

test('a first phone start builds for its team, then launches attach-only on the hardware id', async (t) => {
  const { launches, launched } = harness(t, [{ code: 0, output: '' }]);
  const start = runner.startFastRunner(physical.hardwareUdid, app, undefined, {
    physical,
  });
  const launch = await launched();
  launch.child.stdout.write(READY);
  const state = await start;

  assert.deepEqual(launches[0]!.args, buildArgs);
  assert.ok(!launches[0]!.args.includes('-allowProvisioningDeviceRegistration'));
  assert.deepEqual(launch.args, [
    'test-without-building',
    '-project',
    projectPath,
    '-scheme',
    'QarenIosRunner',
    '-destination',
    'id=00008130-0000000000000001',
    '-derivedDataPath',
    derivedData,
    '-only-testing:QarenIosRunnerUITests/QarenIosRunnerTests/testCommand',
  ]);
  assert.equal(launch.args.length + 1, 11, 'xcodebuild plus ten arguments, as on a simulator');
  for (const [key, value] of Object.entries({
    RN_FAST_RUNNER_BIND_ADDRESS: 'fd00::1',
    RN_RUNNER_APP_PID: '36623',
    RN_RUNNER_PHYSICAL: '1',
    RN_RUNNER_ATTACH_ONLY: '1',
    RN_RUNNER_APP_ID: app,
    RN_RUNNER_DEVICE_ID: physical.hardwareUdid,
  })) {
    assert.equal(launch.env[key], value, key);
    assert.equal(launch.env[`TEST_RUNNER_${key}`], value, `TEST_RUNNER_${key}`);
  }
  assert.deepEqual(state.physical, physical);
  assert.equal(launches.length, 2);
});

test('a missing provisioning input rebuilds once from clean products, then launches', async (t) => {
  mkdirSync(products, { recursive: true });
  writeFileSync(join(products, 'stale-partial.txt'), '');
  const { launches, launched } = harness(t, [
    {
      code: 65,
      output:
        'error: Build input file cannot be found: /x/Provisioning Profiles/abc.mobileprovision\n',
    },
    { code: 0, output: '' },
  ]);
  const start = runner.startFastRunner(physical.hardwareUdid, app, undefined, {
    physical,
  });
  const launch = await launched();
  launch.child.stdout.write(READY);
  await start;
  assert.deepEqual(
    launches.map((entry) => entry.args[0]),
    ['build-for-testing', 'build-for-testing', 'test-without-building'],
  );
  assert.deepEqual(launches[1]!.args, buildArgs);
  assert.equal(existsSync(join(products, 'stale-partial.txt')), false);
});

test('a second provisioning failure refuses signing, with no third build and no launch', async (t) => {
  const missing =
    'error: Build input file cannot be found: /x/Provisioning Profiles/abc.mobileprovision\n';
  const { launches } = harness(t, [
    { code: 65, output: missing },
    { code: 65, output: missing },
  ]);
  await assert.rejects(
    runner.ensureFastRunner(physical.hardwareUdid, app, { physical }),
    (error: unknown) => error instanceof IosRunnerSigningError,
  );
  assert.deepEqual(
    launches.map((entry) => entry.args[0]),
    ['build-for-testing', 'build-for-testing'],
  );
});

test('an account the team lacks refuses signing at once, naming the team', async (t) => {
  const { launches } = harness(t, [
    { code: 65, output: 'error: No Account for Team "ABCDE12345".\n' },
  ]);
  await assert.rejects(
    runner.ensureFastRunner(physical.hardwareUdid, app, { physical }),
    (error: unknown) =>
      error instanceof IosRunnerSigningError &&
      error.signingCause === 'account' &&
      /^IOS_RUNNER_SIGNING_FAILED: .*ABCDE12345/.test(error.message),
  );
  assert.equal(launches.length, 1);
});

test('a persisted phone runner is adopted only with a valid target for its own device', () => {
  const base = {
    schemaVersion: 1,
    pid: process.pid,
    port: 22089,
    deviceId: physical.hardwareUdid,
    bundleId: app,
    startedAt: '2026-12-01T00:00:00.000Z',
    protocolVersion: 1,
  };
  const alive = () => true;
  assert.deepEqual(
    runner.parsePersistedRunnerState({ ...base, physical }, alive)?.physical,
    physical,
  );
  assert.ok(runner.parsePersistedRunnerState(base, alive));
  for (const bad of [
    { ...physical, tunnelAddress: 'attacker.example' },
    { ...physical, hardwareUdid: '00008130-0000000000000002' },
    { ...physical, extra: 1 },
  ])
    assert.equal(runner.parsePersistedRunnerState({ ...base, physical: bad }, alive), null);
});
