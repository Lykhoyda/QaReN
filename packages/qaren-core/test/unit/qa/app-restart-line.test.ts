import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  androidProcessGuard,
  NativeCaptureError,
  postAdmissionSnapshots,
} from '../../../dist/qa/capture.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import type { Ledger, WalkResult } from '../../../dist/qa/ledger.js';
import { parsePlan, planDiagnostics } from '../../../dist/qa/plan.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { okResult } from '../../../dist/utils.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// Plan 4.2 of the Android restart guard, rows S1 to S24: the plan line Wait for the app to restart. Process ids,
// parents and times come from emulators running the Test App and a copy of it with a Restart button: the release build
// went from 3139 to 4813 about 8.3 s after the press and showed its content after 20.8 s.

const LINE = 'Wait for the app to restart';
const APP = 'com.rndevagent.testapp';
const LINK = 'rndatest://deeplink?id=7';
const OLD = 3139;
const NEW = 4813;
const ZYGOTE = 349;
const NEW_AT = 8_300;
const CONTENT_AT = 20_800;

const LAUNCHER_TEXT =
  'The app restarted, but the Expo dev launcher is in front instead of the app. QaReN does not open the app again itself. On Expo SDK 56 the Android dev launcher does not reopen the last app after a restart. Run this plan on an installed release build with `--installed-app`, or use Expo SDK 57 or later.';

const before = () => screen([element('@restart', 'Restart'), element('@old', 'Old text')]);
const home = () => screen([element('@home', 'Home')]);
const blank = () => screen([element('@root', '', { kind: 'other' })], []);
// A complete native read of the app while the debugger is not connected to it.
const withoutReact = (): Screen => ({
  ...home(),
  captureCoverage: { native: 'complete', react: 'unknown' },
});
const withReact = (): Screen => ({
  ...home(),
  captureCoverage: { native: 'complete', react: 'complete' },
});
const launcher = (): Screen => ({
  ...screen([element('@servers', 'Development servers', { kind: 'text' })]),
  front: 'picker',
});

interface World {
  plan?: string;
  starting?: readonly number[] | 'unproven';
  // Each by the time since the app was told to restart; undefined before that.
  pidof?(ms: number): readonly number[] | 'fails';
  ps?(ms: number): Record<number, number> | 'fails';
  view?(ms: number): Screen;
  // Whether a pidof answers before the restart, by the number of captures so far.
  readable?(captures: number): boolean;
  press?(ref: string): void;
  // Tells the app to restart during a capture instead of through a press.
  restartsAt?(captures: number): boolean;
  metroPort?: number;
  walkMs?: number;
  paceMs?: number;
}

const started = (ms: number) => (ms < NEW_AT ? [] : [NEW]);

function walkOf(world: World) {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-restart-line-'));
  mkdirSync(join(appRoot, '.qaren'));
  const fake = walker(
    [],
    scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
  );
  let clock = 0;
  let restartedAt: number | undefined;
  let captures = 0;
  const { deps } = fake;
  deps.now = () => clock;
  deps.sleep = async (ms) => {
    clock += ms;
  };
  const since = () => clock - restartedAt!;
  const current = () =>
    restartedAt === undefined ? before() : (world.view ?? defaultView)(since());
  const continuity = postAdmissionSnapshots(async () => {
    // Real captures take time, so what one shows is always later than the gap it opened.
    await new Promise((resolve) => setTimeout(resolve, 2));
    const surface = current().front === 'picker' ? 'dev_client_picker' : 'app';
    return okResult({ nodes: [] }, { meta: { foregroundSurface: surface } });
  }, APP);
  const starting = world.starting ?? [OLD];
  const reads = {
    ids: async () => {
      const answer =
        restartedAt !== undefined
          ? (world.pidof ?? started)(since())
          : (world.readable?.(captures) ?? true)
            ? starting
            : 'fails';
      if (typeof answer === 'string') throw new Error('adb: device offline');
      return [...answer];
    },
    parents: async (ids: readonly number[]) => {
      const rows = (world.ps ?? ((ms) => (ms < NEW_AT ? {} : { [NEW]: ZYGOTE })))(since());
      if (rows === 'fails') throw new Error('adb: device offline');
      return new Map(ids.filter((id) => id in rows).map((id) => [id, rows[id]]));
    },
  };
  const restart = () => {
    restartedAt ??= clock;
  };
  deps.captureScreen = async () => {
    captures++;
    if (world.restartsAt?.(captures)) restart();
    await continuity.snapshot({});
    return current();
  };
  deps.press = async (ref, context) => {
    context?.authorize();
    fake.actions.push(`press ${ref}`);
    if (ref === '@restart') restart();
    world.press?.(ref);
    return { ok: true, proven: false };
  };
  deps.dialog = async (action, context) => {
    context?.authorize();
    fake.actions.push(`dialog ${action}`);
    restart();
    return { ok: true, proven: false };
  };
  continuity.admit();
  continuity.trackAndroid(starting);
  deps.platform = 'android';
  deps.processGuard = androidProcessGuard(continuity, reads, deps.now, deps.sleep);
  deps.appRestart = {
    readyMs: 120_000,
    ...(world.metroPort === undefined ? {} : { metroPort: world.metroPort }),
  };
  if (world.walkMs !== undefined) deps.walkDeadlineMs = world.walkMs;
  if (world.paceMs !== undefined) deps.paceMs = world.paceMs;
  deps.publicationInterrupted = continuity.interrupted;
  deps.continuityEvents = continuity.events;
  deps.continuityEventsDropped = continuity.dropped;
  deps.continuityLine = continuity.line;
  const parsed = parsePlan(world.plan ?? PLAN);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  const planned = parsed.blocks;
  return {
    ...fake,
    continuity,
    now: () => clock,
    captures: () => captures,
    restart,
    run: () => runPlan(planned, deps, [], { appRoot, platform: 'android', appId: APP }),
    saved: (slug: string) => existsSync(join(appRoot, '.qaren', 'actions', `${slug}.yaml`)),
  };
}

