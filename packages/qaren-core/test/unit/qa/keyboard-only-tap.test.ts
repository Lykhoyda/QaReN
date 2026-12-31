import '../../helpers/private-tmp.ts';
// With the keyboard open, a React Native scroll view can take the first touch only to close the keyboard. A Tap there
// passed although the button got nothing. The intended behavior: close the keyboard, press once, pass with a note.
// This models such an app and counts the presses the app really receives.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyForegroundSurface } from '../../../dist/handlers/expo-dev-menu.js';
import { captureScreen } from '../../../dist/qa/capture.js';
import { navigationOnly } from '../../../dist/qa/interaction-policy.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import type { NativeNode, ReactHostEvidence, Screen } from '../../../dist/qa/screen.js';
import { runPlan, type WalkerDeps } from '../../../dist/qa/walker.js';
import { nativeCapture } from './platform-presence-fixtures.ts';

const FULL = { x: 0, y: 0, width: 400, height: 800 };
const FLAGGED =
  'UNVERIFIED_PRESS: a scroll view may have taken this touch to close the keyboard, so the press was not verified';
const KEYBOARD_ONLY =
  'ACTION_OUTCOME_UNCERTAIN: Only the keyboard closed: the scroll view around this control takes the first touch while the keyboard is open. Before this line, add a Tap on plain text in the same scroll view, such as a heading. The original action may have taken effect.';
const DELETE_THE_LINE =
  'QaReN closed the keyboard before this Tap. If the line only closes the keyboard, delete it, or replace it with a Tap on plain text in the same scroll view, such as a heading, when the next step needs the keyboard closed.';

interface App {
  // The scroll view takes the first touch unless this says otherwise. `unreadable` takes it too, and React cannot say.
  rule?: 'takes-first-touch' | 'keeps-taps' | 'unreadable';
  // No React evidence at all, as with an installed release build.
  noReact?: true;
  // What the button does with a press it receives.
  effect?: 'sends' | 'nothing' | 'closes-keyboard' | 'closes-keyboard-and-sends-late' | 'alert';
  guard?: false;
  closingFails?: true;
  // Send is a plain native view only React names.
  composite?: true;
  // iOS lists the button's words apart from the button.
  splitText?: true;
  selected?: true;
  // A validation text appears when the field loses focus.
  blurText?: true;
  // The first read after the press still shows the keyboard, while the button already moved.
  slowClose?: true;
  // Done stands on a bar in the app's window above the keyboard and leaves with it.
  keyboardBar?: true;
  alertOpen?: true;
  // Expo's developer button floats over the app in a window of its own.
  developerButton?: true;
  heading?: string;
  // A second Send, without a testID, stands in a scroll view that takes the first touch.
  twin?: 'listed-first' | 'listed-last';
  // The keyboard leaves by itself this long after a Fill.
  closesAfterFillMs?: number;
}

interface State {
  keyboard: boolean;
  closesAt?: number;
  sentAt?: number;
  alert: boolean;
  received: number;
}

type Node = Partial<NativeNode> & { ref: string; type: string };

