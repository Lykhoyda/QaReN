// Intent: a system prompt that opens between the last read and a touch is never pressed by that touch. QaReN then
// declines it once and repeats the step, or ends the step with the cause.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { navigationOnly } from '../../../dist/qa/interaction-policy.js';
import { parsePlan, type Block } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { runPlan, walkBlock } from '../../../dist/qa/walker.js';
import type { ActResult, WalkerDeps, WalkOutcome } from '../../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// The replies as the handlers hand them on: the code, then the runner's fixed message.
const reply = (code: string, mutation: 'none' | 'possible' = 'none'): ActResult => ({
  ok: false,
  proven: false,
  mutation,
  error: `${code}: ${code}: a system prompt opened over the app and none of its buttons was pressed`,
});
const interrupted = reply('SYSTEM_ALERT_INTERRUPTION');
const unreadable = reply('SYSTEM_ALERT_UNREADABLE');
const occluded = reply('FOCUS_TARGET_OCCLUDED');

const prompt = (title: string): Screen => ({
  ...screen([
    element('@title', title, { kind: 'text' }),
    element('@allow', 'Allow'),
    element('@deny', 'Don’t Allow'),
  ]),
  front: 'dialog',
});

interface Late {
  reply: ActResult;
  // The prompt that opened just before this send, still in front at the next read.
  opens?: string;
}

// An app that shows `before` until a touch reaches it and `after` from then on. Entry n of `late` meets send n; any
// other send under an open prompt is interrupted too.
function app(options: { before: Screen; after?: Screen; late: (Late | undefined)[] }) {
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('the model was asked')),
  );
  const state = { sends: 0, landed: 0, open: undefined as string | undefined };
  const { before, after = before } = options;
  f.deps.platform = 'ios';
  f.deps.hideDevMenu = async () => ({ ok: true, proven: true, executed: false });
  f.deps.captureScreen = async () =>
    state.open !== undefined ? prompt(state.open) : state.landed > 0 ? after : before;
  const send = (action: string, context: QaDispatchContext): ActResult => {
    context.authorize();
    f.actions.push(action);
    const late = options.late[state.sends++];
    if (!late && state.open !== undefined) return interrupted;
    if (late) {
      state.open = late.opens;
      return late.reply;
    }
    state.landed += 1;
    return { ok: true, proven: true };
  };
  f.deps.press = async (ref, context) => send(`press ${ref}`, context);
  f.deps.fill = async (ref, _text, context) => send(`fill ${ref}`, context);
  f.deps.scroll = async (direction, context) => send(`scroll ${direction}`, context);
  f.deps.back = async (context) => send('back', context);
  f.deps.dialog = async (action, context) => {
    context.authorize();
    f.actions.push(`dialog ${typeof action === 'string' ? action : action.button}`);
    state.open = undefined;
    return { ok: true, proven: true };
  };
  return { ...f, state };
}

const blocks = (plan: string): Block[] => {
  const parsed = parsePlan(plan);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
};
const walk = (plan: string, deps: WalkerDeps): Promise<WalkOutcome> =>
  walkBlock(blocks(plan)[0], deps);
const plain = (value: unknown): string => renderReason((value ?? '') as never, (text) => text);

const save = element('@save', 'Save');
const saveScreen = screen([save]);
const savedScreen = screen([element('@saved', 'Saved', { kind: 'text' })]);
const LATE =
  /SYSTEM_DIALOG_INTERRUPTED: a system prompt opened over the app before the touch; that touch was not sent/;

// R1
for (const [name, answer] of [
  ['a plain plan', false],
  ['a plan with an Answer line', true],
] as const)
  test(`a Tap a late prompt interrupts is repeated once after one decline, in ${name}`, async () => {
    const f = app({
      before: saveScreen,
      after: savedScreen,
      late: [{ reply: interrupted, opens: 'PRIVATE-TITLE' }],
    });
    if (answer) {
      const privacy = new ObservedPrivacy();
      privacy.withholdScreens({ cause: 'request-fixture', pictures: true });
      f.deps.privacy = privacy;
      f.deps.requestFaults = { arm: async () => undefined };
    }
    const plan = answer
      ? '1. Answer the next request to "/a" with fixture "a.json"\n2. Tap "Save"\n'
      : '1. Tap "Save"\n';
    const outcome = await walk(plan, f.deps);
    assert.equal(outcome.block.outcome, 'pass', plain(outcome.failure?.seen));
    assert.deepEqual(f.actions, ['press @save', 'dialog dismiss', 'press @save']);
    const rows = outcome.rows.filter((row) => row.line === (answer ? 2 : 1));
    assert.deepEqual(
      rows.map((row) => row.outcome),
      ['retry', 'pass'],
    );
    assert.match(plain(rows[0].reason), LATE);
    if (answer) assert.doesNotMatch(JSON.stringify(outcome), /PRIVATE-TITLE/);
  });

