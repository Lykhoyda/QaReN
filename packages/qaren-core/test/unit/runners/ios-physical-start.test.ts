import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

// The phone runner's build stage (preparePhysicalRunner) and its start through startFastRunner: a
// fake xcodebuild records each run's arguments and environment, and writes the signed products a
// real device build would leave.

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
const stamp = join(derivedData, 'qaren-runner-stamp.json');
const XCODE = 'Xcode 27.2\nBuild version 27C100\n';
const NEXT_YEAR = new Date(Date.now() + 365 * 86_400_000);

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

function profile(expires: Date): Buffer {
  const plist =
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ExpirationDate</key>' +
    `<date>${expires.toISOString().replace(/\.\d+Z$/, 'Z')}</date></dict></plist>`;
  return Buffer.concat([Buffer.from([0x30, 0x80]), Buffer.from(plist), Buffer.from([0x00])]);
}

// What a successful device build leaves: the test run file and both signed apps with their profiles.
function writeProducts(expires: Date): void {
  const device = join(products, 'Debug-iphoneos');
  for (const app of ['QarenIosRunner.app', 'QaReN-Runner.app']) {
    mkdirSync(join(device, app), { recursive: true });
    writeFileSync(join(device, app, 'embedded.mobileprovision'), profile(expires));
  }
  writeFileSync(join(products, 'QarenIosRunner_iphoneos.xctestrun'), '');
}

interface Harness {
  builds?: { code: number; output: string }[];
  xcode?: string;
  expires?: Date;
}

