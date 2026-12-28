import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  admitAndroidApp,
  androidProcessGuard,
  NativeCaptureError,
  postAdmissionSnapshots,
  type AndroidAdmission,
} from '../../../dist/qa/capture.js';
import { appProcessIds } from '../../../dist/domain/app-process.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import type { Ledger, WalkResult } from '../../../dist/qa/ledger.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import { admitWalkProcess } from '../../../dist/qa/walk.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { okResult } from '../../../dist/utils.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// Plan 4.2 of the Android restart guard, rows R1 to R10, R14, R15, R17, R18, R20, R21 and R23. The ids are read from
// API 30, 34 and 36 emulators running the Test App; the tests script only which of them a read answers.

const PLAN = `### One
1. Tap "Alpha"
### Two
2. Tap "Beta"
### Three
3. Tap "Gamma"
4. Wait for "Done"
`;

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

type Answer = readonly number[] | 'fails' | { afterMs: number };

interface Scene {
  // How many of the app's screens the presses have reached.
  state: number;
  // How often a walk's process read was sent.
  reads: number;
  captures: number;
}

interface Options {
  plan?: string;
  admission?: AndroidAdmission;
  answer(scene: Scene): Answer;
  // Runs as each capture is read, before its process answer.
  capture?(scene: Scene): void | Promise<void>;
  surface?(scene: Scene): string;
  press?(scene: Scene): void;
}

const LABELS = ['Alpha', 'Beta', 'Gamma'];

function walkOf(options: Options) {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-process-guard-'));
  mkdirSync(join(appRoot, '.qaren'));
  const scene: Scene = { state: 0, reads: 0, captures: 0 };
  const fake = walker(
    [],
    scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
  );
  let clock = 0;
  fake.deps.now = () => clock;
  fake.deps.sleep = async (ms) => {
    clock += ms;
  };
  const continuity = postAdmissionSnapshots(async () => {
    // Real captures take time, so what one shows is always later than the gap it opened.
    await new Promise((resolve) => setTimeout(resolve, 2));
    return okResult(
      { nodes: [] },
      { meta: { foregroundSurface: options.surface?.(scene) ?? 'app' } },
    );
  }, 'com.rndevagent.testapp');
  const timeouts: number[] = [];
  const ids = async (timeoutMs: number): Promise<number[]> => {
    timeouts.push(timeoutMs);
    const answer = options.answer(scene);
    scene.reads++;
    if (answer === 'fails') throw new Error('adb: device offline');
    if ('afterMs' in answer) {
      clock += Math.min(answer.afterMs, timeoutMs);
      throw new Error('adb: timed out');
    }
    return [...answer];
  };
  const parents = () => assert.fail('only a planned restart reads the parents of a process');
  fake.deps.captureScreen = async () => {
    scene.captures++;
    await continuity.snapshot({});
    await options.capture?.(scene);
    const label = LABELS[scene.state];
    return screen([
      label ? element(`@${label}`, label) : element('@done', 'Done', { kind: 'text' }),
    ]);
  };
  fake.deps.press = async (ref, context) => {
    context?.authorize();
    fake.actions.push(`press ${ref}`);
    options.press?.(scene);
    if (ref === `@${LABELS[scene.state]}`) scene.state++;
    return { ok: true, proven: false };
  };
  continuity.admit();
  continuity.trackAndroid(options.admission ?? [3139]);
  fake.deps.platform = 'android';
  fake.deps.processGuard = androidProcessGuard(
    continuity,
    { ids, parents },
    fake.deps.now,
    fake.deps.sleep,
  );
  fake.deps.publicationInterrupted = continuity.interrupted;
  fake.deps.continuityEvents = continuity.events;
  fake.deps.continuityEventsDropped = continuity.dropped;
  fake.deps.continuityLine = continuity.line;
  const planned = blocks(options.plan ?? PLAN);
  return {
    ...fake,
    continuity,
    scene,
    timeouts,
    lines: planned.flatMap((block) => block.items.map((item) => item.line)),
    planned,
    advance: (ms: number) => {
      clock += ms;
    },
    run: () =>
      runPlan(planned, fake.deps, [], {
        appRoot,
        platform: 'android',
        appId: 'com.rndevagent.testapp',
      }),
    saved: (slug: string) => existsSync(join(appRoot, '.qaren', 'actions', `${slug}.yaml`)),
  };
}