const defaultView = (ms: number) => (ms < CONTENT_AT ? blank() : home());

// Line 2 is the press, line 3 the restart line, line 5 the wait after it.
const PLAN = `### Restart
1. Tap "Restart"
2. ${LINE}
### After
3. Wait for "Home"
`;

const processEvents = (result: WalkResult) =>
  (result.continuityEvents ?? [])
    .filter((event) => event.signal.startsWith('app-process'))
    .map(({ signal, line, counted, detail }) => ({ signal, line, counted, detail }));

const plannedAt = (line: number, detail: object = { fromPid: OLD, toPid: NEW }) => ({
  signal: 'app-process-changed',
  line,
  counted: true,
  detail: { ...detail, planned: true },
});

function assertPassed(result: WalkResult, line = 3, detail?: object, label?: string): void {
  assert.equal(result.verdict, 'PASS', `${label}: ${JSON.stringify((result as Ledger).failure)}`);
  assert.deepEqual(processEvents(result), [plannedAt(line, detail)], label);
  assert.equal(result.publicationInterrupted, true, label);
}

function assertFailed(result: WalkResult, line: number, seen: RegExp, label?: string): void {
  assert.equal(result.verdict, 'FAIL', label);
  const { failure } = result as Ledger;
  assert.equal(failure?.step, line, label);
  assert.match(String(failure?.seen), seen, label);
  assert.equal(failure?.suggestion, undefined, label);
}

test('S1 the exact line is its own step and every near form is refused with it', () => {
  for (const text of [LINE, 'wait for the app to restart', 'Wait  for the app to restart '])
    assert.equal(
      parsePlan(`1. Tap "Restart"\n2. ${text}`).blocks?.[0].items[1].kind,
      'app-restart',
      text,
    );
  for (const text of [
    'Wait for the app to restart within 10 s',
    'Wait until the app restarts',
    'Wait for the app to relaunch',
    'Wait for app to restart',
    'Wait for the app to have restarted.',
    'Wait up to 30 s for the app to restart',
    'Wait for the app to re-start in 5 seconds',
  ]) {
    const { refused } = parsePlan(`1. Tap "Restart"\n2. ${text}`);
    const [{ line, reason, nextAction }] = planDiagnostics(refused ?? []);
    assert.equal(line, 2, text);
    assert.match(reason, /must read exactly Wait for the app to restart/, text);
    assert.match(nextAction, /no time limit/, text);
  }
  for (const text of [
    'Wait for "Wait for the app to restart"',
    'Wait for "The app will restart"',
    'Wait for the app restart button',
    'Wait for the restarted order',
  ])
    assert.equal(parsePlan(`1. Tap "Restart"\n2. ${text}`).blocks?.[0].items[1].kind, 'wait', text);
});

