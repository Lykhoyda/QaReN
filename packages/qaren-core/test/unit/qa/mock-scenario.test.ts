// Named mock scenarios: `qaren check --mock-scenario NAME` runs a plan only against an app that itself
// confirms NAME, and refuses request-fault lines because the app owns its network mocks.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import {
  relaunchIosDevClient,
  startAndroidDevClient,
} from '../../../dist/handlers/app-lifecycle.js';
import { androidAppProcessId, iosAppProcessId } from '../../../dist/handlers/device-session.js';
import {
  NoTimeLeft,
  RunCancelledError,
  timeLeft,
  withCancellation,
} from '../../../dist/domain/cancellation.js';
import { describeError } from '../../../dist/qa/adapt.js';
import { androidStartSteps } from '../../../dist/qa/android-start-steps.js';
import { readBlock, serializeBlock, type StoredBlock } from '../../../dist/qa/blocks.js';
import { cleanDiagnostic } from '../../../dist/qa/diagnostics.js';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import {
  MockRefused,
  MockSession,
  validMockScenario,
  type MockRuntime,
} from '../../../dist/qa/mock-scenario.js';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';
import type { Judge } from '../../../dist/qa/questions.js';
import { loginBlock } from '../../../dist/qa/walker.js';
import { lostMockResult, parsePublicRequest } from '../../../dist/qa/wire.js';
import { nodeStandIn } from '../../helpers/node-stand-in.ts';
import type { Script } from './mock-walk-fixture.ts';

const NAME = 'comments-roundtrip';
const NONCE = '0123456789abcdef0123456789abcdef';
const APP = 'com.example.synthetic';
const PLATFORMS = ['ios', 'android'] as const;
type Platform = (typeof PLATFORMS)[number];
const SCENARIO = { v: 1, name: NAME, nonce: NONCE } as const;

const noModel: Judge = {
  calls: [],
  elapsedMs: 0,
  ask: () => assert.fail('a refused or literal plan must not ask the model'),
};

// JSON drops an undefined key, so an override can remove one the phase does not take.
const preflight = async (plan: string, over: object = {}, judge = noModel) =>
  (await parseInputPreflight(
    JSON.parse(
      JSON.stringify({
        v: 1,
        phase: 'plan-preflight',
        platform: 'ios',
        appId: APP,
        plan,
        inputProtocol: 1,
        inputs: {},
        mockScenario: { v: 1, name: NAME },
        ...over,
      }),
    ),
    judge,
  )) as Record<string, any>;

const inventory = (plan: string, over: object = {}) =>
  preflight(plan, {
    phase: 'input-inventory',
    inputProtocol: undefined,
    inputs: undefined,
    ...over,
  });

const CONFLICT = {
  ok: false,
  code: 'MOCK_REQUEST_FAULT_CONFLICT',
  message:
    'request fault steps cannot run in a named mock scenario because the app owns its network mocks',
};
const FAULTS = [
  'Fail the next POST request to "/comments" with status 500',
  'Fail every request to "/comments" with a network error',
  'Delay the next 2 GET requests to "/comments" by 3 seconds',
  'Fail the next PATCH request to "/comments" with status 500 after 10 seconds',
  'Fail every GET request to "/comments" with a network error after 250 ms',
  'Answer the next GET request to "/comments" with fixture "one.json"',
  'Answer every GET request to "/comments" with fixture "none.json" with status 404',
];

// A login as QaReN saves it, its targets found by these test IDs.
function savedLogin(steps: string, ids: Record<number, string>): string {
  const block = parsePlan(`### login\n${steps}`).blocks![0];
  const rows = block.items.map(({ line }) => ({
    block: 'login',
    line,
    outcome: 'pass' as const,
    ...(ids[line] ? { selector: { id: ids[line] } } : {}),
  }));
  const stored = serializeBlock(block, rows, { appId: APP, platform: 'ios' });
  assert.ok('yaml' in stored, JSON.stringify(stored));
  return stored.yaml;
}

test('a mocked plan with a request fault anywhere QaReN would run it is refused before any input or model', async () => {
  // The second step needs an input nobody supplied and the third needs the model.
  const around = (fault: string) =>
    `## QA\n### Save\n1. ${fault}\n2. Fill "email" with input EMAIL\n3. Visit the profile\n`;
  const plans = [
    ...FAULTS.map(around),
    `### Save\n1. Tap "Save"\n### Reload\n1. ${FAULTS[0]}\n`,
    `## QA\n### Save\n1. Tap "Save"\n### Cleanup\n1. ${FAULTS[1]}\n`,
    // Without a QA section the whole file runs, its Cleanup section included.
    `1. Tap "Save"\n## Cleanup\n1. ${FAULTS[2]}\n`,
  ];
  for (const plan of plans)
    for (const platform of PLATFORMS) {
      assert.deepEqual(await inventory(plan, { platform }), CONFLICT, plan);
      assert.deepEqual(await preflight(plan, { platform }), CONFLICT, plan);
    }
});

test('request-fault words that QaReN would not run as a rule do not stop a mocked plan', async () => {
  const plans: [string, string[]][] = [
    [`1. Tap "${FAULTS[0].split('"')[0].trim()}"`, ['press']],
    [`1. Tap "with status 500 after 10 seconds"`, ['press']],
    [`1. Tap "Save"\n<!-- 2. ${FAULTS[0]} -->`, ['press']],
    // A Cleanup section after QA is deferred: nothing runs it, so nothing of it is prepared.
    [`## QA\n1. Tap "Save"\n## Cleanup\n1. ${FAULTS[0]}`, ['press']],
  ];
  for (const [plan, kinds] of plans)
    for (const platform of PLATFORMS) {
      assert.equal((await inventory(plan, { platform })).ok, true, plan);
      const reply = await preflight(plan, { platform });
      assert.equal(reply.mockProtocol, 1);
      const items = reply.prepared.blocks.flatMap((block: any) => block.items);
      assert.deepEqual(
        items.map((item: any) => item.kind),
        kinds,
      );
    }
});

test('a request fault that does not parse keeps its own line and repair', async () => {
  const reply = await inventory('1. Tap "Save"\n2. Fail the next request to "/a" with status 999');
  assert.equal(reply.code, 'PLAN_UNPARSEABLE');
  assert.deepEqual(
    reply.refused.map((refused: any) => refused.line),
    [2],
  );
});

