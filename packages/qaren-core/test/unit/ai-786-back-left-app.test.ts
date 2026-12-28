// AI-786: an Android Back after which the device's home activity is in front ends as a plain step
// failure `back-left-app`; any other proven front is added to the uncertain step; nothing is resent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../../dist/qa/plan.js';
import { runPlan } from '../../dist/qa/walker.js';
import { RunInputs, withInputs } from '../../dist/qa/inputs.js';
import { ObservedPrivacy } from '../../dist/qa/privacy.js';
import type { QaDispatchContext } from '../../dist/domain/qa-dispatch.js';
import { element, screen, scriptedJudge, walker } from './qa/judgment-fixtures.ts';

// Loaded lazily: these modules do not exist on the base, where only the walker rows run red.
const front = () => import('../../dist/domain/front-window.js');
const adapter = () => import('../../dist/qa/android-front.js');
const guard = () => import('../../dist/runners/play-protect-guard.js');

const APP = 'com.example.app';
const HOME_PKG = 'com.google.android.apps.nexuslauncher';
const LEFT =
  'Back left the app: its window was no longer in front afterwards; front: launcher (com.google.android.apps.nexuslauncher)';
const NEXT =
  "Back on this screen closes the app. Close it with its own control in the plan, or fix the app's Back handling.";
const LABEL = 'PRIVATE-screen-label';
const SECRET = 'PRIVATE-input-value';
const PLAN = '1. Go back';

type Refusal = 'context' | 'unconfirmed' | 'expired';
type Front = Record<string, unknown> | 'throws' | undefined;

async function run(opts: {
  front?: Front | 'aborts';
  refusal?: Refusal;
  plan?: string;
  withSecret?: boolean;
  noDep?: boolean;
  cancelAfterSend?: boolean;
  expose?: (f: ReturnType<typeof walker>) => void;
}) {
  const f = walker(
    [screen([element('@save', 'Save'), element('@note', LABEL, { kind: 'text' })])],
    scriptedJudge(() => ({})),
  );
  opts.expose?.(f);
  const clock = { now: 0 };
  f.deps.now = () => clock.now;
  let cancelled = false;
  f.deps.cancelled = () => cancelled;
  const refuse = (context: QaDispatchContext) => {
    context.authorize();
    if (opts.cancelAfterSend) cancelled = true;
    if ((opts.refusal ?? 'context') === 'context') context.invalidate();
    if (opts.refusal === 'unconfirmed')
      (context.refuse as (code: string, reason: string) => never)(
        'ACTION_OUTCOME_UNCERTAIN',
        'dispatch-unconfirmed',
      );
    clock.now += 20_000;
    context.check();
  };
  f.deps.back = async (context) => {
    f.actions.push('back');
    // A second Back for one plan line is the defect itself: end the walk instead of looping.
    if (f.actions.filter((action) => action === 'back').length > 1)
      throw new Error('a second Back was sent');
    refuse(context);
    return { ok: true, proven: false };
  };
  f.deps.press = async (ref, context) => {
    f.actions.push(`press ${ref}`);
    refuse(context!);
    return { ok: true, proven: false };
  };
  let frontReads = 0;
  if (!opts.noDep)
    (f.deps as unknown as Record<string, unknown>).frontAfterBack = async () => {
      frontReads++;
      if (opts.front === 'throws') throw new Error('adb: device offline');
      if (opts.front === 'aborts') throw abortError();
      return opts.front;
    };
  const walk = () => runPlan(parsePlan(opts.plan ?? PLAN).blocks!, f.deps);
  let result;
  if (opts.withSecret) {
    const privacy = new ObservedPrivacy();
    f.deps.privacy = privacy;
    result = await withInputs(new RunInputs({ PASSWORD: SECRET }, ['PASSWORD'], privacy), walk);
  } else result = await walk();
  return { f, result, frontReads: () => frontReads };
}

const LAUNCHER_HOME = { front: 'launcher', homePackage: HOME_PKG, appAlive: true };
const abortError = () => Object.assign(new Error('the run is stopping'), { name: 'AbortError' });

