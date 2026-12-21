// A source runtime builds QaReN's own Android runner before the app's attach clock starts,
// under its own bound, and open reuses that build only while its exact bytes are still the outputs.
import '../helpers/private-tmp.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { apkLockSystem } from '../helpers/android-apk-lock-system.ts';

const root = mkdtempSync(join(tmpdir(), 'qaren-android-prepare-'));
const runner = join(root, 'qaren-android-runner');
const gradlew = join(runner, 'gradlew');
const appApk = join(runner, 'app/build/outputs/apk/debug/app-debug.apk');
const testApk = join(runner, 'app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
const fence = join(runner, 'app/build/.qaren-apk-lock');
mkdirSync(dirname(appApk), { recursive: true });
mkdirSync(dirname(testApk), { recursive: true });
writeFileSync(gradlew, '');
const previousRoot = process.env.QAREN_NATIVE_RUNNER_ROOT;
process.env.QAREN_NATIVE_RUNNER_ROOT = root;
const client = await import('../../dist/runners/qaren-android-runner-client.js');
if (previousRoot === undefined) delete process.env.QAREN_NATIVE_RUNNER_ROOT;
else process.env.QAREN_NATIVE_RUNNER_ROOT = previousRoot;
const { withCancellation } = await import('../../dist/domain/cancellation.js');
const { openAuthorityStore } = await import('../../dist/util/sqlite-store.js');
const { probeProcessBirth } = await import('../../dist/lifecycle/process-birth.js');
const { HandlerError } = await import('../../dist/qa/adapt.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

const MAIN = 'dev.lykhoyda.qaren.androidrunner';
const TEST = `${MAIN}.test`;
const builtApp = Buffer.from('runner app APK built from the shipped source');
const builtTest = Buffer.from('runner instrumentation APK built from the shipped source');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const ceiling = { kind: 'ceiling' } as const;

// What a Gradle run does when the fake gradlew is called; the signal is the one QaReN passed.
type Gradle = (signal: AbortSignal | undefined) => Promise<{ stdout: string; stderr: string }>;

const writeOutputs: Gradle = async () => {
  writeFileSync(appApk, builtApp);
  writeFileSync(testApk, builtTest);
  return { stdout: '> Task :app:assembleDebug\n', stderr: '' };
};

// Node's execFile rejects a stopped child with an AbortError that carries the output it printed.
const hangsAfter =
  (printed: string, seen: { aborted?: boolean }): Gradle =>
  (signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          seen.aborted = true;
          reject(
            Object.assign(new Error('The operation was aborted'), {
              name: 'AbortError',
              stdout: printed,
              stderr: '',
              cause: signal.reason,
            }),
          );
        },
        { once: true },
      );
    });

// The subprocess boundary: gradlew runs the given Gradle; adb is a device with nothing installed.
function fakeSubprocesses(t: TestContext, gradle: Gradle = writeOutputs) {
  const effects = { builds: 0, installs: 0, adb: 0, killSignals: [] as (string | undefined)[] };
  const installed = new Map<string, Buffer>();
  const originalExecFile = childProcess.execFile;
  const originalLease = process.env.QAREN_DEVICE_LEASE;
  process.env.QAREN_DEVICE_LEASE = 'test-check:0123456789abcdef';
  client._setAndroidRunnerStateForTest(null);
  const execute = (() => {
    throw new Error('use the promisified subprocess boundary');
  }) as typeof childProcess.execFile;
  Object.defineProperty(execute, promisify.custom, {
    configurable: true,
    value: async (
      file: string,
      args: string[],
      options?: { signal?: AbortSignal; killSignal?: string },
    ) => {
      if (file === gradlew) {
        effects.builds++;
        effects.killSignals.push(options?.killSignal);
        return gradle(options?.signal);
      }
      assert.equal(file, 'adb');
      effects.adb++;
      const command = args.slice(2);
      let stdout = '';
      if (command[0] === 'get-state') stdout = 'device\n';
      else if (command[0] === 'install') {
        effects.installs++;
        installed.set(command[2] === appApk ? MAIN : TEST, readFileSync(command[2]));
        stdout = 'Success\n';
      } else if (command.join(' ') !== 'shell pm list instrumentation')
        assert.equal(command[0], 'forward');
      return { stdout, stderr: '' };
    },
  });
  childProcess.execFile = execute;
  t.mock.method(childProcess, 'spawn', () => {
    throw new Error('selection complete');
  });
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = originalExecFile;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (originalLease === undefined) delete process.env.QAREN_DEVICE_LEASE;
    else process.env.QAREN_DEVICE_LEASE = originalLease;
    client._setAndroidRunnerStateForTest(null);
  });
  return { effects, installed };
}

