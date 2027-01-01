import '../../helpers/private-tmp.ts';
// The bug: on iOS, a Tap on a button of an app's own bar docked on the open keyboard closed the keyboard first, and the
// bar left with it. Where the page behind the bar takes touches, the Tap named that page as the cover and scrolled it.
// The intent: press the button once, while the bar is up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onlyKeyboardClosed } from '../../../dist/qa/evidence.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { runPlan } from '../../../dist/qa/walker.js';
import {
  barLayout,
  barReading,
  recordedBar,
  unheld,
  type BarRow,
  type BarScreen,
} from './docked-bar-fixtures.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';
import type { Frame, HostFact } from './paint-cover-fixtures.ts';

const PHONES = ['iphone-17', 'iphone-se'] as const;
const PRESSED = (testID: string) => `press ${testID}, never closing the keyboard, keyboard up`;

interface App {
  // The runner's answer to a press it does not send.
  refusal?: string;
  // A scroll view around the button takes the touch, which only closes the keyboard.
  touchTaken?: true;
  // QaReN has no way to close the keyboard.
  guard?: false;
}

// The page has a row behind the `tools` bar, which the fixture leaves out with the page's other React views. React names
// the row for a touch on the bar, but iOS calls it covered: no cover was named there, and the keyboard was closed.
const ROW_BEHIND: Record<(typeof PHONES)[number], Frame> = {
  'iphone-17': [16, 530, 370, 38],
  'iphone-se': [16, 391, 343, 38],
};
function recordedTools(phone: (typeof PHONES)[number] = 'iphone-17'): BarScreen {
  const bar = recordedBar('tools', phone);
  const page = bar.hosts.findIndex(([, , id]) => id === 'proof-screen');
  const facts = { ownLayer: true, order: 6 };
  bar.hosts.push([page, 'RCTView', 'proof-row-behind', ROW_BEHIND[phone], facts]);
  return bar;
}

// The recorded screen with [testID] as React reports it there: a button. [firstTouch] was never recorded on a bar.
function withButton(bar: BarScreen, testID: string, firstTouch?: 'scroll-view' | 'unknown') {
  const hostIndex = bar.hosts.findIndex(([, , id]) => id === testID);
  const [, , , text] = bar.short.find(([, , id]) => id === testID)!;
  Object.assign(bar.hosts[hostIndex][4], { capabilities: { press: true } });
  bar.controls = [
    {
      role: 'button',
      testID,
      text: text!,
      capabilities: { press: true, fill: false },
      hostIndex,
      ...(firstTouch ? { firstTouch } : {}),
    },
  ];
  return bar;
}

// Not recorded: the bar that holds one word, with a button around that word. The window iOS docks the bar in then holds
// one small button and no more, like the window of Expo's floating button.
function withNarrowButton(firstTouch?: 'unknown') {
  const bar = recordedBar('word');
  for (const rows of [bar.short, bar.everyView]) {
    const word = rows.find(([, type, , label]) => type === 'StaticText' && label === 'Done')!;
    [word[1], word[2]] = ['Button', 'bar-done'];
  }
  const at = bar.hosts.findIndex(([, type]) => type === 'RCTText');
  const [holder, type, , frame, facts] = bar.hosts[at];
  bar.hosts[at] = [holder, 'RCTView', 'bar-done', frame, { ownLayer: true, order: 0 }];
  bar.hosts.push([at, type, null, frame, facts]);
  return withButton(bar, 'bar-done', firstTouch);
}

const eachReading = (bar: BarScreen, change: (rows: BarRow[]) => BarRow[]): BarScreen => ({
  ...bar,
  short: change(bar.short),
  everyView: change(bar.everyView),
});

