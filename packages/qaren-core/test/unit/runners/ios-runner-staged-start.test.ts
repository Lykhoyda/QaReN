import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

// AI-523: QaReN's iOS runner start has two stages, each with its own window: XCTest starting the
// runner's test, then the runner's listener. A window that ends with no restart possible inside
// the deadline gives the start the time up to that deadline. The driver is a fake xcodebuild whose
// lines arrive at scripted times; the clock and timers are mocked together.

const root = mkdtempSync(join(process.cwd(), '.ios-runner-staged-start-'));
const savedEnv = { ...process.env };
process.env.QAREN_NATIVE_RUNNER_ROOT = root;
process.env.QAREN_HOME = join(root, 'home');
process.env.QAREN_DEVICE_LEASE = `staged-start:${'f'.repeat(32)}`;
// Local artifacts: the stand-in project above, never a download.
process.env.RN_RUNNER_BUILD = 'local';
delete process.env.RN_FAST_RUNNER_READY_TIMEOUT_MS;
const runnerRoot = join(root, 'qaren-ios-runner');
mkdirSync(join(runnerRoot, 'QarenIosRunner', 'QarenIosRunner.xcodeproj'), { recursive: true });
const products = join(runnerRoot, 'build', 'DerivedData', 'Build', 'Products');
mkdirSync(products, { recursive: true });
writeFileSync(join(products, 'fixture.xctestrun'), '');

const runner = await import('../../../dist/runners/qaren-ios-runner-client.js');
const { ensureRunnerForCommand } = await import('../../../dist/agent-device-wrapper.js');
const stateFiles = await import('../../../dist/util/secure-state-file.js');
const device = '00000000-0000-0000-0000-0000000000A1';
const bundle = 'com.example.fixture';
const XCTEST_START = "Test Case '-[QaReN.QarenIosRunnerTests testCommand]' started.\n";
const READY = 'RN_FAST_RUNNER_LISTENER_READY\nRN_FAST_RUNNER_PORT=22089\n';