// JSON drops an undefined key, so an override can remove one the phase does not take.
const preflight = (plan: string, over: Record<string, unknown> = {}) =>
  parseInputPreflight(
    JSON.parse(
      JSON.stringify({
        v: 1,
        phase: 'plan-preflight',
        inputProtocol: 1,
        plan,
        appId: APP,
        platform: 'android',
        inputs: {},
        ...over,
      }),
    ),
    scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
  );

test('S2 an iOS plan with the line is refused before device work, one entry per line', async () => {
  const reply = await preflight(
    `### A\n1. Tap "Restart"\n2. ${LINE}\n3. Tap "Restart"\n4. ${LINE}\n`,
    { platform: 'ios' },
  );
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'PLAN_UNPARSEABLE');
  const refused = reply.refused as { line: number; reason: string }[];
  assert.deepEqual(
    refused.map(({ line }) => line),
    [3, 5],
  );
  assert.match(refused[0].reason, /works only on Android/);
  assert.equal((await preflight(PLAN)).ok, true);
});

// Review of the restart guard: a continued check compares with the kept process, so the line could only fail there.
test('the line is refused before device work in a check that continues on the kept app', async () => {
  const reply = await preflight(PLAN, { continued: true });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'PLAN_UNPARSEABLE');
  const [refused, ...more] = reply.refused as {
    line: number;
    reason: string;
    nextAction: string;
  }[];
  assert.deepEqual(more, []);
  assert.equal(refused.line, 3);
  assert.match(refused.reason, /--continue-from/);
  assert.match(refused.nextAction, /without --continue-from/);
  assert.equal((await preflight('1. Tap "Restart"', { continued: true })).ok, true);
  await assert.rejects(preflight(PLAN, { continued: 'yes' }), /runtime input preflight refused/);
});

// A mock scenario lives in one app process, so a restart the plan asks for could only end the check as lost.
test('the line is refused before any input or model in a check in a named mock scenario', async () => {
  // The first step needs an input nobody supplied.
  const plan = `1. Fill "email" with input EMAIL\n2. Tap "Restart"\n3. ${LINE}\n`;
  const mockScenario = { v: 1, name: 'empty-list' };
  for (const phase of [
    { phase: 'input-inventory', inputProtocol: undefined, inputs: undefined },
    { phase: 'plan-preflight' },
  ])
    for (const [platform, reason, nextAction] of [
      ['android', /cannot run with --mock-scenario/, /without --mock-scenario/],
      ['ios', /works only on Android/, /remove the line/],
    ] as const) {
      const reply = await preflight(plan, { ...phase, platform, mockScenario });
      assert.equal(reply.code, 'PLAN_UNPARSEABLE', JSON.stringify(reply));
      const [refused, ...more] = reply.refused as Record<string, string>[];
      assert.deepEqual([refused.line, more], [3, []]);
      assert.match(refused.reason, reason);
      assert.match(refused.nextAction, nextAction);
    }
  assert.equal((await preflight('1. Tap "Restart"', { mockScenario })).ok, true);
});

test('S24 an installed Android release app accepts the line and still refuses Hide the keyboard', async () => {
  assert.equal((await preflight(PLAN, { quotedOnly: true })).ok, true);
  const both = await preflight(`${PLAN}4. Hide the keyboard\n`, { quotedOnly: true });
  assert.deepEqual(
    (both.refused as { line: number }[]).map(({ line }) => line),
    [6],
  );
});

