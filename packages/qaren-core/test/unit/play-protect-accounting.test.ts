import '../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as prompt from '../../dist/domain/play-protect-prompt.js';
import { createDeviceSnapshotHandler } from '../../dist/handlers/device-session.js';
import {
  _resetAndroidFrontForTest,
  admitAndroidOpen,
  HOME_COMMAND,
  readAndroidFailureFront,
  recoverAndroidFront,
  type AndroidRecoveryDeps,
} from '../../dist/qa/android-front.js';
import {
  _setPlayProtectTimingForTest,
  FOCUS_COMMAND,
  PlayProtectGuard,
} from '../../dist/runners/play-protect-guard.js';
import { parsePublicRequest } from '../../dist/qa/wire.js';
import { parsePlan, preparePlan } from '../../dist/qa/plan.js';
import { runPlan } from '../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './qa/judgment-fixtures.ts';

const serial = 'R5CT2026AB';
const app = 'dev.qaren.testfixture';
const home = 'com.android.launcher3/.Launcher';
const appFocus = `mCurrentFocus=Window{f6b2ab9 u0 ${app}/.MainActivity}`;
const homeFocus = `mCurrentFocus=Window{a310b8e u0 ${home}}`;
const promptFocus = (token: string) =>
  `mCurrentFocus=Window{${token} u0 com.android.vending/com.google.android.finsky.protectdialogs.activity.PlayProtectDialogsActivity}`;

function front(
  initial: string,
  afterDecline = appFocus,
  reply: Awaited<ReturnType<AndroidRecoveryDeps['decline']>> = 'closed',
) {
  let focus = initial;
  const commands: string[] = [];
  const declines: string[] = [];
  const deps: AndroidRecoveryDeps = {
    async shell(_serial, command) {
      commands.push(command);
      if (command === FOCUS_COMMAND) return focus;
      if (command === HOME_COMMAND) return home;
      assert.fail(`Unexpected shell command: ${command}`);
    },
    async process() {
      assert.fail('Unexpected process probe');
    },
    log() {},
    async decline(_serial, _app, token) {
      declines.push(token);
      focus = afterDecline;
      return reply;
    },
  };
  return {
    deps,
    commands,
    declines,
    async launch() {
      focus = appFocus;
    },
  };
}

const restartable = {
  marker: false,
  stale: false,
  budgetMs: 1_000,
  cut: (): 'restartable' => 'restartable',
};

afterEach(() => {
  prompt.clearPlayProtectWindowsForTest();
  _resetAndroidFrontForTest();
});

// Approved acceptance: the Android summary stays value-free, including zero prompts and manual handling.
for (const autoDecline of [true, false]) {
  test(`zero observed prompts preserve auto-decline ${autoDecline}`, () => {
    prompt.configurePlayProtectRun({ autoDecline, phase: 'install' });
    assert.deepEqual(prompt.summarizePlayProtect(serial), {
      autoDecline,
      status: 'none',
      promptShown: false,
      shown: 0,
      pressed: 0,
      declined: 0,
      leftToOperator: 0,
      unresolved: 0,
      outcomes: [],
    });
  });
}

test('opening via the exact HOME activity and reading the same prompt again count one confirmed decline', async () => {
  const token = 'ab310ef';
  const device = front(promptFocus(token), homeFocus);
  prompt.setPlayProtectPhase('open');
  assert.deepEqual(await admitAndroidOpen(serial, app, 1_000, device.launch, device.deps), {
    kind: 'restored',
    launched: true,
  });
  assert.deepEqual(device.declines, [token]);
  prompt.setPlayProtectPhase('mid_walk');
  await readAndroidFailureFront(serial, app, 1_000, front(promptFocus(token)).deps);
  const ledger = prompt.summarizePlayProtect(serial);
  assert.deepEqual(ledger.outcomes, [
    { phase: 'open', pressed: true, declined: true, outcome: 'declined' },
  ]);
  assert.equal(ledger.shown, 1);
  assert.equal(ledger.declined, 1);
});

