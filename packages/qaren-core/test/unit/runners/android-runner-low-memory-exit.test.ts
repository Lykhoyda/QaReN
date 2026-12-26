import assert from 'node:assert/strict';
import { test } from 'node:test';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { repairRunner } from '../../../dist/domain/mock-world.js';
import { inMock, mockWorld } from '../qa/judgment-fixtures.ts';
import '../../helpers/unhurried-identity.ts';

const RUNNER = 'dev.lykhoyda.qaren.androidrunner';

// Device-local wall-clock text, as `date` and `dumpsys` print it on the device.
function deviceTime(at: Date, millis: boolean): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  const text = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  return millis ? `${text}.${pad(at.getMilliseconds(), 3)}` : text;
}

function exitInfo(reason: string): string {
  const now = new Date();
  return [
    '__qaren_now__',
    deviceTime(now, false),
    'ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)',
    `  package: ${RUNNER}`,
    '    Historical Process Exit for uid=10190',
    '        ApplicationExitInfo #0:',
    `          timestamp=${deviceTime(new Date(now.getTime() - 100), true)} pid=4321 realUid=10190 packageUid=10190 definingUid=10190 user=0`,
    `          process=${RUNNER} reason=${reason} subreason=0 (UNKNOWN) status=0`,
    '__qaren_meminfo__',
    'MemTotal:        4008368 kB',
    'MemAvailable:     210944 kB',
  ].join('\n');
}

