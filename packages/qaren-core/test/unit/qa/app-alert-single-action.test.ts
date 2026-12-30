import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../../../dist/qa/plan.js';
import { appAlertInFront, join as joinScreen, type Screen } from '../../../dist/qa/screen.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { runPlan, walkBlock, type ActResult } from '../../../dist/qa/walker.js';
import { createWriter, resultForWalk } from '../../../dist/qa/wire.js';
import { pageBehind, untitledReading } from '../../helpers/untitled-alerts.ts';
import { inMock, scriptedJudge, walker } from './judgment-fixtures.ts';

const phone = { x: 0, y: 0, width: 402, height: 874 };

// The iOS shape of an app's error alert over a bottom sheet, from a simulator capture: the alert's
// window is listed before the app's, and the snapshot holds only the front alert of a stack.
function sheet(alert?: { title?: string; buttons: string[] }): Screen {
  const nodes: Array<Record<string, unknown>> = [
    { ref: '@app', index: 0, type: 'Application', label: 'Test app', rect: phone },
  ];
  if (alert) {
    nodes.push(
      { ref: '@alertWin', index: 1, parentIndex: 0, type: 'Window', rect: phone },
      {
        ref: '@alert',
        index: 2,
        parentIndex: 1,
        type: 'Element(7)',
        label: alert.title ?? 'Error',
        rect: { x: 41, y: 375, width: 320, height: 152 },
      },
      {
        ref: '@message',
        index: 3,
        parentIndex: 2,
        type: 'StaticText',
        label: 'Something went wrong',
        rect: { x: 71, y: 424, width: 260, height: 18 },
      },
    );
    alert.buttons.forEach((label, i) =>
      nodes.push({
        ref: `@b${i}`,
        index: 4 + i,
        parentIndex: 2,
        type: 'Button',
        label,
        hittable: true,
        rect: { x: 57 + i * 150, y: 463, width: 140, height: 48 },
      }),
    );
  }
  const base = nodes.length;
  nodes.push(
    { ref: '@appWin', index: base, parentIndex: 0, type: 'Window', rect: phone },
    {
      ref: '@counter',
      index: base + 1,
      parentIndex: base,
      type: 'StaticText',
      label: 'Alerts closed: 0',
      rect: { x: 20, y: 560, width: 300, height: 30 },
    },
    {
      ref: '@show',
      index: base + 2,
      parentIndex: base,
      type: 'Button',
      label: 'Show error alert',
      identifier: 'qa-ea-show-one',
      hittable: !alert,
      rect: { x: 20, y: 640, width: 360, height: 48 },
    },
  );
  const captured = joinScreen(
    nodes,
    [],
    'app',
    { native: 'complete', react: 'complete' },
    { hosts: [], complete: true },
    {
      source: 'xcui-live',
      nodes: nodes.map(() => ({ status: 'observed', labelSource: 'direct' })),
    },
  );
  return { ...captured, coverage: { native: 'complete', react: 'complete' } };
}

const ok = { buttons: ['OK'] };
const noJudge = scriptedJudge(() => {
  throw new Error('an exact label needs no judge');
});

function plan(markdown: string) {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks[0];
}

// A walk whose press shows `after` from then on and replies with the runner's alert counts.
function iosWalk(before: Screen, after: Screen, counts?: ActResult['appAlert']) {
  let current = before;
  const f = walker([before], noJudge);
  const strict: boolean[] = [];
  const doubleTaps: boolean[] = [];
  f.deps.platform = 'ios';
  f.deps.captureScreen = async () => current;
  f.deps.hideDevMenu = async () => assert.fail('no dev menu is in front');
  f.deps.press = async (ref, _context, options) => {
    f.actions.push(`press ${ref}`);
    strict.push(options?.requireLiveHit === true);
    doubleTaps.push(options?.doubleTap === true);
    current = after;
    return {
      ok: true,
      proven: false,
      executed: true,
      ...(options?.doubleTap ? { taps: 2 as const } : {}),
      ...(counts ? { appAlert: counts } : {}),
    };
  };
  return { f, strict, doubleTaps };
}

test('Tap "OK" on a lone app alert over a sheet passes proven once that alert closed', async () => {
  const { f, strict } = iosWalk(sheet(ok), sheet(), { before: 1, after: 0 });
  const outcome = await walkBlock(plan('1. Tap "OK"'), f.deps);
  assert.deepEqual(f.actions, ['press @b0']);
  assert.deepEqual(strict, [true]);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.notEqual(row?.unverifiedPress, true);
  assert.equal(row?.reason, undefined);
});