test('a mock preflight request this core only half understands is refused, never run as an ordinary check', async () => {
  const unavailable = {
    ok: false,
    code: 'MOCK_PROTOCOL_UNAVAILABLE',
    message: 'the QaReN core runtime does not match the mock scenario protocol version',
  };
  const plan = '1. Tap "Save"';
  for (const mockScenario of [{ v: 2, name: NAME }, { v: 1, name: 'Bad' }, SCENARIO, NAME, null]) {
    assert.deepEqual(await inventory(plan, { mockScenario }), unavailable);
    assert.deepEqual(await preflight(plan, { mockScenario }), unavailable);
  }
  for (const extra of [
    { unexpected: true },
    { screenContent: 'show' },
    { quotedOnly: true },
    { navigationOnly: { targets: ['save'] } },
    { physicalIphone: true },
    { requiredApp: true },
  ])
    assert.deepEqual(await preflight(plan, extra), unavailable, JSON.stringify(extra));
  assert.deepEqual(await inventory(plan, { inputs: {} }), unavailable);
});

test('a scenario name is a short lowercase slug, and its proof only travels with a walk', () => {
  for (const [name, ok] of [
    ['a', true],
    [NAME, true],
    [`a${'b'.repeat(62)}`, true],
    [`a${'b'.repeat(63)}`, false],
    ['', false],
    ['Comments', false],
    [' comments', false],
    ['comments\n', false],
    ['comments_roundtrip', false],
    ['1comments', false],
    ['café', false],
  ] as const) {
    assert.equal(validMockScenario({ v: 1, name }, 'preflight'), ok, JSON.stringify(name));
    assert.equal(validMockScenario({ ...SCENARIO, name }, 'walk'), ok, JSON.stringify(name));
  }
  for (const nonce of [undefined, NONCE.toUpperCase(), NONCE.slice(1), `${NONCE}0`])
    assert.equal(validMockScenario({ ...SCENARIO, nonce }, 'walk'), false);
  assert.equal(validMockScenario({ ...SCENARIO, extra: 1 }, 'walk'), false);
});

test('a mocked inventory names the lines the model still has to parse and the kinds of the login steps', async () => {
  const content = savedLogin(
    `✓ "Welcome"
✓ "Loading" is not on screen
✓ the email field is shown
1. Fill "email" with input EMAIL
2. Double tap "Log in"
3. Tap "Log in"
4. Go back`,
    { 5: 'email', 6: 'submit', 7: 'submit' },
  );
  const plan = '1. Tap "Save"\n2. Visit the profile\n✓ "Saved"';
  assert.deepEqual(
    await inventory(plan, {
      login: { slug: 'login', source: { kind: 'git', content } },
    }),
    {
      ok: true,
      inputProtocol: 1,
      mockProtocol: 1,
      requiredInputs: ['EMAIL'],
      loginSnapshot: { slug: 'login', content },
      pendingLines: [2],
      loginSteps: [
        'check-literal',
        'check-literal',
        'check-phrase',
        'fill',
        'press-double',
        'press',
        'back',
      ],
    },
  );
  // The walk replays the same steps by the same rule: only the phrase is the model's to judge.
  const replayed = loginBlock('login', readBlock(content) as StoredBlock).items;
  assert.deepEqual(
    replayed.map((item: any) => item.literal ?? item.double ?? item.kind),
    [true, true, false, 'fill', true, 'press', 'back'],
  );
});

test('a mocked preflight failure tells the CLI its cause without the words of the error', async () => {
  const plan = '1. Fill "email" with input EMAIL';
  const refused = { ok: false, code: 'CORE_REFUSED', message: 'runtime input preflight refused' };
  assert.deepEqual(await preflight(plan), { ...refused, cause: 'input' });
  // The value is a word of the plan, which QaReN must not hash or keep.
  assert.deepEqual(
    await preflight(`${plan}\n2. Tap "pw-synthetic-7741"`, {
      inputs: { EMAIL: 'pw-synthetic-7741' },
    }),
    { ...refused, cause: 'privacy' },
  );
  // An ordinary run keeps the error it always had.
  await assert.rejects(preflight(plan, { mockScenario: undefined }));
});

const wireRequest = (platform: Platform, plan: string, dir = '/app') => ({
  runId: 'mock-run',
  t0: Date.now(),
  walkBudgetMs: 20_000,
  attachBudgetMs: 10_000,
  plan,
  platform,
  appId: APP,
  appRoot: dir,
  runDir: dir,
  lease: 'mock-run:fedcba9876543210fedcba9876543210',
  target: {
    deviceId: 'synthetic-device',
    deviceName: platform === 'ios' ? 'iPhone 17' : 'Synthetic Android',
    metroPort: 1,
    metroUrlForDevice: 'http://127.0.0.1:1',
    worktree: dir,
  },
  appSource: 'mock',
  mockScenario: SCENARIO,
});

test('a walk is mocked only when its source and its scenario both say so', () => {
  const parse = (over: object) =>
    parsePublicRequest(
      JSON.stringify({
        v: 1,
        runId: 'mock-run',
        seq: 1,
        type: 'request',
        payload: { ...wireRequest('ios', '1. Tap "Save"'), ...over },
      }),
    );
  assert.deepEqual(parse({}).mockScenario, SCENARIO);
  for (const over of [
    { appSource: undefined },
    { mockScenario: undefined },
    { appSource: 'installed' },
    { mockScenario: { v: 1, name: NAME } },
    { mockScenario: { ...SCENARIO, v: 2 } },
    // Neither a kept app nor an earlier run's private history can belong to a fresh mocked launch.
    { continued: { pid: 42 } },
    { privateHistory: true },
  ])
    assert.throws(() => parse(over), JSON.stringify(over));
});

const SIMULATOR = '11111111-1111-1111-1111-111111111111';
const ANDROID_URL =
  'synthetic://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081%2F%3FdisableOnboarding%3D1&disableFab=1&__expo_disable_fab=1&__expo_disable_auto_launch=1';

test('an iOS and an Android relaunch carry the scenario, and their errors never carry its nonce', async () => {
  const sent: string[][] = [];
  const relaunch = {
    ios: (exec: any, mock?: typeof SCENARIO) =>
      relaunchIosDevClient(APP, SIMULATOR, 'http://127.0.0.1:8081', mock, exec),
    android: (exec: any, mock?: typeof SCENARIO) =>
      startAndroidDevClient(APP, 'emulator-5554', ANDROID_URL, mock, exec),
  };
  const run = async (command: string, argv: string[]) => {
    sent.push([command, ...argv]);
    return { stdout: '', stderr: '' };
  };
  await relaunch.ios(run, SCENARIO);
  await relaunch.ios(run);
  await relaunch.android(run, SCENARIO);
  await relaunch.android(run);
  const ios = ['xcrun', 'simctl', 'launch', '--terminate-running-process', SIMULATOR, APP];
  ios.push('--initialUrl', 'http://127.0.0.1:8081');
  assert.deepEqual(sent[0], [...ios, '--qaren-mock-scenario', NAME, '--qaren-mock-nonce', NONCE]);
  assert.deepEqual(sent[1], ios);
  const android = ['adb', '-s', 'emulator-5554', 'shell', 'am', 'start', '-a'];
  android.push('android.intent.action.VIEW', '--ez', 'EXDevMenuDisableAutoLaunch', 'true');
  android.push('-d', `'${ANDROID_URL}'`);
  const extras = ['--es', 'qaren.mock.scenario', NAME, '--es', 'qaren.mock.nonce', NONCE];
  assert.deepEqual(sent[2], [...android, ...extras, APP]);
  assert.deepEqual(sent[3], [...android, APP]);

  const failing = (over: object) => async (_command: string, argv: string[]) => {
    throw Object.assign(
      new Error(`Command failed: ${argv.join(' ')}`),
      { cmd: argv.join(' ') },
      over,
    );
  };
  const exited = failing({ code: 1 });
  const timedOut = failing({ killed: true, signal: 'SIGTERM' });
  const message = (error: Error) => (assert.equal('cmd' in error, false), error.message);
  assert.equal(
    await relaunch.ios(exited, SCENARIO).catch(message),
    'the mock dev-client relaunch command failed',
  );
  assert.equal(
    await relaunch.ios(timedOut, SCENARIO).catch(message),
    'the mock dev-client relaunch command timed out',
  );
  assert.equal(
    await relaunch.android(exited, SCENARIO).catch(message),
    'the mock dev-client start command failed',
  );
  assert.equal(await relaunch.android(timedOut, SCENARIO), 'timed_out');
});

