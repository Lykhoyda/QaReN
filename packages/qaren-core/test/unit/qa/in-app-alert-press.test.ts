import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join as joinScreen, type Screen } from '../../../dist/qa/screen.js';
import { runPlan, walkBlock } from '../../../dist/qa/walker.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const app = { x: 0, y: 0, width: 400, height: 800 };

function wizard(
  alert: boolean,
  title = 'New task',
  behind = true,
  keyboard = false,
  alertType = 'Element(7)',
  observed = false,
  declineBehind = false,
): Screen {
  const nodes = [
    { ref: '@app', index: 0, type: 'Application', label: 'Tasks app', rect: app },
    { ref: '@win', index: 1, parentIndex: 0, type: 'Window', rect: app },
    {
      ref: '@title',
      index: 2,
      parentIndex: 1,
      type: 'StaticText',
      label: title,
      rect: { x: 20, y: 80, width: 300, height: 30 },
    },
    {
      ref: '@save',
      index: 3,
      parentIndex: 1,
      type: 'Button',
      label: 'Save',
      identifier: 'save-btn',
      hittable: !alert,
      rect: { x: 20, y: 700, width: 360, height: 44 },
    },
    ...(declineBehind
      ? [
          {
            ref: '@close',
            index: 13,
            parentIndex: 1,
            type: 'Button',
            label: 'Cancel',
            hittable: true,
            rect: { x: 20, y: 30, width: 80, height: 40 },
          },
        ]
      : []),
    ...(alert
      ? [
          {
            ref: '@alertWin',
            index: 4,
            parentIndex: 0,
            type: 'Window',
            label: 'Discard changes?',
            rect: app,
          },
          {
            ref: '@alert',
            index: 5,
            parentIndex: 4,
            type: alertType,
            label: 'Discard changes?',
            rect: { x: 60, y: 300, width: 280, height: 160 },
          },
          {
            ref: '@message',
            index: 6,
            parentIndex: 5,
            type: 'StaticText',
            label: 'Discard changes?',
            rect: { x: 80, y: 320, width: 240, height: 30 },
          },
          {
            ref: '@cancel',
            index: 7,
            parentIndex: 5,
            type: 'Button',
            label: 'Cancel',
            hittable: true,
            rect: { x: 60, y: 400, width: 140, height: 44 },
          },
          {
            ref: '@discard',
            index: 8,
            parentIndex: 5,
            type: 'Button',
            label: 'Discard',
            hittable: true,
            rect: { x: 200, y: 400, width: 140, height: 44 },
          },
        ]
      : []),
    ...(keyboard
      ? [
          { ref: '@kbWin', index: 9, parentIndex: 0, type: 'Window', rect: app },
          {
            ref: '@suggestion',
            index: 10,
            parentIndex: 9,
            type: 'StaticText',
            label: 'Groceries',
            rect: { x: 0, y: 460, width: 130, height: 40 },
          },
          {
            ref: '@kb',
            index: 11,
            parentIndex: 9,
            type: 'Keyboard',
            rect: { x: 0, y: 500, width: 400, height: 300 },
          },
          {
            ref: '@q',
            index: 12,
            parentIndex: 11,
            type: 'Key',
            label: 'q',
            hittable: true,
            rect: { x: 0, y: 520, width: 40, height: 50 },
          },
        ]
      : []),
  ];
  const kept = behind ? nodes : nodes.filter((n) => n.parentIndex !== 1);
  const position = new Map(kept.map((n, i) => [n.index, i]));
  const placed = kept.map((n) => ({
    ...n,
    index: position.get(n.index)!,
    ...(n.parentIndex === undefined ? {} : { parentIndex: position.get(n.parentIndex) }),
  }));
  const reactElements = [{ role: 'button', testID: 'save-btn', label: 'Save' }];
  // A live XCUI presence read, which proves every captured node visible as a real capture can.
  const captured = observed
    ? joinScreen(
        placed,
        reactElements,
        'app',
        { native: 'complete', react: 'complete' },
        { hosts: [], complete: true },
        {
          source: 'xcui-live',
          // A live read cannot prove a control behind an open alert visible.
          nodes: placed.map((n) =>
            alert && n.ref === '@close'
              ? { status: 'unknown', unknownReason: 'not-hittable' }
              : { status: 'observed', labelSource: 'direct' },
          ),
        },
      )
    : joinScreen(placed, reactElements);
  return { ...captured, coverage: { native: 'complete', react: 'complete' } };
}