test('a runner the device killed for memory before readiness refuses ANDROID_DEVICE_LOW_MEMORY; any other early exit stays generic', async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'qaren-low-memory-exit-'));
  const removeFixture = fs.rmSync;
  for (const [relativePath, bytes] of [
    ['debug/app-debug.apk', 'low-memory fixture main APK'],
    ['androidTest/debug/app-debug-androidTest.apk', 'low-memory fixture test APK'],
  ]) {
    const apk = join(root, 'qaren-android-runner/app/build/outputs/apk', relativePath);
    fs.mkdirSync(dirname(apk), { recursive: true });
    fs.writeFileSync(apk, bytes);
  }
  fs.writeFileSync(join(root, 'qaren-android-runner/gradlew'), '');
  t.after(() => removeFixture(root, { recursive: true, force: true }));
  // Keep the runner's durable state out of the real machine: no state file is read or written.
  const originalLstat = fs.lstatSync;
  const originalMkdir = fs.mkdirSync;
  t.mock.method(fs, 'lstatSync', (path, options) => {
    if (
      /runner-state|session-|\/tmp\/(?:rn-(?:fast|android)-runner-state|qaren-session)\.json/.test(
        String(path),
      )
    ) {
      throw Object.assign(new Error('fixture state is absent'), { code: 'ENOENT' });
    }
    return originalLstat(path, options);
  });
  t.mock.method(fs, 'mkdirSync', (...args) => {
    if (String(args[0]).startsWith(join(root, 'qaren-android-runner/app/build'))) {
      return Reflect.apply(originalMkdir, fs, args);
    }
  });
  t.mock.method(fs, 'rmSync', () => {});
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(fs, 'unlinkSync', () => {});

  const spawns: Array<EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid: number }> =
    [];
  t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 12345,
      kill: () => true,
    });
    spawns.push(child);
    return child;
  });
  let exitReason = '3 (LOW_MEMORY)';
  const probes: string[][] = [];
  const answer = (args: string[]): string => {
    if (args.includes('get-state')) return 'device';
    if (args.includes('instrumentation'))
      return `instrumentation:${RUNNER}.test/androidx.test.runner.AndroidJUnitRunner`;
    if (args.some((arg) => arg.includes('dumpsys activity exit-info'))) {
      probes.push(args);
      return exitInfo(exitReason);
    }
    return '';
  };
  const execute = (_command: string, args: string[], ...rest: unknown[]) => {
    const callback = rest.at(-1) as (error: null, stdout: string, stderr: string) => void;
    queueMicrotask(() => callback(null, answer(args), ''));
    return new EventEmitter();
  };
  Object.defineProperty(execute, promisify.custom, {
    configurable: true,
    value: async (_command: string, args: string[]) => ({ stdout: answer(args), stderr: '' }),
  });
  const originalExecFile = childProcess.execFile;
  childProcess.execFile = execute as unknown as typeof childProcess.execFile;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = originalExecFile;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const previousRoot = process.env.QAREN_NATIVE_RUNNER_ROOT;
  process.env.QAREN_NATIVE_RUNNER_ROOT = root;
  let android: typeof import('../../../dist/runners/qaren-android-runner-client.js');
  try {
    android = await import('../../../dist/runners/qaren-android-runner-client.js');
  } finally {
    if (previousRoot === undefined) delete process.env.QAREN_NATIVE_RUNNER_ROOT;
    else process.env.QAREN_NATIVE_RUNNER_ROOT = previousRoot;
  }
  const previousLease = process.env.QAREN_DEVICE_LEASE;
  process.env.QAREN_DEVICE_LEASE = 'test:abcdefghijklmnop';
  t.after(() => {
    if (previousLease === undefined) delete process.env.QAREN_DEVICE_LEASE;
    else process.env.QAREN_DEVICE_LEASE = previousLease;
    android._setFetchForTest(globalThis.fetch);
  });
  // The runner answers /health only after its exit has settled the start, which ends the health wait
  // without waiting out its whole deadline.
  let exited = false;
  android._setFetchForTest(async () => {
    if (exited) return Response.json({ ok: true });
    throw new Error('fetch failed');
  });

  const startThenExit = async () => {
    android._setAndroidRunnerStateForTest(null);
    exited = false;
    const before = spawns.length;
    const pending = android.startAndroidRunner('emulator-test', 'com.example.app', 0);
    let ended = false;
    const end = () => {
      ended = true;
    };
    pending.then(end, end);
    while (spawns.length === before && !ended) await setImmediate();
    exited = true;
    if (!ended) spawns.at(-1)!.emit('exit', 0, null);
    return pending.then(
      () => assert.fail('a runner that exited must not be ready'),
      (error: Error) => error.message,
    );
  };

  const killed = await startThenExit();
  assert.equal(
    killed,
    "ANDROID_DEVICE_LOW_MEMORY: the Android device's low-memory killer stopped QaReN's Android runner while it was starting. The device has 3.8 GiB of memory, 0.2 GiB available after the kill. The device ran out of memory, not the host running QaReN.",
  );
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0]!.slice(0, 3), ['-s', 'emulator-test', 'shell']);

  exitReason = '4 (CRASH)';
  const crashed = await startThenExit();
  assert.match(crashed, /^Android runner instrumentation exited before readiness \(code 0\)/);
  assert.equal(probes.length, 2);
  assert.equal(android.getAndroidRunnerState(), null);

  await t.test(
    'a named mock walk starts it once per repair and twice in all, and never for an app that is gone',
    async () => {
      const refused = () =>
        android.startAndroidRunner('emulator-test', 'com.example.app', 0).then(
          () => assert.fail('no runner may start'),
          (error: Error) => error.message,
        );
      const limited = 'qaren-android-runner not started: this mocked run may not start it again';
      const world = mockWorld();
      const repair = (run: () => Promise<unknown>) => inMock(() => repairRunner(run, false), world);
      const first = spawns.length;
      assert.deepEqual(await repair(async () => [await startThenExit(), await refused()]), [
        crashed,
        limited,
      ]);
      assert.equal(await repair(startThenExit), crashed);
      assert.equal(await repair(refused), limited);
      assert.deepEqual([spawns.length - first, world.starts], [2, 2]);

      Object.assign(world, { starts: 0, alive: false });
      assert.equal(await repair(refused), 'mock app lost');
      assert.deepEqual([spawns.length - first, world.starts], [2, 0]);
    },
  );
});