test('Tap "OK" on identical stacked alerts passes and notes the one that remains', async () => {
  const { f } = iosWalk(sheet(ok), sheet(ok), { before: 2, after: 1 });
  const outcome = await walkBlock(plan('1. Tap "OK"'), f.deps);
  assert.deepEqual(f.actions, ['press @b0']);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.match(
    [row?.reason ?? ''].flat().join(''),
    /the alert closed; 1 identical alert remains in front/,
  );
});

test('a forgotten second alert fails the next Wait and names the alert', async () => {
  const { f } = iosWalk(sheet(ok), sheet(ok), { before: 2, after: 1 });
  const outcome = await walkBlock(
    plan('1. Tap "OK"\n2. Wait for "Alerts closed: 2" to appear'),
    f.deps,
  );
  assert.deepEqual(f.actions, ['press @b0']);
  assert.equal(outcome.rows.find((r) => r.line === 1)?.outcome, 'pass');
  assert.equal(outcome.failure?.step, 2);
});

test('a press that leaves as many alerts open fails once and is never sent again', async () => {
  const { f } = iosWalk(sheet(ok), sheet(ok), { before: 2, after: 2 });
  const outcome = await walkBlock(plan('1. Tap "OK"'), f.deps);
  assert.deepEqual(f.actions, ['press @b0']);
  assert.equal(outcome.failure?.subreason, 'app-alert-not-closed');
  assert.deepEqual(outcome.failure?.appAlert, {
    kind: 'alert',
    actions: 1,
    stack: 2,
    missing: ['outcome'],
  });
  assert.doesNotMatch(JSON.stringify(outcome.failure?.appAlert), /OK|Error/);
});

test('a press after which two alerts closed is not a pass', async () => {
  const { f } = iosWalk(sheet(ok), sheet(), { before: 2, after: 0 });
  const outcome = await walkBlock(plan('1. Tap "OK"'), f.deps);
  assert.deepEqual(f.actions, ['press @b0']);
  assert.equal(outcome.failure?.subreason, 'app-alert-not-closed');
});

test('a press on a two-button app alert keeps the unverified press rule and its dispatch', async () => {
  const two = { title: 'Discard changes?', buttons: ['Keep editing', 'Discard'] };
  const { f, strict } = iosWalk(sheet(two), sheet(), { before: 1, after: 0 });
  const outcome = await walkBlock(plan('1. Tap "Discard"'), f.deps);
  assert.deepEqual(f.actions, ['press @b1']);
  assert.deepEqual(strict, [false]);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.equal(row?.unverifiedPress, true);
});

// Both replies as the iOS runner words them, after the core puts the code in front.
for (const [name, buttons, tap, reply, refusal] of [
  [
    'identical two-button alerts whose second query ran out of time',
    ['Discard', 'Save'],
    'Discard',
    'LIVE_HIT_UNPROVEN: LIVE_HIT_UNPROVEN: deadline; native target activation unavailable; no tap was performed.',
    'LIVE_HIT_UNPROVEN: deadline',
  ],
  [
    "an alert's only button without an answer from the live hit read",
    ['OK'],
    'OK',
    'LIVE_HIT_UNPROVEN: LIVE_HIT_UNPROVEN: unavailable; the live hit read did not prove the target hittable and no tap was performed.',
    'LIVE_HIT_UNPROVEN: unavailable',
  ],
] as const) {
  test(`a Tap the iOS runner refused on ${name} fails once and names the reason`, async () => {
    const open = sheet({ title: 'Discard draft?', buttons: [...buttons] });
    const { f } = iosWalk(open, open);
    f.deps.press = async (ref, context) => {
      context.authorize();
      f.actions.push(`press ${ref}`);
      return { ok: false, proven: false, mutation: 'none', error: reply };
    };
    const ledger = await runPlan([plan(`1. Tap "${tap}"`)], f.deps);
    const wire: string[] = [];
    const exit = createWriter((line) => wire.push(line), 'refused-tap').result(
      resultForWalk(ledger, 'lease'),
    );
    assert.deepEqual(f.actions, ['press @b0']);
    assert.equal(exit, 1);
    const seen = String(ledger.failure?.seen);
    assert.match(seen, /^ACTION_OUTCOME_UNCERTAIN: /);
    assert.ok(
      seen.endsWith(
        ` The iOS runner refused the Tap: ${refusal}. The original action was never sent.`,
      ),
      seen,
    );
    assert.equal(ledger.steps.at(-1)?.reason, seen);
    assert.ok(wire.at(-1)?.includes(`${refusal}. `), wire.at(-1));
    assert.doesNotMatch(JSON.stringify({ ledger, wire }), /native target activation|live hit read/);
  });
}