function nativeRows(app: App, state: State, now: number): Node[] {
  const row = (ref: string, type: string, label: string, y: number, more: Partial<Node> = {}) => ({
    ref: `@${ref}`,
    identifier: ref,
    type,
    label,
    parentIndex: 1,
    enabled: true,
    hittable: true,
    rect: { x: 20, y, width: 200, height: 40 },
    ...more,
  });
  const nodes: Node[] = [
    { ref: '@window', type: 'Window', parentIndex: 0, enabled: true, hittable: true, rect: FULL },
    row('title', 'StaticText', app.heading ?? 'Replies', 60),
    row('field', 'TextField', 'Reply', 300),
    row('send', app.composite ? 'Other' : 'Button', 'Send', 360, {
      ...(app.selected ? { selected: true } : {}),
      hittable: !(state.keyboard && state.closesAt !== undefined),
    }),
  ];
  if (app.twin) nodes.push(row('twin', 'Button', 'Send', 440, { identifier: undefined }));
  if (app.splitText)
    nodes.push(row('words', 'StaticText', 'SEND NOW', 360, { identifier: undefined }));
  if (app.blurText && !state.keyboard) nodes.push(row('hint', 'StaticText', 'Looks good', 340));
  if (state.sentAt !== undefined && now >= state.sentAt)
    nodes.push(row('sent', 'StaticText', 'On my way', 120));
  if (app.keyboardBar && state.keyboard) nodes.push(row('done', 'Button', 'Done', 420));
  if (state.keyboard) {
    // Index 0 is the application node, so a parent's index is its place here plus one.
    const window = nodes.length + 1;
    nodes.push({
      ref: '@keyboard-window',
      type: 'Window',
      parentIndex: 0,
      enabled: true,
      rect: FULL,
    });
    nodes.push({
      ref: '@keyboard',
      type: 'Keyboard',
      parentIndex: window,
      enabled: true,
      rect: { x: 0, y: 500, width: 400, height: 300 },
    });
    nodes.push(
      row('shift', 'Key', 'shift', 600, { identifier: undefined, parentIndex: window + 1 }),
    );
  }
  if (app.developerButton) {
    const window = nodes.length + 1;
    nodes.push({ ref: '@dev-window', type: 'Window', parentIndex: 0, enabled: true, rect: FULL });
    nodes.push({
      ref: '@dev-button',
      type: 'Image',
      parentIndex: window,
      enabled: true,
      rect: { x: 328, y: 120, width: 44, height: 44 },
    });
  }
  if (state.alert) {
    const alert = nodes.length + 1;
    nodes.push({
      ref: '@alert',
      type: 'Element(7)',
      parentIndex: 0,
      label: 'Sent',
      enabled: true,
      rect: { x: 50, y: 200, width: 300, height: 200 },
    });
    // Two buttons: QaReN answers a lone one by another rule.
    for (const [ref, label, y] of [
      ['ok', 'OK', 240],
      ['cancel', 'Cancel', 290],
    ] as const)
      nodes.push(row(ref, 'Button', label, y, { identifier: undefined, parentIndex: alert }));
  }
  return nodes;
}

async function read(app: App, state: State, now: number, presence: boolean): Promise<Screen> {
  if (state.closesAt !== undefined && now >= state.closesAt) state.keyboard = false;
  const base = nativeCapture();
  const nodes = [{ ...base.nodes[0], rect: FULL }, ...nativeRows(app, state, now)].map(
    (node, index) => ({
      ...node,
      index,
      depth: 0,
      presence: presence ? { ...base.nodes[1].presence, nodeIndex: index } : undefined,
    }),
  );
  for (const node of nodes)
    if (node.parentIndex !== undefined) node.depth = nodes[node.parentIndex].depth + 1;
  const native = {
    ...base,
    nodes,
    keyboardVisible: state.keyboard,
    surface: classifyForegroundSurface(nodes, 'com.test'),
    snapshotVerdict: { ...base.snapshotVerdict, nodeCount: nodes.length },
    ...(presence ? {} : { presenceCapture: undefined }),
  } as unknown as ReturnType<typeof nativeCapture>;
  const rule = app.rule ?? 'takes-first-touch';
  const touch =
    rule === 'takes-first-touch'
      ? { firstTouch: 'scroll-view' }
      : rule === 'unreadable'
        ? { firstTouch: 'unknown' }
        : {};
  const buttons = [
    { id: 'send', text: app.splitText ? 'Send now' : 'Send' },
    ...(app.keyboardBar && state.keyboard ? [{ id: 'done', text: 'Done' }] : []),
  ];
  const twin = {
    role: 'button',
    text: 'Send',
    capabilities: { press: true, fill: false },
    firstTouch: 'scroll-view',
  };
  const host = { role: null, roleSource: 'none' as const };
  const hostEvidence = {
    complete: true,
    hosts: [
      { ...host, capabilities: {} },
      ...buttons.map((b, order) => ({
        ...host,
        testID: b.id,
        capabilities: { press: true },
        order,
      })),
      { ...host, testID: 'field', capabilities: { fill: true }, order: 2 },
    ],
  } as unknown as ReactHostEvidence;
  return captureScreen({
    appId: 'com.test',
    native: async () => native,
    react: async () => {
      if (app.noReact) throw Error('no React connection');
      return {
        interactive: [
          ...(app.twin === 'listed-first' ? [twin] : []),
          ...buttons.map((b) => ({
            role: 'button',
            testID: b.id,
            text: b.text,
            capabilities: { press: true, fill: false },
            ...touch,
          })),
          ...(app.twin === 'listed-last' ? [twin] : []),
          {
            role: 'textinput',
            testID: 'field',
            placeholder: 'Reply',
            capabilities: { press: false, fill: true },
            ...touch,
          },
        ],
        hostEvidence,
        verdict: { state: 'ok', path: 'interactive', complete: true },
      } as never;
    },
  });
}