test.after(() => {
  runner._setFastRunnerStateForTest(null);
  process.env = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

function driver() {
  const signals: (string | undefined)[] = [];
  return Object.assign(new EventEmitter(), {
    pid: process.pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill(signal?: string) {
      signals.push(signal);
      return true;
    },
    signals,
  });
}

async function harness(t: TestContext) {
  const children: ReturnType<typeof driver>[] = [];
  t.mock.method(childProcess, 'spawn', (command: string, args: string[]) => {
    assert.equal(command, 'xcodebuild');
    assert.equal(args[0], 'test-without-building');
    const child = driver();
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  let clock = 1_000_000;
  t.mock.method(performance, 'now', () => clock);
  const logged: string[] = [];
  t.mock.method(console, 'error', (line: unknown) => {
    logged.push(String(line));
  });
  // An empty state file stops adoption of anything left on this machine.
  stateFiles.writeJsonStateFileAtomic(runner.iosStatePath(device), {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    for (const child of children)
      if (child.exitCode === null) {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      }
    runner._setFastRunnerStateForTest(null);
    t.mock.timers.reset();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const advance = async (ms: number) => {
    for (let left = ms; left > 0; left -= 100) {
      clock += Math.min(100, left);
      t.mock.timers.tick(Math.min(100, left));
    }
    await nextTurn();
  };
  const spawned = async (count = 1) => {
    for (let turn = 0; turn < 50 && children.length < count; turn++) await nextTurn();
    assert.equal(children.length, count, 'the start reached its launch');
    return children[count - 1]!;
  };
  const say = async (line: string) => {
    children.at(-1)!.stdout.write(line);
    await nextTurn();
  };
  const settledState = (promise: Promise<unknown>) => {
    let outcome: { state: string; value?: unknown } = { state: 'pending' };
    promise.then(
      (value) => (outcome = { state: 'resolved', value }),
      (value) => (outcome = { state: 'rejected', value }),
    );
    return () => outcome;
  };
  return { advance, spawned, say, settledState, logged, children, now: () => clock };
}

function timedOut(outcome: () => { state: string; value?: unknown }) {
  const { state, value } = outcome();
  assert.equal(state, 'rejected');
  assert.ok(value instanceof runner.RunnerStartTimeoutError, String(value));
  return value;
}

const start = (opts: { restartable?: boolean; readyDeadline?: number } = {}) =>
  runner.startFastRunner(device, bundle, undefined, { forceLocalBuild: true, ...opts });

test('S1 a slow XCTest start leaves the listener its own window: ready at 47 s', async (t) => {
  const h = await harness(t);
  const starting = start({ restartable: true });
  const outcome = h.settledState(starting);
  const child = await h.spawned();
  await h.advance(22_000);
  await h.say(XCTEST_START);
  await h.advance(25_000);
  assert.equal(outcome().state, 'pending', 'the listener still has its own window at 47 s');
  await h.say(READY);
  const state = await starting;
  assert.equal(state.port, 22089);
  assert.deepEqual(child.signals, [], 'a progressing start is never interrupted');
  assert.ok(
    h.logged.includes('Fast runner ready after 47.0 s (runner test started after 22.0 s)'),
    h.logged.join('\n'),
  );
});

test('S2 no test start: interrupted at 30 s with the stage named, for a restart', async (t) => {
  const h = await harness(t);
  const outcome = h.settledState(start({ restartable: true }));
  const child = await h.spawned();
  await h.advance(29_900);
  assert.equal(outcome().state, 'pending');
  await h.advance(100);
  const value = timedOut(outcome);
  assert.deepEqual(value.report, { stage: 'xctest', waitedMs: 30_000, restart: true });
  assert.match(value.message, /XCTest had not started the runner's test after 30\.0 s/);
  assert.deepEqual(child.signals, ['SIGINT']);
});

test('S3 the listener window starts at the test start: refused at 35 s, not 30 s', async (t) => {
  const h = await harness(t);
  const outcome = h.settledState(start());
  const child = await h.spawned();
  await h.advance(5_000);
  await h.say(XCTEST_START);
  await h.advance(29_900);
  assert.equal(outcome().state, 'pending', 'no window ends at 30 s from launch');
  assert.deepEqual(child.signals, []);
  await h.advance(100);
  const value = timedOut(outcome);
  assert.deepEqual(value.report, {
    stage: 'listener',
    testStartMs: 5_000,
    waitedMs: 35_000,
    restart: false,
  });
  assert.match(
    value.message,
    /started the runner's test after 5\.0 s and its listener was not ready 30\.0 s later/,
  );
  assert.deepEqual(child.signals, ['SIGINT']);
});

test('S4 with no time for a restart, the start keeps waiting until the deadline', async (t) => {
  const h = await harness(t);
  const outcome = h.settledState(start({ restartable: true, readyDeadline: h.now() + 95_000 }));
  const child = await h.spawned();
  await h.advance(40_000);
  assert.deepEqual(child.signals, [], 'not interrupted at its 30 s window: a restart cannot fit');
  await h.say(XCTEST_START);
  await h.advance(40_000);
  assert.equal(outcome().state, 'pending');
  await h.say(READY);
  await h.advance(100);
  assert.equal(outcome().state, 'resolved');
  assert.deepEqual(child.signals, []);
});

test('S5 when a restart fits inside the deadline, the 30 s window ends the start for it', async (t) => {
  const h = await harness(t);
  const outcome = h.settledState(start({ restartable: true, readyDeadline: h.now() + 200_000 }));
  const child = await h.spawned();
  await h.advance(30_000);
  const value = timedOut(outcome);
  assert.deepEqual(value.report, { stage: 'xctest', waitedMs: 30_000, restart: true });
  assert.deepEqual(child.signals, ['SIGINT']);
});

test('S6 a start that keeps the time is interrupted at the deadline, not before', async (t) => {
  const h = await harness(t);
  const outcome = h.settledState(start({ restartable: true, readyDeadline: h.now() + 95_000 }));
  const child = await h.spawned();
  await h.advance(94_900);
  assert.equal(outcome().state, 'pending');
  assert.deepEqual(child.signals, []);
  await h.advance(100);
  const value = timedOut(outcome);
  assert.deepEqual(value.report, { stage: 'xctest', waitedMs: 95_000, restart: false });
  assert.deepEqual(child.signals, ['SIGINT']);
});

test('S7 control: a start bounded to one window (the attach-only relaunch) still ends there', async (t) => {
  const h = await harness(t);
  const outcome = h.settledState(start({ readyDeadline: h.now() + 30_000 }));
  const child = await h.spawned();
  await h.advance(20_000);
  await h.say(XCTEST_START);
  await h.advance(9_900);
  assert.equal(outcome().state, 'pending');
  await h.advance(100);
  assert.equal(outcome().state, 'rejected', 'the deadline still bounds the whole start');
  assert.deepEqual(child.signals, ['SIGINT']);
});

test("S8 the runner's own first line marks the test start when XCTest's line is absent", async (t) => {
  const h = await harness(t);
  const starting = start();
  const outcome = h.settledState(starting);
  const child = await h.spawned();
  await h.advance(25_000);
  await h.say('2026-11-30 12:00:00.000 QaReN-Runner[42:7] RN_FAST_RUNNER_DESIRED_PORT=0\n');
  await h.advance(25_000);
  assert.equal(outcome().state, 'pending');
  await h.say(READY);
  assert.equal((await starting).port, 22089);
  assert.deepEqual(child.signals, []);
});

test('S9 a test-start line split across output chunks is still seen', async (t) => {
  const h = await harness(t);
  const starting = start();
  const outcome = h.settledState(starting);
  await h.spawned();
  await h.advance(10_000);
  await h.say("Test Case '-[QaReN.QarenIosRunnerTests testC");
  await h.advance(1_000);
  await h.say("ommand]' started.\n");
  await h.advance(28_000);
  assert.equal(outcome().state, 'pending', 'the listener window runs from 11 s to 41 s');
  await h.say(READY);
  assert.equal((await starting).port, 22089);
});

test('S10 ensureFastRunner returns what QaReN saw of a start that missed its window', async (t) => {
  const h = await harness(t);
  const ensuring = runner.ensureFastRunner(device, bundle, {
    forceLocalBuild: true,
    restartable: true,
  });
  const outcome = h.settledState(ensuring);
  await h.spawned();
  await h.advance(30_000);
  assert.equal(outcome().state, 'resolved');
  assert.deepEqual(outcome().value, { stage: 'xctest', waitedMs: 30_000, restart: true });
});

test('S11 a driver that ends by itself while its start waits past a window keeps the facts', async (t) => {
  const h = await harness(t);
  const outcome = h.settledState(start({ restartable: true, readyDeadline: h.now() + 95_000 }));
  const child = await h.spawned();
  await h.advance(40_000);
  assert.equal(outcome().state, 'pending', 'waiting past its window');
  child.exitCode = 65;
  child.emit('exit', 65, null);
  await nextTurn();
  const value = timedOut(outcome);
  assert.deepEqual(value.report, { stage: 'xctest', waitedMs: 40_000, restart: true, ended: true });
  assert.match(value.message, /after 40\.0 s, when its xcodebuild ended$/);
  assert.deepEqual(child.signals, [], 'never interrupted: it ended by itself');
});

// The probe answers from the runner state the real start leaves behind.
const commandDeps = {
  probe: async () =>
    runner.getFastRunnerState() ? { liveness: 'alive' as const } : { liveness: 'dead' as const },
  prebuilt: () => true,
  adopt: () => {},
};

test('E9 GH #629 under the default budget: an overrun first start is waited on, not retried', async (t) => {
  const h = await harness(t);
  const ensuring = ensureRunnerForCommand(device, bundle, {
    ...commandDeps,
    readyDeadline: h.now() + 90_000,
  });
  const outcome = h.settledState(ensuring);
  const child = await h.spawned();
  await h.advance(45_000);
  await h.say(XCTEST_START);
  await h.advance(15_000);
  await h.say(READY);
  await h.advance(100);
  assert.equal(outcome().state, 'resolved');
  assert.deepEqual(outcome().value, { ok: true });
  assert.equal(h.children.length, 1, 'one start, never restarted');
  assert.deepEqual(child.signals, []);
});

test('E10 the real wait for an interrupted start: no second start at 5 s, one after its exit', async (t) => {
  const h = await harness(t);
  const ensuring = ensureRunnerForCommand(device, bundle, commandDeps);
  const outcome = h.settledState(ensuring);
  const first = await h.spawned();
  await h.advance(30_000);
  assert.deepEqual(first.signals, ['SIGINT', 'SIGINT'], 'the window and the wait interrupt it');
  await h.advance(5_000);
  assert.equal(h.children.length, 1, 'still waiting for the first driver to exit');
  await h.advance(15_000);
  first.exitCode = 0;
  first.emit('exit', 0, null);
  stateFiles.writeJsonStateFileAtomic(runner.iosStatePath(device), {});
  await h.spawned(2);
  await h.say(READY);
  await h.advance(100);
  assert.equal(outcome().state, 'resolved');
  assert.deepEqual(outcome().value, {
    ok: true,
    note: 'runner ready after one first-start retry (fresh-simulator XCTest bootstrap)',
  });
  assert.equal(h.children.length, 2);
  assert.ok(
    h.logged.includes('Fast runner start 1 exited 20.0 s into a 30.0 s wait'),
    h.logged.join('\n'),
  );
});