test('the one Android restart sends the same scenario once, after the old process is given up', async () => {
  const order: unknown[] = [];
  const steps = androidStartSteps({
    appId: APP,
    serial: 'emulator-5554',
    metroPort: 8081,
    launchUrl: ANDROID_URL,
    mockScenario: SCENARIO,
    relaunching: () => order.push('relaunching'),
    stop: async () => void order.push('stop'),
    process: async () => false,
    start: async (_appId, _serial, _url, mock) => (order.push(mock), 'timed_out'),
  });
  await steps.startRecovery!.relaunch();
  assert.deepEqual(order, ['stop', 'relaunching', SCENARIO]);
});

type Reading = ReturnType<MockRuntime['readHelperWorld']>;

// An app's JavaScript runtime behind the debugger, as the session sees it.
function appRuntime(marker?: string) {
  const world = createContext({ log: [] as string[] });
  const define = (property: string) =>
    runInContext(`Object.defineProperty(globalThis,'__QAREN_MOCK_READY',${property})`, world);
  if (marker) define(marker);
  const app = {
    pid: 41 as number | undefined,
    connected: true,
    current: true,
    pinned: false,
    clock: 0,
    define,
    ran: () => runInContext('log.length', world) as number,
    onRead: (): void | Awaited<Reading> | Reading => undefined,
    // The deadline each look at the app's process was given, and what happens during the nth one.
    looks: [] as number[],
    onLook: (_nth: number): void => undefined,
    // When each read of the marker began, and how long it was given.
    reads: [] as [at: number, budgetMs: number][],
  };
  const token = {};
  const runtime: MockRuntime = {
    currentHelperToken: () => (app.connected ? token : undefined),
    isHelperWorldCurrent: () => app.current,
    pinHelperWorld: (world) => void (app.pinned = world === token),
    readHelperWorld: async (_token, expression, budgetMs) => {
      app.reads.push([app.clock, budgetMs]);
      return app.onRead() ?? { value: runInContext(expression, world) };
    },
  };
  const session = new MockSession(SCENARIO, () => app.clock);
  session.attach(runtime, async (until) => {
    app.onLook(app.looks.push(until));
    return app.pid;
  });
  return Object.assign(app, { session });
}

const READY = `{value:'v1:${NAME}:${NONCE}'}`;
const refusal = (error: unknown) => {
  assert.ok(error instanceof MockRefused, String(error));
  return error.unconfirmed ? [error.unconfirmed.reason, error.unconfirmed.attempts] : error.code;
};

test("only the app's own fixed marker for this launch confirms the scenario; any other answer names its reason and reads", async () => {
  type App = ReturnType<typeof appRuntime>;
  const cases: [string, string | undefined, number, unknown, ((app: App) => void)?][] = [
    ['the marker', READY, 9_999, 'confirmed'],
    [
      'a marker set after the first read',
      undefined,
      9_999,
      'confirmed',
      (app) =>
        (app.onRead = () => {
          app.onRead = () => undefined;
          setImmediate(app.define, READY);
        }),
    ],
    ['no marker', undefined, 9_999, ['absent', 2]],
    ['no marker and no time to look again', undefined, 500, ['absent', 1]],
    ['no time at all', READY, 0, ['timeout', 0]],
    ['less than a millisecond', READY, 0.5, ['timeout', 0]],
    ['another scenario', `{value:'v1:other:${NONCE}'}`, 9_999, ['mismatch', 1]],
    ['another launch', `{value:'v1:${NAME}:${'0'.repeat(32)}'}`, 9_999, ['mismatch', 1]],
    ['a writable marker', `{writable:true,${READY.slice(1)}`, 9_999, ['invalid', 1]],
    ['a configurable marker', `{configurable:true,${READY.slice(1)}`, 9_999, ['invalid', 1]],
    ['an enumerable marker', `{enumerable:true,${READY.slice(1)}`, 9_999, ['invalid', 1]],
    ['a marker that is not text', '{value:1}', 9_999, ['invalid', 1]],
    ['a marker that runs app code', "{get(){log.push('ran')}}", 9_999, ['invalid', 1]],
    ['no debugger', READY, 9_999, ['disconnected', 0], (app) => (app.connected = false)],
    [
      'a debugger that drops during the read',
      READY,
      9_999,
      ['disconnected', 1],
      (app) => (app.onRead = () => ({ failure: 'disconnected' })),
    ],
    [
      'a read that outlasts its budget',
      READY,
      9_999,
      ['timeout', 1],
      (app) => (app.onRead = () => void (app.clock = 1_500)),
    ],
    [
      'a late read that also failed',
      READY,
      9_999,
      ['timeout', 1],
      (app) => (app.onRead = () => ((app.clock = 1_500), { failure: 'disconnected' })),
    ],
    [
      'a runtime that changed before its first read',
      READY,
      9_999,
      ['world-changed', 0],
      (app) => (app.onLook = () => void (app.current = false)),
    ],
    [
      'a debugger that drops between two reads',
      undefined,
      9_999,
      ['world-changed', 1],
      (app) => (app.onRead = () => void setImmediate(() => (app.current = false))),
    ],
    [
      'a proof whose first look at the process took all its time',
      READY,
      9_999,
      ['timeout', 0],
      (app) => (app.onLook = () => void (app.clock = 3_500)),
    ],
    [
      'a proof whose pause took all its time',
      undefined,
      9_999,
      ['timeout', 1],
      (app) => (app.onRead = () => void setImmediate(() => (app.clock = 3_500))),
    ],
    [
      'a matching proof that ends with its time',
      READY,
      9_999,
      ['timeout', 1],
      (app) => (app.onLook = (nth) => void (app.clock = nth === 2 ? 3_500 : 0)),
    ],
    [
      'a process that could not be read in the time left',
      READY,
      9_999,
      ['timeout', 0],
      (app) =>
        (app.onLook = () => {
          throw new NoTimeLeft();
        }),
    ],
    [
      'a runtime that changed during a matching read',
      READY,
      9_999,
      ['world-changed', 1],
      (app) => (app.onRead = () => void (app.current = false)),
    ],
    [
      'a process that changed during a matching read',
      READY,
      9_999,
      'MOCK_SCENARIO_PROCESS_UNPROVEN',
      (app) => (app.onRead = () => void (app.pid = 42)),
    ],
    [
      'an app that is not running',
      READY,
      9_999,
      'MOCK_SCENARIO_PROCESS_UNPROVEN',
      (app) => (app.pid = undefined),
    ],
  ];
  await Promise.all(
    cases.map(async ([name, marker, deadline, expected, change]) => {
      const app = appRuntime(marker);
      change?.(app);
      const outcome = await app.session.confirm(deadline).then(() => 'confirmed', refusal);
      assert.deepEqual(outcome, expected, name);
      assert.equal(app.ran(), 0, name);
      assert.equal(app.pinned, expected === 'confirmed', name);
      // One deadline for the whole proof: the walk's own or 3.5 seconds, whichever comes first.
      const until = Math.min(deadline, 3_500);
      assert.ok(app.looks.length && app.looks.every((given) => given === until), name);
      const fits = ([at, budget]: number[]) =>
        budget > 0 && budget <= 1_500 && at + budget <= until;
      assert.ok(app.reads.every(fits), `${name}: ${app.reads}`);
    }),
  );
});