test('B1 home activity in front after Back, app alive: plain failure back-left-app, one Back', async () => {
  const { f, result, frontReads } = await run({ front: LAUNCHER_HOME });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.failure?.step, 1);
  assert.ok(
    result.failure!.seen.startsWith(`${LEFT}; last observed on screen: `),
    result.failure!.seen,
  );
  assert.doesNotMatch(result.failure!.seen, /ACTION_OUTCOME_UNCERTAIN/);
  assert.equal(result.failure?.subreason, 'back-left-app');
  assert.equal(result.failure?.suggestion, NEXT);
  // Not the plan step's own judgment: a saved plan is not marked broken by it.
  assert.equal(result.failure?.kind, undefined);
  assert.equal(result.refusal, undefined);
  assert.deepEqual(f.actions, ['back']);
  assert.equal(frontReads(), 1);
  assert.deepEqual(
    result.steps.map(({ attempt, outcome }) => [attempt, outcome]),
    [[1, 'fail']],
  );
});

test('B1p back-left-app with private inputs: screen text withheld, nothing private', async () => {
  const { result } = await run({ front: LAUNCHER_HOME, withSecret: true });
  assert.equal(result.failure?.subreason, 'back-left-app');
  assert.ok(result.failure!.seen.startsWith(LEFT));
  assert.match(result.failure!.seen, /screen text withheld/);
  const output = JSON.stringify(result);
  for (const canary of [SECRET, LABEL]) assert.ok(!output.includes(canary), canary);
});