function captureStderr(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

// Opening the session selects and installs the runner pair, then stops at instrumentation launch.
const open = () =>
  assert.rejects(
    client.startAndroidRunner('prepare-fixture', 'com.example', 0),
    /selection complete/,
  );

function fenceOwner(): string | undefined {
  const store = openAuthorityStore(fence);
  try {
    return store.database.prepare('SELECT owner FROM android_apk_owner WHERE slot = 1').get()
      ?.owner as string | undefined;
  } catch {
    return undefined;
  } finally {
    store.close();
  }
}

// Advances the mocked clock in small steps until the operation settles (fence cleanup waits 25 ms).
async function settle<T>(system: ReturnType<typeof apkLockSystem>, operation: Promise<T>) {
  let done = false;
  const outcome = operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  void outcome.then(() => (done = true));
  for (let step = 0; step < 40 && !done; step++) {
    await new Promise(setImmediate);
    if (!done) system.advance(25);
  }
  assert.ok(done, 'the operation did not settle');
  return outcome;
}

test('B2a prepare then open with the same bytes runs Gradle once and installs that pair', async (t) => {
  const { effects, installed } = fakeSubprocesses(t);
  const stderr = captureStderr(t);
  const prepared = await client.prepareAndroidRunnerBuild({
    limitAt: performance.now() + 60_000,
    bound: ceiling,
  });
  assert.equal(prepared.status, 'built');
  await open();
  assert.equal(effects.builds, 1);
  assert.ok(stderr.includes('qaren-core: android-open gradle=skipped\n'), stderr.join(''));
  assert.equal(effects.installs, 2);
  assert.equal(digest(installed.get(MAIN)!), digest(builtApp));
  assert.equal(digest(installed.get(TEST)!), digest(builtTest));
});

test('B2b open builds again when the APK bytes changed after prepare', async (t) => {
  const { effects } = fakeSubprocesses(t);
  const stderr = captureStderr(t);
  await client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 60_000, bound: ceiling });
  writeFileSync(appApk, Buffer.from('an app APK another build wrote after prepare'));
  await open();
  assert.equal(effects.builds, 2);
  assert.ok(!stderr.some((line) => line.includes('gradle=skipped')), stderr.join(''));
  // Only the build before the attach clock stops Gradle with SIGKILL; open keeps Node's default.
  assert.deepEqual(effects.killSignals, ['SIGKILL', undefined]);
});

test('B2c prepare covers one open only, and invalidation drops it', async (t) => {
  const { effects } = fakeSubprocesses(t);
  captureStderr(t);
  await client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 60_000, bound: ceiling });
  await open();
  await open();
  assert.equal(effects.builds, 2, 'a second open in the same process builds again');
  await client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 60_000, bound: ceiling });
  // Removal is best effort, so the APKs can survive invalidation with the bytes prepare hashed.
  await client.invalidateAndroidRunnerApks(() => undefined);
  assert.equal(digest(readFileSync(appApk)), digest(builtApp));
  await open();
  assert.equal(effects.builds, 4, 'an open after invalidation builds again');
});