test('manual handling makes no decline or HOME lookup before or after a possible app action', async () => {
  prompt.configurePlayProtectRun({ autoDecline: false, phase: 'install' });
  const open = front(promptFocus('ab310ef'));
  const handle = createDeviceSnapshotHandler({
    startAndroidRunner: async () => {},
    admitAndroidOpen: (deviceId, appId, budget, launch) =>
      admitAndroidOpen(deviceId, appId, budget, launch, open.deps),
    launchAndroidApp: async () => assert.fail('Manual prompt hold launched the app'),
    probeAndroidUi: async () => assert.fail('Manual prompt hold reached readiness probe'),
    reapAndroidRunner: async () => {},
  });
  const opened = await handle({
    action: 'open',
    appId: app,
    deviceId: serial,
    platform: 'android',
    attachOnly: false,
    openDeadline: performance.now() + 1_000,
  });
  assert.equal(opened.isError, true);
  assert.equal(JSON.parse(opened.content[0].text).meta?.androidFrontHold, 'app-not-restored');
  assert.deepEqual(open.declines, []);
  assert.deepEqual(open.commands, [FOCUS_COMMAND]);

  prompt.setPlayProtectPhase('mid_walk');
  const walk = front(promptFocus('ab310f0'));
  const held = await recoverAndroidFront(serial, app, restartable, walk.deps);
  assert.equal(held.kind, 'held');
  assert.ok(held.kind === 'held');
  assert.equal(held.reason, 'app-not-restored');
  assert.equal(held.front?.refusal.code, 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT');
  assert.match(held.front?.clause ?? '', /; auto-decline: disabled$/);
  const verifyOnly = await recoverAndroidFront(
    serial,
    app,
    { ...restartable, cut: () => 'verify-only' },
    walk.deps,
  );
  assert.deepEqual(verifyOnly, { kind: 'not-applicable' });
  assert.deepEqual(walk.declines, []);
  assert.deepEqual(walk.commands, [FOCUS_COMMAND, FOCUS_COMMAND]);
  const ledger = prompt.summarizePlayProtect(serial);
  assert.equal(ledger.status, 'left_to_operator');
  assert.equal(ledger.pressed, 0);
  assert.equal(ledger.leftToOperator, 2);
  assert.deepEqual(
    ledger.outcomes.map(({ phase, reason }) => [phase, reason]),
    [
      ['open', 'auto_decline_disabled'],
      ['mid_walk', 'auto_decline_disabled'],
    ],
  );
});

function installFocus(t: TestContext, read: () => string, respond = (_args: string[]) => '') {
  const commands: string[][] = [];
  const original = childProcess.execFile;
  childProcess.execFile = Object.assign(() => assert.fail('Expected a promisified adb call'), {
    [promisify.custom]: async (file: string, args: string[]) => {
      assert.equal(file, 'adb');
      assert.deepEqual(args.slice(0, 2), ['-s', serial]);
      commands.push(args.slice(2));
      return {
        stdout: args[2] === 'shell' && args[3] === FOCUS_COMMAND ? read() : respond(args.slice(2)),
      };
    },
  });
  syncBuiltinESMExports();
  _setPlayProtectTimingForTest({ pollMs: 1, decideMs: 25 });
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    _setPlayProtectTimingForTest();
  });
  return commands;
}

test('manual handling skips the standalone pre-install prompt check', async (t) => {
  prompt.configurePlayProtectRun({ autoDecline: false, phase: 'install' });
  const commands = installFocus(t, () => promptFocus('ab310ef'));
  await new PlayProtectGuard(serial).check();
  assert.deepEqual(commands, []);
});