test('a run stopped while its app is being proven ends as stopped, and what the app answers then proves nothing', async () => {
  type App = ReturnType<typeof appRuntime>;
  const stops: [string, string | undefined, (app: App, stop: () => void) => void, number][] = [
    ['the first look at the process', READY, (app, stop) => (app.onLook = stop), 0],
    [
      'a read of the marker that never ends',
      READY,
      (app, stop) => (app.onRead = () => (stop(), new Promise(() => undefined))),
      1,
    ],
    [
      'the pause before another read',
      undefined,
      (app, stop) => (app.onRead = () => void setImmediate(stop)),
      1,
    ],
    [
      'the last look at the process',
      READY,
      (app, stop) => (app.onLook = (nth) => nth === 2 && stop()),
      1,
    ],
  ];
  for (const [name, marker, when, reads] of stops) {
    const app = appRuntime(marker);
    const run = new AbortController();
    when(app, () => run.abort(new RunCancelledError()));
    const proof = withCancellation(run.signal, () => app.session.confirm(9_999));
    await assert.rejects(proof, { code: 'RUN_CANCELLED' }, name);
    assert.deepEqual([app.reads.length, app.pinned], [reads, false], name);
  }
});

test("a look at the app's process takes no longer than its proof has left, and leaves no command behind", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mock-look-'));
  const pid = join(dir, 'pid');
  // Both tools answer nothing for far longer than the proof has left.
  for (const tool of ['adb', 'xcrun']) {
    writeFileSync(join(dir, tool), `#!/bin/sh\necho $$ > '${pid}'\nexec /bin/sleep 4\n`);
    chmodSync(join(dir, tool), 0o755);
  }
  // Rounded down, a last moment would become a limit of zero, which is none.
  const clock = t.mock.method(performance, 'now', () => 0.5);
  assert.equal(timeLeft(5_000, 1), 1);
  clock.mock.restore();
  const looks = [
    (until: number) => iosAppProcessId(APP, 'synthetic-device', until),
    (until: number) => androidAppProcessId(APP, 'emulator-5554', { until }),
  ];
  const { PATH } = process.env;
  process.env.PATH = dir;
  try {
    for (const look of looks) {
      await assert.rejects(look(performance.now()), NoTimeLeft);
      assert.equal(existsSync(pid), false);
      const until = performance.now() + 1_000;
      await assert.rejects(look(until), (error) => !(error instanceof NoTimeLeft));
      const over = performance.now() - until;
      assert.ok(over >= 0 && over < 2_000, `${over} ms past the deadline`);
      assert.throws(() => process.kill(Number(readFileSync(pid, 'utf8')), 0), { code: 'ESRCH' });
      rmSync(pid);
    }
  } finally {
    process.env.PATH = PATH;
  }

  // An Android app that looks stopped is asked again after a second, when that still fits.
  for (const [left, expected] of [
    [1_000, [1, []]],
    [60_000, [2, [1_000]]],
  ] as const) {
    let reads = 0;
    const pauses: number[] = [];
    const empty = async () => ((reads += 1), { code: 1, stdout: '', stderr: '' });
    const pause = async (ms: number) => void pauses.push(ms);
    const until = performance.now() + left;
    const found = await androidAppProcessId(APP, 'emulator-5554', {
      run: empty,
      pause,
      until,
    }).catch((error) => error);
    assert.equal(found instanceof NoTimeLeft, left === 1_000);
    assert.deepEqual([reads, pauses], expected);
  }
});

test('a confirmed app that changes before admission is unproven; after admission the loss stays recorded', async () => {
  const early = appRuntime(READY);
  await early.session.confirm(9_999);
  early.current = false;
  const announced: string[] = [];
  const admit = (app: typeof early) => app.session.admit(() => announced.push('admitted'));
  assert.deepEqual(await admit(early).catch(refusal), ['world-changed', 1]);
  assert.deepEqual([announced, early.session.lost, early.pinned], [[], false, true]);

  for (const change of [{ current: false }, { pid: 42 }, { pid: undefined }]) {
    const app = appRuntime(READY);
    await app.session.confirm(9_999);
    await admit(app);
    Object.assign(app, change);
    assert.equal(await app.session.prove().catch(refusal), 'MOCK_SCENARIO_LOST');
    Object.assign(app, { current: true, pid: 41 });
    assert.deepEqual([app.session.lost, app.session.live()], [true, false]);
    assert.equal(await app.session.prove().catch(refusal), 'MOCK_SCENARIO_LOST');
  }
  assert.equal(announced.length, 3);

  // Seen only by the last check before a send, with no proof running.
  const glimpsed = appRuntime(READY);
  await glimpsed.session.confirm(9_999);
  await admit(glimpsed);
  for (glimpsed.current of [false, true]) assert.equal(glimpsed.session.live(), false);
});