const processEvents = (result: WalkResult) =>
  (result.continuityEvents ?? [])
    .filter((event) => event.signal.startsWith('app-process'))
    .map(({ signal, line, counted, detail }) => ({ signal, line, counted, detail }));

const changedAt = (line: number, detail: object) => [
  { signal: 'app-process-changed', line, counted: true, detail },
];

function assertChanged(result: WalkResult, line: number, detail: object, label?: string): void {
  assert.equal(result.verdict, 'FAIL', label);
  const { failure } = result as Ledger;
  assert.equal(failure?.step, line, label);
  assert.match(String(failure?.seen), /^APP_PROCESS_CHANGED: the app restarted or crashed/, label);
  assert.equal(failure?.screenshot, undefined, label);
  assert.equal(result.publicationInterrupted, true, label);
  assert.deepEqual(processEvents(result), changedAt(line, detail), label);
}

function assertClean(result: WalkResult, written: string[], label?: string): void {
  assert.equal(result.verdict, 'PASS', `${label}: ${JSON.stringify((result as Ledger).failure)}`);
  assert.equal(result.publicationInterrupted, false, label);
  assert.deepEqual(processEvents(result), [], label);
  assert.deepEqual((result as Ledger).blocksWritten, written, label);
}

test('R1 ordinary and installed Android walks get the process read; continued and iOS walks do not', async () => {
  const reads = { ids: async () => [2641], parents: async () => new Map([[2641, 487]]) };
  assert.deepEqual(
    await admitWalkProcess({ platform: 'android', continued: false }, reads),
    [2641],
  );
  assert.deepEqual(
    await admitWalkProcess({ platform: 'android', continued: false, launched: 3139 }, reads),
    [3139],
  );
  assert.equal(await admitWalkProcess({ platform: 'android', continued: true }, reads), undefined);
  assert.equal(await admitWalkProcess({ platform: 'ios', continued: false }, reads), undefined);
});

test('R1 a continued Android walk keeps its own guard and never opens a gap', async () => {
  const walk = walkOf({ plan: '1. Tap "Alpha"', answer: () => assert.fail('no new read') });
  const continuity = postAdmissionSnapshots(
    async () => okResult({ nodes: [] }, { meta: { foregroundSurface: 'app' } }),
    'com.rndevagent.testapp',
  );
  continuity.admit();
  delete walk.deps.processGuard;
  walk.deps.publicationInterrupted = continuity.interrupted;
  walk.deps.continuityEvents = continuity.events;
  const capture = walk.deps.captureScreen;
  walk.deps.captureScreen = async (asked) => {
    await continuity.snapshot({});
    return capture(asked);
  };
  walk.deps.appProcess = { expected: 3139, read: async () => 3139 };
  const result = await walk.run();
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.continuityEvents, []);
  assert.equal(result.publicationInterrupted, false);
});

test('R2 a restart between admission and the first capture fails the first line', async () => {
  const walk = walkOf({ answer: () => [4813] });
  assertChanged(await walk.run(), walk.lines[0], { fromPid: 3139, toPid: 4813 });
  assert.deepEqual(walk.actions, []);
});

test('R3 a restart between two captures fails that line, also when the capture itself fails', async () => {
  for (const failing of [false, true])
    for (const [label, after, detail] of [
      ['relaunched', [4813], { fromPid: 3139, toPid: 4813 }],
      ['gone', [], { fromPid: 3139 }],
    ] as const) {
      const walk = walkOf({
        answer: ({ state }) => (state ? after : [3139]),
        capture: ({ state }) => {
          if (failing && state) throw new NativeCaptureError();
        },
      });
      assertChanged(await walk.run(), walk.lines[0], detail, `${label}, failing=${failing}`);
      assert.deepEqual(walk.actions, ['press @Alpha']);
    }
});

test('R4 one failed read, then the same id: the walk passes without an event', async () => {
  const walk = walkOf({ answer: ({ reads }) => (reads === 1 ? 'fails' : [3139]) });
  assertClean(await walk.run(), ['one', 'two', 'three']);
});

// Everything from the last process answer of the second block on is unread.
const unreadFromBeta = (last: Answer) => {
  let gapOpened = false;
  return walkOf({
    press: ({ state }) => {
      if (state === 1) gapOpened = true;
    },
    answer: ({ captures, state }) => {
      if (!gapOpened) return [3139];
      return state === 3 && captures > 0 && lastRead.now ? last : 'fails';
    },
  });
};
const lastRead = { now: false };