for (const scenario of ['success', 'signature', 'downgrade', 'held']) {
  test(`manual handling observes runner install ${scenario} without dumping or tapping`, async (t) => {
    prompt.configurePlayProtectRun({ autoDecline: false, phase: 'install' });
    const pending = Promise.withResolvers<string>();
    const failure = Object.assign(new Error('adb install -r did not complete'), {
      stdout: scenario === 'signature' ? 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]' : '',
      stderr: scenario === 'downgrade' ? 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]' : '',
    });
    let focus = promptFocus('ab310ef');
    let seen = false;
    const commands = installFocus(t, () => {
      if (!seen) {
        seen = true;
        setImmediate(() => {
          if (scenario === 'success' || scenario === 'signature') focus = appFocus;
          if (scenario === 'success') pending.resolve('Success');
          else pending.reject(failure);
        });
      }
      return focus;
    });
    // The guard's polling timer is unref'ed; a real adb subprocess keeps the loop alive.
    const timeout = setTimeout(
      () => pending.reject(new Error('runner install fixture timed out')),
      500,
    );
    t.after(() => clearTimeout(timeout));
    const install = new PlayProtectGuard(serial).during(() => pending.promise);
    if (scenario === 'success') assert.equal(await install, 'Success');
    else if (scenario === 'held')
      await assert.rejects(install, /ANDROID_PLAY_PROTECT_PROMPT:.*auto-decline: disabled/);
    else await assert.rejects(install, (error) => error === failure);
    assert.ok(commands.length > 0);
    assert.deepEqual(
      commands,
      commands.map(() => ['shell', FOCUS_COMMAND]),
    );
    assert.deepEqual(prompt.summarizePlayProtect(serial).outcomes, [
      {
        phase: 'install',
        pressed: false,
        declined: false,
        outcome: 'left_to_operator',
        reason:
          scenario === 'success' || scenario === 'signature'
            ? 'cleared_during_install'
            : 'auto_decline_disabled',
      },
    ]);
  });
}

// An adb install result says nothing about whether the observed prompt moved.
for (const { state, nextFocus, outcome, reason } of [
  {
    state: 'still focused',
    nextFocus: promptFocus('ab310ef'),
    outcome: 'unresolved',
    reason: 'not_recovered',
  },
  { state: 'unreadable', nextFocus: '', outcome: 'unresolved', reason: 'not_recovered' },
  { state: 'gone', nextFocus: appFocus, outcome: 'cleared', reason: 'moved' },
]) {
  test(`a failed install keeps its error and records the last focus evidence when the prompt is ${state}`, async (t) => {
    prompt.configurePlayProtectRun({ autoDecline: true, phase: 'install' });
    const pending = Promise.withResolvers<string>();
    const failure = new Error('Failure [INSTALL_FAILED_VERSION_DOWNGRADE]');
    let focusReads = 0;
    const commands = installFocus(
      t,
      () => {
        if (++focusReads === 1) return promptFocus('ab310ef');
        pending.reject(failure);
        return nextFocus;
      },
      () => `<hierarchy rotation="0">
      <node text="Send this time" package="com.android.vending" clickable="true" enabled="true" bounds="[78,1074][641,1179]" />
      <node text="Don&apos;t send" package="com.android.vending" clickable="true" enabled="true" bounds="[78,1184][641,1289]" />
    </hierarchy>`,
    );
    // The guard's polling timer is unref'ed; a real adb subprocess keeps the loop alive.
    const timeout = setTimeout(
      () => pending.reject(new Error('runner install fixture timed out')),
      500,
    );
    t.after(() => clearTimeout(timeout));
    await assert.rejects(
      new PlayProtectGuard(serial).during(() => pending.promise),
      (error) => error === failure,
    );
    const ledger = prompt.summarizePlayProtect(serial);
    assert.deepEqual(ledger.outcomes, [
      { phase: 'install', pressed: false, declined: false, outcome, reason },
    ]);
    assert.equal(ledger.status, outcome);
    assert.deepEqual(
      commands.map(([command]) => command),
      ['shell', 'exec-out', 'shell'],
    );
  });
}

function requestLine(autoDecline: unknown, privateValue?: string) {
  const runId = 'check-play-protect-accounting';
  return JSON.stringify({
    v: 1,
    runId,
    seq: 1,
    type: 'request',
    payload: {
      runId,
      t0: Date.now(),
      walkBudgetMs: 1_000,
      attachBudgetMs: 1_000,
      platform: 'android',
      appId: app,
      appRoot: tmpdir(),
      runDir: tmpdir(),
      lease: 'check:0123456789abcdef',
      playProtectAutoDecline: autoDecline,
      target: {
        deviceId: serial,
        deviceName: 'Android QA phone',
        metroPort: 8081,
        metroUrlForDevice: 'http://127.0.0.1:8081',
        worktree: tmpdir(),
      },
      ...(privateValue
        ? {
            plan: '1. Fill "password" with input PASSWORD',
            inputProtocol: 1,
            inputs: { PASSWORD: privateValue },
          }
        : { plan: '1. Tap "Continue"' }),
    },
  });
}