// R2
const email = element('@email', 'Email', { kind: 'input' });
for (const [plan, before, after, action] of [
  ['1. Scroll down\n', saveScreen, savedScreen, 'scroll down'],
  ['1. Go back\n', saveScreen, savedScreen, 'back'],
  [
    '1. Type "hello" into "Email"\n',
    screen([email]),
    screen([{ ...email, value: 'hello' }]),
    'fill @email',
  ],
] as const)
  test(`${plan.slice(3).trim()} is repeated once after one decline`, async () => {
    const f = app({ before, after, late: [{ reply: interrupted, opens: 'Notifications' }] });
    const outcome = await walk(plan, f.deps);
    assert.equal(outcome.block.outcome, 'pass', plain(outcome.failure?.seen));
    assert.deepEqual(f.actions, [action, 'dialog dismiss', action]);
    assert.equal(outcome.recoveries, 1);
  });

test('a Scroll until whose second drag a prompt interrupts declines it once and goes on', async () => {
  const f = app({
    before: saveScreen,
    late: [undefined, { reply: interrupted, opens: 'Notifications' }],
  });
  const capture = f.deps.captureScreen;
  const views = [saveScreen, screen([element('@mid', 'Middle')]), savedScreen];
  f.deps.captureScreen = async (request) =>
    f.state.open === undefined ? views[Math.min(f.state.landed, 2)] : capture(request);
  const outcome = await walk('1. Scroll down until "Saved"\n', f.deps);
  assert.equal(outcome.block.outcome, 'pass', plain(outcome.failure?.seen));
  assert.deepEqual(f.actions, ['scroll down', 'scroll down', 'dialog dismiss', 'scroll down']);
});