// No recording shows the screen with its keyboard closed: iOS lists the keyboard, the bar and what docks them no more.
const keyboardClosed = (bar: BarScreen): BarScreen =>
  eachReading(bar, (rows) => {
    const branchOf = (i: number): number => (rows[i][0] ? branchOf(rows[i][0]!) : i);
    const leaving = new Set(
      rows.flatMap(([, type, testID], i) =>
        type === 'Keyboard' || testID === 'inputView' || testID?.startsWith('bar-')
          ? [branchOf(i)]
          : [],
      ),
    );
    const kept = rows.flatMap((_, i) => (leaving.has(branchOf(i)) ? [] : [i]));
    return kept.map((i) => {
      const [parent, ...row] = rows[i];
      return [parent === null ? null : kept.indexOf(parent), ...row];
    });
  });

// The app answers a press with other words in the line that says which bar is up.
const answered = (bar: BarScreen): BarScreen =>
  eachReading(bar, (rows) =>
    rows.map(([parent, type, testID, label, ...row]) => [
      parent,
      type,
      testID,
      label?.startsWith('Keyboard seen') ? 'Bar pressed' : label,
      ...row,
    ]),
  );

// Runs one line on an iPhone that shows [bar], and lists in order what QaReN read and what it sent.
async function run(line: string, bar: BarScreen, app: App = {}) {
  const { deps } = walker(
    [],
    scriptedJudge(() => assert.fail('a quoted line is model-free')),
  );
  const log: string[] = [];
  let up = true;
  let pressed = false;
  let newest: Screen | undefined;
  const shown = () => {
    const page = pressed ? answered(bar) : bar;
    return up ? page : keyboardClosed(page);
  };
  const testIDOf = (ref: string) => newest?.elements.find((e) => e.ref === ref)?.testID;
  deps.platform = 'ios';
  deps.hideDevMenu = async () => assert.fail('the developer menu was asked to hide');
  deps.captureScreen = async (options) => {
    const read = options?.everyView
      ? 'everyView'
      : options?.platformPresence
        ? 'presence'
        : 'short';
    log.push(`read ${read}`);
    assert.ok(log.length < 80, 'the step ends');
    await deps.sleep(100);
    return (newest = await barReading(shown(), read, read === 'short' ? 'views' : true));
  };
  deps.coverReads = {
    layout: async () => barLayout(shown()),
    everyView: async () => assert.fail('a Tap reads the screen itself'),
  };
  deps.press = async (ref, context, options) => {
    context.authorize();
    const strict = options?.requireLiveHit ? ', live hit required' : '';
    const keeps = options?.keepKeyboard ? ', never closing the keyboard' : '';
    const gesture = options?.doubleTap ? 'double tap' : 'press';
    log.push(`${gesture} ${testIDOf(ref)}${strict}${keeps}${up ? ', keyboard up' : ''}`);
    if (app.refusal)
      return { ok: false, proven: false, executed: false, mutation: 'none', error: app.refusal };
    if (app.touchTaken && up) up = false;
    else pressed = true;
    // The runner's read-back of both touches.
    return { ok: true, proven: false, ...(options?.doubleTap ? { taps: 2 } : {}) };
  };
  deps.fill = async (ref, text) => {
    log.push(`fill ${testIDOf(ref)} ${text}`);
    return { ok: true, proven: true };
  };
  deps.scroll = async () => {
    log.push('scroll');
    return { ok: true, proven: true };
  };
  if (app.guard !== false)
    deps.dismissKeyboard = async (context) => {
      context.authorize();
      log.push('close the keyboard');
      up = false;
      return 'js';
    };
  const result = await runPlan(parsePlan(line).blocks!, deps);
  const step = result.steps.find((row) => row.line === 1);
  assert.ok(step, JSON.stringify(result.failure));
  const sent = log.filter((entry) => !entry.startsWith('read '));
  return {
    outcome: step.outcome,
    reason: renderReason(result.failure?.seen ?? '', (text) => text),
    subreason: result.failure?.subreason,
    cover: step.coveredBy,
    unverified: step.unverifiedPress === true,
    sent,
    // The readings QaReN took before it first sent anything.
    before: log.slice(0, sent.length ? log.indexOf(sent[0]) : undefined),
  };
}