async function run(app: App, plan: string, more: Partial<WalkerDeps> = {}) {
  let clock = 0;
  const state: State = { keyboard: true, received: 0, alert: app.alertOpen === true };
  const sent: string[] = [];
  // The clock when each entry of sent went out.
  const at: number[] = [];
  const send = (what: string) => {
    sent.push(what);
    at.push(clock);
  };
  const effect = app.effect ?? 'sends';
  const deps = {
    platform: 'ios',
    captureScreen: async (options?: { platformPresence?: boolean }) => {
      clock += 150;
      return read(app, state, clock, options?.platformPresence === true);
    },
    async press(ref: string, context: { authorize(): void }) {
      context.authorize();
      send(`press ${ref}${state.keyboard ? ' with the keyboard open' : ''}`);
      const outsideTheList = ['@shift', '@field', '@ok'].includes(ref);
      if (state.keyboard && app.rule !== 'keeps-taps' && !outsideTheList) {
        if (app.slowClose) state.closesAt = clock + 400;
        else state.keyboard = false;
        return { ok: true, proven: false };
      }
      state.received += 1;
      if (ref === '@shift') state.keyboard = false;
      if (ref === '@ok') Object.assign(state, { alert: false, keyboard: false });
      if (ref !== '@send') return { ok: true, proven: false };
      if (effect === 'sends') state.sentAt = clock;
      if (effect === 'closes-keyboard-and-sends-late') state.sentAt = clock + 7_000;
      if (effect === 'alert') state.alert = true;
      if (effect !== 'sends' && effect !== 'nothing') state.keyboard = false;
      return { ok: true, proven: false };
    },
    async fill(ref: string, _text: string, context: { authorize(): void }) {
      assert.match(plan, /\bFill\b/, 'no Fill was planned');
      context.authorize();
      send(`fill ${ref}`);
      if (app.closesAfterFillMs !== undefined) state.closesAt = clock + app.closesAfterFillMs;
      return { ok: true, proven: true };
    },
    scroll: async () => assert.fail('no scroll was needed'),
    back: async () => assert.fail('no Back was planned'),
    dialog: async () => assert.fail('no system dialog was open'),
    hideDevMenu: async () => assert.fail('no developer menu was open'),
    screenshot: async (name: string) => name,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    row: () => {},
    ...(app.guard === false
      ? {}
      : {
          dismissKeyboard: async (context: { authorize(): void }) => {
            context.authorize();
            send('close the keyboard');
            if (app.closingFails) return 'none';
            state.keyboard = false;
            return 'js';
          },
        }),
    ...more,
  } as unknown as WalkerDeps;
  const ledger = await runPlan(parsePlan(plan).blocks!, deps);
  const tap = ledger.steps.find((row) => row.line === 1);
  assert.ok(tap, JSON.stringify(ledger.failure));
  return {
    verdict: ledger.verdict,
    subreason: ledger.failure?.subreason,
    cause: ledger.failure?.cause,
    advice: ledger.failure?.suggestion,
    tap: tap.outcome,
    reason: tap.reason === undefined ? '' : String(tap.reason),
    flagged: tap.unverifiedPress === true,
    noted: tap.firstTouchTaken === true,
    sent,
    at,
    steps: ledger.steps,
    received: state.received,
  };
}

