import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iosRunnerResultBundleDirs } from '../../../dist/runners/runner-artifacts.js';
import {
  hasBuiltTestProduct,
  removeRunnerResultBundles,
  resolveRunnerStartPlan,
} from '../../../dist/runners/qaren-ios-runner-client.js';

test('result bundle dirs cover the local DerivedData and the prebuilt cache for a version', (t) => {
  const prior = process.env.QAREN_HOME;
  t.after(() => {
    if (prior === undefined) delete process.env.QAREN_HOME;
    else process.env.QAREN_HOME = prior;
  });
  delete process.env.QAREN_HOME;
  assert.deepEqual(iosRunnerResultBundleDirs('1.2.3', '/x/DerivedData'), [
    join('/x/DerivedData', 'Logs', 'Test'),
    join(homedir(), '.qaren', 'runtime', 'runners', '1.2.3', 'ios', 'products', 'Logs', 'Test'),
  ]);
  process.env.QAREN_HOME = '/side-home';
  assert.deepEqual(iosRunnerResultBundleDirs('1.2.3', '/x/DerivedData'), [
    join('/x/DerivedData', 'Logs', 'Test'),
    join('/side-home', 'runtime', 'runners', '1.2.3', 'ios', 'products', 'Logs', 'Test'),
  ]);
  assert.deepEqual(iosRunnerResultBundleDirs(null, '/x/DerivedData'), [
    join('/x/DerivedData', 'Logs', 'Test'),
  ]);
});

test('the prune removes Logs/Test and keeps the built test product warm', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qaren-result-bundle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staging = join(root, 'Logs', 'Test', 'Test-QarenIosRunner-x.xcresult', 'Staging');
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, 'Session-QarenIosRunnerUITests-x.log'), 'value: typed');
  mkdirSync(join(root, 'Build', 'Products'), { recursive: true });
  writeFileSync(join(root, 'Build', 'Products', 'QarenIosRunner.xctestrun'), '');

  removeRunnerResultBundles(iosRunnerResultBundleDirs(null, root));

  assert.equal(existsSync(join(root, 'Logs', 'Test')), false);
  assert.equal(hasBuiltTestProduct(root), true);
});

test('the prune tolerates an absent DerivedData root', () => {
  const missing = join(tmpdir(), `qaren-absent-${process.pid}-${Date.now()}`);
  assert.doesNotThrow(() => removeRunnerResultBundles(iosRunnerResultBundleDirs(null, missing)));
});