test('R5 unread from the second block on: the verdict stands, unproven from there, one block saved', async () => {
  lastRead.now = false;
  const walk = unreadFromBeta('fails');
  const result = await walk.run();
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(processEvents(result), [
    {
      signal: 'app-process-unproven',
      line: walk.lines[1],
      counted: true,
      detail: { unresolved: true },
    },
  ]);
  assert.equal(result.publicationInterrupted, true);
  assert.deepEqual((result as Ledger).blocksWritten, ['one']);
  assert.equal(walk.saved('two'), false);
  assert.equal(walk.saved('three'), false);
  assert.match(String((result as Ledger).blocks[1].unsavable), /process was not proven/);
});

test('R6 unread, then another id at the last read: the first unproven line fails and the range is named', async () => {
  lastRead.now = false;
  const walk = unreadFromBeta([4813]);
  const guard = walk.deps.processGuard!;
  walk.deps.processGuard = {
    ...guard,
    settle: () => {
      lastRead.now = true;
      return guard.settle();
    },
  };
  const result = await walk.run();
  assertChanged(result, walk.lines[1], { fromPid: 3139, toPid: 4813 });
  const { failure, blocksWritten, blocks: results } = result as Ledger;
  assert.match(
    String(failure?.seen),
    new RegExp(`between line ${walk.lines[1]} and line ${walk.lines[3]}`),
  );
  assert.deepEqual(blocksWritten, ['one']);
  assert.deepEqual(
    results.map(({ key, outcome }) => [key, outcome]),
    [
      ['one', 'pass'],
      ['two', 'fail'],
      ['three', 'pass'],
    ],
  );
});

test('R7 a send of unknown outcome: another id is the process change, the same id keeps the failure', async () => {
  for (const [after, changed] of [
    [[4813], true],
    [[3139], false],
  ] as const) {
    let sent = false;
    const walk = walkOf({
      plan: '1. Tap "Alpha"',
      answer: () => (sent ? after : [3139]),
      press: () => {
        sent = true;
        throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
      },
    });
    const result = await walk.run();
    if (changed) assertChanged(result, walk.lines[0], { fromPid: 3139, toPid: 4813 });
    else {
      assert.doesNotMatch(JSON.stringify(result), /APP_PROCESS_CHANGED/);
      assert.match(JSON.stringify(result), /ACTION_OUTCOME_UNCERTAIN/);
      assert.deepEqual(processEvents(result), []);
      assert.equal(result.publicationInterrupted, false);
    }
  }
});

test('R8 a slow failing read close to the end of a Wait leaves the step its screen', async () => {
  let shown = false;
  const walk = walkOf({
    plan: '1. Wait for "Done"',
    answer: () => (shown ? { afterMs: 5_000 } : [3139]),
  });
  const capture = walk.deps.captureScreen;
  walk.deps.captureScreen = async (asked) => {
    const taken = await capture(asked);
    if (walk.deps.now() < 14_000) return taken;
    shown = true;
    // Leaves the Wait less than the second a read may take.
    walk.advance(Math.max(0, 14_700 - walk.deps.now()));
    return screen([element('@done', 'Done', { kind: 'text' })]);
  };
  walk.scene.state = 0;
  const result = await walk.run();
  assert.equal(result.verdict, 'PASS', JSON.stringify((result as Ledger).failure));
  assert.ok(shown);
  const inStep = walk.timeouts.filter((ms) => ms < 1_000);
  assert.ok(inStep.length > 0, 'a read was cut to what the step had left');
});

test('R8 a slow failing read inside the window after a press does not lose the press', async () => {
  const walk = walkOf({
    plan: '1. Tap "Alpha"',
    answer: ({ state }) => (state ? { afterMs: 5_000 } : [3139]),
  });
  const result = await walk.run();
  assert.equal(result.verdict, 'PASS', JSON.stringify((result as Ledger).failure));
  assert.deepEqual(walk.actions, ['press @Alpha']);
});

test('R9 two starting ids: every one is needed to be the same, none to be changed', () => {
  // The Test App in the main and the work profile, API 36.
  for (const [ids, answer] of [
    [[4583, 6477], 'same'],
    [[4583, 6477, 6911], 'same'],
    [[6477], 'unproven'],
    [[6911], 'changed'],
  ] as const) {
    const continuity = postAdmissionSnapshots(async () => okResult({}), 'com.rndevagent.testapp');
    continuity.admit();
    continuity.trackAndroid([4583, 6477]);
    continuity.line(1);
    continuity.sent();
    assert.equal(continuity.processes(ids), answer);
    assert.equal(continuity.interrupted(), answer === 'unproven' || answer === 'changed');
    if (answer === 'changed')
      assert.deepEqual(
        continuity.events().map(({ signal, detail }) => [signal, detail]),
        [['app-process-changed', { toPid: 6911 }]],
      );
  }
});