test('the wire keeps a boolean opt-out and rejects a null opt-out', () => {
  assert.equal(parsePublicRequest(requestLine(false)).playProtectAutoDecline, false);
  assert.throws(() => parsePublicRequest(requestLine(null)), /missing required fields/);
});

test('a secret Core child keeps the opted-out summary on a pre-open lease refusal', () => {
  const privateValue = 'qa-login-secret-not-for-wire';
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../../dist/qa/walk.js', import.meta.url))],
    {
      input: `${requestLine(false, privateValue)}\n`,
      encoding: 'utf8',
      timeout: 5_000,
      env: { HOME: tmpdir(), TMPDIR: tmpdir(), PATH: tmpdir() },
    },
  );
  assert.equal(child.status, 4, child.stderr);
  const wire = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const terminal = wire.at(-1);
  assert.equal(terminal.type, 'result');
  assert.equal(terminal.payload.code, 'LEASE_MISMATCH');
  assert.deepEqual(terminal.payload.playProtect, {
    autoDecline: false,
    status: 'none',
    promptShown: false,
    shown: 0,
    pressed: 0,
    declined: 0,
    leftToOperator: 0,
    unresolved: 0,
    outcomes: [],
  });
  assert.ok(!(child.stdout + child.stderr).includes(privateValue));
});

test('confirmed declines are kept in phase order and a moved prompt is not counted as a press', async (t) => {
  const node = (label: string, vertical: number) =>
    `<node text="${label}" package="com.android.vending" clickable="true" enabled="true" bounds="[78,${vertical}][641,${vertical + 105}]"/>`;
  let focus = promptFocus('ab310ef');
  const commands = installFocus(
    t,
    () => focus,
    ([verb, command]) => {
      if (verb === 'exec-out' && command.includes('uiautomator dump'))
        return `<hierarchy>${node('Send this time', 1074)}${node('Don&apos;t send', 1184)}</hierarchy>`;
      if (verb === 'shell' && command.includes('input tap')) {
        focus = appFocus;
        return 'qaren-press=0\n';
      }
      return '';
    },
  );
  await new PlayProtectGuard(serial).check();
  assert.equal(commands.filter(([, command]) => command.includes('input tap')).length, 1);
  prompt.setPlayProtectPhase('open');
  const opening = front(promptFocus('ab310f0'));
  assert.deepEqual(await admitAndroidOpen(serial, app, 1_000, opening.launch, opening.deps), {
    kind: 'restored',
    launched: false,
  });
  prompt.setPlayProtectPhase('mid_walk');
  const middle = front(promptFocus('ab310f1'));
  assert.deepEqual(await recoverAndroidFront(serial, app, restartable, middle.deps), {
    kind: 'restored',
    declined: true,
  });
  const moved = front(promptFocus('ab310f2'), appFocus, 'moved');
  assert.deepEqual(await recoverAndroidFront(serial, app, restartable, moved.deps), {
    kind: 'restored',
    declined: false,
  });
  const ledger = prompt.summarizePlayProtect(serial);
  assert.equal(ledger.status, 'declined');
  assert.equal(ledger.shown, 4);
  assert.equal(ledger.pressed, 3);
  assert.equal(ledger.declined, 3);
  assert.deepEqual(
    ledger.outcomes.map(({ phase, outcome }) => [phase, outcome]),
    [
      ['install', 'declined'],
      ['open', 'declined'],
      ['mid_walk', 'declined'],
      ['mid_walk', 'cleared'],
    ],
  );
  assert.equal(ledger.outcomes[3].reason, 'moved');
});

test('an independently moved prompt is cleared, not declined', async () => {
  const moved = front(promptFocus('ab310ef'), appFocus, 'moved');
  await recoverAndroidFront(serial, app, restartable, moved.deps);
  const result = prompt.summarizePlayProtect(serial);
  assert.equal(result.status, 'cleared');
  assert.equal(result.pressed, 0);
  assert.equal(result.declined, 0);
});