test('direct reap removes result bundles after stopping an adopted process', (t) => {
  const root = mkdtempSync(join(process.cwd(), '.test-ios-reap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'runners', 'qaren-ios-runner'), { recursive: true });
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import {
      _setFastRunnerStateForTest, derivedDataPathForRunner, getFastRunnerState,
      hasBuiltTestProduct, reapStaleFastRunner,
    } from ${JSON.stringify(new URL('../../../dist/runners/qaren-ios-runner-client.js', import.meta.url).href)};
    import { iosRunnerResultBundleDirs } from ${JSON.stringify(new URL('../../../dist/runners/runner-artifacts.js', import.meta.url).href)};
    import { getPluginVersion } from ${JSON.stringify(new URL('../../../dist/runners/protocol.js', import.meta.url).href)};
    import { readProcessBirth } from ${JSON.stringify(new URL('../../../dist/lifecycle/process-birth.js', import.meta.url).href)};

    const dirs = iosRunnerResultBundleDirs(getPluginVersion(), derivedDataPathForRunner());
    assert.equal(dirs.length, 2);
    const seed = () => {
      for (const dir of dirs) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'snapshot.log'), 'typed-canary');
        const products = join(dirname(dirname(dir)), 'Build', 'Products');
        mkdirSync(products, { recursive: true });
        writeFileSync(join(products, 'QarenIosRunner.xctestrun'), 'warm-product');
      }
    };
    const check = () => {
      for (const dir of dirs) {
        assert.equal(existsSync(dir), false, dir);
        assert.equal(hasBuiltTestProduct(dirname(dirname(dir))), true);
      }
    };
    seed();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      await once(child, 'spawn');
      const birth = readProcessBirth(child.pid);
      assert.ok(birth, 'disposable process birth must be proven');
      _setFastRunnerStateForTest({
        pid: child.pid, processBirth: birth.token, port: 1,
        deviceId: 'disposable', bundleId: 'test.app',
      });
      await reapStaleFastRunner({ graceMs: 10 });
      await exited;
      assert.equal(getFastRunnerState(), null);
      check();
      seed();
      await reapStaleFastRunner();
      check();
      await reapStaleFastRunner();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  `,
    ],
    {
      env: {
        ...process.env,
        HOME: root,
        QAREN_HOME: join(root, 'qaren-home'),
        QAREN_NATIVE_RUNNER_ROOT: join(root, 'runners'),
      },
      timeout: 15_000,
      stdio: 'pipe',
    },
  );
});

test('the runner launch passes no -resultBundlePath', () => {
  const plan = resolveRunnerStartPlan({
    projectPath: '/p/QarenIosRunner.xcodeproj',
    scheme: 'QarenIosRunner',
    deviceId: 'UDID-123',
    derivedDataPath: '/p/build/DerivedData',
    onlyTesting: 'QarenIosRunnerUITests/QarenIosRunnerTests/testCommand',
    hasBuiltTestProduct: false,
  });
  for (const step of plan) assert.ok(!step.args.includes('-resultBundlePath'));
});

const BUILD_ENTRY = fileURLToPath(
  new URL('../../../dist/runners/ios-physical-build.js', import.meta.url),
);

// A scratch runner folder as a killed iPhone run of team ABCDE12345 leaves it.
function killedPhoneRun() {
  const root = mkdtempSync(join(tmpdir(), 'qaren-phone-log-'));
  const build = join(root, 'qaren-ios-runner', 'build');
  const derivedData = join(build, 'DerivedData-device-abcde12345');
  const testLogs = join(derivedData, 'Logs', 'Test');
  const sessionLog = join(testLogs, 'Test-QarenIosRunner-x.xcresult', 'Staging', 'Session.log');
  const product = join(derivedData, 'Build', 'Products', 'QarenIosRunner.xctestrun');
  const buildLog = join(derivedData, 'Logs', 'Build', 'build.xcactivitylog');
  const otherTeamLog = join(build, 'DerivedData-device-zzzzz99999', 'Logs', 'Test', 'Session.log');
  for (const file of [sessionLog, product, buildLog, otherTeamLog]) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'value: Policy HV-0000');
  }
  const removeResults = (args = ['--remove-results', '--team', 'ABCDE12345']) => {
    const run = spawnSync(process.execPath, [BUILD_ENTRY, ...args], {
      encoding: 'utf8',
      env: { ...process.env, QAREN_NATIVE_RUNNER_ROOT: root },
    });
    return { exit: run.status, line: JSON.parse(run.stdout) };
  };
  return { root, build, derivedData, testLogs, product, buildLog, otherTeamLog, removeResults };
}

// Approved plan row R7: XCTest's session log holds screen text and a hard-killed core leaves it.
test("--remove-results removes the team's leftover XCTest log and nothing else", () => {
  const run = killedPhoneRun();

  assert.deepEqual(run.removeResults(), { exit: 0, line: { v: 1, status: 'removed' } });

  assert.equal(existsSync(run.testLogs), false);
  for (const kept of [run.product, run.buildLog, run.otherTeamLog])
    assert.equal(existsSync(kept), true, kept);
  assert.deepEqual(run.removeResults(), { exit: 0, line: { v: 1, status: 'absent' } });
});

test('--remove-results refuses a log folder reached through a symlink', () => {
  for (const [link, name] of [
    ['testLogs', 'DerivedData-device-abcde12345/Logs/Test'],
    ['derivedData', 'DerivedData-device-abcde12345'],
    ['build', 'build'],
  ] as const) {
    const run = killedPhoneRun();
    const outside = join(run.root, 'outside');
    renameSync(run[link], outside);
    symlinkSync(outside, run[link]);

    const result = run.removeResults();

    assert.equal(result.exit, 1, link);
    assert.equal(result.line.status, 'unresolved', link);
    assert.ok(result.line.detail.includes(`${name} is a symlink`), result.line.detail);
    assert.equal(existsSync(join(run.testLogs, 'Test-QarenIosRunner-x.xcresult')), true, link);
  }
});

test('--remove-results does not follow a symlink inside the log folder', () => {
  const run = killedPhoneRun();
  const outside = join(run.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'kept.txt'), 'kept');
  symlinkSync(outside, join(run.testLogs, 'link'));

  assert.equal(run.removeResults().line.status, 'removed');
  assert.equal(existsSync(join(outside, 'kept.txt')), true);
});

test('--remove-results says a log it cannot delete or that is no folder stays', () => {
  const locked = killedPhoneRun();
  chmodSync(locked.testLogs, 0o500);
  const denied = locked.removeResults();
  assert.equal(denied.exit, 1);
  assert.equal(denied.line.status, 'unresolved');
  assert.match(denied.line.detail, /^Logs\/Test could not be removed \(E[A-Z]+\)$/);

  const file = killedPhoneRun();
  rmSync(file.testLogs, { recursive: true });
  writeFileSync(file.testLogs, 'not a log folder');
  assert.equal(file.removeResults().line.status, 'unresolved');
  assert.equal(existsSync(file.testLogs), true);
});

test('--remove-results removes nothing without one valid team', () => {
  const run = killedPhoneRun();
  for (const args of [
    ['--remove-results'],
    ['--remove-results', '--team', '../x'],
    ['--remove-results', '--team', 'ABCDE12345', '--team'],
  ]) {
    const result = run.removeResults(args);
    assert.equal(result.exit, 1, args.join(' '));
    assert.equal(result.line.status, 'unresolved', args.join(' '));
  }
  assert.equal(existsSync(run.testLogs), true);
});