for (const [name, read, clause] of [
  ['B2 other app in front', { front: 'other-app' }, '; front: other-app'],
  ['B2b system dialog in front', { front: 'system-dialog' }, '; front: system-dialog'],
  [
    'B5 home activity in front, app process gone',
    { front: 'launcher', homePackage: HOME_PKG, appAlive: false },
    `; front: launcher (${HOME_PKG})`,
  ],
  [
    'B5b home activity in front, app process unread',
    { front: 'launcher', homePackage: HOME_PKG },
    `; front: launcher (${HOME_PKG})`,
  ],
  ['B6 launcher package, not its home activity', { front: 'launcher' }, '; front: launcher'],
] as const) {
  test(`${name}: stays uncertain with the front word, one Back`, async () => {
    const { f, result, frontReads } = await run({ front: read });
    assert.equal(result.verdict, 'FAIL');
    assert.ok(
      result.failure!.seen.startsWith(
        `ACTION_OUTCOME_UNCERTAIN${clause}; last observed on screen: `,
      ),
      result.failure!.seen,
    );
    assert.equal(result.failure?.subreason, 'context-unverified');
    assert.equal(result.failure?.suggestion, undefined);
    assert.deepEqual(f.actions, ['back']);
    assert.equal(frontReads(), 1);
    if (!('homePackage' in read)) assert.doesNotMatch(result.failure!.seen, /\(/);
  });
}

const today = async () => (await run({ noDep: true })).result;

for (const [name, read] of [
  ['B3 app still in front', { front: 'app' }],
  ['B4 focus read fails', 'throws'],
  ['B4b nothing proven', { front: 'unknown' }],
  ['B4c no answer', undefined],
] as const) {
  // Controls: they pass on the base too.
  test(`${name}: today's uncertain step unchanged, one Back`, async () => {
    const { f, result } = await run({ front: read });
    assert.deepEqual(result, await today());
    assert.equal(result.failure?.subreason, 'context-unverified');
    assert.match(result.failure!.seen, /^ACTION_OUTCOME_UNCERTAIN; last observed on screen: /);
    assert.deepEqual(f.actions, ['back']);
  });
}

test('B7 no front reader (iOS): today unchanged', async () => {
  const { f, result } = await run({ noDep: true });
  assert.equal(result.failure?.subreason, 'context-unverified');
  assert.deepEqual(f.actions, ['back']);
});

test('B8 a Tap that lost its context never reads the front', async () => {
  const { f, result, frontReads } = await run({ front: LAUNCHER_HOME, plan: '1. Tap "Save"' });
  assert.equal(result.failure?.subreason, 'context-unverified');
  assert.match(result.failure!.seen, /^ACTION_OUTCOME_UNCERTAIN; last observed/);
  assert.deepEqual(f.actions, ['press @save']);
  assert.equal(frontReads(), 0);
});

for (const [name, refusal, reason] of [
  ['B9 an unconfirmed Back', 'unconfirmed', 'dispatch-unconfirmed'],
  ['B10 an expired Back', 'expired', 'deadline-expired'],
] as const) {
  test(`${name} never reads the front`, async () => {
    const { f, result, frontReads } = await run({ front: LAUNCHER_HOME, refusal });
    assert.equal(result.failure?.subreason, reason);
    assert.deepEqual(f.actions, ['back']);
    assert.equal(frontReads(), 0);
  });
}

test('B11 an aborted front read ends the walk with the abort, after one Back', async () => {
  let walked: ReturnType<typeof walker> | undefined;
  await assert.rejects(
    run({
      front: 'aborts',
      expose: (f) => {
        walked = f;
      },
    }),
    { name: 'AbortError' },
  );
  assert.deepEqual(walked?.actions, ['back']);
});

test('B12 a run cancelled after the send never reads the front', async () => {
  const outcome = await run({ front: LAUNCHER_HOME, cancelAfterSend: true }).then(
    (done) => done,
    (error: unknown) => ({ error }),
  );
  assert.ok('f' in outcome, String((outcome as { error?: unknown }).error));
  assert.deepEqual(outcome.f.actions, ['back']);
  assert.equal(outcome.frontReads(), 0);
  assert.notEqual(outcome.result.failure?.subreason, 'back-left-app');
});

// Focus lines in the form `dumpsys window` prints them.
const focus = (component: string) => `  mCurrentFocus=Window{4a1b2c3 u0 ${component}}\n`;
const HOME_OUT = `priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\n${HOME_PKG}/.NexusLauncherActivity\n`;

test('P1 parseHomeActivity', async () => {
  const { parseHomeActivity } = await front();
  assert.deepEqual(parseHomeActivity(HOME_OUT), {
    packageName: HOME_PKG,
    activity: 'NexusLauncherActivity',
  });
  assert.deepEqual(
    parseHomeActivity('com.android.launcher3/com.android.launcher3.uioverlay.QuickstepLauncher'),
    { packageName: 'com.android.launcher3', activity: 'QuickstepLauncher' },
  );
  for (const none of [
    'priority=0 preferredOrder=0 match=0x0 specificIndex=-1 isDefault=false\nandroid/com.android.internal.app.ResolverActivity\n',
    'No activity found\n',
    '',
    'garbage line',
  ])
    assert.equal(parseHomeActivity(none), undefined, none);
});

test('P2 classifyFront', async () => {
  const { classifyFront, parseHomeActivity } = await front();
  const { parseFocusedWindow } = await import('../../dist/domain/play-protect-prompt.js');
  const home = parseHomeActivity(HOME_OUT);
  const read = (line: string, h: typeof home | null = home) =>
    classifyFront(parseFocusedWindow(line), APP, h ?? undefined);
  assert.deepEqual(read(focus(`${HOME_PKG}/${HOME_PKG}.NexusLauncherActivity`)), {
    front: 'launcher',
    homePackage: HOME_PKG,
  });
  assert.deepEqual(read(focus(`${HOME_PKG}/${HOME_PKG}.SettingsActivity`)), { front: 'launcher' });
  assert.deepEqual(read(focus(`${APP}/${APP}.MainActivity`)), { front: 'app' });
  assert.deepEqual(read(focus(`${APP}/${APP}.MainActivity`), null), { front: 'app' });
  for (const system of [
    'com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity',
    'com.android.vending/com.google.android.finsky.verifier.impl.ConsentDialog.PlayProtectDialogsActivity',
    'android/com.android.internal.app.ResolverActivity',
    'com.android.systemui/com.android.systemui.media.MediaProjectionPermissionActivity',
  ]) {
    assert.deepEqual(read(focus(system)), { front: 'system-dialog' }, system);
    // A system dialog is still named when the home activity is unresolved.
    assert.deepEqual(read(focus(system), null), { front: 'system-dialog' }, system);
  }
  assert.deepEqual(read(focus('com.other.app/com.other.app.MainActivity')), {
    front: 'other-app',
  });
  assert.deepEqual(read(focus('com.other.app/com.other.app.MainActivity'), null), {
    front: 'unknown',
  });
  for (const [process, notResponding] of [
    ['com.android.systemui', 'system-ui'],
    [APP, 'app-under-test'],
    [`${APP}:sync`, 'app-under-test'],
    [`${APP}.beta`, 'other'],
    ['com.other.app', 'other'],
  ])
    for (const h of [home, null])
      assert.deepEqual(
        read(focus(`Application Not Responding: ${process}`), h),
        { front: 'system-dialog', notResponding },
        process,
      );
  assert.deepEqual(read('  mCurrentFocus=Window{9 u0 NotificationShade}\n'), { front: 'unknown' });
  assert.deepEqual(read('  mCurrentFocus=null\n'), { front: 'unknown' });
  assert.deepEqual(read('garbage'), { front: 'unknown' });
});

test('P3 judgeBackFront', async () => {
  const { judgeBackFront } = await front();
  assert.deepEqual(judgeBackFront(LAUNCHER_HOME as never), { kind: 'left', seen: LEFT });
  for (const unchanged of [undefined, { front: 'app' }, { front: 'unknown' }])
    assert.deepEqual(judgeBackFront(unchanged as never), { kind: 'unchanged' });
  assert.deepEqual(judgeBackFront({ front: 'other-app' } as never), {
    kind: 'named',
    clause: '; front: other-app',
  });
  assert.deepEqual(
    judgeBackFront({ front: 'system-dialog', notResponding: 'app-under-test' } as never),
    {
      kind: 'named',
      clause: '; front: system-dialog; reason: not-responding; process: app-under-test',
    },
  );
  assert.deepEqual(judgeBackFront({ front: 'launcher', appAlive: true } as never), {
    kind: 'named',
    clause: '; front: launcher',
  });
});

test('P4 fixed words', async () => {
  const words = await front();
  assert.equal(words.BACK_LEFT_APP, 'back-left-app');
  assert.equal(
    words.BACK_LEFT_APP_WORDS,
    'Back left the app: its window was no longer in front afterwards',
  );
  assert.equal(words.BACK_LEFT_APP_NEXT, NEXT);
});

function fakeDevice(answers: {
  focus?: string | Error;
  home?: string | Error;
  alive?: boolean | Error;
}) {
  const commands: string[] = [];
  const logs: string[] = [];
  let pidof = 0;
  return {
    commands,
    logs,
    pidof: () => pidof,
    deps: {
      async shell(serial: string, command: string) {
        assert.equal(serial, 'emulator-5554');
        commands.push(command);
        const answer = command.includes('resolve-activity') ? answers.home : answers.focus;
        if (answer instanceof Error) throw answer;
        return answer ?? '';
      },
      async process(appId: string, serial: string) {
        assert.deepEqual([appId, serial], [APP, 'emulator-5554']);
        pidof++;
        if (answers.alive instanceof Error) throw answers.alive;
        return answers.alive ?? false;
      },
      log: (line: string) => logs.push(line),
    },
  };
}

test('A1 the adapter reads focus with slice 1 command, home once, pidof only for the home activity', async () => {
  const { readAndroidFrontAfterBack, HOME_COMMAND, _resetAndroidFrontForTest } = await adapter();
  const { FOCUS_COMMAND } = await guard();
  _resetAndroidFrontForTest();
  const device = fakeDevice({
    focus: focus(`${HOME_PKG}/${HOME_PKG}.NexusLauncherActivity`),
    home: HOME_OUT,
    alive: true,
  });
  assert.deepEqual(
    await readAndroidFrontAfterBack('emulator-5554', APP, device.deps),
    LAUNCHER_HOME,
  );
  assert.deepEqual(device.commands, [FOCUS_COMMAND, HOME_COMMAND]);
  assert.equal(device.pidof(), 1);
  // A2: the home activity is read once per device for the session.
  await readAndroidFrontAfterBack('emulator-5554', APP, device.deps);
  assert.deepEqual(device.commands, [FOCUS_COMMAND, HOME_COMMAND, FOCUS_COMMAND]);
  assert.deepEqual(device.logs, [
    'front=launcher focus=window home=resolved app=alive',
    'front=launcher focus=window home=resolved app=alive',
  ]);
  for (const line of device.logs) assert.ok(!line.includes(HOME_PKG));
});

test('A3 a failed focus read proves nothing and reads no process', async () => {
  const { readAndroidFrontAfterBack, _resetAndroidFrontForTest } = await adapter();
  _resetAndroidFrontForTest();
  const device = fakeDevice({ focus: new Error('offline'), home: HOME_OUT, alive: true });
  assert.deepEqual(await readAndroidFrontAfterBack('emulator-5554', APP, device.deps), {
    front: 'unknown',
  });
  assert.equal(device.pidof(), 0);
});

test('A4 another app in front reads no process; A5 a failed home read names no launcher', async () => {
  const { readAndroidFrontAfterBack, _resetAndroidFrontForTest } = await adapter();
  _resetAndroidFrontForTest();
  const other = fakeDevice({
    focus: focus('com.other.app/com.other.app.MainActivity'),
    home: HOME_OUT,
    alive: true,
  });
  assert.deepEqual(await readAndroidFrontAfterBack('emulator-5554', APP, other.deps), {
    front: 'other-app',
  });
  assert.equal(other.pidof(), 0);
  _resetAndroidFrontForTest();
  const noHome = fakeDevice({
    focus: focus(`${HOME_PKG}/${HOME_PKG}.NexusLauncherActivity`),
    home: new Error('timeout'),
    alive: true,
  });
  assert.deepEqual(await readAndroidFrontAfterBack('emulator-5554', APP, noHome.deps), {
    front: 'unknown',
  });
  assert.equal(noHome.pidof(), 0);
});

test('A6 a failed process read leaves app unread', async () => {
  const { readAndroidFrontAfterBack, _resetAndroidFrontForTest } = await adapter();
  _resetAndroidFrontForTest();
  const device = fakeDevice({
    focus: focus(`${HOME_PKG}/${HOME_PKG}.NexusLauncherActivity`),
    home: HOME_OUT,
    alive: new Error("the app's process could not be read"),
  });
  assert.deepEqual(await readAndroidFrontAfterBack('emulator-5554', APP, device.deps), {
    front: 'launcher',
    homePackage: HOME_PKG,
  });
  assert.deepEqual(device.logs, ['front=launcher focus=window home=resolved app=unread']);
});

test('A7 an abort in any read rejects the read; an aborted home read is not kept', async () => {
  const { readAndroidFrontAfterBack, HOME_COMMAND, _resetAndroidFrontForTest } = await adapter();
  const launcher = focus(`${HOME_PKG}/${HOME_PKG}.NexusLauncherActivity`);
  for (const answers of [
    { focus: abortError(), home: HOME_OUT, alive: true },
    { focus: launcher, home: abortError(), alive: true },
    { focus: launcher, home: HOME_OUT, alive: abortError() },
  ]) {
    _resetAndroidFrontForTest();
    const device = fakeDevice(answers);
    await assert.rejects(readAndroidFrontAfterBack('emulator-5554', APP, device.deps), {
      name: 'AbortError',
    });
  }
  _resetAndroidFrontForTest();
  const first = fakeDevice({ focus: launcher, home: abortError(), alive: true });
  await assert.rejects(readAndroidFrontAfterBack('emulator-5554', APP, first.deps));
  const again = fakeDevice({ focus: launcher, home: HOME_OUT, alive: true });
  assert.deepEqual(
    await readAndroidFrontAfterBack('emulator-5554', APP, again.deps),
    LAUNCHER_HOME,
  );
  assert.ok(again.commands.includes(HOME_COMMAND));
});

test('A8 the app or no window in front reads no home activity and no process', async () => {
  const { readAndroidFrontAfterBack, _resetAndroidFrontForTest } = await adapter();
  const { FOCUS_COMMAND } = await guard();
  for (const [line, front] of [
    [focus(`${APP}/${APP}.MainActivity`), 'app'],
    ['  mCurrentFocus=null\n', 'unknown'],
    ['  mCurrentFocus=Window{9 u0 NotificationShade}\n', 'unknown'],
  ] as const) {
    _resetAndroidFrontForTest();
    const device = fakeDevice({ focus: line, home: HOME_OUT, alive: true });
    assert.deepEqual(await readAndroidFrontAfterBack('emulator-5554', APP, device.deps), { front });
    assert.deepEqual(device.commands, [FOCUS_COMMAND]);
    assert.equal(device.pidof(), 0);
    assert.match(device.logs[0], / home=unread app=unread$/);
  }
});