test('S3 the line passes after a Tap, a dialog step, a Wait and a check, in the block and across two', async () => {
  for (const [label, step, saves] of [
    ['a Tap', 'Tap "Restart"', false],
    ['a dialog step', 'Accept the dialog', false],
    ['a Wait', 'Wait for "Old text"', true],
    ['a check', '✓ "Old text"', true],
  ] as const)
    for (const across of [false, true]) {
      const numbered = step.startsWith('✓') ? step : `1. ${step}`;
      const plan = across
        ? `### First\n${numbered}\n### Restart\n2. ${LINE}\n### After\n3. Wait for "Home"\n`
        : `### Restart\n${numbered}\n2. ${LINE}\n### After\n3. Wait for "Home"\n`;
      const walk = walkOf({ plan });
      if (step.startsWith('Accept')) {
        const capture = walk.deps.captureScreen;
        let answered = false;
        const dialog = walk.deps.dialog;
        walk.deps.dialog = async (...args) => {
          answered = true;
          return dialog(...args);
        };
        walk.deps.captureScreen = async (options) => {
          const taken = await capture(options);
          return answered ? taken : { ...taken, front: 'dialog' };
        };
      }
      if (saves) {
        // The app restarts on its own once the text that announces it was read.
        const guard = walk.deps.processGuard!;
        walk.deps.processGuard = {
          ...guard,
          restart: (deadline) => {
            walk.restart();
            return guard.restart(deadline);
          },
        };
      }
      const result = await walk.run();
      const name = `${label}, across=${across}`;
      assertPassed(result, across ? 4 : 3, undefined, name);
      const { blocks, steps, blocksWritten } = result as Ledger;
      assert.equal(steps[0].unverifiedPress, saves ? undefined : true, name);
      assert.deepEqual(blocksWritten, across && saves ? ['first', 'after'] : ['after'], name);
      assert.match(
        String(blocks.find(({ key }) => key === 'restart')?.unsavable),
        /a restart of the app is not saved/,
        name,
      );
      if (across && !saves)
        assert.match(String(blocks[0].unsavable), /line 2: only the restart line/, name);
    }
});

test('S4 the line is refused after any step that cannot restart the app, also across blocks', () => {
  for (const step of [
    '1. Fill "Name" with "Ada"',
    '1. Go back',
    '1. Scroll down',
    '1. Sign "pad"',
    '1. Keyboard Enter',
    '1. Hide the keyboard',
    // A link opens in the running app: its line passes only while the same process stays in front.
    `1. Open link "${LINK}"`,
    `1. Tap "Restart"\n1. ${LINE}`,
    '',
  ])
    for (const between of ['', '### Next\n']) {
      const plan = `${step ? `### One\n${step}\n${between}` : '### Next\n'}2. ${LINE}\n`;
      const { refused } = parsePlan(plan);
      assert.equal(refused?.length, 1, plan);
      const [{ line, reason, nextAction }] = planDiagnostics(refused);
      assert.equal(line, plan.split('\n').lastIndexOf(`2. ${LINE}`) + 1, plan);
      assert.match(reason, /must stand directly after/, plan);
      assert.match(nextAction, /a Tap, Accept the dialog, Dismiss the dialog, a Wait/, plan);
    }
  const person = 'Ask the person to "Restart it" and wait for "Restart now?" within 60 s';
  assert.ok(parsePlan(`1. ${person}\n2. ${LINE}`).blocks);
  assert.ok(parsePlan(`starts on: "Home"\n1. ${LINE}`).blocks);
});

test('S5 a Tap whose answer the restart cut off passes unverified and the line judges it', async () => {
  const walk = walkOf({
    press: () => {
      throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    },
  });
  const result = await walk.run();
  assertPassed(result);
  assert.equal((result as Ledger).steps[0].unverifiedPress, true);
  assert.deepEqual(walk.actions, ['press @restart']);
});

test('S6 a Tap that provably sent nothing fails and the line never runs', async () => {
  const walk = walkOf({});
  walk.deps.press = async () => ({
    ok: false,
    proven: false,
    executed: false,
    mutation: 'none',
    error: 'TARGET_NOT_HITTABLE: nothing was sent',
  });
  const result = await walk.run();
  assert.notEqual(result.verdict, 'PASS');
  assert.equal((result as Ledger).failure?.step, 2);
  assert.deepEqual(processEvents(result), []);
  assert.ok(!walk.rows.some((row) => row.line === 3));
});

test('S7 the old process still there after 30 s fails the line, as after a JavaScript reload', async () => {
  const walk = walkOf({
    pidof: () => [OLD],
    ps: () => ({ [OLD]: ZYGOTE }),
    view: home,
  });
  const result = await walk.run();
  assertFailed(result, 3, /process did not change within the 30 s .* JavaScript alone needs no/);
  assert.ok(walk.now() >= 30_000 && walk.now() < 32_000, String(walk.now()));
  assert.deepEqual(processEvents(result), []);
});