for (const phone of PHONES)
  test(`a Tap presses a button of a docked bar while the bar is up: ${phone}`, async () => {
    const bar = withButton(recordedTools(phone), 'bar-finish');
    const got = await run('1. Tap "bar-finish"', bar);
    assert.deepEqual(got.sent, [PRESSED('bar-finish')], got.reason);
    assert.equal(got.outcome, 'pass');
    assert.equal(got.unverified, false);
    assert.ok(!got.before.includes('read presence'), 'no slow reading was needed');
  });

test('a Tap on a docked bar neither names nor scrolls the page behind the bar', async () => {
  const got = await run('1. Tap "bar-send"', withButton(recordedBar('note'), 'bar-send'));
  assert.deepEqual(got.sent, [PRESSED('bar-send')], got.reason);
  assert.equal(got.outcome, 'pass');
  assert.equal(got.cover, undefined);
});

for (const [name, phone, testID] of [
  ['tools', 'iphone-17', 'bar-finish'],
  ['tools', 'iphone-se', 'bar-finish'],
  // The page behind this bar takes touches where the button stands.
  ['note', 'iphone-17', 'bar-send'],
] as const)
  test(`a Tap takes one slow reading when only that proves the bar, then presses: ${name}, ${phone}`, async () => {
    const recording = name === 'tools' ? recordedTools(phone) : recordedBar(name, phone);
    const bar = withButton(recording, testID);
    bar.short = unheld(bar.short);
    const got = await run(`1. Tap "${testID}"`, bar);
    assert.deepEqual(got.sent, [PRESSED(testID)], got.reason);
    assert.equal(got.outcome, 'pass');
    assert.equal(got.cover, undefined);
    assert.equal(got.before.filter((entry) => entry === 'read presence').length, 1);
  });

test('a Tap presses the one small button of a narrow bar, whose window is not that of a developer button', async () => {
  const got = await run('1. Tap "bar-done"', withNarrowButton());
  assert.deepEqual(got.sent, [PRESSED('bar-done')], got.reason);
  assert.equal(got.outcome, 'pass');
  assert.equal(got.unverified, false);
});

// Not recorded: a view of the bar that a zIndex raises, at [frame] of the bar. The bar's corner is at [0, 529].
const withRaised = (
  frame: Frame,
  bar = withButton(recordedTools(), 'bar-finish'),
  button = 'bar-finish',
): BarScreen => {
  const [x, y, width, height] = frame;
  const holder = bar.hosts.find(([, , id]) => id === button)![0];
  const raised: HostFact = [holder, 'RCTView', 'bar-offer', frame, { zIndex: 1, order: 4 }];
  bar.hosts.push(raised);
  return eachReading(bar, (rows) => {
    const [parent] = rows.find(([, , id]) => id === button)!;
    return [...rows, [parent, 'Other', 'bar-offer', null, [x, y + 529, width, height], true]];
  });
};