const SEND = '1. Tap "send"\n2. Wait for "sent" to appear\n';
const TAP = '1. Tap "send"\n';
const CLOSED_THEN_PRESSED = ['close the keyboard', 'press @send'];
const PRESSED_OPEN = ['press @send with the keyboard open'];

for (const [name, app] of [
  ['a button', {}],
  ['a button only React names', { composite: true }],
  ['a button whose field shows a text when it loses focus', { blurText: true }],
  ["a button while Expo's developer button floats over the app", { developerButton: true }],
  ['a button on a page headed "Open debugger"', { heading: 'Open debugger' }],
  ['a button on a page headed "Development servers"', { heading: 'Development servers' }],
] as [string, App][])
  test(`R1 a scroll view would take the first touch at ${name}: QaReN closes the keyboard, presses once and notes it`, async () => {
    const seen = await run(app, SEND);
    assert.equal(seen.verdict, 'PASS');
    assert.deepEqual(seen.sent, CLOSED_THEN_PRESSED);
    assert.equal(seen.received, 1);
    assert.equal(seen.noted, true);
    assert.equal(seen.flagged, false);
  });

test('R2 R7 after QaReN closed the keyboard, a button that does nothing fails its Tap and the detail says when to delete the line', async () => {
  for (const effect of ['nothing', 'closes-keyboard'] as const) {
    const seen = await run({ effect }, TAP);
    assert.equal(seen.verdict, 'FAIL', effect);
    assert.equal(seen.tap, 'fail');
    assert.deepEqual(seen.sent, CLOSED_THEN_PRESSED);
    assert.ok(seen.reason.startsWith('ACTION_OUTCOME_UNCERTAIN: '), seen.reason);
    assert.ok(seen.reason.endsWith(` ${DELETE_THE_LINE}`), seen.reason);
    // The CLI puts the step into the next action by this word, never by the text above.
    assert.equal(seen.cause, 'keyboard_closed_first');
    assert.equal(seen.noted, true);
  }
});

// Intent: a Tap that the iOS runner refused names its reason, also when QaReN closed the keyboard before it.
test('after QaReN closed the keyboard, a Tap the runner refused names that refusal and when to delete the line', async () => {
  const seen = await run({}, TAP, {
    press: async (_ref, context) => {
      context.authorize();
      return {
        ok: false,
        proven: false,
        mutation: 'none',
        error:
          'LIVE_HIT_UNPROVEN: deadline; native target activation unavailable; no tap was performed.',
      };
    },
  });
  assert.equal(seen.tap, 'fail');
  assert.deepEqual(seen.sent, ['close the keyboard']);
  assert.ok(
    seen.reason.endsWith(
      ` The iOS runner refused the Tap: LIVE_HIT_UNPROVEN: deadline. The original action was never sent. ${DELETE_THE_LINE}`,
    ),
    seen.reason,
  );
  assert.equal(seen.cause, 'keyboard_closed_first');
});

test('R7 a Done button that left with the keyboard is not pressed, and the failure says when to delete the line', async () => {
  const seen = await run({ keyboardBar: true }, '1. Tap "done"\n');
  assert.equal(seen.tap, 'fail');
  assert.deepEqual(seen.sent, ['close the keyboard']);
  assert.equal(seen.advice, DELETE_THE_LINE);
  assert.equal(seen.noted, true);
});

for (const [name, app, sent] of [
  ['R3 with the keyboard guard off', { guard: false }, PRESSED_OPEN],
  [
    'R4 when the keyboard will not close',
    { closingFails: true },
    ['close the keyboard', ...PRESSED_OPEN],
  ],
] as [string, App, string[]][])
  test(`${name}, a touch that only closed the keyboard fails the Tap after one press`, async () => {
    const seen = await run(app, SEND);
    assert.equal(seen.verdict, 'FAIL');
    assert.equal(seen.subreason, 'press-retry-keyboard-closed');
    assert.equal(seen.reason, KEYBOARD_ONLY);
    assert.deepEqual(seen.sent, sent);
    assert.equal(seen.received, 0);
    assert.equal(seen.noted, false);
  });