test('B3a a build that passes its bound refuses with the phase, bound, time and last Gradle step', async (t) => {
  const system = apkLockSystem(t);
  const seen: { aborted?: boolean } = {};
  const { effects } = fakeSubprocesses(
    t,
    hangsAfter('> Task :app:preBuild\n> Task :app:compileDebugKotlin\n', seen),
  );
  const gradle = process.pid + 1;
  system.addProcess(gradle, process.pid);
  const result = await settle(
    system,
    client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 200, bound: ceiling }),
  );
  assert.ok('error' in result);
  const message = (result.error as Error).message;
  assert.match(
    message,
    /^ANDROID_RUNNER_BUILD_TIMEOUT: QaReN's own Android runner build stopped in gradle build after 0\.2 s at the 600 s build ceiling; last Gradle step seen: > Task :app:compileDebugKotlin; the app was not attached yet$/,
  );
  assert.equal(effects.builds, 1);
  assert.equal(seen.aborted, true, 'Gradle was not stopped');
  assert.equal(probeProcessBirth(gradle).status, 'absent', 'a Gradle process of the build remains');
  assert.equal(fenceOwner(), undefined, 'the fence row outlived the refusal');
});

test('B3b a fence held by a live other owner past the bound refuses in fence wait', async (t) => {
  const system = apkLockSystem(t);
  const { effects } = fakeSubprocesses(t);
  captureStderr(t);
  const other = process.pid + 20;
  system.addProcess(other);
  const observed = probeProcessBirth(other);
  assert.ok(observed.status === 'present' && 'birth' in observed);
  const owner = JSON.stringify({
    nonce: 'other-check',
    birth: observed.birth,
    pgid: other,
    retained: false,
  });
  const store = openAuthorityStore(fence);
  try {
    store.database.exec(
      'CREATE TABLE IF NOT EXISTS android_apk_owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), owner TEXT NOT NULL)',
    );
    store.database.prepare('INSERT INTO android_apk_owner VALUES (1, ?)').run(owner);
  } finally {
    store.close();
  }
  t.after(() => {
    const store = openAuthorityStore(fence);
    try {
      store.database.prepare('DELETE FROM android_apk_owner WHERE owner = ?').run(owner);
    } finally {
      store.close();
    }
  });
  const result = await settle(
    system,
    client.prepareAndroidRunnerBuild({
      limitAt: performance.now() + 200,
      bound: { kind: 'walk-reserve', reserveMs: 9_500, suggestedWalkSeconds: 611 },
    }),
  );
  assert.ok('error' in result);
  assert.match(
    (result.error as Error).message,
    /^ANDROID_RUNNER_BUILD_TIMEOUT: QaReN's own Android runner build stopped in fence wait after 0\.2 s at its 10 s reserve of the walk budget for attaching the app; last Gradle step seen: none; the app was not attached yet; suggested walk budget: at least 611 s$/,
  );
  assert.equal(effects.builds, 0);
  assert.equal(fenceOwner(), owner, "the other owner's fence row changed");
});

test('B3c a stop during Gradle keeps its own reason, stops Gradle and releases the fence', async (t) => {
  const system = apkLockSystem(t);
  const seen: { aborted?: boolean } = {};
  fakeSubprocesses(t, hangsAfter('> Task :app:compileDebugKotlin\n', seen));
  const gradle = process.pid + 30;
  system.addProcess(gradle, process.pid);
  const stop = new AbortController();
  const reason = new Error('RUN_CANCELLED: the run is stopping');
  const preparing = withCancellation(stop.signal, () =>
    client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 60_000, bound: ceiling }),
  );
  await new Promise(setImmediate);
  stop.abort(reason);
  const result = await settle(system, preparing);
  assert.ok('error' in result);
  assert.equal(result.error, reason);
  assert.equal(seen.aborted, true, 'the stop did not reach Gradle');
  assert.equal(probeProcessBirth(gradle).status, 'absent', 'a Gradle process of the build remains');
  assert.equal(fenceOwner(), undefined, 'the fence row outlived the stop');
});