test('a Tap names a raised view of the bar that lies over the button, and sends nothing', async () => {
  const under = await run('1. Tap "bar-finish"', withRaised([330, 0, 72, 44]));
  assert.deepEqual(under.sent, []);
  assert.equal(under.outcome, 'fail');
  assert.deepEqual(under.cover?.frame, { x: 330, y: 529, width: 72, height: 44 });
  assert.match(under.reason, /"bar-finish" on the app's bar above the keyboard was not pressed: /);
  assert.match(under.reason, /a raised view lies over the middle of the target/);
  const beside = await run('1. Tap "bar-finish"', withRaised([90, 0, 60, 44]));
  assert.deepEqual(beside.sent, [PRESSED('bar-finish')], beside.reason);
});

test('an unlisted raised button on the bar withholds the Tap without closing the keyboard', async () => {
  const bar = withRaised([330, 0, 72, 44]);
  Object.assign(bar.hosts.at(-1)![4], { capabilities: { press: true } });
  const unlisted = eachReading(bar, (rows) => rows.filter(([, , id]) => id !== 'bar-offer'));
  const got = await run('1. Tap "bar-finish"', unlisted);
  assert.deepEqual(got.sent, []);
  assert.equal(got.outcome, 'fail');
  assert.equal(got.cover, undefined);
});

test('a Tap names a raised view over the one button of a narrow bar, and sends nothing', async () => {
  const under = withRaised([170, 0, 60, 44], withNarrowButton(), 'bar-done');
  const got = await run('1. Tap "bar-done"', under);
  assert.deepEqual(got.sent, []);
  assert.equal(got.outcome, 'fail');
  assert.deepEqual(got.cover?.frame, { x: 170, y: 529, width: 60, height: 44 });
});

// Not recorded: Expo's floating button, in a window of its own, comes up beside the bar while the plan runs.
const withFloatingButton = (bar: BarScreen): BarScreen =>
  eachReading(bar, (rows) => [
    ...rows,
    [0, 'Window', null, null, [0, 0, 402, 874], true],
    [rows.length, 'Image', null, null, [328, 650, 44, 44], true],
  ]);

for (const [what, testID, bar] of [
  [
    'a raised view covers',
    'bar-done',
    withRaised([170, 0, 60, 44], withNarrowButton(), 'bar-done'),
  ],
  ['the first touch is unknown for', 'bar-done', withNarrowButton('unknown')],
  [
    'the first touch is unknown for',
    'bar-finish',
    withButton(recordedTools(), 'bar-finish', 'unknown'),
  ],
] as const)
  test(`a Tap on a docked bar sends nothing while the floating button is in front, where ${what} ${testID}`, async () => {
    const got = await run(`1. Tap "${testID}"`, withFloatingButton(bar), { touchTaken: true });
    assert.deepEqual(got.sent, []);
    assert.equal(got.outcome, 'fail');
    assert.match(
      got.reason,
      /was not pressed: the development floating button was in front of the app/,
    );
    assert.match(got.reason, /the keyboard was left open and no tap was performed/);
  });

for (const [refusal, said] of [
  [
    'LIVE_HIT_UNPROVEN: not-hittable; the live hit read did not prove the target hittable and no tap was performed.',
    'not-hittable',
  ],
  [
    'LIVE_HIT_UNPROVEN: ambiguous; the live hit read did not prove the target hittable and no tap was performed.',
    'ambiguous',
  ],
])
  test(`a Tap the runner refuses on a docked bar ends there, with nothing closed or scrolled: ${said}`, async () => {
    const bar = withButton(recordedTools(), 'bar-finish');
    const got = await run('1. Tap "bar-finish"', bar, { refusal });
    assert.deepEqual(got.sent, [PRESSED('bar-finish')]);
    assert.equal(got.outcome, 'fail');
    assert.ok(
      got.reason.includes(
        `"bar-finish" on the app's bar above the keyboard was not pressed: the live hit read refused the press (${said})`,
      ),
      got.reason,
    );
    assert.match(got.reason, /the keyboard was left open and no tap was performed/);
  });

for (const phone of PHONES)
  test(`a bar that leaves with the keyboard is no other change of the screen: ${phone}`, async () => {
    const bar = recordedBar('tools', phone);
    for (const read of ['short', 'presence'] as const) {
      const before = await barReading(bar, read, true);
      const closed = await barReading(keyboardClosed(bar), read, true);
      const changed = await barReading(keyboardClosed(answered(bar)), read, true);
      assert.equal(onlyKeyboardClosed(before, closed), true, read);
      assert.equal(onlyKeyboardClosed(before, changed), false, read);
    }
  });

for (const phone of PHONES)
  test(`words that stand on the page and on the bar are compared one by one: ${phone}`, async () => {
    // Not recorded: the page repeats the words "Field 3 of 6" of the bar, or shows [words] there.
    const repeating = (words: string) =>
      eachReading(recordedBar('tools', phone), (rows) => {
        const [parent] = rows.find(([, , id]) => id === 'proof-hide')!;
        return [...rows, [parent, 'StaticText', null, words, [16, 300, 73, 17], true]];
      });
    const bar = repeating('Field 3 of 6');
    // The bar stays on the screen when only the keys leave.
    const keysOnly = eachReading(
      bar,
      (rows) =>
        rows.map((row) =>
          row[1] === 'Keyboard' ? [row[0], 'Other', ...row.slice(2)] : row,
        ) as BarRow[],
    );
    for (const read of ['short', 'presence'] as const) {
      const before = await barReading(bar, read, true);
      const closed = await barReading(keyboardClosed(bar), read, true);
      const stayed = await barReading(keysOnly, read, true);
      const changed = await barReading(keyboardClosed(repeating('Field 4 of 6')), read, true);
      assert.equal(onlyKeyboardClosed(before, closed), true, read);
      assert.equal(onlyKeyboardClosed(before, stayed), true, read);
      assert.equal(onlyKeyboardClosed(before, changed), false, read);
    }
  });

for (const phone of PHONES) {
  const finish = (firstTouch: 'scroll-view' | 'unknown') =>
    withButton(recordedTools(phone), 'bar-finish', firstTouch);

  test(`a Tap on a docked bar that only closed the keyboard passes as unverified where the first touch is unknown: ${phone}`, async () => {
    const got = await run('1. Tap "bar-finish"', finish('unknown'), { touchTaken: true });
    assert.deepEqual(got.sent, [PRESSED('bar-finish')], got.reason);
    assert.equal(got.outcome, 'pass');
    assert.equal(got.unverified, true);
  });

  test(`a Tap on a docked bar does not pass where a scroll view takes the first touch: ${phone}`, async () => {
    const closedFirst = await run('1. Tap "bar-finish"', finish('scroll-view'), {
      touchTaken: true,
    });
    assert.deepEqual(closedFirst.sent, ['close the keyboard']);
    assert.equal(closedFirst.outcome, 'fail');
    const pressed = await run('1. Tap "bar-finish"', finish('scroll-view'), {
      touchTaken: true,
      guard: false,
    });
    assert.deepEqual(pressed.sent, [PRESSED('bar-finish')]);
    assert.equal(pressed.outcome, 'fail');
    assert.match(pressed.reason, /Only the keyboard closed/);
  });
}

test('a Tap on the one button of a narrow bar that only closed the keyboard passes as unverified where the first touch is unknown', async () => {
  const got = await run('1. Tap "bar-done"', withNarrowButton('unknown'), { touchTaken: true });
  assert.deepEqual(got.sent, [PRESSED('bar-done')], got.reason);
  assert.equal(got.outcome, 'pass');
  assert.equal(got.unverified, true);
});

// The first touch of a Double tap can take the bar away, and the second would then land on the page behind it.
for (const phone of PHONES)
  test(`a Double tap on a button of a docked bar presses nothing: ${phone}`, async () => {
    const bar = withButton(recordedTools(phone), 'bar-finish');
    const got = await run('1. Double tap "bar-finish"', bar);
    assert.deepEqual(got.sent, ['close the keyboard'], got.reason);
    assert.equal(got.outcome, 'fail');
  });

// The rule for a Tap reaches no other step.
test('a Fill into a field of a docked bar still answers as it did before Taps pressed there', async () => {
  const got = await run('1. Fill "bar-note-input" with "Milk"', recordedBar('note'));
  assert.deepEqual(got.sent, ['scroll']);
  assert.equal(got.outcome, 'fail');
  assert.match(got.reason, /stayed off screen after one scroll/);
});

for (const phone of PHONES)
  test(`a Wait for words behind a docked bar still gives the reason it gave before: ${phone}`, async () => {
    const tools = recordedBar('tools', phone);
    const behindBar = await run('1. Wait for "Behind the bar" to appear', tools);
    const behindEdge = await run('1. Wait for "Behind the edge" to appear', tools);
    assert.deepEqual(
      [behindBar, behindEdge].map(({ outcome, subreason, sent }) => ({ outcome, subreason, sent })),
      [
        { outcome: 'fail', subreason: 'present-but-unavailable', sent: [] },
        { outcome: 'fail', subreason: 'present-but-unavailable', sent: [] },
      ],
    );
  });