test('S8 an unreadable process, or none to compare with, leaves the restart unproven', async () => {
  const unread = walkOf({ pidof: () => 'fails' });
  assertFailed(await unread.run(), 3, /the restart is not proven/);
  assert.ok(unread.now() >= 30_000);

  // The Wait's own read proves the process, so no gap is open when the line begins: its failed reads open one.
  const afterWait = walkOf({
    plan: `1. Wait for "Old text"\n2. ${LINE}\n`,
    pidof: () => 'fails',
    ps: () => 'fails',
  });
  const guard = afterWait.deps.processGuard!;
  afterWait.deps.processGuard = {
    ...guard,
    restart: (deadline) => {
      afterWait.restart();
      return guard.restart(deadline);
    },
  };
  const lost = await afterWait.run();
  assertFailed(lost, 2, /the restart is not proven/);
  assert.deepEqual(processEvents(lost), [
    { signal: 'app-process-unproven', line: 2, counted: true, detail: { unresolved: true } },
  ]);
  assert.equal(lost.publicationInterrupted, true);

  const none = walkOf({ starting: 'unproven' });
  const result = await none.run();
  assertFailed(result, 3, /the restart is not proven/);
  assert.ok(none.now() < 1_000, String(none.now()));
  assert.deepEqual(processEvents(result), [
    { signal: 'app-process-unproven', line: 2, counted: true, detail: { unresolved: true } },
  ]);
});