// Intent: the Tap that stopped is the login block's, so the CLI must not point its plan edit at the interrupted line.
for (const [name, app, subreason, cause] of [
  [
    'after QaReN closed the keyboard',
    { effect: 'nothing' },
    'press-retry-evidence-unavailable',
    'saved_login_keyboard_closed_first',
  ],
  ['that only closed the keyboard', { guard: false }, 'press-retry-keyboard-closed', 'saved_login'],
] as [string, App, string, string][])
  test(`a Tap of the saved login block ${name} tells the interrupted step so`, async () => {
    const seen = await run(app, '1. Tap "settings"\n', {
      login: { marker: { id: 'title' }, block: { ...parsePlan(SEND).blocks![0], slug: 'login' } },
      hideDevMenu: async () => ({ ok: true, proven: true }),
    });
    assert.equal(seen.verdict, 'FAIL');
    assert.equal(seen.subreason, subreason);
    assert.equal(seen.cause, cause);
  });

for (const [name, app, plan, ref] of [
  ['R5 without a React read', { noReact: true }, TAP, '@send'],
  ['R6 when the scroll view rule cannot be read', { rule: 'unreadable' }, TAP, '@send'],
  [
    'R10 when a text also appeared as the field lost focus',
    { guard: false, blurText: true },
    TAP,
    '@send',
  ],
  [
    "R11 at the button's own text listed apart from it",
    { splitText: true },
    '1. Tap "SEND NOW"\n',
    '@words',
  ],
  [
    'R12 when the first read still shows the keyboard',
    { guard: false, slowClose: true },
    TAP,
    '@send',
  ],
] as [string, App, string, string][])
  test(`${name}, a Tap pressed with the keyboard open passes only as unverified`, async () => {
    const seen = await run(app, plan);
    assert.equal(seen.tap, 'pass');
    assert.equal(seen.flagged, true);
    assert.equal(seen.reason, FLAGGED);
    assert.deepEqual(seen.sent, [`press ${ref} with the keyboard open`]);
    assert.equal(seen.noted, false);
  });

for (const [name, app, plan, sent] of [
  ['G1 a button that keeps taps', { rule: 'keeps-taps' }, SEND, PRESSED_OPEN],
  [
    'G11 a button with its own testID, whose label a button in a scroll view shares,',
    { rule: 'keeps-taps', twin: 'listed-last' },
    SEND,
    PRESSED_OPEN,
  ],
  [
    'G12 the same button, when React lists the other one first,',
    { rule: 'keeps-taps', twin: 'listed-first' },
    SEND,
    PRESSED_OPEN,
  ],
  [
    'G1 a button that keeps taps, closes the keyboard and answers after 7 s',
    { rule: 'keeps-taps', effect: 'closes-keyboard-and-sends-late' },
    SEND,
    PRESSED_OPEN,
  ],
  ['G2 a heading', {}, '1. Tap "title"\n', ['press @title with the keyboard open']],
  [
    'G3 a Done button that keeps taps',
    { rule: 'keeps-taps', effect: 'closes-keyboard' },
    TAP,
    PRESSED_OPEN,
  ],
  [
    'G7 a press that opens an alert, without a React read',
    { noReact: true, rule: 'keeps-taps', effect: 'alert' },
    TAP,
    PRESSED_OPEN,
  ],
  [
    'G9 a key of the keyboard',
    { noReact: true },
    '1. Tap "shift"\n',
    ['press @shift with the keyboard open'],
  ],
] as [string, App, string, string[]][])
  test(`${name} is pressed with the keyboard open and passes without a flag or a note`, async () => {
    const seen = await run(app, plan);
    assert.equal(seen.verdict, 'PASS', seen.reason);
    assert.deepEqual(seen.sent, sent);
    assert.equal(seen.flagged, false);
    assert.equal(seen.noted, false);
  });