test('unresolved outcomes distinguish possible presses and stop at eight windows', async () => {
  const cases: {
    reply: Awaited<ReturnType<AndroidRecoveryDeps['decline']>>;
    pressed: boolean;
    reason: string;
  }[] = [
    { reply: 'not-closed', pressed: true, reason: 'not_closed' },
    { reply: 'press-refused', pressed: true, reason: 'press_refused' },
    { reply: 'authority-changed', pressed: true, reason: 'unproven' },
    { reply: 'unproven', pressed: false, reason: 'unproven' },
    { reply: 'closed', pressed: false, reason: 'repeated' },
  ];
  for (const [i, { reply }] of cases.entries()) {
    const device = front(promptFocus(`ab310f${i}`), appFocus, reply);
    assert.equal((await recoverAndroidFront(serial, app, restartable, device.deps)).kind, 'held');
  }
  for (const token of ['ab310f5', 'ab310f6', 'ab310f7', 'ab310f8']) {
    await readAndroidFailureFront(serial, app, 1_000, front(promptFocus(token)).deps);
  }
  const result = prompt.summarizePlayProtect(serial);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.shown, 8);
  assert.equal(result.pressed, 3);
  assert.equal(result.declined, 0);
  assert.equal(result.unresolved, 8);
  assert.deepEqual(
    result.outcomes.slice(0, 5).map(({ pressed, reason }) => ({ pressed, reason })),
    cases.map(({ pressed, reason }) => ({ pressed, reason })),
  );
});

test('cancellation while opening retains the Android summary and configured opt-out', () => {
  const { payload } = JSON.parse(requestLine(false));
  const prepared = preparePlan(payload.plan, parsePlan(payload.plan).blocks);
  const url = (file: string) => new URL(`../../dist/qa/${file}.js`, import.meta.url).href;
  const script = `
    import { mainRequest } from ${JSON.stringify(url('walk'))};
    import { ObservedPrivacy } from ${JSON.stringify(url('privacy'))};
    await mainRequest(${JSON.stringify({ ...payload, prepared })}, new ObservedPrivacy(), process.ppid, undefined,
      async () => {
        await new Promise((resolve, reject) => {
          const watchdog = setTimeout(() => reject(new Error('SIGTERM did not arrive')), 1_000);
          process.once('SIGTERM', () => { clearTimeout(watchdog); resolve(); });
          process.kill(process.pid, 'SIGTERM');
        });
        throw new Error('device session stopped');
      });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5_000,
    env: { HOME: tmpdir(), TMPDIR: tmpdir(), PATH: tmpdir(), QAREN_DEVICE_LEASE: payload.lease },
  });
  assert.equal(child.status, 4, child.stderr);
  const result = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .at(-1).payload;
  assert.equal(result.code, 'RUN_CANCELLED');
  assert.equal(result.playProtect.autoDecline, false);
  assert.equal(result.playProtect.status, 'none');
});

for (const sent of [false, true]) {
  test(`an opted-out prompt ${sent ? 'after' : 'before'} an app press preserves the right verdict`, async () => {
    prompt.configurePlayProtectRun({ autoDecline: false, phase: 'mid_walk' });
    const draft = screen([element('@save', 'Save', { testID: 'save' })]);
    const fixture = walker(
      [draft],
      scriptedJudge(() => ({})),
    );
    const device = front(promptFocus('ab310ef'));
    fixture.deps.platform = 'android';
    fixture.deps.failureFront = () => readAndroidFailureFront(serial, app, 1_000, device.deps);
    fixture.deps.recoverFront = (request) => recoverAndroidFront(serial, app, request, device.deps);
    let calls = 0;
    fixture.deps.press = async (_ref, context) => {
      calls++;
      context.authorize();
      return context.refuseFrontEdge(sent ? 'possible' : 'none');
    };
    const plan = parsePlan('1. Tap "Save"\n✓ "Review"').blocks;
    assert.ok(plan);
    const result = await runPlan(plan, fixture.deps);
    assert.equal(calls, 1);
    assert.deepEqual(device.declines, []);
    if (sent) {
      assert.equal(result.verdict, 'FAIL');
      assert.match(result.failure?.seen ?? '', /ACTION_OUTCOME_UNCERTAIN.*auto-decline: disabled/);
    } else {
      assert.equal(result.verdict, 'REFUSED');
      assert.ok(result.verdict === 'REFUSED');
      assert.equal(result.code, 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT');
      assert.match(result.message, /auto-decline: disabled; hold: app-not-restored$/);
    }
  });
}