test(
  'B3e a driver check that outlasts the bound refuses in driver check, and a spent bound skips it',
  { timeout: 10_000 },
  async (t) => {
    const { effects } = fakeSubprocesses(t);
    let probes = 0;
    const hanging = () => {
      probes++;
      return new Promise<void>(() => undefined);
    };
    await assert.rejects(
      client.prepareAndroidRunnerBuild({
        limitAt: performance.now() + 100,
        bound: ceiling,
        beforeBuild: hanging,
      }),
      /^Error: ANDROID_RUNNER_BUILD_TIMEOUT: QaReN's own Android runner build stopped in driver check after 0\.\d s at the 600 s build ceiling; last Gradle step seen: none; the app was not attached yet$/,
    );
    assert.equal(probes, 1);
    await assert.rejects(
      client.prepareAndroidRunnerBuild({
        limitAt: performance.now() - 1,
        bound: { kind: 'walk-reserve', reserveMs: 0, suggestedWalkSeconds: 611 },
        beforeBuild: hanging,
      }),
      /^Error: ANDROID_RUNNER_BUILD_TIMEOUT: QaReN's own Android runner build stopped in driver check after 0\.0 s at its 0 s reserve/,
    );
    assert.equal(probes, 1, 'a spent bound ran the driver check');
    assert.equal(effects.builds, 0);
    assert.equal(fenceOwner(), undefined);
  },
);

test('B3f a build that ends past the bound before its timer fires refuses and leaves no prepared pair', async (t) => {
  const system = apkLockSystem(t);
  const { effects } = fakeSubprocesses(t, async (signal) => {
    const written = await writeOutputs(signal);
    // Gradle returned after the bound; the clock moves without running the timer callback.
    t.mock.timers.setTime(Date.now() + 1000);
    return written;
  });
  const stderr = captureStderr(t);
  const result = await settle(
    system,
    client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 200, bound: ceiling }),
  );
  assert.ok('error' in result);
  assert.match(
    (result.error as Error).message,
    /^ANDROID_RUNNER_BUILD_TIMEOUT: QaReN's own Android runner build stopped in gradle build after 1\.0 s at the 600 s build ceiling; last Gradle step seen: > Task :app:assembleDebug; the app was not attached yet$/,
  );
  assert.equal(fenceOwner(), undefined);
  await open();
  assert.equal(effects.builds, 2, 'open reused a pair built past the bound');
  assert.ok(!stderr.some((line) => line.includes('gradle=skipped')), stderr.join(''));
});

test('B4a a failed Gradle run refuses with its own code and the message open shows', async (t) => {
  const { effects } = fakeSubprocesses(t, async () => {
    throw Object.assign(new Error('Command failed: gradlew\nBUILD FAILED'), {
      code: 1,
      stdout: '> Task :app:compileDebugKotlin FAILED\n',
      stderr: 'BUILD FAILED',
    });
  });
  await assert.rejects(
    client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 60_000, bound: ceiling }),
    (error: Error) => {
      assert.equal(
        error.message,
        `ANDROID_RUNNER_BUILD_FAILED: qaren-android-runner source build failed (gradlew assembleDebug assembleDebugAndroidTest in ${runner}). Ensure the Android SDK + a JDK are installed and on PATH. Command failed: gradlew\nBUILD FAILED`,
      );
      return true;
    },
  );
  assert.equal(effects.builds, 1);
  assert.equal(effects.adb, 0, 'nothing was opened on the device');
  assert.equal(fenceOwner(), undefined);
});

test('B4b a runner root without gradlew defers to open, which keeps its own refusal', async (t) => {
  const { effects } = fakeSubprocesses(t);
  rmSync(gradlew);
  t.after(() => writeFileSync(gradlew, ''));
  const prepared = await client.prepareAndroidRunnerBuild({
    limitAt: performance.now() + 60_000,
    bound: ceiling,
  });
  assert.equal(prepared.status, 'deferred');
  await assert.rejects(
    client.startAndroidRunner('prepare-fixture', 'com.example', 0),
    new RegExp(`^Error: Android runner not found at ${runner} \\(no gradlew\\)\\.`),
  );
  assert.equal(effects.builds, 0);
});

