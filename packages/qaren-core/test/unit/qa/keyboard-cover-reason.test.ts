import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { readBlock, serializeBlock, type StoredBlock } from '../../../dist/qa/blocks.js';
import type { NativePresence } from '../../../dist/qa/native-presence.js';
import { CaptureDeadline } from '../../../dist/qa/capture.js';
import { literalEvidence } from '../../../dist/qa/evidence.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { INPUT_SCREEN_TEXT_WITHHELD, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { literalCarriers } from '../../../dist/qa/rendered-text.js';
import { join, type DigestEntry, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { loginBlock, runPlan, walkBlock, type WalkerDeps } from '../../../dist/qa/walker.js';
import { recordedBar, type BarScreen } from './docked-bar-fixtures.ts';

// Intent: when the on-screen keyboard is why a Wait or a literal check missed its target, the failure
// and its next step say so, on iOS as on Android, also when the screen's text is withheld or a login
// block is missing. The verdict stays a failure.
type Frame = [number, number, number, number];
type Row = [number | null, string, string | null, string | null, Frame, boolean];

// The Test App's Profile screen on an iPhone 17 simulator, iOS 26.5, with the software keyboard over the tab bar:
// the short reading a step polls and the full one recovery reads. Rows are [parent, type, testID, label, frame, hittable].
const PROFILE: Record<'wait' | 'full', Row[]> = JSON.parse(
  readFileSync(new URL('../../fixtures/keyboard-cover/ios-profile.json', import.meta.url), 'utf8'),
);

// The Test App's keyboard form on an Android emulator; its lower inputs are under the keyboard.
const FORM: {
  pointScale: number;
  nodes: (Omit<NativeNode, 'ref' | 'rect'> & {
    index: number;
    rect: Frame;
    presence: NativePresence['nodes'][number];
  })[];
} = JSON.parse(
  readFileSync(
    new URL('../../fixtures/android-presence/test-app-captures.json', import.meta.url),
    'utf8',
  ),
)['live-kb-up'];

// No reading carries React hosts, so each screen says React had none to report. A reading without presence facts
// proves only that the native capture was complete, as a step's own reading on iOS does.
function screenOf(
  nodes: NativeNode[],
  digest: DigestEntry[],
  presence: NativePresence | undefined,
  keyboardVisible: boolean,
): Screen {
  const react = {
    hosts: [],
    complete: true,
    typography: {
      version: 1 as const,
      complete: true,
      durationMs: 1,
      coordinateSpace: 'window-points' as const,
      nodes: [],
    },
  };
  const captureCoverage = { native: 'complete', react: 'complete' } as const;
  const coverage = { ...captureCoverage, ...(presence ? {} : { native: 'unknown' as const }) };
  const screen = join(nodes, digest, 'app', coverage, react, presence, 'complete');
  return { ...screen, captureCoverage, keyboardVisible };
}

const box = ([x, y, width, height]: Frame) => ({ x, y, width, height });

// What React reports for the app's own buttons on that screen; the keyboard's are not among them.
const TOUCHABLE = /, tab, |^(Quick add|Not now)$/;

function ios(read: 'wait' | 'full', rows: Row[], keyboardVisible = true): Screen {
  const nodes = rows.map(
    ([parent, type, testID, label, frame, hittable], i): NativeNode => ({
      ref: `@e${i}`,
      index: i,
      ...(parent === null ? {} : { parentIndex: parent }),
      type,
      ...(testID ? { identifier: testID } : {}),
      ...(label ? { label } : {}),
      rect: box(frame),
      hittable,
    }),
  );
  const digest = rows.flatMap(([, type, testID, label]): DigestEntry[] =>
    type === 'Button' && label && TOUCHABLE.test(label)
      ? [
          {
            role: 'button',
            ...(testID ? { testID } : {}),
            label,
            capabilities: { press: true, fill: false },
          },
        ]
      : [],
  );
  const seen = nodes.map(() => ({ status: 'observed', labelSource: 'direct' }) as const);
  return screenOf(
    nodes,
    digest,
    read === 'full' ? { source: 'xcui-live', nodes: seen } : undefined,
    keyboardVisible,
  );
}

// The same change made to both readings.
const profileWith = (change: (rows: Row[]) => Row[]) => ({
  wait: ios('wait', change(PROFILE.wait)),
  full: ios('full', change(PROFILE.full)),
});

const moved = (rows: Row[], down: number, ...names: string[]) =>
  rows.map(([parent, type, testID, label, [x, y, width, height], hittable]): Row => {
    const named = names.includes(testID!) || names.includes(label!);
    return [parent, type, testID, label, [x, named ? y + down : y, width, height], hittable];
  });

// Rows put in at `at`; every other row keeps its parent.
const inserted = (rows: Row[], at: number, added: Row[]): Row[] => {
  const kept = rows.map(
    ([parent, ...row]): Row => [
      parent !== null && parent >= at ? parent + added.length : parent,
      ...row,
    ],
  );
  return [...kept.slice(0, at), ...added, ...kept.slice(at)];
};

function android(keyboardVisible = true, form = FORM.nodes): Screen {
  const recorded = form.filter(({ type }) => keyboardVisible || type !== 'Keyboard');
  const nodes = recorded.map(
    ({ presence: _, rect, ...node }): NativeNode => ({
      ...node,
      ref: `@e${node.index}`,
      rect: box(rect),
      hittable: node.enabled && node.visibleToUser && node.type !== 'Keyboard',
    }),
  );
  const seen = recorded.map((node) => node.presence);
  const presence: NativePresence = {
    source: 'android-a11y-live',
    pointScale: FORM.pointScale,
    nodes: seen,
  };
  return screenOf(nodes, [], presence, keyboardVisible);
}

const text = (reason: Parameters<typeof renderReason>[0]) => renderReason(reason, (s) => s);

// The device keeps showing one screen, and no line here may send it anything.
function device(
  shown: { wait: Screen; full: Screen },
  extra: Partial<WalkerDeps> = {},
): WalkerDeps {
  let clock = 0;
  const never = (action: string) => async () => assert.fail(`${action} was sent`);
  return {
    platform: 'ios',
    captureScreen: async (options) => (options?.platformPresence ? shown.full : shown.wait),
    press: never('press'),
    fill: never('fill'),
    scroll: never('scroll'),
    back: never('back'),
    dialog: never('dialog'),
    hideDevMenu: never('hideDevMenu'),
    screenshot: async (name) => name,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    row() {},
    ...extra,
  };
}

async function walked(
  line: string,
  shown: { wait: Screen; full: Screen },
  extra: Partial<WalkerDeps> = {},
  privacy?: ObservedPrivacy,
) {
  const { block, failure, rows } = await walkBlock(
    parsePlan(`${line}\n`).blocks![0],
    device(shown, extra),
    0,
    [],
    privacy,
  );
  return {
    outcome: block.outcome,
    subreason: failure?.subreason,
    next: failure?.suggestion,
    seen: text(failure?.seen ?? ''),
    row: text(rows.at(-1)?.reason ?? ''),
  };
}

type Walked = Awaited<ReturnType<typeof walked>>;

function namesTheKeyboard(result: Walked, what: 'text' | 'element', field = false) {
  const { outcome, subreason, next } = result;
  assert.deepEqual(
    { outcome, subreason, next },
    {
      outcome: 'fail',
      subreason: 'keyboard-covered',
      // A covered field cannot be waited on instead.
      next: field
        ? `The keyboard covers this ${what}. Dismiss the keyboard with an in-app control first, or wait on text above the keyboard.`
        : `The keyboard covers this ${what}. Wait on the field or on text above the keyboard, or dismiss the keyboard with an in-app control first.`,
    },
    result.seen,
  );
  for (const said of [result.seen, result.row])
    assert.match(said, new RegExp(`the on-screen keyboard covers this ${what}`));
  // The keyboard is the only cause given.
  assert.doesNotMatch(result.row, /not-literal-kind|not-visible/);
}

const profile = profileWith((rows) => rows);

const covered: [string, 'text' | 'element'][] = [
  ['✓ "Tasks, tab, 3 of 4"', 'text'],
  ['1. Wait for "Tasks, tab, 3 of 4" to appear', 'text'],
  ['1. Wait for "tab-tasks" to appear', 'element'],
  // iOS repeats this button's label on the bare view around it.
  ['✓ "Quick add"', 'text'],
  ['1. Wait for "Quick add" to appear', 'text'],
];
for (const [line, what] of covered) {
  test(`iOS names the keyboard over the target: ${line}`, async () => {
    namesTheKeyboard(await walked(line, profile), what);
  });

  test(`iOS names the keyboard while the screen's text is withheld: ${line}`, async () => {
    const privacy = new ObservedPrivacy();
    privacy.classifyInputs(['a-secret-input']);
    const result = await walked(line, profile, {}, privacy);
    assert.ok(result.seen.includes(INPUT_SCREEN_TEXT_WITHHELD), result.seen);
    namesTheKeyboard(result, what);
  });
}

test('iOS names the keyboard over a row of a list', async () => {
  // The saved note was recorded just above the keyboard.
  const shown = profileWith((rows) => moved(rows, 100, 'profile-note-0', 'Ready for the demo'));
  namesTheKeyboard(await walked('✓ "Ready for the demo"', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Ready for the demo" to appear', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "profile-note-0" to appear', shown), 'element');
});

test('iOS does not advise waiting on the field when that field is what the keyboard covers', async () => {
  // The notes field was recorded above the keyboard, with no label.
  const shown = profileWith((rows) =>
    moved(rows, 110, 'profile-notes-input').map(
      ([parent, type, testID, label, ...row]): Row => [
        parent,
        type,
        testID,
        testID === 'profile-notes-input' ? 'New note' : label,
        ...row,
      ],
    ),
  );
  const byID = await walked('1. Wait for "profile-notes-input" to appear', shown);
  namesTheKeyboard(byID, 'element', true);
  namesTheKeyboard(await walked('1. Wait for "New note" to appear', shown), 'text', true);
});

const inTheStrip = (rows: Row[]) => moved(rows, 25, 'profile-note-0', 'Ready for the demo');

test('iOS names the keyboard over a note in the strip it draws above the frame iOS reports', async () => {
  // The keyboard is drawn from y 566 and reported from 583; the note's centre comes to 573.5.
  const shown = profileWith(inTheStrip);
  namesTheKeyboard(await walked('✓ "Ready for the demo"', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Ready for the demo" to appear', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "profile-note-0" to appear', shown), 'element');
});

test('iOS fails a check for a label in that strip that iOS merged from the views inside', async () => {
  // Such a row carries the words itself and lists no text inside.
  const shown = profileWith((rows) =>
    inTheStrip(rows).map(([parent, type, testID, label, ...row]): Row => {
      const merged = testID === 'profile-note-0' ? 'Ready for the demo' : label;
      const inside = type === 'StaticText' && label === 'Ready for the demo';
      return [parent, type, testID, inside ? null : merged, ...row];
    }),
  );
  const { outcome, seen } = await walked('✓ "Ready for the demo"', shown);
  assert.equal(outcome, 'fail', seen);
});

test('iOS names the keyboard over a note in that strip on the replay of a saved check', async () => {
  const [clear, shown] = [closedWith(inTheStrip), profileWith(inTheStrip)];
  namesTheKeyboard(await replayed('✓ "Ready for the demo"', clear, shown), 'text');
});

test('iOS passes a check only for a note centred above the drawn keyboard', async () => {
  // The recorded centre is y 548.5.
  for (const [down, outcome] of [
    [16, 'pass'],
    [18, 'fail'],
    [33, 'fail'],
    [35, 'fail'],
  ] as const) {
    const shown = profileWith((rows) => moved(rows, down, 'profile-note-0', 'Ready for the demo'));
    const result = await walked('✓ "Ready for the demo"', shown);
    assert.equal(result.outcome, outcome, `moved ${down}: ${result.seen}`);
  }
});

test('iOS passes a check for a note in that strip once the keyboard is gone or the text also shows above it', async () => {
  const line = '✓ "Ready for the demo"';
  const gone = await walked(line, closedWith(inTheStrip));
  assert.equal(gone.outcome, 'pass', gone.seen);
  const twice = profileWith((rows) =>
    inTheStrip(rows).map(
      ([parent, type, testID, label, ...row]): Row => [
        parent,
        type,
        testID,
        testID === 'profile-email' ? 'Ready for the demo' : label,
        ...row,
      ],
    ),
  );
  const elsewhere = await walked(line, twice);
  assert.equal(elsewhere.outcome, 'pass', elsewhere.seen);
  // A check of text cut short on screen reads its drawn words, so only from the copy the user can see.
  assert.deepEqual(
    literalCarriers(twice.wait, 'Ready for the demo').map((e) => e.testID),
    ['profile-email'],
  );
});

// An app's own bar docked on the keyboard, as iOS 27.2 lists an InputAccessoryView 44 pt high: in the dock's window,
// around the layer `inputView`, which stays where the keyboard starts. The keyboard's container grows up to hold it.
const withBar = (rows: Row[]): Row[] => {
  const dock = rows.findIndex(([, , testID]) => testID === 'inputView');
  const grown = rows.map(([parent, type, testID, label, [x, y, width, height], hittable]): Row => {
    const holdsKeyboard = y === 566 && height === 308 && testID !== 'inputView';
    return [
      parent,
      type,
      testID,
      label,
      holdsKeyboard ? [x, 522, width, 352] : [x, y, width, height],
      hittable,
    ];
  });
  return inserted(grown, dock, [
    [rows[dock][0], 'Other', null, 'Done', [0, 522, 402, 44], true],
    [dock, 'StaticText', null, 'Done', [184, 535, 34, 17], true],
  ]);
};

test("iOS passes a check for the text on an app's bar docked on the keyboard", async () => {
  const { outcome, seen } = await walked('✓ "Done"', profileWith(withBar));
  assert.equal(outcome, 'pass', seen);
});

test('iOS names the keyboard over a note in that strip under such a bar', async () => {
  const shown = profileWith((rows) => withBar(inTheStrip(rows)));
  namesTheKeyboard(await walked('✓ "Ready for the demo"', shown), 'text');
});

test('iOS still passes a check for a word the keyboard itself shows in that strip', async () => {
  // Inside the keyboard's container, and beside it in the keyboard's own window.
  const withWord = (host: (rows: Row[]) => number) =>
    profileWith((rows) => {
      const at = host(rows);
      return inserted(rows, at + 1, [
        [at, 'StaticText', null, 'Tomorrow', [160, 566, 80, 17], true],
      ]);
    });
  const container = withWord((rows) =>
    rows.findIndex(([, , , label, [, y]]) => label === 'Emoji' && y === 566),
  );
  const { outcome, seen } = await walked('✓ "Tomorrow"', container);
  assert.equal(outcome, 'pass', seen);
  const window = withWord((rows) =>
    rows.findIndex(([, type, , label]) => type === 'Window' && label === 'Emoji'),
  );
  for (const { full } of [container, window])
    assert.equal(literalEvidence(full, 'Tomorrow', 'equals').verdict, 'pass');
});

// Three keyboards on an iPhone SE (3rd generation) simulator, iOS 27.2, in the short reading a step polls, without the
// character keys. The screen puts words at set heights around the keyboard's edge. On this phone the views around the
// Keyboard element start where the frame iOS reports does; only `inputView` starts where the keyboard is drawn.
const SE: Record<'letters' | 'password' | 'bar', Row[]> = JSON.parse(
  readFileSync(new URL('../../fixtures/keyboard-cover/iphone-se.json', import.meta.url), 'utf8'),
);
const onSE = (rows: Row[]) => ({ wait: ios('wait', rows), full: ios('full', rows) });

test('iOS names the keyboard over words in that strip on an iPhone with a Home button', async () => {
  // Drawn from y 434, reported from 451. Bravo is centred at 432, Charlie at 435 and Golf at 450.
  const shown = onSE(SE.letters);
  for (const word of ['Alpha', 'Bravo']) {
    const { outcome, seen } = await walked(`✓ "${word}"`, shown);
    assert.equal(outcome, 'pass', `${word}: ${seen}`);
  }
  for (const word of ['Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Juliet'])
    namesTheKeyboard(await walked(`✓ "${word}"`, shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Echo" to appear', shown), 'text');
  const gone = await walked('✓ "Alpha"\n✓ "Echo" is not on screen', shown);
  assert.equal(gone.outcome, 'fail');
  assert.match(
    gone.seen,
    /was not proven: a view carrying it is still mounted, so it is not proven gone/,
  );
});

test("iOS passes a check for an app's docked bar and for iOS's own bar on that phone", async () => {
  const bar = await walked('✓ "Bar finish"', onSE(SE.bar));
  assert.equal(bar.outcome, 'pass', bar.seen);
  // The Passwords bar, y 407 to 451, is part of the drawn keyboard and hides the app's words behind it.
  const shown = onSE(SE.password);
  for (const word of ['Passwords', 'Above words']) {
    const { outcome, seen } = await walked(`✓ "${word}"`, shown);
    assert.equal(outcome, 'pass', `${word}: ${seen}`);
  }
  for (const word of ['Strip words', 'Deep words'])
    namesTheKeyboard(await walked(`✓ "${word}"`, shown), 'text');
});

test("iOS does not take an app's own view named inputView for the keyboard", async () => {
  // The app's view, from `top` down to the bottom of the screen, beside iOS's own layer or without it.
  const withView = (rows: Row[], top: number, layer: boolean): Row[] => {
    const [, , , , [, , width, height]] = rows[0];
    const kept = rows.map(([parent, type, testID, ...row]): Row => {
      return [parent, type, testID === 'inputView' && !layer ? null : testID, ...row];
    });
    const view: Row = [0, 'Other', 'inputView', null, [0, top, width, height - top], true];
    // These readings list the top window first, so the app's views come after iOS's.
    return inserted(kept, kept.length, [view]);
  };
  const passes = async (word: string, rows: Row[]) => {
    const { outcome, seen } = await walked(`✓ "${word}"`, onSE(rows));
    assert.equal(outcome, 'pass', `${word}: ${seen}`);
  };
  await passes('Alpha', withView(SE.letters, 0, true));
  await passes('Alpha', withView(SE.letters, 0, false));
  await passes('Alpha', withView(SE.letters, 100, true));
  await passes('Bar finish', withView(SE.bar, 100, true));
  await passes('Done', withView(withBar(PROFILE.wait), 100, true));
  await passes('Ready for the demo', withView(PROFILE.wait, 100, false));
  for (const top of [0, 100, 434, 450])
    namesTheKeyboard(await walked('✓ "Echo"', onSE(withView(SE.letters, top, true))), 'text');
});

test("iOS names the keyboard over words that an app's own view named inputView holds", async () => {
  // Recorded on an iPhone 17 simulator, iOS 27.2: the app's view runs from y 256 past the bottom of the screen, and the
  // reading of every view lists it before iOS's own layer.
  const views = ({ everyView }: BarScreen) =>
    everyView.flatMap(([, , testID, , [, y]]) => (testID === 'inputView' ? [y] : []));
  assert.deepEqual(views(recordedBar('own')), [256, 573]);
  // Only 256 is recorded. The others start level with iOS's layer, then between it and the keyboard at y 590.
  for (const top of [256, 573, 574, 589]) {
    const own = recordedBar('own');
    for (const [, , testID, , frame] of [...own.short, ...own.everyView])
      if (testID === 'inputView' && frame[1] === 256) frame.splice(1, 3, top, 402, 991 - top);
    assert.deepEqual(views(own), [top, 573]);
    const shown = { wait: ios('wait', own.short), full: ios('full', own.everyView) };
    for (const line of ['✓ "Deep words"', '1. Wait for "Deep words" to appear'])
      namesTheKeyboard(await walked(line, shown), 'text');
  }
});

test('iOS finds no such strip over a keyboard narrower than the screen unless the views around it show one', async () => {
  // Not a recording: the same keyboard, 20 points narrower, as one that floats would be.
  const narrow = SE.letters.map(
    ([parent, type, testID, label, [x, y, width, height], hit]): Row => {
      const own = type === 'Keyboard' || (type === 'Other' && label === 'Padding-Left');
      return [parent, type, testID, label, [x, y, own ? width - 20 : width, height], hit];
    },
  );
  const { outcome, seen } = await walked('✓ "Echo"', onSE(narrow));
  assert.equal(outcome, 'pass', seen);
});

test('iOS does not take a note in that strip as shown or as gone in an absence check', async () => {
  const line = '✓ "1 note"\n✓ "Ready for the demo" is not on screen';
  const above = await walked(line, profile);
  assert.equal(above.outcome, 'fail');
  assert.match(above.seen, /is still on screen/);
  const hidden = await walked(line, profileWith(inTheStrip));
  assert.equal(hidden.outcome, 'fail');
  assert.match(
    hidden.seen,
    /was not proven: a view carrying it is still mounted, so it is not proven gone/,
  );
});

test("iOS keeps another reason when the app's own bar covers a note just above the drawn keyboard", async () => {
  // The recorded note, centred at y 549, with the app's bar over the whole of it.
  const shown = profileWith((rows) => [
    ...rows,
    [
      rows.findIndex(([, , , label]) => label === 'Bottom Sheet'),
      'Button',
      'undo-bar',
      'Undo',
      [0, 524, 402, 42],
      true,
    ],
  ]);
  for (const line of [
    '1. Wait for "Ready for the demo" to appear',
    '1. Wait for "profile-note-0" to appear',
  ]) {
    const result = await walked(line, shown);
    assert.equal(result.outcome, 'fail');
    assert.notEqual(result.subreason, 'keyboard-covered', result.seen);
    assert.doesNotMatch(result.seen, /the on-screen keyboard covers this/);
  }
});

test('iOS does not say the keyboard covers a key of its own', async () => {
  const result = await walked('✓ "Dictate"', profile);
  assert.equal(result.outcome, 'fail');
  assert.notEqual(result.subreason, 'keyboard-covered', result.seen);
  assert.doesNotMatch(result.seen, /the on-screen keyboard covers this/);
});

// iOS draws the row with the globe and the microphone there, below the frame it reports for the keyboard.
const atBottomEdge = (rows: Row[]) => moved(rows, 90, 'quick-add-fab', 'Quick add');

test('iOS names the keyboard over a button at the bottom edge of the screen', async () => {
  const shown = profileWith(atBottomEdge);
  namesTheKeyboard(await walked('✓ "Quick add"', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Quick add" to appear', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "quick-add-fab" to appear', shown), 'element');
  const field = await walked('1. Expect field "quick-add-fab" on screen', shown);
  assert.equal(field.outcome, 'fail');
  assert.match(field.seen, /under-keyboard/);
});

test("iOS still passes a Wait for a button in the keyboard's own bottom row", async () => {
  const { outcome, seen } = await walked('1. Wait for "dictation" to appear', profile);
  assert.equal(outcome, 'pass', seen);
});

for (const direct of [false, true]) {
  test(`iOS fails a Wait for a button under the bottom row when the app and the keyboard share a window (${direct ? 'no container around the keyboard' : 'container'})`, async () => {
    const shown = profileWith((rows) => {
      const window = rows.findIndex(([, type]) => type === 'Window');
      return atBottomEdge(rows).map(([parent, type, ...row]): Row => {
        const top = parent !== null && ['Application', 'Window'].includes(rows[parent][1]);
        const inWindow = (top && type !== 'Window') || (direct && type === 'Keyboard');
        return [inWindow ? window : parent, type, ...row];
      });
    });
    for (const line of [
      '✓ "Quick add"',
      '1. Wait for "quick-add-fab" to appear',
      '1. Expect field "quick-add-fab" on screen',
    ])
      assert.equal((await walked(line, shown)).outcome, 'fail', line);
    // Without the container, nothing in the reading tells the keyboard's own bottom row from the app's buttons.
    if (direct) return;
    const own = await walked('1. Wait for "dictation" to appear', shown);
    assert.equal(own.outcome, 'pass', own.seen);
  });
}

test('iOS still passes a Wait for a button under a keyboard that floats above the bottom edge', async () => {
  // A keyboard narrower than the screen is not docked, so nothing of it is drawn below its frame.
  const shown = profileWith((rows) =>
    atBottomEdge(rows).map(
      ([parent, type, testID, label, frame, hittable]): Row => [
        parent,
        type,
        testID,
        label,
        type === 'Keyboard' ? [41, 583, 361, 233] : frame,
        hittable,
      ],
    ),
  );
  const { outcome, seen } = await walked('1. Wait for "quick-add-fab" to appear', shown);
  assert.equal(outcome, 'pass', seen);
});

const withoutTestID = (rows: Row[]) =>
  rows.map(
    ([parent, type, testID, ...row]): Row => [
      parent,
      type,
      testID === 'quick-add-fab' ? null : testID,
      ...row,
    ],
  );

test('iOS names the keyboard over a button that has no testID', async () => {
  // React's entry for it can then be matched only by label, which the bare view around it repeats.
  const shown = profileWith(withoutTestID);
  namesTheKeyboard(await walked('✓ "Quick add"', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Quick add" to appear', shown), 'text');
});

// The same screen once the keyboard has closed.
const closed = (read: 'wait' | 'full', rows: Row[]): Screen => {
  const windowOf = (i: number): number =>
    rows[i][1] === 'Window' || rows[i][0] === null ? i : windowOf(rows[i][0]!);
  const windows = [
    windowOf(rows.findIndex(([, type]) => type === 'Keyboard')),
    windowOf(rows.findIndex(([, , testID]) => testID === 'inputView')),
  ];
  // Empty rows in place of the keyboard's windows keep the other rows' parents right.
  return ios(
    read,
    rows.map((row, i) =>
      windows.includes(windowOf(i)) ? [row[0], 'Other', null, null, [0, 0, 0, 0], false] : row,
    ),
    false,
  );
};
const closedWith = (change: (rows: Row[]) => Row[]) => ({
  wait: closed('wait', change(PROFILE.wait)),
  full: closed('full', change(PROFILE.full)),
});
const keyboardClosed = closedWith((rows) => rows);

test('iOS still passes on those targets once the keyboard is gone', async () => {
  for (const [line] of covered) {
    const { outcome, seen } = await walked(line, keyboardClosed);
    assert.equal(outcome, 'pass', `${line}: ${seen}`);
  }
});

// Runs a one-line plan where nothing covers its target, which saves it, then replays it on `shown`.
async function replayed(
  line: string,
  clear: { wait: Screen; full: Screen },
  shown: { wait: Screen; full: Screen },
  extra: Partial<WalkerDeps> = {},
  source: 'replayed' | 'patched' = 'replayed',
): Promise<Walked> {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'keyboard-cover-'));
  try {
    const { platform = 'ios' } = extra;
    const run = (screens: { wait: Screen; full: Screen }, more: Partial<WalkerDeps>) =>
      runPlan(parsePlan(`### Saved\n${line}\n`).blocks!, device(screens, more), [], {
        appRoot,
        platform,
        appId: 'com.example.app',
      });
    const first = await run(clear, { platform });
    assert.deepEqual(first.blocksWritten, ['saved'], text(first.failure?.seen ?? ''));
    const { blocks, failure, steps } = await run(shown, extra);
    assert.deepEqual(
      blocks.map((block) => block.source),
      [source],
    );
    return {
      outcome: blocks[0].outcome,
      subreason: failure?.subreason,
      next: failure?.suggestion,
      seen: text(failure?.seen ?? ''),
      row: text(steps?.at(-1)?.reason ?? ''),
    };
  } finally {
    rmSync(appRoot, { recursive: true });
  }
}

// The replay of a Wait looks for the testID the first run saved, also when the line quotes the label.
for (const [line, what] of [
  ['1. Wait for "tab-tasks" to appear', 'element'],
  ['1. Wait for "Quick add" to appear', 'element'],
  ['✓ "Quick add"', 'text'],
] as const) {
  test(`iOS names the keyboard over the target of a saved plan: ${line}`, async () => {
    namesTheKeyboard(await replayed(line, keyboardClosed, profile), what);
    const privacy = new ObservedPrivacy();
    // 'secret' in the value would make the mask take "screen" out of the reason.
    privacy.classifyInputs(['hunter2-Blue']);
    const withheld = await replayed(line, keyboardClosed, profile, { privacy });
    assert.ok(withheld.seen.includes(INPUT_SCREEN_TEXT_WITHHELD), withheld.seen);
    namesTheKeyboard(withheld, what);
  });
}

test('iOS names the keyboard over a saved button at the bottom edge of the screen', async () => {
  // Saving it proves the first run, with the keyboard closed, saw the button there.
  const [clear, shown] = [closedWith(atBottomEdge), profileWith(atBottomEdge)];
  const line = '1. Wait for "quick-add-fab" to appear';
  namesTheKeyboard(await replayed(line, clear, shown), 'element');
});

test('iOS presses a button under the bottom row only once the keyboard is closed', async () => {
  const [open, clear] = [profileWith(atBottomEdge), closedWith(atBottomEdge)];
  const pressed = closedWith((rows) => moved(rows, -100, 'quick-add-fab', 'Quick add'));
  const sent: string[] = [];
  let now = open;
  const { outcome, seen } = await walked('1. Tap "quick-add-fab"', open, {
    captureScreen: async (options) => (options?.platformPresence ? now.full : now.wait),
    // The one scroll a covered target gets first; nothing on this screen moves with it.
    scroll: async (_direction, context) => {
      context.authorize();
      sent.push('scroll');
      return { ok: true, proven: false };
    },
    dismissKeyboard: async (context) => {
      context.authorize();
      sent.push('dismiss');
      now = clear;
      return 'js';
    },
    press: async (_ref, context) => {
      context.authorize();
      sent.push('press');
      now = pressed;
      return { ok: true, proven: true };
    },
  });
  assert.equal(outcome, 'pass', seen);
  assert.deepEqual(sent, ['scroll', 'dismiss', 'press']);
});

test('iOS names the keyboard over a saved target that has no testID', async () => {
  // Covered words do not count as a match for the saved label, so the replay gives way to a fresh walk of the line.
  const line = '1. Wait for "Quick add" to appear';
  const shown = profileWith(withoutTestID);
  namesTheKeyboard(await replayed(line, closedWith(withoutTestID), shown, {}, 'patched'), 'text');
});

// Another window of the app with a button over the tab. The short reading lists the top window first, the full one last.
const withWindow = (shown: Record<'wait' | 'full', Row[]>, layer: 'above' | 'below') => {
  const add = (rows: Row[], at: number) =>
    inserted(rows, at, [
      [0, 'Window', null, 'Chat', [0, 0, 402, 874], true],
      [at, 'Button', 'chat-bubble', 'Chat', [220, 780, 64, 64], true],
    ]);
  const { wait, full } = shown;
  return {
    wait: ios('wait', add(wait, layer === 'above' ? 1 : wait.length)),
    full: ios('full', add(full, layer === 'above' ? full.length : 1)),
  };
};

// The short reading leaves the app's window out while it reads the same as the docked one; a label keeps it in.
const appAt = PROFILE.wait.findIndex(([, , testID]) => testID === 'app-root');
const appWindowKept = {
  wait: inserted(PROFILE.wait, appAt, [[0, 'Window', null, 'Profile', [0, 0, 402, 874], true]]).map(
    ([parent, ...row], i): Row => [i > appAt && parent === 0 ? appAt : parent, ...row],
  ),
  full: PROFILE.full,
};

for (const [windows, rows] of [
  ["the app's own window left out", PROFILE],
  ["the app's own window listed", appWindowKept],
] as const) {
  test(`iOS keeps another reason when a higher window shows something over the target, ${windows}`, async () => {
    const shown = withWindow(rows, 'above');
    for (const line of ['✓ "Tasks, tab, 3 of 4"', '1. Wait for "tab-tasks" to appear']) {
      const result = await walked(line, shown);
      assert.equal(result.outcome, 'fail');
      assert.notEqual(result.subreason, 'keyboard-covered', result.seen);
      assert.doesNotMatch(result.seen, /the on-screen keyboard covers this/);
    }
  });

  test(`iOS names the keyboard when the other window is under the app's, ${windows}`, async () => {
    const shown = withWindow(rows, 'below');
    namesTheKeyboard(await walked('✓ "Tasks, tab, 3 of 4"', shown), 'text');
    namesTheKeyboard(await walked('1. Wait for "tab-tasks" to appear', shown), 'element');
  });
}

test('iOS names the keyboard when a Wait ends on a screen that keeps changing', async () => {
  const counted = (count: number) =>
    profileWith((rows) =>
      rows.map(
        ([parent, type, testID, label, ...row]): Row => [
          parent,
          type,
          testID,
          label === '1 note' ? `${count} notes` : label,
          ...row,
        ],
      ),
    );
  const screens = [counted(2), counted(3)];
  let reads = 0;
  const captureScreen: WalkerDeps['captureScreen'] = async (options) =>
    screens[reads++ % 2][options?.platformPresence ? 'full' : 'wait'];
  const result = await walked('1. Wait for "tab-tasks" to appear', profile, { captureScreen });
  assert.doesNotMatch(result.seen, /the screen did not change/);
  namesTheKeyboard(result, 'element');
});

// A reading takes 200 ms, and the 15 s limit cuts the one that starts in its last second, as it did on a live
// emulator. `after` is what the device shows from then on.
function lastReadingCut(shown: { wait: Screen; full: Screen }, after = shown) {
  let clock = 0;
  const readings: string[] = [];
  const captureScreen: WalkerDeps['captureScreen'] = async (options) => {
    const left = options?.budgetMs ?? Infinity;
    clock += Math.min(left, 200);
    if (left < 1_000) {
      readings.push('cut');
      throw new CaptureDeadline();
    }
    const now = readings.includes('cut') ? after : shown;
    readings.push('complete');
    return options?.platformPresence ? now.full : now.wait;
  };
  const sleep = async (ms: number) => {
    clock += ms;
  };
  return { readings, deps: { captureScreen, sleep, now: () => clock } };
}

test('iOS names the keyboard when the limit cuts the last reading of a Wait', async () => {
  const { readings, deps } = lastReadingCut(profile);
  namesTheKeyboard(await walked('1. Wait for "tab-tasks" to appear', profile, deps), 'element');
  assert.deepEqual(readings.slice(-2), ['cut', 'complete']);
});

test('iOS names the keyboard when the limit cuts the last reading of a check', async () => {
  const { readings, deps } = lastReadingCut(profile);
  namesTheKeyboard(await walked('✓ "Tasks, tab, 3 of 4"', profile, deps), 'text');
  assert.equal(readings.at(-1), 'cut');
});

test('iOS does not name a keyboard that closed while the limit cut the last reading of a Wait', async () => {
  const { readings, deps } = lastReadingCut(profile, keyboardClosed);
  const result = await walked('1. Wait for "tab-tasks" to appear', profile, deps);
  assert.deepEqual(readings.slice(-2), ['cut', 'complete']);
  assert.equal(result.outcome, 'fail');
  assert.notEqual(result.subreason, 'keyboard-covered');
  assert.doesNotMatch(result.seen, /the on-screen keyboard covers this/);
});

test('iOS keeps the reason of a dismiss button on the screen that a later line taps', async () => {
  const shown = profileWith((rows) =>
    moved(rows, -500, 'quick-add-fab', 'Quick add').map(
      ([parent, type, testID, label, ...row]): Row => [
        parent,
        type,
        testID,
        label === 'Quick add' ? 'Not now' : label,
        ...row,
      ],
    ),
  );
  const result = await walked('1. Wait for "tab-tasks" to appear\n2. Tap "Not now"', shown);
  assert.equal(result.outcome, 'fail');
  assert.match(result.next ?? '', /^line 2 targets this control/);
  assert.doesNotMatch(result.seen, /the on-screen keyboard covers this/);
});

const form = { wait: android(), full: android() };
const FIELD = '1. Wait for "qa-kb-input-6" to appear';

test('the keyboard is named also when what a later line looks for is on the screen', async () => {
  const later: [Promise<Walked>, 'text' | 'element', field?: boolean][] = [
    [walked('1. Wait for "tab-tasks" to appear\n✓ "1 note"', profile), 'element'],
    [walked('✓ "Tasks, tab, 3 of 4"\n✓ "1 note"', profile), 'text'],
    [walked(`${FIELD}\n2. Tap "qa-kb-input-1"`, form, { platform: 'android' }), 'element', true],
  ];
  for (const [result, what, field] of later) {
    const read = await result;
    namesTheKeyboard(read, what, field);
    // Nothing was in front to dismiss.
    assert.doesNotMatch(read.seen, /an app screen is in front/);
  }
});

test('Android names the keyboard over a field a Wait names by its testID, also from a saved plan', async () => {
  namesTheKeyboard(await walked(FIELD, form, { platform: 'android' }), 'element', true);
  const clear = { wait: android(false), full: android(false) };
  namesTheKeyboard(await replayed(FIELD, clear, form, { platform: 'android' }), 'element', true);
});

test("Android does not take an app's own view named inputView for the keyboard", async () => {
  // The recorded form spans y 283 to 2400 and the keyboard starts at 1517. The recording leaves out the words, so the
  // text above the first field, at y 769, gets some here.
  const named = FORM.nodes.map((node) => {
    if (node.identifier === 'qa-keyboard-form') return { ...node, identifier: 'inputView' };
    return node.index === 34 ? { ...node, label: 'Full name' } : node;
  });
  const shown = { wait: android(true, named), full: android(true, named) };
  for (const line of ['✓ "Full name"', '1. Wait for "Full name" to appear']) {
    const { outcome, seen } = await walked(line, shown, { platform: 'android' });
    assert.equal(outcome, 'pass', `${line}: ${seen}`);
  }
});

test('Android names the keyboard when the configured login block could not be loaded', async () => {
  const login = { marker: { id: 'qa-kb-input-1' } };
  const result = await walked(FIELD, form, { platform: 'android', login });
  namesTheKeyboard(result, 'element', true);
  assert.match(result.seen, /the login block did not pass/);
});

// Recovery replays the saved login block when a step meets the login screen.
for (const [line, platform, next] of [
  [
    '1. Wait for "Quick add" to appear',
    'ios',
    'The keyboard covers this element. Wait on the field or on text above the keyboard, or dismiss the keyboard with an in-app control first.',
  ],
  [
    '✓ "Quick add"',
    'ios',
    'The keyboard covers this text. Wait on the field or on text above the keyboard, or dismiss the keyboard with an in-app control first.',
  ],
  [
    FIELD,
    'android',
    'The keyboard covers this element. Dismiss the keyboard with an in-app control first, or wait on text above the keyboard.',
  ],
] as const) {
  test(`${platform} names the keyboard over the target of a saved login block: ${line}`, async () => {
    const [clear, shown, marker] =
      platform === 'ios'
        ? [keyboardClosed, profile, 'profile-notes-input']
        : [{ wait: android(false), full: android(false) }, form, 'qa-kb-input-1'];
    const [block] = parsePlan(`### Login\n${line}\n`).blocks!;
    const { steps } = await runPlan([block], device(clear, { platform }));
    const saved = serializeBlock(block, steps!, { appId: 'com.example.app', platform });
    assert.ok('yaml' in saved, JSON.stringify(saved));
    const stored = readBlock(saved.yaml) as StoredBlock;
    const login = { marker: { id: marker }, block: loginBlock('login', stored) };
    const result = await walked('1. Wait for "home-title" to appear', shown, { platform, login });
    assert.equal(result.outcome, 'fail');
    assert.match(
      result.seen,
      /^the login block did not pass: .*the on-screen keyboard covers this (element|text)/,
    );
    assert.equal(result.next, `in the saved login block: ${next}`);
  });
}

test('Android blames a login block that ran and failed, not the keyboard', async () => {
  const [block] = parsePlan('### Login\n✓ "Welcome back"\n').blocks!;
  const login = { marker: { id: 'qa-kb-input-1' }, block };
  const result = await walked(FIELD, form, { platform: 'android', login });
  assert.equal(result.outcome, 'fail');
  assert.match(result.seen, /the login block did not pass/);
  assert.notEqual(result.subreason, 'keyboard-covered', result.seen);
});

// Intent: on a screen too large for recovery's read to finish, a literal check still does not count text the
// keyboard covers.
test('a check for covered text fails and names the keyboard when recovery cannot finish its read', async () => {
  const shown = device(profile);
  const reads: boolean[] = [];
  const result = await walked('✓ "Tasks, tab, 3 of 4"', profile, {
    captureScreen: async (options) => {
      reads.push(options?.platformPresence === true);
      if (reads.at(-1)) throw new NativeSnapshotIncomplete(248, ['read=presence'], 2, 22_002);
      return shown.captureScreen(options);
    },
  });
  namesTheKeyboard(result, 'text');
  assert.match(result.seen, /recovery could not read the whole screen/);
  assert.deepEqual(reads.slice(0, 3), [false, true, false]);
});