test("QaReN's own relaunch and disconnect are not the app's loss, and nothing is sent after the last proof", async () => {
  const app = appRuntime(READY);
  await app.session.proveProcess();
  app.pid = 42;
  assert.equal(await app.session.proveProcess().catch(refusal), 'MOCK_SCENARIO_PROCESS_UNPROVEN');
  app.session.relaunching();
  await app.session.confirm(9_999);
  await app.session.admit(() => undefined);
  await app.session.settle();
  assert.equal(app.session.live(), false);
  await assert.rejects(app.session.prove(), { code: 'RUN_CANCELLED' });
  app.session.dispose();
  app.current = false;
  assert.equal(app.session.lost, false);
});

test('a mock phase leaves the core only as its closed words', () => {
  const event = { kind: 'mock-phase', phase: 'overlay-settled', reloaded: true };
  assert.deepEqual(cleanDiagnostic(event), event);
  for (const phase of ['marker-confirmed', 'admitted'])
    assert.deepEqual(cleanDiagnostic({ kind: 'mock-phase', phase }), { kind: 'mock-phase', phase });
  assert.deepEqual(cleanDiagnostic({ ...event, nonce: NONCE }), event);
  assert.deepEqual(cleanDiagnostic({ ...event, phase: 'admitted' }), {
    kind: 'mock-phase',
    phase: 'admitted',
  });
  for (const over of [{ reloaded: 'yes' }, { reloaded: undefined }, { phase: NAME }])
    assert.equal(cleanDiagnostic({ ...event, ...over }), undefined, JSON.stringify(over));
});

// What the CLI adds to a request once it has read the app's saved login.
function pinned(dir: string, content?: string): object {
  if (content === undefined) return {};
  mkdirSync(join(dir, '.qaren/actions'), { recursive: true });
  writeFileSync(join(dir, '.qaren/actions/login.yaml'), content);
  return {
    loginBlock: 'login',
    loginMarker: { id: 'login-screen' },
    loginSnapshot: { slug: 'login', content },
    inputProtocol: 1,
    inputs: {},
  };
}

// The files QaReN's runner clients look for before they start a runner, with tools that stand in for
// Apple's and Android's.
function runnerTools(app: string, ends: Script['starts']): NodeJS.ProcessEnv {
  const dir = join(app, 'runners');
  const { href } = new URL('./mock-runner-fixture.ts', import.meta.url);
  const tool = nodeStandIn(`import(${JSON.stringify(href)});`);
  const android = 'qaren-android-runner/app/build/outputs/apk';
  for (const [path, body] of [
    ['bin/xcodebuild', tool],
    ['bin/xcrun', tool],
    ['bin/adb', tool],
    ['bin/plutil', tool],
    ['../node_modules/expo-dev-client/package.json', '{}'],
    ['../node_modules/expo-dev-launcher/package.json', '{"version":"56.0.0"}'],
    ['qaren-ios-runner/QarenIosRunner/QarenIosRunner.xcodeproj', ''],
    ['qaren-ios-runner/build/DerivedData/Build/Products/runner.xctestrun', ''],
    ['qaren-android-runner/gradlew', '#!/bin/sh\n'],
    [`${android}/debug/app-debug.apk`, 'app'],
    [`${android}/androidTest/debug/app-debug-androidTest.apk`, 'test'],
    ['starts', ''],
    ['links', ''],
  ]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body, { mode: 0o755 });
  }
  return {
    QAREN_HOME: join(dir, 'home'),
    QAREN_NATIVE_RUNNER_ROOT: dir,
    QAREN_MOCK_RUNNER: JSON.stringify({ dir, ends }),
    RN_RUNNER_BUILD: 'local',
  };
}

// Runs the real walk entry in its own process and reads what the CLI would read.
async function mockWalk(
  plan: string,
  script: Script,
  platform: Platform = 'ios',
  { target = {}, ...over }: { target?: object; [field: string]: unknown } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'mock-walk-'));
  writeFileSync(join(dir, 'package.json.ts'), '');
  const request = { ...wireRequest(platform, plan, dir), ...pinned(dir, script.login) };
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('./mock-walk-fixture.ts', import.meta.url))],
    {
      env: {
        ...process.env,
        QAREN_DEVICE_LEASE: request.lease,
        QAREN_MOCK_FIXTURE: JSON.stringify(script),
        ...(script.starts ? runnerTools(dir, script.starts) : {}),
      },
    },
  );
  const prepared = preparePlan(plan, parsePlan(plan).blocks!);
  const payload = { ...request, prepared, ...over, target: { ...request.target, ...target } };
  child.stdin.end(
    `${JSON.stringify({ v: 1, runId: request.runId, seq: 1, type: 'request', payload })}\n`,
  );
  const [stdout, stderr, [exit]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, 'close'),
  ]);
  const lines = stdout.trim().split('\n');
  const wire = lines.map((line) => JSON.parse(line) as { type: string; payload: any });
  const of = (type: string) => wire.filter((line) => line.type === type).map((l) => l.payload);
  const rows = of('row').filter((row) => row.line > 0);
  const [result] = of('result');
  return {
    exit,
    order: wire.map((line) => line.type),
    starts: of('start'),
    rows,
    said: rows.map(
      ({ origin, line, outcome, sent }) =>
        `${origin} ${line} ${outcome}${sent === undefined ? '' : sent ? ' sent' : ' unsent'}`,
    ),
    result,
    phases: of('diagnostic').filter((event) => event.kind === 'mock-phase'),
    events: [...stderr.matchAll(/^EVENT (.*)$/gm)].map(([, name]) => name),
    output: stdout + stderr,
    runnerStarts:
      script.starts && readFileSync(join(dir, 'runners/starts'), 'utf8').match(/start/g)?.length,
    links: script.starts && readFileSync(join(dir, 'runners/links'), 'utf8').split('\n').length - 1,
  };
}

// What only the final step may add to the row it already streamed.
const FINAL_ONLY = ['reason', 'selector', 'ref', 'dialog', 'kept', 'caseNormalized'];
function assertSameSteps({ rows, result }: Awaited<ReturnType<typeof mockWalk>>): void {
  assert.deepEqual(
    result.steps.map((step: object) => ({
      ...Object.fromEntries(Object.entries(step).filter(([key]) => !FINAL_ONLY.includes(key))),
      block: '',
      text: '',
    })),
    rows.map(({ sent: _sent, ...row }) => row),
  );
}