const noJudge = scriptedJudge(() => {
  throw new Error('an exact label needs no judge');
});

function plan(markdown: string) {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks[0];
}

test('an in-app alert button whose tap only closes the alert is not proven', async () => {
  const f = walker([wizard(true), wizard(false)], noJudge, { ok: true, proven: false });
  const outcome = await walkBlock(plan('1. Tap "Discard"'), f.deps);
  assert.deepEqual(f.actions, ['press @discard']);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.match(
    row?.reason ?? '',
    /^UNVERIFIED_PRESS: the alert or sheet closed and nothing behind it changed;/,
  );
});

// Only a whole value still hides the code; a shared part leaves it readable.
test('input redaction cannot remove an alert press unverified status', async () => {
  const privacy = new ObservedPrivacy();
  privacy.classifyInputs(['PRESS']);
  const f = walker([wizard(true), wizard(false)], noJudge, { ok: true, proven: false });
  f.deps.privacy = privacy;
  const ledger = await runPlan([plan('1. Tap "Discard"')], f.deps);
  const row = ledger.steps.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.doesNotMatch(row?.reason ?? '', /^UNVERIFIED_PRESS:/);
  assert.equal(row?.unverifiedPress, true);
  assert.equal(JSON.parse(JSON.stringify(row)).unverifiedPress, true);
  assert.equal(f.rows.find((r) => r.line === 1)?.unverifiedPress, true);
  assert.equal(f.rows.find((r) => r.line === 1)?.reason, undefined);
});

test('an in-app alert button whose tap also changes the app behind it passes proven', async () => {
  const f = walker([wizard(true), wizard(false, 'Tasks')], noJudge, { ok: true, proven: false });
  const outcome = await walkBlock(plan('1. Tap "Discard"'), f.deps);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.equal(row?.reason, undefined);
  assert.equal(row?.unverifiedPress, undefined);
});

test('an ordinary press that changes the screen still passes without a mark', async () => {
  const f = walker([wizard(false), wizard(false, 'Tasks')], noJudge, { ok: true, proven: false });
  const outcome = await walkBlock(plan('1. Tap "Save"'), f.deps);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.equal(row?.reason, undefined);
  assert.equal(row?.unverifiedPress, undefined);
});

test('an in-app alert that hid the app behind it leaves its button press unverified', async () => {
  const f = walker([wizard(true, 'New task', false), wizard(false, 'Tasks')], noJudge, {
    ok: true,
    proven: false,
  });
  const outcome = await walkBlock(plan('1. Tap "Discard"'), f.deps);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.match(
    row?.reason ?? '',
    /^UNVERIFIED_PRESS: nothing behind the alert or sheet was captured /,
  );
});

test('a keyboard returning after the alert closes does not prove its button press', async () => {
  const f = walker([wizard(true), wizard(false, 'New task', true, true)], noJudge, {
    ok: true,
    proven: false,
  });
  const outcome = await walkBlock(plan('1. Tap "Discard"'), f.deps);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.match(row?.reason ?? '', /^UNVERIFIED_PRESS: /);
});

test('a proven in-app alert button press passes without a mark', async () => {
  const f = walker([wizard(true), wizard(false)], noJudge, { ok: true, proven: true });
  const outcome = await walkBlock(plan('1. Tap "Discard"'), f.deps);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.equal(row?.reason, undefined);
  assert.equal(row?.unverifiedPress, undefined);
});