test('S9 the new process ending before its screen fails the line as a process change', async () => {
  const walk = walkOf({
    pidof: (ms) => (ms < 12_000 ? started(ms) : [5077]),
    ps: (ms) => (ms < NEW_AT ? {} : ms < 12_000 ? { [NEW]: ZYGOTE } : { 5077: ZYGOTE }),
  });
  const result = await walk.run();
  assertFailed(result, 3, /^APP_PROCESS_CHANGED: the app's new process ended/);
  assert.deepEqual(processEvents(result), [
    plannedAt(3),
    { signal: 'app-process-changed', line: 3, counted: true, detail: { fromPid: NEW } },
  ]);
});

test('S10 a blank splash is waited out, and is no content at the limit', async () => {
  const slow = walkOf({ view: (ms) => (ms < 40_000 ? blank() : home()) });
  assertPassed(await slow.run());
  assert.ok(slow.now() >= 40_000 && slow.now() < 45_000, String(slow.now()));

  const never = walkOf({ view: blank });
  const result = await never.run();
  assertFailed(result, 3, /^the app restarted but showed no content$/);
  assert.ok(never.now() >= 120_000);
  assert.deepEqual(processEvents(result), [plannedAt(3)]);
});

test('S11 a development build also waits for React, and names its Metro when React stays away', async () => {
  const back = walkOf({
    metroPort: 8905,
    view: (ms) => (ms < CONTENT_AT ? blank() : ms < 45_200 ? withoutReact() : withReact()),
  });
  const result = await back.run();
  assertPassed(result);
  assert.ok(back.now() >= 45_200);
  assert.deepEqual((result as Ledger).blocksWritten, ['after']);

  const elsewhere = await walkOf({ metroPort: 8905, view: withoutReact }).run();
  assert.equal(elsewhere.verdict, 'REFUSED');
  assert.equal((elsewhere as { code?: string }).code, 'REACT_COVERAGE_LOST');
  assert.match(
    String((elsewhere as { message?: string }).message),
    /After its restart the app must load from this run's Metro at http:\/\/127\.0\.0\.1:8905\.$/,
  );
});

test('S12 the dev launcher at the limit fails with its own text; an app that follows it passes', async () => {
  const stays = walkOf({ metroPort: 8905, view: launcher });
  const result = await stays.run();
  assert.equal(result.verdict, 'FAIL');
  assert.equal((result as Ledger).failure?.step, 3);
  assert.equal((result as Ledger).failure?.seen, LAUNCHER_TEXT);
  assert.equal((result as Ledger).failure?.suggestion, undefined);
  assert.ok((result as Ledger).failure?.screenshot);
  assert.deepEqual(
    result.continuityEvents?.map(({ signal, detail }) => [signal, detail]),
    [
      ['app-process-changed', { fromPid: OLD, toPid: NEW, planned: true }],
      ['dev-client-picker', undefined],
    ],
  );

  const passes = walkOf({
    metroPort: 8905,
    view: (ms) => (ms < 40_000 ? launcher() : withReact()),
  });
  assertPassed(await passes.run());
});

test('S13 the line only reads the screen: nothing it calls can start or touch the app', async () => {
  const walk = walkOf({ metroPort: 8905, view: (ms) => (ms < 40_000 ? launcher() : withReact()) });
  const forbidden = (name: string) => () => assert.fail(`${name} during the restart line`);
  walk.deps.hideDevMenu = forbidden('hideDevMenu');
  walk.deps.recoverRunner = forbidden('recoverRunner');
  walk.deps.recoverFront = forbidden('recoverFront');
  const asked: string[] = [];
  const capture = walk.deps.captureScreen;
  walk.deps.captureScreen = async (options) => {
    // The one read the session sends to the runner as read-only, without a request of its own beside it.
    if (walk.actions.length)
      asked.push(
        Object.keys(options ?? {})
          .sort()
          .join(),
      );
    return capture(options);
  };
  assertPassed(await walk.run());
  assert.deepEqual(walk.actions, ['press @restart']);
  const inLine = walk.rows.findIndex((row) => row.line === 3);
  assert.ok(inLine > 0 && asked.length > 20, String(asked.length));
  assert.deepEqual([...new Set(asked.slice(0, 20))], ['budgetMs,observation']);
});

test('S14 of two profiles one must end and exactly one new process appear', async () => {
  // The Test App in the main and the work profile, API 36.
  const both = [4583, 6477];
  const world = (fresh: number[]): World => ({
    starting: both,
    pidof: () => [6477, ...fresh],
    ps: () => Object.fromEntries([6477, ...fresh].map((id) => [id, 473])),
    view: home,
  });
  assertPassed(await walkOf(world([6911])).run(), 3, { fromPid: 4583, toPid: 6911 });
  // pidof loses the ending process before ps does.
  const ending = walkOf({
    ...world([6911]),
    ps: (ms) => ({ 6477: 473, 6911: 473, ...(ms < 5_000 ? { 4583: 473 } : {}) }),
  });
  assertPassed(await ending.run(), 3, { fromPid: 4583, toPid: 6911 });
  assert.ok(ending.now() >= 5_000, String(ending.now()));
  const two = walkOf(world([6911, 6950]));
  assertFailed(await two.run(), 3, /could not prove a new one within the 30 s/);
  assert.ok(two.now() >= 30_000);
});

test('S15 an unplanned restart after a planned one fails its own line', async () => {
  let again = false;
  const walk = walkOf({
    plan: `${PLAN}4. Tap "Home"\n5. Wait for "Home"\n`,
    pidof: (ms) => (again ? [5077] : started(ms)),
    press: (ref) => {
      if (ref === '@home') again = true;
    },
  });
  const result = await walk.run();
  assert.equal(result.verdict, 'FAIL');
  const { failure } = result as Ledger;
  assert.equal(failure?.step, 6);
  assert.match(String(failure?.seen), /^APP_PROCESS_CHANGED.*crash log/);
  assert.match(String(failure?.suggestion), /add `Wait for the app to restart`/);
  assert.deepEqual(processEvents(result), [
    plannedAt(3),
    {
      signal: 'app-process-changed',
      line: 6,
      counted: true,
      detail: { fromPid: NEW, toPid: 5077 },
    },
  ]);
});

// Intent of the Open link step: the link opens in the running app, which after a planned restart is the new process.
// `endsAt` names the link line's process read at which the new process is gone.
// `plan` replaces the plan and `restarted` the new process's screen before the link.
function linkAfterRestart({
  first = '',
  endsAt = Infinity,
  plan = `${first}${PLAN}4. Open link "${LINK}"\n5. Wait for "Deep Link Target"\n`,
  restarted = defaultView,
}: {
  first?: string;
  endsAt?: number;
  plan?: string;
  restarted?(ms: number): Screen;
} = {}) {
  const sentTo: number[] = [];
  let reads = 0;
  const ended = () => reads >= endsAt;
  const walk = walkOf({
    plan,
    pidof: (ms) => (ended() ? [] : started(ms)),
    view: (ms) =>
      sentTo.includes(NEW) ? screen([element('@target', 'Deep Link Target')]) : restarted(ms),
  });
  const running = () => (ended() ? undefined : walk.actions.length ? NEW : OLD);
  walk.deps.linkSession = {
    appProcess: async () => {
      reads += 1;
      return running();
    },
    open: async (url) => {
      assert.equal(url, LINK);
      sentTo.push(running() ?? 0);
      return 'none';
    },
    cancelPrompt: async () => assert.fail('Android asks no question about a link'),
  };
  return { walk, sentTo };
}

test('a link before and one after a planned restart go once each, to the process that runs then', async () => {
  const { walk, sentTo } = linkAfterRestart({ first: `### Before\n0. Open link "${LINK}"\n` });
  assertPassed(await walk.run(), 5);
  assert.deepEqual(sentTo, [OLD, NEW]);
});

test('an app that ends at a link line after a planned restart fails that line once, and nothing is sent', async () => {
  for (const endsAt of [1, 2]) {
    const { walk, sentTo } = linkAfterRestart({ endsAt });
    const result = await walk.run();
    assert.equal(result.verdict, 'FAIL');
    const { failure } = result as Ledger;
    assert.equal(failure?.step, 6);
    assert.match(String(failure?.seen), /^APP_PROCESS_CHANGED/);
    assert.deepEqual(sentTo, []);
    assert.deepEqual(
      processEvents(result),
      [
        plannedAt(3),
        { signal: 'app-process-changed', line: 6, counted: true, detail: { fromPid: NEW } },
      ],
      `gone at read ${endsAt}`,
    );
  }
});

// Intent of the Open link step: a link goes only to an app that has drawn. What the old process drew does not show that the new one can take a link.
test('on a screen without text only a line after the restart lets a link go out', async () => {
  // A screen such as a map: one control with a testID and no text.
  const map = () => screen([element('@map', '', { testID: 'map-root' })], []);
  const restarted = (ms: number) => (ms < CONTENT_AT ? blank() : map());
  const plan = (between: string) =>
    `1. Tap "Restart"\n2. ${LINE}\n${between}4. Open link "${LINK}"\n`;

  const early = linkAfterRestart({ plan: plan(''), restarted });
  const refused = await early.walk.run();
  assert.equal(refused.verdict, 'REFUSED', JSON.stringify(refused));
  const { code, message } = refused as { code?: string; message?: string };
  assert.equal(code, 'LINK_NOT_DELIVERED');
  assert.match(String(message), /did not send the link/);
  assert.match(
    String(message),
    /such as Wait for "<testID>", between the restart line and the link line$/,
  );
  assert.deepEqual(early.sentTo, []);

  const found = linkAfterRestart({ plan: plan('3. Wait for "map-root"\n'), restarted });
  assertPassed(await found.walk.run(), 2);
  assert.deepEqual(found.sentTo, [NEW]);
});

test('S16 a restart during the Wait in front of the line fails the Wait and says to move the line', async () => {
  const walk = walkOf({
    plan: `1. Tap "Old text"\n2. Wait for "Home"\n3. ${LINE}\n`,
    restartsAt: (captures) => captures === 6,
    pidof: () => [NEW],
  });
  walk.deps.press = async (ref, context) => {
    context?.authorize();
    return { ok: true, proven: true };
  };
  const result = await walk.run();
  assert.equal(result.verdict, 'FAIL');
  const { failure } = result as Ledger;
  assert.equal(failure?.step, 2, JSON.stringify(failure));
  assert.match(String(failure?.seen), /^APP_PROCESS_CHANGED/);
  assert.match(
    String(failure?.suggestion),
    /Put that line directly after the step that restarts the app\.$/,
  );
});

test('S18 a gap older than the step in front of the line stays open through the restart', async () => {
  const walk = walkOf({
    plan: `### First\n1. Wait for "Old text"\n### Restart\n2. Tap "Restart"\n3. ${LINE}\n### After\n4. Wait for "Home"\n`,
    readable: () => false,
  });
  const result = await walk.run();
  assert.equal(result.verdict, 'PASS', JSON.stringify((result as Ledger).failure));
  assert.deepEqual(processEvents(result), [
    { signal: 'app-process-unproven', line: 2, counted: true, detail: { unresolved: true } },
    plannedAt(5),
  ]);
  assert.deepEqual((result as Ledger).blocksWritten, []);
});

test('S19 of two new ids the one that is still there a second later is the app', async () => {
  // A second id beside the starting app, gone from ps one second later, as at Android 16 starts.
  const walk = walkOf({
    pidof: (ms) => (ms < NEW_AT ? [] : ms < NEW_AT + 900 ? [NEW, 4840] : [NEW]),
    ps: (ms) =>
      ms < NEW_AT ? {} : { [NEW]: ZYGOTE, ...(ms < NEW_AT + 900 ? { 4840: ZYGOTE } : {}) },
  });
  assertPassed(await walk.run());
});

test('S20 a new id that pidof loses for a while is still taken', async () => {
  for (const silence of [600, 3_000]) {
    const walk = walkOf({
      pidof: (ms) =>
        ms < NEW_AT || (ms > NEW_AT + 600 && ms < NEW_AT + 600 + silence) ? [] : [NEW],
    });
    assertPassed(await walk.run(), 3, undefined, `${silence} ms without the name`);
  }
});

test('S21 a child that outlives the old app is never taken for the new process', async () => {
  // A real child id; process 1 as its parent is made up, since no probe caught one.
  const walk = walkOf({
    pidof: (ms) => (ms < NEW_AT ? [3302] : [3302, NEW]),
    ps: (ms) => ({ 3302: 1, ...(ms < NEW_AT ? {} : { [NEW]: ZYGOTE }) }),
  });
  assertPassed(await walk.run());
});

test('S22 an ended app without a lasting new process fails with that cause', async () => {
  // Every id has ended by the time it is looked at again.
  const walk = walkOf({
    pidof: (ms) => [5_000 + Math.floor(ms / 700)],
    ps: () => ({}),
  });
  const result = await walk.run();
  assertFailed(result, 3, /process ended, and QaReN could not prove a new one within the 30 s/);
  assert.deepEqual(processEvents(result), [
    { signal: 'app-process-changed', line: 3, counted: true, detail: { fromPid: OLD } },
  ]);
});

test('S23 a wrapper that carried the name for a moment is not taken for the app it starts', async () => {
  // No probe shows a wrapper script: the rows are the release restart's with only the parents changed.
  const wrapper = 4790;
  let reads = 0;
  const walk = walkOf({
    pidof: (ms) => {
      if (ms < NEW_AT) return reads++ === 0 ? [wrapper] : [];
      return [NEW];
    },
    ps: (ms) => ({ [wrapper]: ZYGOTE, ...(ms < NEW_AT ? {} : { [NEW]: wrapper }) }),
  });
  assertPassed(await walk.run());
});

test('a screen that cannot be read at the limit is a capture refusal, not a fault of the app', async () => {
  const walk = walkOf({});
  const capture = walk.deps.captureScreen;
  walk.deps.captureScreen = async (options) => {
    const taken = await capture(options);
    if (walk.actions.length) throw new NativeCaptureError();
    return taken;
  };
  const result = await walk.run();
  assert.equal(result.verdict, 'REFUSED');
  assert.equal((result as { code?: string }).code, 'NATIVE_CAPTURE_UNAVAILABLE');
});

// Source: the approved rule of check --pace. A Wait line restarts the time once an action has passed, and nothing
// waits before the first action.
test('check --pace counts from the restart line like from any Wait line', async () => {
  for (const [first, waits] of [
    ['Tap "Restart"', 4_000],
    ['Wait for "Old text"', 0],
  ] as const) {
    let sentAt: number | undefined;
    const app = walkOf({
      plan: `1. ${first}\n2. ${LINE}\n3. Tap "Home"`,
      paceMs: 4_000,
      view: (ms) => (sentAt === undefined ? defaultView(ms) : screen([element('@done', 'Done')])),
      press: (ref) => {
        if (ref === '@home') sentAt = app.now();
      },
    });
    app.deps.row = (row) => {
      if (row.line === 1) app.restart();
    };
    const result = (await app.run()) as Ledger;
    assert.equal(result.verdict, 'PASS', `${first}: ${JSON.stringify(result.failure)}`);
    assert.equal(sentAt! - result.steps.find((row) => row.line === 2)!.t, waits, first);
  }
});

// Intent: a project's private list covers every screen the walk reads, the restart line's own reads included.
test('the restart line counts its reads for the private list, a failed one too', async () => {
  const listing = (world: World) => {
    const walk = walkOf(world);
    walk.deps.privacy = new ObservedPrivacy();
    walk.deps.privacy.listTexts(['Robin']);
    return walk.run();
  };
  const unread = await listing({
    view: (ms) => {
      if (ms < CONTENT_AT) throw new NativeCaptureError();
      return home();
    },
  });
  assertPassed(unread);
  assert.deepEqual((unread as Ledger).listed, { texts: 1, unread: { line: 3 } });
  const seen = await listing({
    view: (ms) =>
      ms < CONTENT_AT
        ? blank()
        : ms < CONTENT_AT + 5_000
          ? screen([element('@n', 'Robin')])
          : home(),
  });
  assert.deepEqual((seen as Ledger).listed, { texts: 1, seen: { source: 'listed-text', line: 3 } });
});