test('the real session admits only the runtime the walk will use, after its overlays settled', async () => {
  const admitted = (reloaded: boolean) => [
    { kind: 'mock-phase', phase: 'overlay-settled', reloaded },
    { kind: 'mock-phase', phase: 'marker-confirmed' },
    { kind: 'mock-phase', phase: 'admitted' },
  ];
  // Turning Fast Refresh off restarts the bundle on Android, so the first runtime's marker proves nothing.
  const cases: [Platform, Script, unknown][] = [
    ['ios', { first: 'match' }, admitted(false)],
    ['ios', { first: 'later' }, admitted(false)],
    ['android', { first: 'absent', reloaded: 'match' }, admitted(true)],
    ['android', { first: 'match', reloaded: 'absent' }, ['absent', 2]],
    ['android', { first: 'match', reloaded: 'mismatch' }, ['mismatch', 1]],
    ['ios', { first: 'getter' }, ['invalid', 1]],
    ['ios', { first: 'absent' }, ['absent', 2]],
    ['ios', { first: 'silent' }, ['timeout', 1]],
    ['ios', { first: 'dropped' }, ['disconnected', 1]],
  ];
  await Promise.all(
    cases.map(async ([platform, script, expected]) => {
      const walk = await mockWalk('1. Go back', script, platform);
      const name = `${platform} ${JSON.stringify(script)}`;
      const { code, unconfirmed, steps, jev } = walk.result;
      const sends = walk.events.filter((event) => event.startsWith('runner')).length;
      if (code === undefined) {
        assert.deepEqual([walk.exit, walk.said, sends], [0, ['plan 1 pass sent'], 1], name);
        assert.deepEqual(walk.phases, expected, name);
        assertSameSteps(walk);
      } else {
        assert.equal(code, 'MOCK_SCENARIO_UNCONFIRMED', name);
        assert.deepEqual([unconfirmed.reason, unconfirmed.attempts], expected, name);
        assert.deepEqual([walk.exit, walk.said, sends, steps], [4, [], 0, undefined], name);
        assert.equal(walk.order.includes('admitted') || walk.order.includes('start'), false, name);
        assert.deepEqual(jev, walk.result.jev && { ...jev, calls: 0 }, name);
      }
      // Neither the device session nor a read of its screen launches the app: the CLI already did, with
      // the scenario.
      assert.ok(walk.events.includes('open attach-only'), name);
      assert.equal(walk.events.includes('snapshot that may start the app'), false, name);
      assert.equal(walk.output.includes('app-only-text') || walk.output.includes(NONCE), false);
    }),
  );
});

test('a prepared simulator proves its first screen in the runtime that confirmed the scenario, or nothing is sent', async () => {
  const email = { type: 'TextField', label: 'Email' };
  const screens = [{ email }, { email, save: 'Save' }];
  const warm = (plan: string, change?: Script['change']) => {
    const inputs = plan.includes('EMAIL') ? { EMAIL: 'pw-synthetic-7741' } : {};
    const over = { inputProtocol: 1, inputs, target: { warmLane: true } };
    return mockWalk(plan, { first: 'match', screens, change }, 'ios', over);
  };
  const at = (...to: ('reloaded' | 'restarted' | 'thrown')[]) =>
    ({ at: 'warm', n: 1, to }) as const;
  const cases: [Script['change'], string, unknown?][] = [
    [at('reloaded'), 'MOCK_SCENARIO_UNCONFIRMED', { reason: 'world-changed', attempts: 1 }],
    [
      at('reloaded', 'thrown'),
      'MOCK_SCENARIO_UNCONFIRMED',
      { reason: 'world-changed', attempts: 1 },
    ],
    [at('restarted'), 'MOCK_SCENARIO_PROCESS_UNPROVEN'],
    [at('restarted', 'thrown'), 'MOCK_SCENARIO_PROCESS_UNPROVEN'],
    [at('thrown'), 'LANE_NOT_WARM'],
  ];
  // With and without a private input, which puts stricter limits on what may be read of the screen.
  for (const plan of ['1. Go back', '1. Fill "Email" with input EMAIL']) {
    const [stable, ...refused] = await Promise.all([
      warm(plan),
      ...cases.map(([change]) => warm(plan, change)),
    ]);
    assert.deepEqual([stable.exit, stable.said], [0, ['plan 1 pass sent']]);
    cases.forEach(([change, code, unconfirmed], i) => {
      const { exit, result, events, order, output } = refused[i];
      const name = `${plan} ${change!.to}: ${result.message}`;
      assert.deepEqual([exit, result.code, result.unconfirmed], [4, code, unconfirmed], name);
      assert.equal(events.filter((event) => event === 'marker read').length, 1, name);
      assert.equal(
        events.some((event) => event.startsWith('runner')),
        false,
        name,
      );
      assert.equal(order.includes('admitted') || order.includes('start'), false, name);
      assert.equal(output.includes('app-only-text'), false, name);
    });
  }
});

test('a debugger that breaks while a finished walk closes the app costs it neither its verdict nor a new connection', async () => {
  const walks = (['broken first', 'broken last'] as const).map((closing) =>
    mockWalk('1. Go back', { first: 'match', closing }),
  );
  for (const { exit, said, result, events } of await Promise.all(walks)) {
    assert.deepEqual([exit, said, result.lost], [0, ['plan 1 pass sent'], undefined]);
    assert.equal(events.filter((event) => event === 'debugger attached').length, 1);
    assert.equal(events.at(-1), 'close');
  }
});

test("an Android runner that cannot be prepared ends the walk before the app is touched, without the build's own words", async () => {
  const start = (platform: Platform, over: Partial<Script>) =>
    mockWalk('1. Go back', { first: 'match', ...over }, platform);
  const causes: [string, string][] = [
    [
      'ANDROID_RUNNER_BUILD_FAILED',
      'QaReN could not build its own Android runner before attaching to the app.',
    ],
    [
      'ANDROID_RUNNER_BUILD_TIMEOUT',
      'QaReN stopped its Android runner build at the time limit before attaching to the app.',
    ],
  ];
  const [busy, ios, ...failed] = await Promise.all([
    start('android', { driver: 'another tool drives the device' }),
    start('ios', { build: causes[0][0] }),
    ...causes.map(([build]) => start('android', { build })),
  ]);
  assert.deepEqual([busy.exit, busy.result.code, busy.phases], [4, 'BUSY_FOREIGN_FLOW', []]);
  assert.deepEqual([ios.exit, ios.said], [0, ['plan 1 pass sent']]);
  assert.equal(ios.events.includes('prepare runner'), false);
  causes.forEach((cause, i) => {
    const { exit, result, events, order, output } = failed[i];
    assert.deepEqual([exit, result.code, result.message], [4, ...cause]);
    // One attempt to prepare it, and nothing after: no attach, marker read or action.
    assert.deepEqual(events, ['prepare runner']);
    assert.deepEqual(order, ['row', 'result']);
    assert.equal(output.includes('app-only-text'), false);
  });
});

// Intent: a tool that stands in for another program writes only in the folder its test gives it.
test('the stand-in for the runner tools writes to no link out of its folder', () => {
  const [own, other] = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'mock-tools-')));
  const env = { ...process.env, ...runnerTools(own, []) };
  const opened = () =>
    spawnSync(
      join(own, 'runners/bin/xcrun'),
      ['simctl', 'openurl', SIMULATOR, 'myapp://orders/7'],
      {
        env,
        encoding: 'utf8',
      },
    );
  const links = join(own, 'runners/links');
  assert.equal(opened().status, 0);
  assert.equal(readFileSync(links, 'utf8'), 'opened\n');
  rmSync(links);
  symlinkSync(join(other, 'links'), links);
  const refused = opened();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /writes to no link: links/);
  assert.equal(existsSync(join(other, 'links')), false);
});