test('an action sheet button whose tap only closes the sheet is not proven', async () => {
  const f = walker([wizard(true, 'New task', true, false, 'Element(5)'), wizard(false)], noJudge, {
    ok: true,
    proven: false,
  });
  const outcome = await walkBlock(plan('1. Tap "Discard"'), f.deps);
  assert.deepEqual(f.actions, ['press @discard']);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.match(row?.reason ?? '', /^UNVERIFIED_PRESS: /);
});

// Title filled, the Discard alert open (iOS hides the keyboard), then Keep editing brings the keyboard back inside the app.
function editing(alert: boolean): Screen {
  const nodes = [
    { ref: '@app', index: 0, type: 'Application', label: 'Tasks app', rect: app },
    { ref: '@win', index: 1, parentIndex: 0, type: 'Window', rect: app },
    { ref: '@root', index: 2, parentIndex: 1, type: 'Other', label: 'New task', rect: app },
    {
      ref: '@field',
      index: 3,
      parentIndex: 2,
      type: 'TextField',
      label: 'Title',
      value: 'Buy milk',
      rect: { x: 20, y: 120, width: 360, height: 44 },
    },
    {
      ref: '@close',
      index: 4,
      parentIndex: 2,
      type: 'Button',
      label: 'Close',
      hittable: !alert,
      rect: { x: 20, y: 40, width: 60, height: 44 },
    },
    ...(alert
      ? [
          { ref: '@alertWin', index: 5, parentIndex: 0, type: 'Window', rect: app },
          {
            ref: '@alert',
            index: 6,
            parentIndex: 5,
            type: 'Element(7)',
            label: 'Discard changes?',
            rect: { x: 60, y: 300, width: 280, height: 160 },
          },
          {
            ref: '@keep',
            index: 7,
            parentIndex: 6,
            type: 'Button',
            label: 'Keep editing',
            hittable: true,
            rect: { x: 60, y: 400, width: 140, height: 44 },
          },
          {
            ref: '@discard',
            index: 8,
            parentIndex: 6,
            type: 'Button',
            label: 'Discard',
            hittable: true,
            rect: { x: 200, y: 400, width: 140, height: 44 },
          },
        ]
      : [
          {
            ref: '@prediction',
            index: 5,
            parentIndex: 2,
            type: 'Button',
            label: 'milkshake',
            hittable: true,
            rect: { x: 0, y: 456, width: 130, height: 44 },
          },
          {
            ref: '@kb',
            index: 6,
            parentIndex: 2,
            type: 'Keyboard',
            rect: { x: 0, y: 500, width: 400, height: 300 },
          },
          {
            ref: '@q',
            index: 7,
            parentIndex: 6,
            type: 'Key',
            label: 'q',
            hittable: true,
            rect: { x: 0, y: 520, width: 40, height: 50 },
          },
        ]),
  ];
  const captured = joinScreen(nodes, [{ role: 'text', testID: 'task-title', label: 'Title' }]);
  return { ...captured, coverage: { native: 'complete', react: 'complete' } };
}

test('Keep editing after a title fill is not proven by the keyboard coming back', async () => {
  const f = walker([editing(true), editing(false)], noJudge, { ok: true, proven: false });
  const outcome = await walkBlock(plan('1. Tap "Keep editing"'), f.deps);
  assert.deepEqual(f.actions, ['press @keep']);
  const row = outcome.rows.find((r) => r.line === 1);
  assert.equal(row?.outcome, 'pass');
  assert.match(
    row?.reason ?? '',
    /^UNVERIFIED_PRESS: the alert or sheet closed and nothing behind it changed/,
  );
});