// Each build-for-testing answers with the next scripted output and exit code; code 0 leaves products.
function harness(
  t: TestContext,
  { builds = [], xcode = XCODE, expires = NEXT_YEAR }: Harness = {},
) {
  const launches: Launch[] = [];
  t.mock.method(
    childProcess,
    'spawn',
    (command: string, args: string[], options: { env?: Record<string, string> }) => {
      assert.equal(command, 'xcodebuild');
      const child = driver();
      launches.push({ args, env: options.env ?? {}, child });
      const answer = (code: number, write: () => void) =>
        setImmediate(() => {
          write();
          child.exitCode = code;
          child.emit('exit', code, null);
          child.emit('close', code, null);
        });
      if (args[0] === '-version') answer(0, () => child.stdout.write(xcode));
      if (args[0] === 'build-for-testing') {
        const build = builds.shift() ?? assert.fail('no further build expected');
        answer(build.code, () => {
          if (build.code === 0) writeProducts(expires);
          child.stderr.write(build.output);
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
  });
  const launched = async () => {
    for (let turn = 0; turn < 200; turn++) {
      if (launches.at(-1)?.args[0] === 'test-without-building') return launches.at(-1)!;
      await nextTurn();
    }
    return assert.fail('the start reached no launch');
  };
  return { launches, launched, actions: () => launches.map((entry) => entry.args[0]) };
}

function clean(t: TestContext): void {
  rmSync(derivedData, { recursive: true, force: true });
  t.after(() => rmSync(derivedData, { recursive: true, force: true }));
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

test('the build stage builds once for its team and stamps what the products were made from', async (t) => {
  clean(t);
  const { launches, actions } = harness(t, { builds: [{ code: 0, output: '' }] });

  assert.equal(await runner.preparePhysicalRunner(physical), 'built');

  assert.deepEqual(actions(), ['-version', 'build-for-testing']);
  assert.deepEqual(launches[1]!.args, buildArgs);
  assert.ok(!launches[1]!.args.includes('-allowProvisioningDeviceRegistration'));
  const written = JSON.parse(readFileSync(stamp, 'utf8'));
  assert.equal(written.xcode, XCODE.trim());
  assert.equal(written.teamId, 'ABCDE12345');
  assert.deepEqual(written.runnerBundleIds, [
    'dev.qaren.runner.abcde12345',
    'dev.qaren.runner.abcde12345.uitests.xctrunner',
  ]);
  assert.equal(typeof written.runnerVersion, 'string');
});

test('the build stage waits for another rebuild of the shared runner, then builds under the lock', async (t) => {
  clean(t);
  const lock = join(runnerRoot, 'build', '.rebuild-lock');
  mkdirSync(lock, { recursive: true });
  t.after(() => rmSync(lock, { recursive: true, force: true }));
  const { actions } = harness(t, { builds: [{ code: 0, output: '' }] });

  const build = runner.preparePhysicalRunner(physical);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(
    actions(),
    [],
    'nothing reads or deletes the products while another run holds the lock',
  );
  rmSync(lock, { recursive: true, force: true });

  assert.equal(await build, 'built');
  assert.deepEqual(actions(), ['-version', 'build-for-testing']);
  assert.equal(existsSync(lock), false, 'the lock is released after the build');
});

test('unchanged products with unexpired profiles are reused without a build', async (t) => {
  clean(t);
  harness(t, { builds: [{ code: 0, output: '' }] });
  await runner.preparePhysicalRunner(physical);
  t.mock.restoreAll();
  const { actions } = harness(t);

  assert.equal(await runner.preparePhysicalRunner(physical), 'reused');

  assert.deepEqual(actions(), ['-version']);
});

test('another Xcode rebuilds the cached products', async (t) => {
  clean(t);
  harness(t, { builds: [{ code: 0, output: '' }] });
  await runner.preparePhysicalRunner(physical);
  t.mock.restoreAll();
  const { actions } = harness(t, {
    xcode: 'Xcode 27.3\nBuild version 27D50\n',
    builds: [{ code: 0, output: '' }],
  });

  assert.equal(await runner.preparePhysicalRunner(physical), 'built');

  assert.deepEqual(actions(), ['-version', 'build-for-testing']);
  assert.match(readFileSync(stamp, 'utf8'), /Xcode 27\.3/);
});

test('an expired profile rebuilds the cached products from clean products', async (t) => {
  clean(t);
  harness(t, { builds: [{ code: 0, output: '' }], expires: new Date(Date.now() - 86_400_000) });
  await runner.preparePhysicalRunner(physical);
  assert.equal(existsSync(stamp), false, 'products with an expired profile are never stamped');
  writeFileSync(join(products, 'from-the-expired-build.txt'), '');
  t.mock.restoreAll();
  const { actions } = harness(t, { builds: [{ code: 0, output: '' }] });

  assert.equal(await runner.preparePhysicalRunner(physical), 'built');

  assert.deepEqual(actions(), ['-version', 'build-for-testing']);
  assert.equal(existsSync(join(products, 'from-the-expired-build.txt')), false);
  assert.ok(existsSync(stamp));
});

test('an expired profile under a matching stamp is not reused', async (t) => {
  clean(t);
  harness(t, { builds: [{ code: 0, output: '' }] });
  await runner.preparePhysicalRunner(physical);
  writeFileSync(
    join(products, 'Debug-iphoneos', 'QaReN-Runner.app', 'embedded.mobileprovision'),
    profile(new Date(Date.now() - 1000)),
  );
  t.mock.restoreAll();
  const { actions } = harness(t, { builds: [{ code: 0, output: '' }] });

  assert.equal(await runner.preparePhysicalRunner(physical), 'built');
  assert.deepEqual(actions(), ['-version', 'build-for-testing']);
});

test('a missing provisioning input rebuilds once from clean products', async (t) => {
  clean(t);
  mkdirSync(products, { recursive: true });
  writeFileSync(join(products, 'stale-partial.txt'), '');
  const { launches, actions } = harness(t, {
    builds: [
      {
        code: 65,
        output:
          'error: Build input file cannot be found: /x/Provisioning Profiles/abc.mobileprovision\n',
      },
      { code: 0, output: '' },
    ],
  });
  assert.equal(await runner.preparePhysicalRunner(physical), 'built');
  assert.deepEqual(actions(), ['-version', 'build-for-testing', 'build-for-testing']);
  assert.deepEqual(launches[2]!.args, buildArgs);
  assert.equal(existsSync(join(products, 'stale-partial.txt')), false);
});

test('a second provisioning failure refuses signing, with no third build', async (t) => {
  clean(t);
  const missing =
    'error: Build input file cannot be found: /x/Provisioning Profiles/abc.mobileprovision\n';
  const { actions } = harness(t, {
    builds: [
      { code: 65, output: missing },
      { code: 65, output: missing },
    ],
  });
  await assert.rejects(
    runner.preparePhysicalRunner(physical),
    (error: unknown) => error instanceof IosRunnerSigningError,
  );
  assert.deepEqual(actions(), ['-version', 'build-for-testing', 'build-for-testing']);
  assert.equal(existsSync(stamp), false);
});

test('an account the team lacks refuses signing at once, naming the team', async (t) => {
  clean(t);
  const { actions } = harness(t, {
    builds: [{ code: 65, output: 'error: No Account for Team "ABCDE12345".\n' }],
  });
  await assert.rejects(
    runner.preparePhysicalRunner(physical),
    (error: unknown) =>
      error instanceof IosRunnerSigningError &&
      error.signingCause === 'account' &&
      /^IOS_RUNNER_SIGNING_FAILED: .*ABCDE12345/.test(error.message),
  );
  assert.deepEqual(actions(), ['-version', 'build-for-testing']);
});

test('a phone start launches the built runner attach-only on the hardware id, building nothing', async (t) => {
  clean(t);
  writeProducts(NEXT_YEAR);
  const { launches, launched } = harness(t);
  const start = runner.startFastRunner(physical.hardwareUdid, app, undefined, {
    physical,
  });
  const launch = await launched();
  launch.child.stdout.write(READY);
  const state = await start;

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
  assert.equal(launches.length, 1);
});

test('a phone start without built products refuses and runs no xcodebuild', async (t) => {
  clean(t);
  const { launches } = harness(t);
  await assert.rejects(
    runner.startFastRunner(physical.hardwareUdid, app, undefined, { physical }),
    (error: unknown) =>
      error instanceof Error && /has no build products; qaren check builds it/.test(error.message),
  );
  assert.deepEqual(launches, []);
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