test('a walk starts its stopped runner twice in all, each once, and never after a step that may have reached the app', async () => {
  const plan = '1. Tap "Save"\n2. Tap "Next"\n3. Tap "Last"';
  const screens = [{ save: 'Save' }, { next: 'Next' }, { last: 'Last' }, { end: 'End' }];
  const down = { ios: 'RN_FAST_RUNNER_DOWN', android: 'RN_ANDROID_RUNNER_DOWN' };
  const first = ['plan 1 retry unsent', 'plan 1 pass sent'];
  // The screen read at which the runner has stopped: 1, 5 and 9 come before a step's tap, 4 after one.
  const cases: [number[], NonNullable<Script['starts']>, string | typeof down, string[], number][] =
    [
      [
        [1, 5, 9],
        ['ready', 'ready', 'ready'],
        down,
        [...first, 'plan 2 retry unsent', 'plan 2 pass sent', 'plan 3 fail unsent'],
        2,
      ],
      [[1, 5], ['ready', 'dies', 'ready'], down, [...first, 'plan 2 fail unsent'], 2],
      [
        [1, 4],
        ['ready', 'ready'],
        'NATIVE_CAPTURE_UNAVAILABLE',
        ['plan 1 retry unsent', 'plan 1 fail sent'],
        1,
      ],
      [[1], ['cancelled', 'ready'], 'RUN_CANCELLED', [], 1],
    ];
  for (const platform of PLATFORMS)
    await Promise.all(
      cases.map(async ([reads, starts, code, said, started]) => {
        const change = reads.map((n) => ({ at: 'read', n, to: 'runner stopped' }) as const);
        const script = { first: 'match', screens, starts, change } as const;
        const walk = await mockWalk(plan, script, platform);
        assert.deepEqual(
          [walk.exit, walk.result.code, walk.said, walk.runnerStarts],
          [4, typeof code === 'string' ? code : code[platform], said, started],
          `${platform} ${starts}`,
        );
        assert.equal(walk.events.filter((event) => event.startsWith('open')).length, 1);
      }),
    );
});

test('the app is proven again before every send, and one that restarted or lost its debugger is never attached to again', async () => {
  const [restarted, ...sent] = await Promise.all([
    mockWalk('1. Go back', { first: 'match', change: { at: 'read', n: 1, to: 'restarted' } }),
    ...(['reloaded', 'disconnected'] as const).map((to) =>
      mockWalk('1. Go back', { first: 'match', change: { at: 'send', n: 1, to } }),
    ),
  ]);
  const sends = (walk: typeof restarted) => walk.events.filter((e) => e === 'runner back').length;
  assert.deepEqual([restarted.said, sends(restarted)], [['plan 1 fail unsent'], 0]);
  for (const walk of sent) assert.deepEqual([walk.said, sends(walk)], [['plan 1 fail sent'], 1]);
  for (const { exit, result, events } of [restarted, ...sent]) {
    assert.deepEqual([exit, result.code], [4, 'MOCK_SCENARIO_LOST']);
    assert.equal(events.filter((event) => event === 'debugger attached').length, 1);
  }
});

// The README's promise for a mocked run, on the real link session: the app is proven before every action and
// never started. A link would start an app that has ended, and start it without its scenario. adb still names
// the old process here, as it does when the app restarts right after QaReN has asked it.
async function mockedLink(platform: Platform, alertClosed: boolean, change?: Script['change']) {
  const replies = { 'system-alert-tap': { tappedLabel: 'Open', alertClosed } };
  // The commands that open a link take only an exact simulator.
  const target = platform === 'ios' ? { deviceId: SIMULATOR } : {};
  const script: Script = { first: 'match', starts: [], replies, change };
  const walk = await mockWalk('1. Open link "myapp://orders/7"', script, platform, { target });
  const taps = walk.events.filter((event) => event === 'runner system-alert-tap').length;
  return { ended: [walk.result.code, walk.said, walk.links, taps], result: walk.result };
}

for (const platform of PLATFORMS)
  test(`${platform}: a mocked link goes once to the proven app and never to one that restarted`, async () => {
    const [same, restarted] = await Promise.all([
      mockedLink(platform, true),
      mockedLink(platform, true, { at: 'read', n: 1, to: 'restarted' }),
    ]);
    const passed = [undefined, ['plan 1 pass sent'], 1, platform === 'ios' ? 1 : 0];
    assert.deepEqual(same.ended, passed, JSON.stringify(same.result));
    assert.deepEqual(restarted.ended, ['MOCK_SCENARIO_LOST', ['plan 1 fail unsent'], 0, 0]);
  });

test('a mocked app that restarts while iOS asks about the link gets no second tap', async () => {
  const { ended } = await mockedLink('ios', false, { at: 'send', n: 1, to: 'restarted' });
  assert.deepEqual(ended, ['MOCK_SCENARIO_LOST', ['plan 1 fail sent'], 1, 1]);
});

const LOGIN: Script = {
  screens: [{ 'login-screen': 'Log in', email: 'Email' }, { home: 'Home' }],
  login: savedLogin('✓ "Email"\n1. Tap "Log in"', { 3: 'login-screen' }),
};
const POPUP: Script = { screens: [{ offer: 'Not now' }, { home: 'Home' }, { home: 'Open' }] };
const TWO: Script = { screens: [{ home: 'Home' }, { home: 'Home', open: 'Open' }] };
const TAP = '1. Tap "Home"';