// The app's own alert (iOS raw type 7) or action sheet (type 5) is modal: a control behind it is not
// present for a Wait even where the alert box leaves its centre clear.
for (const alertType of ['Element(7)', 'Element(5)']) {
  test(`a Wait for a control behind an in-app ${alertType} does not pass while it stays`, async () => {
    const f = walker([wizard(true, 'New task', true, false, alertType)], noJudge);
    const outcome = await walkBlock(plan('1. Wait for "save-btn" to appear'), f.deps);
    assert.deepEqual(f.actions, []);
    const row = outcome.rows.find((r) => r.line === 1);
    assert.equal(row?.outcome, 'fail');
    assert.match(row?.reason ?? '', /"save-btn" is behind the app's alert/);
  });
}

test('a Wait for a control behind an in-app alert passes once the alert closes', async () => {
  const f = walker([wizard(true), wizard(true), wizard(false)], noJudge);
  const outcome = await walkBlock(plan('1. Wait for "save-btn" to appear'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.rows.find((r) => r.line === 1)?.outcome, 'pass');
});

test("a Wait for an in-app alert's own button passes while the alert is shown", async () => {
  const f = walker([wizard(true)], noJudge);
  const outcome = await walkBlock(plan('1. Wait for "Discard" to appear'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.rows.find((r) => r.line === 1)?.outcome, 'pass');
});

test('a Wait for text behind an in-app alert does not pass while the alert stays', async () => {
  const f = walker([wizard(true)], noJudge);
  const outcome = await walkBlock(plan('1. Wait for "New task" to appear'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.rows.find((r) => r.line === 1)?.outcome, 'fail');
});

test("a Wait behind an in-app alert never taps the alert's lone Cancel to pass", async () => {
  let current = wizard(true, 'New task', true, false, 'Element(7)', true);
  const cancel = current.elements.find((e) => e.ref === '@cancel');
  assert.equal(cancel?.semantic?.visibility, 'visible');
  assert.equal(cancel?.semantic?.press, 'supported');
  const f = walker([current], noJudge);
  f.deps.captureScreen = async () => current;
  // Recovery runs only for a walk that can hide the dev menu, as a real walk can.
  f.deps.hideDevMenu = async () => assert.fail('no dev menu is in front');
  f.deps.press = async (ref) => {
    f.actions.push(`press ${ref}`);
    current = wizard(false, 'New task', true, false, 'Element(7)', true);
    return { ok: true, proven: false, executed: true };
  };
  const outcome = await walkBlock(plan('1. Wait for "save-btn" to appear'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(outcome.rows.find((r) => r.line === 1)?.outcome, 'fail');
});

// The header Cancel behind the alert is a decline label a live read cannot prove visible; the failure
// must still name the alert as what stopped recovery.
test('a Wait failing behind an in-app alert names the alert, not a decline control, as why nothing was dismissed', async () => {
  let current = wizard(false, 'New task', true, false, 'Element(7)', true, true);
  const f = walker([current], noJudge);
  f.deps.captureScreen = async () => current;
  f.deps.hideDevMenu = async () => assert.fail('no dev menu is in front');
  f.deps.press = async (ref) => {
    f.actions.push(`press ${ref}`);
    current = wizard(true, 'New task', true, false, 'Element(7)', true, true);
    return { ok: true, proven: true, executed: true };
  };
  const outcome = await walkBlock(
    plan('1. Tap "Cancel"\n✓ "Discard changes?"\n2. Wait for "save-btn" to appear'),
    f.deps,
  );
  assert.deepEqual(f.actions, ['press @close']);
  const row = outcome.rows.find((r) => r.line === 3);
  assert.equal(row?.outcome, 'fail');
  const reason = (row?.reason ?? []).join('');
  assert.match(reason, /the app's own alert is in front, and only a plan step answers it/);
  assert.doesNotMatch(reason, /a decline control is in front/);
});

function iosWalker(screens: Screen[]) {
  let current = screens[0];
  const f = walker(screens, noJudge);
  f.deps.platform = 'ios';
  f.deps.captureScreen = async () => current;
  f.deps.hideDevMenu = async () => assert.fail('no dev menu is in front');
  return { f, set: (screen: Screen) => (current = screen) };
}

test('an iOS Wait that misses while an app alert stays open names the alert', async () => {
  const { f } = iosWalker([wizard(true, 'New task', true, false, 'Element(7)', true)]);
  const ledger = await runPlan([plan('1. Wait for "Alerts closed: 2" to appear')], f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(ledger.failure?.subreason, 'app-alert-in-front');
  assert.equal(ledger.failure?.seen, 'a native alert from the app is in front');
  assert.equal(
    ledger.failure?.suggestion,
    'QaReN can retry the Wait once the app closes its alert and the target is visible.',
  );
  assert.doesNotMatch(JSON.stringify(ledger.failure), /Discard changes\?/);
});

test('an iOS Wait for a control behind an open app alert names the alert', async () => {
  const { f } = iosWalker([wizard(true, 'New task', true, false, 'Element(7)', true)]);
  const ledger = await runPlan([plan('1. Wait for "save-btn" to appear')], f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(ledger.failure?.subreason, 'app-alert-in-front');
});

test('an iOS Wait that misses with no app alert keeps the ordinary miss', async () => {
  const { f } = iosWalker([wizard(false, 'New task', true, false, 'Element(7)', true)]);
  const ledger = await runPlan([plan('1. Wait for "Alerts closed: 2" to appear')], f.deps);
  assert.ok(ledger.failure);
  assert.notEqual(ledger.failure.subreason, 'app-alert-in-front');
  assert.notEqual(ledger.failure.seen, 'a native alert from the app is in front');
});

test('on iOS the alert raised after a planned tap is named by the app-alert subreason', async () => {
  let current = wizard(false, 'New task', true, false, 'Element(7)', true, true);
  const f = walker([current], noJudge);
  f.deps.platform = 'ios';
  f.deps.captureScreen = async () => current;
  f.deps.hideDevMenu = async () => assert.fail('no dev menu is in front');
  f.deps.press = async (ref) => {
    f.actions.push(`press ${ref}`);
    current = wizard(true, 'New task', true, false, 'Element(7)', true, true);
    return { ok: true, proven: true, executed: true };
  };
  const outcome = await walkBlock(
    plan('1. Tap "Cancel"\n✓ "Discard changes?"\n2. Wait for "save-btn" to appear'),
    f.deps,
  );
  assert.deepEqual(f.actions, ['press @close']);
  assert.equal(outcome.failure?.subreason, 'app-alert-in-front');
  assert.equal(outcome.failure?.seen, 'a native alert from the app is in front');
  assert.doesNotMatch(JSON.stringify(outcome.failure), /a decline control is in front/);
});

// The iOS shape of an app alert over a bottom sheet: the alert's window is listed before the app's.
function alertOverSheet(): Screen {
  const phone = { x: 0, y: 0, width: 402, height: 874 };
  const nodes = [
    { ref: '@app', index: 0, type: 'Application', label: 'Test app', rect: phone },
    { ref: '@alertWin', index: 1, parentIndex: 0, type: 'Window', rect: phone },
    {
      ref: '@alert',
      index: 2,
      parentIndex: 1,
      type: 'Element(7)',
      label: 'Error',
      rect: { x: 41, y: 375, width: 320, height: 152 },
    },
    {
      ref: '@text',
      index: 3,
      parentIndex: 2,
      type: 'ScrollView',
      label: 'Error',
      rect: { x: 41, y: 375, width: 320, height: 72 },
    },
    {
      ref: '@message',
      index: 4,
      parentIndex: 3,
      type: 'StaticText',
      label: 'Something went wrong',
      rect: { x: 71, y: 424, width: 260, height: 18 },
    },
    {
      ref: '@ok',
      index: 5,
      parentIndex: 2,
      type: 'Button',
      label: 'OK',
      hittable: true,
      rect: { x: 57, y: 463, width: 288, height: 48 },
    },
    { ref: '@appWin', index: 6, parentIndex: 0, type: 'Window', rect: phone },
    {
      ref: '@sheet',
      index: 7,
      parentIndex: 6,
      type: 'Other',
      label: 'Error alerts',
      hittable: true,
      rect: { x: 0, y: 408, width: 402, height: 466 },
    },
  ];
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

test('on iOS a Wait for an app alert message passes over a sheet the app lists after the alert', async () => {
  const { f } = iosWalker([alertOverSheet()]);
  const ledger = await runPlan([plan('1. Wait for "Something went wrong" to appear')], f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(ledger.failure, undefined);
  assert.equal(ledger.verdict, 'PASS');
});