const admissionOf = async (
  ids: (number[] | 'fails')[],
  parents: (Map<number, number> | 'fails')[] = [],
) => {
  const waits: number[] = [];
  const asked: string[] = [];
  const next = async <T>(queue: (T | 'fails')[]): Promise<T> => {
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    if (answer === undefined || answer === 'fails') throw new Error('adb: device offline');
    return answer;
  };
  const admission = await admitAndroidApp(
    {
      ids: (timeoutMs) => {
        asked.push(`pidof ${timeoutMs}`);
        return next(ids);
      },
      parents: (of, timeoutMs) => {
        asked.push(`ps ${of.join(',')} ${timeoutMs}`);
        return next(parents);
      },
    },
    async (ms) => {
      waits.push(ms);
    },
  );
  return { admission, waits, asked };
};

test('R10 an admission that proves nothing leaves the walk unproven from line 1 and asks no more', async () => {
  const none = await admissionOf(['fails']);
  assert.equal(none.admission, 'unproven');
  assert.deepEqual(none.asked, ['pidof 5000', 'pidof 5000', 'pidof 5000']);
  assert.deepEqual(none.waits, [300, 300]);
  assert.equal((await admissionOf([[]])).admission, 'unproven', 'an empty answer is a failed try');
  const unanswered = await admissionOf([[3289, 3514]], ['fails']);
  assert.equal(unanswered.admission, 'unproven');
  assert.deepEqual(unanswered.waits, [1000, 300, 300]);
  assert.equal(unanswered.asked.length, 4);

  const walk = walkOf({ admission: none.admission, answer: () => [3139] });
  const result = await walk.run();
  assert.equal(result.verdict, 'PASS');
  assert.equal(walk.scene.reads, 0);
  assert.equal(result.publicationInterrupted, true);
  assert.deepEqual(processEvents(result), [
    {
      signal: 'app-process-unproven',
      line: walk.lines[0],
      counted: true,
      detail: { unresolved: true },
    },
  ]);
  assert.deepEqual((result as Ledger).blocksWritten, []);
});

test('R11 Android names its crash advice in the failure and only the restart line in the suggestion', async () => {
  const android = (await walkOf({ answer: () => [4813] }).run()) as Ledger;
  assert.equal(
    android.failure?.seen,
    "APP_PROCESS_CHANGED: the app restarted or crashed during the run. Check the app's crash log. Android can also end an app itself, for example after a permission is revoked or while another app is in front.",
  );
  assert.equal(
    android.failure?.suggestion,
    'If the plan restarts the app on purpose, add `Wait for the app to restart` right after the step that does it.',
  );
  const walk = walkOf({ answer: () => [3139] });
  delete walk.deps.processGuard;
  walk.deps.platform = 'ios';
  walk.deps.appProcess = { expected: 41 };
  const capture = walk.deps.captureScreen;
  walk.deps.captureScreen = async (asked) => ({
    ...(await capture(asked)),
    appProcessIdentifier: 77,
  });
  const ios = (await walk.run()) as Ledger;
  assert.match(String(ios.failure?.seen), /APP_PROCESS_CHANGED/);
  assert.doesNotMatch(String(ios.failure?.seen), /Android/);
  assert.equal(ios.failure?.suggestion, undefined);
});

test('R14 one failed admission try costs nothing but its pause', async () => {
  const { admission, waits, asked } = await admissionOf(['fails', [3139]]);
  assert.deepEqual(admission, [3139]);
  assert.deepEqual(waits, [300]);
  assert.equal(asked.length, 2);
  assertClean(await walkOf({ admission, answer: () => [3139] }).run(), ['one', 'two', 'three']);
});

test('R15 a gone app whose step has no time for a second look is settled by the last read', async () => {
  let gone = false;
  const walk = walkOf({
    plan: '1. Wait for "Done"',
    answer: () => (gone ? [] : [3139]),
  });
  const capture = walk.deps.captureScreen;
  walk.deps.captureScreen = async (asked) => {
    const taken = await capture(asked);
    if (walk.deps.now() < 14_000) return taken;
    gone = true;
    walk.advance(Math.max(0, 14_500 - walk.deps.now()));
    return screen([element('@done', 'Done', { kind: 'text' })]);
  };
  assertChanged(await walk.run(), walk.lines[0], { fromPid: 3139 });
});