test('G4 an alert button pressed with the keyboard open keeps the reason of the alert', async () => {
  const seen = await run({ alertOpen: true }, '1. Tap "OK"\n');
  assert.equal(seen.tap, 'pass');
  assert.equal(seen.flagged, true);
  assert.match(
    seen.reason,
    /^UNVERIFIED_PRESS: the alert or sheet closed and nothing behind it changed;/,
  );
  assert.deepEqual(seen.sent, ['press @ok with the keyboard open']);
});

test('G5 a text field is pressed without closing the keyboard', async () => {
  const seen = await run({}, '1. Tap "field"\n');
  assert.deepEqual(seen.sent, ['press @field with the keyboard open']);
  assert.equal(seen.noted, false);
});

for (const [name, app, sent, noted] of [
  ['', {}, CLOSED_THEN_PRESSED, true],
  [' with the keyboard guard off', { guard: false }, PRESSED_OPEN, false],
] as [string, App, string[], boolean][])
  test(`G8 R13 an already selected control passes as already selected${name}`, async () => {
    const seen = await run({ ...app, selected: true, effect: 'nothing' }, TAP);
    assert.equal(seen.tap, 'pass');
    assert.equal(seen.reason, 'already selected, no change');
    assert.deepEqual(seen.sent, sent);
    assert.equal(seen.noted, noted);
  });

test('G6 input masking keeps the note, the flag and the advice', async () => {
  const masked = (word: string) => {
    const privacy = new ObservedPrivacy();
    privacy.classifyInputs([word]);
    return { privacy };
  };
  const kept = await run({}, SEND, masked('keyboard'));
  assert.equal(kept.noted, true);
  const flagged = await run({ noReact: true }, TAP, masked('keyboard'));
  assert.equal(flagged.flagged, true);
  assert.notEqual(flagged.reason, FLAGGED);
  const guardOff = await run({ guard: false }, TAP, masked('keyboard'));
  assert.equal(guardOff.reason, KEYBOARD_ONLY);
  const closedFirst = await run({ effect: 'nothing' }, TAP, masked('keyboard'));
  assert.ok(closedFirst.reason.endsWith(DELETE_THE_LINE), closedFirst.reason);
});

test('navigation-only mode closes the keyboard for a listed target and presses it once', async () => {
  const seen = await run({}, TAP, { interaction: navigationOnly(['send']) });
  assert.equal(seen.tap, 'pass');
  assert.deepEqual(seen.sent, CLOSED_THEN_PRESSED);
  assert.equal(seen.noted, true);
});

// Intent: the approved behavior of check --pace. The wait before a Tap comes before QaReN's own keyboard step, so a
// person sees the filled field with the keyboard open, and the keyboard step adds no wait of its own.
const FILL_THEN_SEND =
  '1. Fill "field" with "On my way"\n2. Tap "send"\n3. Wait for "sent" to appear\n';
const PACED = { paceMs: 4_000, timing: () => {} };

test('with a pace, a Tap after a Fill waits once, then closes the keyboard and presses once', async () => {
  const seen = await run({}, FILL_THEN_SEND, PACED);
  assert.equal(seen.verdict, 'PASS');
  assert.deepEqual(seen.sent, ['fill @field', ...CLOSED_THEN_PRESSED]);
  assert.equal(seen.received, 1);
  assert.ok(seen.at[1] - seen.at[0] >= 4_000, 'the keyboard closed before the wait was over');
  assert.ok(seen.at[2] - seen.at[1] < 4_000, 'the Tap waited again after the keyboard closed');
  assert.equal(seen.steps.filter((row) => row.timing?.paceMs !== undefined).length, 1);
});

test('with a pace, a keyboard that left by itself during the wait is not closed again', async () => {
  const seen = await run({ closesAfterFillMs: 2_000 }, FILL_THEN_SEND, PACED);
  assert.equal(seen.verdict, 'PASS');
  assert.deepEqual(seen.sent, ['fill @field', 'press @send']);
  assert.equal(seen.received, 1);
});