test('B4c an embedded runtime starts no Gradle and arms no timer', async (t) => {
  const runtime = mkdtempSync(join(tmpdir(), 'qaren-android-prepare-runtime-'));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  const apks = join(runtime, 'android-runner-apks');
  mkdirSync(join(runtime, 'qa'));
  mkdirSync(apks);
  writeFileSync(
    join(runtime, 'package.json'),
    JSON.stringify({ name: 'qaren-runtime', version: '2.4.0' }),
  );
  const records = ['app-debug.apk', 'app-debug-androidTest.apk'].map((name) => {
    const bytes = Buffer.from(`packaged bytes for ${name}`);
    writeFileSync(join(apks, name), bytes);
    return { name, bytes: bytes.length, sha256: digest(bytes) };
  });
  writeFileSync(
    join(runtime, 'runner-manifest.json'),
    JSON.stringify({
      version: '2.4.0',
      assets: { ios: [], android: [] },
      androidRunnerMode: 'embedded',
      embeddedAndroidRunner: records,
    }),
  );
  client._setAndroidRunnerRuntimeForTest(join(runtime, 'qa'));
  t.after(() => client._setAndroidRunnerRuntimeForTest(undefined));
  const { effects } = fakeSubprocesses(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const prepared = await client.prepareAndroidRunnerBuild({
    limitAt: performance.now() + 60_000,
    bound: ceiling,
  });
  assert.equal(prepared.status, 'embedded');
  assert.equal(effects.builds, 0);
  assert.equal(timers.mock.callCount(), 0);
});

test('B4e a retained fence with a live orphan group keeps its own refusal and builds nothing', async (t) => {
  const system = apkLockSystem(t);
  const { effects } = fakeSubprocesses(t);
  const orphan = process.pid + 40;
  system.addProcess(orphan, process.pid + 41);
  system.addProcess(process.pid + 41);
  const observed = probeProcessBirth(orphan);
  assert.ok(observed.status === 'present' && 'birth' in observed);
  const owner = JSON.stringify({
    nonce: 'retained-owner',
    birth: observed.birth,
    pgid: process.pid + 41,
    retained: true,
  });
  system.processes.delete(orphan);
  const store = openAuthorityStore(fence);
  try {
    store.database.exec(
      'CREATE TABLE IF NOT EXISTS android_apk_owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), owner TEXT NOT NULL)',
    );
    store.database.prepare('INSERT INTO android_apk_owner VALUES (1, ?)').run(owner);
  } finally {
    store.close();
  }
  t.after(() => {
    const store = openAuthorityStore(fence);
    try {
      store.database.prepare('DELETE FROM android_apk_owner WHERE owner = ?').run(owner);
    } finally {
      store.close();
    }
  });
  await assert.rejects(
    client.prepareAndroidRunnerBuild({ limitAt: performance.now() + 60_000, bound: ceiling }),
    (error: Error) => error.message.startsWith('ANDROID_RUNNER_APK_LOCK_UNPROVEN: '),
  );
  assert.equal(effects.builds, 0);
  assert.equal(fenceOwner(), owner);
});

test('B4f a foreign driver found before the build refuses at once, even while another run holds the fence', async (t) => {
  const system = apkLockSystem(t);
  const { effects } = fakeSubprocesses(t);
  const stderr = captureStderr(t);
  const other = process.pid + 50;
  system.addProcess(other);
  const observed = probeProcessBirth(other);
  assert.ok(observed.status === 'present' && 'birth' in observed);
  const owner = JSON.stringify({
    nonce: 'other-check',
    birth: observed.birth,
    pgid: other,
    retained: false,
  });
  const store = openAuthorityStore(fence);
  try {
    store.database.exec(
      'CREATE TABLE IF NOT EXISTS android_apk_owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), owner TEXT NOT NULL)',
    );
    store.database.prepare('INSERT INTO android_apk_owner VALUES (1, ?)').run(owner);
  } finally {
    store.close();
  }
  t.after(() => {
    const store = openAuthorityStore(fence);
    try {
      store.database.prepare('DELETE FROM android_apk_owner WHERE owner = ?').run(owner);
    } finally {
      store.close();
    }
  });
  const busy = new HandlerError('BUSY_FOREIGN_FLOW', 'a UIAutomator driver holds the device');
  const result = await settle(
    system,
    client.prepareAndroidRunnerBuild({
      limitAt: performance.now() + 60_000,
      bound: ceiling,
      beforeBuild: async () => {
        throw busy;
      },
    }),
  );
  assert.ok('error' in result);
  assert.equal(result.error, busy);
  assert.ok(
    !stderr.some((line) => line.includes('Waiting for Android runner APK fence')),
    stderr.join(''),
  );
  assert.equal(effects.builds, 0);
  assert.equal(fenceOwner(), owner, "the other owner's fence row changed");
});