test('a lost scenario refuses with exactly what was done: every finished row once, and only the failed line and its own send', async () => {
  const at = (script: Script, change: Script['change']): Script => ({ ...script, change });
  const read = (n: number) => ({ at: 'read', n, to: 'reloaded' }) as const;
  const send = (n: number) => ({ at: 'send', n, to: 'reloaded' }) as const;
  const cases: [string, string, Script, string[], number, number?, true?][] = [
    ['the send itself', TAP, at(TWO, send(1)), ['plan 1 fail sent'], 1, 1, true],
    ['a read before any send', TAP, at(TWO, read(1)), ['plan 1 fail unsent'], 0, 1],
    [
      'the next line, after line 1 was sent',
      `${TAP}\n2. Tap "Open"`,
      at(TWO, send(2)),
      ['plan 1 pass sent', 'plan 2 fail sent'],
      2,
      2,
      true,
    ],
    [
      'the app restarting after the last line passed',
      '✓ "Home"',
      at(TWO, { at: 'read', n: 1, to: 'restarted' }),
      ['plan 1 pass unsent'],
      0,
    ],
    [
      'the second step of a saved login',
      TAP,
      at(LOGIN, read(4)),
      ['support 1 pass', 'plan 1 fail unsent'],
      0,
      1,
    ],
    [
      "a saved login's own send",
      TAP,
      at(LOGIN, send(1)),
      ['support 1 pass', 'plan 1 fail unsent'],
      1,
      1,
    ],
    [
      'the way back from a closed pop-up',
      TAP,
      at(POPUP, read(5)),
      ['support 1 pass', 'plan 1 fail unsent'],
      1,
      1,
    ],
  ];
  await Promise.all(
    cases.map(async ([name, plan, script, said, sends, line, sent]) => {
      const walk = await mockWalk(plan, script);
      const { verdict, code, failure, refusedPlanLine, refusedLineSent, remedy } = walk.result;
      assert.deepEqual([walk.exit, verdict, code], [4, 'REFUSED', 'MOCK_SCENARIO_LOST'], name);
      assert.deepEqual(walk.said, said, name);
      assert.equal(walk.events.filter((event) => event === 'runner press').length, sends, name);
      assert.deepEqual([failure?.step, refusedPlanLine, refusedLineSent], [line, line, sent], name);
      assert.equal(remedy, undefined, name);
      assertSameSteps(walk);
    }),
  );
});

test('a loss that replaces another refusal repeats neither its line nor its advice', () => {
  const undrawn = {
    code: 'DRAW_NOT_PROVEN',
    message: 'the drawing was not proven',
    refusedPlanLine: 2,
    refusedLineSent: true as const,
    remedy: 'login-draw' as const,
  };
  const lost = lostMockResult(undrawn, 'mock-run:lease', undefined);
  const { code, refusedPlanLine, refusedLineSent, remedy } = lost;
  assert.deepEqual(
    [code, refusedPlanLine, refusedLineSent, remedy],
    ['MOCK_SCENARIO_LOST', undefined, undefined, undefined],
  );
});

test("an unexpected error's own words stay out of a mocked run, and only there", async () => {
  const change = { at: 'read', n: 1, to: 'thrown' } as const;
  const walk = await mockWalk(TAP, { ...TWO, change });
  assert.deepEqual([walk.exit, walk.result.failure.step], [1, 1]);
  assert.equal(walk.output.includes('app-only-text'), false);
  assert.equal(describeError(new Error('app-only-text')).message, 'app-only-text');
});

test('a scenario that stays confirmed keeps the ordinary verdicts, a saved login and a closed pop-up included', async () => {
  const cases: [string, string, Script, number, string[]][] = [
    [
      'login',
      TAP,
      LOGIN,
      0,
      ['support 1 pass', 'support 2 pass', 'plan 1 retry unsent', 'plan 1 pass sent'],
    ],
    ['pop-up', TAP, POPUP, 0, ['support 1 pass', 'plan 1 retry unsent', 'plan 1 pass sent']],
    ['an app failure', '✓ "Saved"', TWO, 1, ['plan 1 fail unsent']],
  ];
  await Promise.all(
    cases.map(async ([name, plan, script, exit, said]) => {
      const walk = await mockWalk(plan, script);
      assert.deepEqual([walk.exit, walk.said], [exit, said], name);
      assert.equal(walk.result.code, undefined, name);
      assertSameSteps(walk);
    }),
  );
});

test('a step tells the CLI which questions it may ask, and the walk asks no others', async () => {
  const plan = '1. Tap the save button\n✓ the saved item is shown\n2. Tap the close button';
  const { starts, result } = await mockWalk(plan, {
    screens: [{ save: 'Save' }, { close: 'Close' }, { done: 'Done' }],
  });
  const asked = result.jev.callDetails.flatMap((call: any) => call.questionIds);
  assert.ok(asked.includes('target_1') && asked.includes('check_2'), JSON.stringify(asked));
  const allowed = new Set(starts.flatMap((start: any) => start.asks));
  assert.deepEqual(
    asked.filter((id: string) => !allowed.has(id)),
    [],
  );
  const [first, check] = starts;
  assert.deepEqual([first.origin, first.asks], ['plan', ['target_1']]);
  // A phrase check may already look up the next step's target.
  assert.deepEqual(check.asks, ['check_2', 'target_3']);
  // A saved login asks only what its phrase checks need, whatever its next step is.
  const login = savedLogin('✓ the email field is shown\n1. Tap "Log in"', { 3: 'login-screen' });
  const replay = await mockWalk(TAP, { ...LOGIN, login });
  assert.deepEqual(
    replay.starts.map((start: any) => [start.support, start.line, start.asks]),
    [
      [undefined, 1, []],
      ['login', 1, ['check_1']],
      ['login', 2, []],
      [undefined, 1, []],
    ],
  );
  const { calls, callDetails } = replay.result.jev;
  assert.deepEqual([calls, callDetails[0].questionIds], [1, ['check_1']]);
  // Whether a window covers the app is asked of every step but a declaration, which needs no screen.
  const declared = await mockWalk(
    '1. Fill "Email" with input EMAIL\n2. Expect input EMAIL on screen',
    { screens: [{ email: { type: 'TextField', label: 'Email' } }], veto: true },
    'ios',
    { inputProtocol: 1, inputs: { EMAIL: 'pw-synthetic-7741' } },
  );
  assert.deepEqual(
    declared.starts.map((start: any) => start.asks),
    [['interruption'], []],
  );
});

test('a cancelled or private stop keeps its own cause without a ledger', async () => {
  const inputs = { inputProtocol: 1, inputs: { EMAIL: 'pw-synthetic-7741' } };
  const [cancelled, stopped] = await Promise.all([
    mockWalk('1. Go back', { first: 'match', change: { at: 'send', n: 1, to: 'cancelled' } }),
    mockWalk(
      '1. Fill "email" with input EMAIL',
      {
        screens: [{ email: 'Email' }],
        change: { at: 'read', n: 1, to: 'private' },
        secret: 'pw-synthetic-7741',
      },
      'ios',
      inputs,
    ),
  ]);
  const of = ({ exit, result }: typeof cancelled) => [exit, result.code, result.stop, result.steps];
  assert.deepEqual(of(cancelled), [4, 'RUN_CANCELLED', 'cancel', undefined]);
  assert.deepEqual(of(stopped), [4, 'CORE_REFUSED', 'privacy', undefined]);
  assert.equal(stopped.output.includes('pw-synthetic-7741'), false);
});

test('a walk that reaches the core with a request fault is refused before the app is opened', async () => {
  const walk = await mockWalk(`1. ${FAULTS[0]}\n2. Tap "Save"`, { first: 'match' });
  assert.deepEqual([walk.exit, walk.result.code], [4, CONFLICT.code]);
  assert.deepEqual(walk.events, []);
});