for (const line of ['Dismiss the alert', 'Accept the alert']) {
  test(`"${line}" presses a lone OK once and passes when the alert closed`, async () => {
    const { f, strict } = iosWalk(sheet(ok), sheet(), { before: 1, after: 0 });
    const outcome = await walkBlock(plan(`1. ${line}`), f.deps);
    assert.deepEqual(f.actions, ['press @b0']);
    assert.deepEqual(strict, [true]);
    const row = outcome.rows.find((r) => r.line === 1);
    assert.equal(row?.outcome, 'pass');
    assert.match([row?.reason ?? ''].flat().join(''), /pressed the alert's only button, "OK"/);
  });
}

test('a dialog line on identical stacked alerts with equal depth after fails with exactly one press', async () => {
  const { f } = iosWalk(sheet(ok), sheet(ok), { before: 2, after: 2 });
  const outcome = await walkBlock(plan('1. Dismiss the alert'), f.deps);
  assert.deepEqual(f.actions, ['press @b0']);
  assert.equal(outcome.failure?.subreason, 'app-alert-not-closed');
});

test('a dialog line never presses a lone button that is not an acknowledgement word', async () => {
  const { f } = iosWalk(sheet({ buttons: ['Delete'] }), sheet());
  const outcome = await walkBlock(plan('1. Dismiss the alert'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.failure?.subreason, 'app-alert-unanswered');
  assert.deepEqual(outcome.failure?.appAlert, {
    kind: 'alert',
    actions: 1,
    missing: ['acknowledgement'],
  });
  assert.equal(outcome.failure?.suggestion, `Tap the alert's button by its label: Tap "Delete".`);
});

test('a continued check never quotes an app alert button in its suggestion', async () => {
  const label = 'account-4477-private';
  const { f } = iosWalk(sheet({ buttons: [label] }), sheet());
  const privacy = new ObservedPrivacy();
  privacy.inheritHistory();
  const outcome = await walkBlock(plan('1. Dismiss the alert'), f.deps, 0, [], privacy);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.failure?.subreason, 'app-alert-unanswered');
  assert.equal(outcome.failure?.suggestion, 'Tap the alert button you intend by its quoted label.');
  assert.ok(!(outcome.failure?.suggestion ?? '').includes(label));
});

test('a dialog line refuses a two-button app alert without tapping anything', async () => {
  const two = { title: 'Discard changes?', buttons: ['Cancel', 'Discard'] };
  const { f } = iosWalk(sheet(two), sheet());
  const outcome = await walkBlock(plan('1. Dismiss the alert'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.failure?.subreason, 'app-alert-unanswered');
  assert.deepEqual(outcome.failure?.appAlert, {
    kind: 'alert',
    actions: 2,
    missing: ['single-action'],
  });
  assert.equal(outcome.failure?.suggestion, 'Tap the alert button you intend by its quoted label.');
  assert.doesNotMatch(JSON.stringify(outcome.failure?.appAlert), /Cancel|Discard/);
});

test('a dialog line with no app alert keeps the system dialog path', async () => {
  const { f } = iosWalk(sheet(), sheet());
  await walkBlock(plan('1. Dismiss the alert'), f.deps);
  assert.deepEqual(f.actions, ['dialog dismiss']);
});

// A system permission dialog as the runner sends it: a root Alert node, which the capture puts in front as dialog.
function systemDialog(): Screen {
  const nodes = [
    {
      ref: '@sys',
      index: 0,
      type: 'Alert',
      label: 'Allow "Test app" to use your location?',
      rect: { x: 41, y: 300, width: 320, height: 240 },
    },
    {
      ref: '@deny',
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: "Don't Allow",
      hittable: true,
      rect: { x: 41, y: 480, width: 160, height: 48 },
    },
    {
      ref: '@allow',
      index: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'Allow',
      hittable: true,
      rect: { x: 201, y: 480, width: 160, height: 48 },
    },
  ];
  return {
    ...joinScreen(nodes, [], 'dialog'),
    coverage: { native: 'complete', react: 'complete' },
  };
}

for (const [line, action] of [
  ['Accept the dialog', 'accept'],
  ['Dismiss the permission prompt', 'dismiss'],
] as const) {
  test(`"${line}" on an iOS system dialog keeps the system dialog path`, async () => {
    const { f } = iosWalk(systemDialog(), sheet());
    const outcome = await walkBlock(plan(`1. ${line}`), f.deps);
    assert.deepEqual(f.actions, [`dialog ${action}`]);
    assert.notEqual(outcome.failure?.subreason, 'app-alert-unanswered');
  });
}

test('Tap "OK" whose alert opens a system permission prompt passes on the proven count drop', async () => {
  const { f } = iosWalk(sheet(ok), systemDialog(), { before: 1, after: 0 });
  const outcome = await walkBlock(plan('1. Tap "OK"'), f.deps);
  assert.deepEqual(f.actions, ['press @b0']);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.notEqual(row?.unverifiedPress, true);
});

const followUp = { title: 'Saved', buttons: ['Done'] };

test('Tap "OK" whose alert is followed by a different alert passes on the proven count drop', async () => {
  const { f } = iosWalk(sheet(ok), sheet(followUp), { before: 1, after: 0 });
  const outcome = await walkBlock(plan('1. Tap "OK"'), f.deps);
  assert.deepEqual(f.actions, ['press @b0']);
  assert.equal(outcome.rows.find((r) => r.line === 1)?.outcome, 'pass');
});

test('the remaining-alerts note says identical only when the alert left in front matches the pressed one', async () => {
  const { f } = iosWalk(sheet(ok), sheet(followUp), { before: 2, after: 1 });
  const outcome = await walkBlock(plan('1. Tap "OK"'), f.deps);
  const reason = [outcome.rows.find((r) => r.line === 1)?.reason ?? ''].flat().join('');
  assert.match(reason, /the alert closed; 1 app alert remains open/);
  assert.doesNotMatch(reason, /identical/);
});

test('a system dialog is never an app alert in front, so a Wait miss is not named after one', () => {
  assert.equal(appAlertInFront(systemDialog()), false);
  assert.equal(appAlertInFront(sheet(ok)), true);
});

const doubleTapRefusal = {
  code: 'DOUBLE_TAP_UNSUPPORTED',
  message: "an app alert's buttons take a single press; nothing was sent.",
};

test('Double tap "OK" on a lone app alert refuses before any tap, since a second tap would land beneath it', async () => {
  const walk = async (f: ReturnType<typeof iosWalk>['f']) => {
    const outcome = await walkBlock(plan('1. Double tap "OK"'), f.deps);
    assert.deepEqual(f.actions, []);
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal(outcome.failure?.step, 1);
    return outcome.refusal;
  };
  const front = () => iosWalk(sheet(ok), sheet(), { before: 1, after: 0 }).f;
  assert.deepEqual(await walk(front()), doubleTapRefusal);
  // A mocked run's advice is picked from this word, never from the message.
  const mocked = await inMock(() => walk(front()));
  assert.deepEqual(mocked, { ...doubleTapRefusal, remedy: 'double-alert' });
});

test('Double tap on a button of stacked two-button alerts refuses before any tap', async () => {
  const twoButtons = { buttons: ['Cancel', 'Retry'] };
  const { f } = iosWalk(sheet(twoButtons), sheet(twoButtons), { before: 2, after: 1 });
  const outcome = await walkBlock(plan('1. Double tap "Retry"'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.failure?.step, 1);
  assert.deepEqual(outcome.refusal, doubleTapRefusal);
});

test('Double tap on the app behind no alert still sends its one double-tap press', async () => {
  const { f, doubleTaps } = iosWalk(sheet(), sheet());
  await walkBlock(plan('1. Double tap "Show error alert"'), f.deps);
  assert.deepEqual(f.actions, ['press @show']);
  assert.deepEqual(doubleTaps, [true]);
});

// The README's rules for an app alert name no title. iOS lists an alert or sheet without one by its node alone, and two
// identical ones as one.
for (const [name, on, line, sent, expected] of [
  [
    'a dialog line presses the only button',
    'untitled-alerts-identical',
    'Dismiss the alert',
    1,
    'pass',
  ],
  ['a Tap on its only button passes', 'untitled-alerts-identical', 'Tap "OK"', 1, 'pass'],
  ['a Double tap is refused', 'untitled-alerts-identical', 'Double tap "OK"', 0, 'fail'],
  [
    'a Wait for text behind it names it',
    'untitled-alerts-identical',
    'Wait for "Table 3" to appear',
    0,
    'app-alert-in-front',
  ],
  [
    'a dialog line leaves a sheet to the plan',
    'untitled-sheet',
    'Dismiss the alert',
    0,
    'app-alert-unanswered',
  ],
  ['a Tap on a sheet passes unverified', 'untitled-sheet', 'Tap "Share"', 1, 'unverified'],
] as const) {
  test(`without a title: ${name}`, async () => {
    const { f, strict } = iosWalk(untitledReading(on), sheet(), { before: 1, after: 0 });
    f.deps.readLabelProvenance = async (refs) =>
      refs.map((ref) => ({ ref, labelSource: ref === '@e13' ? 'direct' : 'descendant' }));
    const outcome = await walkBlock(plan(`1. ${line}`), f.deps);
    const row = outcome.rows.find((r) => r.line === 1);
    assert.equal(f.actions.length, sent);
    assert.equal(
      outcome.failure?.subreason ?? (row?.unverifiedPress ? 'unverified' : row?.outcome),
      expected,
    );
    assert.deepEqual(outcome.refusal, line.startsWith('Double tap') ? doubleTapRefusal : undefined);
    if (expected === 'pass') assert.deepEqual([f.actions, strict], [['press @e13'], [true]]);
  });
}

// The README: a Scroll until does not count a target behind the alert as found, and an Expect field line that still finds
// its control there at the deadline is unsure.
for (const [name, line, sent, reason] of [
  [
    'a Scroll until does not take a text behind it as found',
    'Scroll down until "Table 3"',
    6,
    '"Table 3" did not come into view after 6 scrolls; target visibility: present-but-unavailable',
  ],
  [
    'an Expect field outside its box is unsure',
    'Expect field "qa-al-show" on screen',
    0,
    'FIELD_PRESENCE_UNSURE: covered; reads=30; elapsed_ms=15000; budget_ms=15000',
  ],
] as const) {
  test(`without a title: ${name}`, async () => {
    const { f } = iosWalk(untitledReading('untitled-alerts-identical'), sheet());
    const outcome = await walkBlock(plan(`1. ${line}`), f.deps);
    assert.deepEqual(f.actions, Array(sent).fill('scroll down'));
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal([outcome.rows.at(-1)?.reason ?? ''].flat().join(''), reason);

    const { f: page } = iosWalk(pageBehind('untitled-alerts-identical'), sheet());
    const open = await walkBlock(plan(`1. ${line}`), page.deps);
    assert.equal(open.block.outcome, 'pass');
    assert.deepEqual(page.actions, []);
  });
}

test('without titles: the words of two different stacked alerts both count as present, and a Tap on their "OK" is refused unsent', async () => {
  const walk = async (line: string) => {
    const { f } = iosWalk(untitledReading('untitled-alerts-different'), sheet());
    // The runner's own answer for this screen on an iOS 27.2 simulator: it found two such buttons.
    f.deps.readLabelProvenance = async (_refs, _deadline, report) => {
      report?.({
        outcome: 'match-count-mismatch',
        requested: true,
        nodeIndex: 13,
        directLabelIndices: [13],
        deadlineExpired: false,
        differedFields: [],
        sampleCount: 1,
      });
      return undefined;
    };
    return { outcome: await walkBlock(plan(`1. ${line}`), f.deps), sent: f.actions };
  };
  for (const words of ['Your table is ready', 'Your drink is ready']) {
    const { outcome } = await walk(`Wait for "${words}" to appear`);
    assert.equal(outcome.rows.at(-1)?.outcome, 'pass', words);
  }
  const { outcome, sent } = await walk('Tap "OK"');
  assert.deepEqual(sent, []);
  const reason = [outcome.rows.at(-1)?.reason ?? ''].flat().join('');
  assert.match(reason, /^TARGET_AMBIGUOUS: candidate label provenance was unavailable/);
});