// R3
test('a touch that may have run before the prompt is never repeated and never passes', async () => {
  const f = app({
    before: saveScreen,
    after: savedScreen,
    late: [{ reply: reply('SYSTEM_ALERT_INTERRUPTION', 'possible'), opens: 'Notifications' }],
  });
  const outcome = await walk('1. Tap "Save"\n', f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(plain(outcome.failure?.seen), /ACTION_OUTCOME_UNCERTAIN/);
  assert.deepEqual(f.actions, ['press @save']);
});

// R4a
test('the same prompt on the repeated send ends the step and names the prompt step to add', async () => {
  const again = { reply: interrupted, opens: 'Notifications' };
  const f = app({ before: saveScreen, after: savedScreen, late: [again, again] });
  const outcome = await walk('1. Tap "Save"\n', f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.deepEqual(f.actions, ['press @save', 'dialog dismiss', 'press @save']);
  assert.match(plain(outcome.failure?.seen), /the app asked again after recovery declined it/);
});

// R4b
for (const third of [false, true])
  test(`${third ? 'a third prompt ends' : 'two different prompts do not end'} the step`, async () => {
    const late = ['Notifications', 'Location', ...(third ? ['Camera'] : [])].map((opens) => ({
      reply: interrupted,
      opens,
    }));
    const f = app({ before: saveScreen, after: savedScreen, late });
    const outcome = await walk('1. Tap "Save"\n', f.deps);
    assert.equal(outcome.block.outcome, third ? 'fail' : 'pass', plain(outcome.failure?.seen));
    assert.deepEqual(f.actions, [
      'press @save',
      'dialog dismiss',
      'press @save',
      'dialog dismiss',
      'press @save',
    ]);
  });

// R5
test('navigation-only mode answers no late prompt and ends as refused', async () => {
  const tab = element('@tab', 'Tasks', { testID: 'tab-tasks' });
  const f = app({
    before: screen([tab]),
    after: savedScreen,
    late: [{ reply: interrupted, opens: 'Notifications' }],
  });
  f.deps.interaction = navigationOnly(['tab-tasks']);
  const result = await runPlan(blocks('1. Tap "tab-tasks"\n'), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.verdict === 'REFUSED' && result.code, 'NAVIGATION_ONLY_DIALOG');
  assert.deepEqual(f.actions, ['press @tab']);
});

// R6
test('a dialog line right after the interrupted step keeps the prompt for itself', async () => {
  const f = app({
    before: saveScreen,
    after: savedScreen,
    late: [{ reply: interrupted, opens: 'Notifications' }],
  });
  const outcome = await walk('1. Tap "Save"\n2. Allow the permission prompt\n', f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(outcome.failure?.step, 1);
  assert.deepEqual(f.actions, ['press @save']);
});

// R7
const cancel = element('@cancel', 'Cancel');
for (const [plan, action] of [
  ['1. Tap "Save"\n', 'press @save'],
  ['1. Scroll down\n', 'scroll down'],
  ['1. Go back\n', 'back'],
] as const)
  test(`with the prompt gone, an interrupted ${plan.slice(3).trim()} presses no button of the app`, async () => {
    const f = app({
      before: screen([save, cancel]),
      after: savedScreen,
      late: [{ reply: interrupted }],
    });
    const outcome = await walk(plan, f.deps);
    assert.equal(outcome.block.outcome, 'fail');
    assert.deepEqual(f.actions, [action]);
    assert.match(plain(outcome.failure?.seen), LATE);
  });

// R8
test("a late prompt over recovery's own decline tap starts no loop", async () => {
  const optIn = screen([cancel]);
  const f = app({ before: optIn, late: [{ reply: interrupted, opens: 'Notifications' }] });
  const outcome = await walk('1. Tap "Save"\n', f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(plain(outcome.failure?.seen), /^INTERRUPTION_NOT_DISPATCHED: /);
  assert.deepEqual(f.actions, ['press @cancel']);
});

// R9
test('a prompt with no button QaReN can press refuses the run and is not declined', async () => {
  const f = app({
    before: saveScreen,
    after: savedScreen,
    late: [{ reply: unreadable, opens: 'Notifications' }],
  });
  const result = await runPlan(blocks('1. Tap "Save"\n'), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.verdict === 'REFUSED' && result.code, 'SYSTEM_ALERT_UNREADABLE');
  assert.equal(
    result.verdict === 'REFUSED' && result.message,
    'a system prompt is open over the app and shows no button QaReN can press; the touch it stopped was not sent',
  );
  assert.deepEqual(f.actions, ['press @save']);
});

// Intent: a refusal never says that nothing was sent when an earlier drag of the same line moved the screen.
test('an unreadable prompt over the second drag of a Scroll until does not deny the first drag', async () => {
  const f = app({
    before: saveScreen,
    after: screen([element('@mid', 'Middle')]),
    late: [undefined, { reply: unreadable, opens: 'Notifications' }],
  });
  const result = await runPlan(blocks('1. Scroll down until "Saved"\n'), f.deps);
  assert.equal(result.verdict === 'REFUSED' && result.code, 'SYSTEM_ALERT_UNREADABLE');
  assert.doesNotMatch(JSON.stringify(result), /nothing was sent/);
  assert.deepEqual(f.actions, ['scroll down', 'scroll down']);
});

const full = { x: 0, y: 0, width: 402, height: 874 };
const projected = (nodes: Partial<NativeNode>[]): Screen => ({
  ...join(
    [
      { type: 'Application', rect: full },
      { type: 'Window', rect: full, parentIndex: 0 },
      ...nodes.map((node) => ({ parentIndex: 1, ...node })),
    ].map((node, index) => ({
      hittable: true,
      ref: `@${index}`,
      ...node,
      index,
    })) as NativeNode[],
    [],
  ),
  coverage: { native: 'complete', react: 'complete' },
  keyboardVisible: false,
});

// R10. The draw handler reports every interrupted stroke as uncertain; qa-dispatch-seams.test.ts pins that.
test('a prompt over the second stroke of Sign sends no stroke again and declines nothing', async () => {
  const f = app({
    before: projected([
      { type: 'Other', label: 'Sign here', rect: { x: 21, y: 335, width: 360, height: 198 } },
      { type: 'Button', label: 'Continue', rect: { x: 21, y: 600, width: 360, height: 44 } },
    ]),
    late: [],
  });
  let strokes = 0;
  f.deps.draw = async (_segment, context) => {
    context.authorize();
    strokes += 1;
    if (strokes < 2) return { ok: true, proven: false };
    f.state.open = 'Notifications';
    return context.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
  };
  const outcome = await walk('1. Sign "Sign here"\n2. Tap "Continue"\n', f.deps);
  assert.notEqual(outcome.block.outcome, 'pass');
  assert.match(plain(outcome.failure?.seen), /ACTION_OUTCOME_UNCERTAIN/);
  assert.equal(strokes, 2);
  assert.deepEqual(f.actions, []);
});

// R11
test('a prompt found after a covered-target refusal is declined before the next press', async () => {
  const button = { type: 'Button', label: 'Save', ref: '@save' };
  const f = app({
    before: projected([{ ...button, rect: { x: 20, y: 400, width: 300, height: 44 } }]),
    after: savedScreen,
    late: [{ reply: occluded, opens: 'Notifications' }],
  });
  const outcome = await walk('1. Tap "Save"\n', f.deps);
  assert.equal(outcome.block.outcome, 'pass', plain(outcome.failure?.seen));
  assert.deepEqual(f.actions, ['press @save', 'dialog dismiss', 'press @save']);
});

// R12
test('a Tap on the prompt button as the next line does not keep the late prompt', async () => {
  const f = app({
    before: saveScreen,
    after: savedScreen,
    late: [{ reply: interrupted, opens: 'Notifications' }],
  });
  const outcome = await walk('1. Tap "Save"\n2. Tap "Allow"\n', f.deps);
  assert.deepEqual(f.actions, ['press @save', 'dialog dismiss', 'press @save']);
  assert.equal(outcome.rows.filter((row) => row.line === 1).at(-1)?.outcome, 'pass');
  assert.equal(outcome.failure?.step, 2);
  assert.match(plain(outcome.failure?.seen), /TARGET_NOT_FOUND/);
});

// R13
const chips = (keyboard: boolean, selected = false): Screen => ({
  ...projected([
    { type: 'TextField', identifier: 'amount', rect: { x: 20, y: 100, width: 300, height: 44 } },
    { type: 'ScrollView', rect: { x: 0, y: 200, width: 400, height: 100 } },
    {
      type: 'Button',
      identifier: 'chip',
      label: 'Choice',
      parentIndex: 3,
      ref: '@chip',
      rect: { x: 20, y: 220, width: 100, height: 44 },
      ...(selected ? { selected: true } : {}),
    },
    {
      type: 'Button',
      label: 'Peer',
      parentIndex: 3,
      rect: { x: 140, y: 220, width: 100, height: 44 },
    },
  ]),
  keyboardVisible: keyboard,
});
for (const via of ['none', 'js'] as const)
  test(`a prompt found after a keyboard hide that reports ${via} is declined and the Tap repeated`, async () => {
    const f = app({ before: chips(true), after: chips(false, true), late: [] });
    let keyboard = true;
    let hides = 0;
    const capture = f.deps.captureScreen;
    f.deps.captureScreen = async (request) =>
      f.state.open === undefined && f.state.landed === 0 ? chips(keyboard) : capture(request);
    f.deps.dismissKeyboard = async (context) => {
      context.authorize();
      f.actions.push('hide');
      hides += 1;
      if (hides === 1) f.state.open = 'Notifications';
      if (hides === 1 && via === 'none') return 'none';
      keyboard = false;
      return 'js';
    };
    const outcome = await walk('1. Tap "chip"\n', f.deps);
    assert.equal(outcome.block.outcome, 'pass', plain(outcome.failure?.seen));
    assert.deepEqual(f.actions, [
      'hide',
      'dialog dismiss',
      ...(via === 'none' ? ['hide'] : []),
      'press @chip',
    ]);
  });