test('R17 a crash that lands in the dev launcher dates the process change first', async () => {
  const walk = walkOf({
    answer: ({ state }) => (state ? [4924] : [3139]),
    surface: ({ state }) => (state ? 'dev_client_picker' : 'app'),
  });
  const result = await walk.run();
  assertChanged(result, walk.lines[0], { fromPid: 3139, toPid: 4924 });
  const counted = (result.continuityEvents ?? []).filter((event) => event.counted);
  assert.equal(counted[0].signal, 'app-process-changed');
  assert.equal(counted[1].signal, 'dev-client-picker');
});

test('R18 the short-lived child Android 16 shows at admission is not chosen', async () => {
  const child = await admissionOf(
    [[3289, 3514]],
    // One second later the child has ended and ps prints only the app.
    [new Map([[3289, 473]])],
  );
  assert.deepEqual(child.admission, [3289]);
  assert.deepEqual(child.waits, [1000]);
  assert.deepEqual(child.asked, ['pidof 5000', 'ps 3289,3514 5000']);
  assertClean(await walkOf({ admission: child.admission, answer: () => [3289] }).run(), [
    'one',
    'two',
    'three',
  ]);

  const ended = await admissionOf([[3289, 3514]], [new Map()]);
  assert.equal(ended.admission, 'changed');
  const walk = walkOf({ admission: ended.admission, answer: () => [3289] });
  assertChanged(await walk.run(), walk.lines[0], {});
});

test('R20 a changed event names a new id only when pidof printed exactly one', async () => {
  for (const [answer, detail] of [
    [[4813], { fromPid: 3139, toPid: 4813 }],
    [[4813, 4902], { fromPid: 3139 }],
    [[], { fromPid: 3139 }],
  ] as const) {
    const walk = walkOf({ answer: ({ state }) => (state ? answer : [3139]) });
    assertChanged(await walk.run(), walk.lines[0], detail, JSON.stringify(answer));
  }
});

test('R21 choosing drops children and ended ids and keeps both profiles', () => {
  // API 34, a loaded emulator: the child was listed beside its parent.
  assert.deepEqual(
    appProcessIds(
      [8195, 8321],
      new Map([
        [8195, 349],
        [8321, 8195],
      ]),
    ),
    [8195],
  );
  // The same child when only it is new beside the starting app.
  assert.deepEqual(appProcessIds([8321], new Map([[8321, 8195]]), [8195]), []);
  // API 36, main and work profile.
  assert.deepEqual(
    appProcessIds(
      [4583, 6477],
      new Map([
        [4583, 473],
        [6477, 473],
      ]),
    ),
    [4583, 6477],
  );
  assert.deepEqual(appProcessIds([3289, 3514], new Map([[3289, 473]])), [3289]);
  // Process 1 takes over a child whose app has ended; no probe caught one, so only the parent is made up.
  assert.deepEqual(appProcessIds([8321], new Map([[8321, 1]])), []);
});

test('R23 a restart that only runner recovery saw is still a change', async () => {
  for (const [label, pids, next, detail] of [
    ['replaced', [4813, 4813], [4813], { fromPid: 3139, toPid: 4813 }],
    ['replaced, then unread', [4813, 4813], 'fails', { fromPid: 3139, toPid: 4813 }],
    ['kept', [3139, 3139], [3139], undefined],
  ] as const) {
    let recovered = false;
    let failed = false;
    const walk = walkOf({
      answer: () => (recovered ? next : failed ? 'fails' : [3139]),
      capture: () => {
        if (recovered || !walk.rows.some((row) => row.line === walk.lines[0])) return;
        failed = true;
        throw new NativeCaptureError();
      },
    });
    walk.deps.recoverRunner = async () => {
      if (recovered) return 'alive';
      recovered = true;
      walk.continuity.runnerRelaunched(pids[0], pids[1]);
      return 'relaunched';
    };
    const result = await walk.run();
    const recoveries = (result.continuityEvents ?? []).filter(
      (event) => event.signal === 'runner-recovery',
    );
    assert.deepEqual(
      recoveries.map((event) => event.counted),
      [false],
      label,
    );
    if (detail) assertChanged(result, walk.lines[1], detail, label);
    else assertClean(result, ['one', 'two', 'three'], label);
  }
});
