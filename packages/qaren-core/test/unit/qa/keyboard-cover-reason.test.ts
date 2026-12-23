import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { NativePresence } from '../../../dist/qa/native-presence.js';
import { CaptureDeadline } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { INPUT_SCREEN_TEXT_WITHHELD, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join, type DigestEntry, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { walkBlock, type WalkerDeps } from '../../../dist/qa/walker.js';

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

function android(): Screen {
  const nodes = FORM.nodes.map(
    ({ presence: _, rect, ...node }): NativeNode => ({
      ...node,
      ref: `@e${node.index}`,
      rect: box(rect),
      hittable: node.enabled && node.visibleToUser && node.type !== 'Keyboard',
    }),
  );
  const seen = FORM.nodes.map((node) => node.presence);
  const presence: NativePresence = {
    source: 'android-a11y-live',
    pointScale: FORM.pointScale,
    nodes: seen,
  };
  return screenOf(nodes, [], presence, true);
}

// The device keeps showing one screen, and no line here may send it anything.
async function walked(
  line: string,
  shown: { wait: Screen; full: Screen },
  extra: Partial<WalkerDeps> = {},
  privacy?: ObservedPrivacy,
) {
  let clock = 0;
  const text = (reason: Parameters<typeof renderReason>[0]) => renderReason(reason, (s) => s);
  const never = (action: string) => async () => assert.fail(`${action} was sent`);
  const deps: WalkerDeps = {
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
  const { block, failure, rows } = await walkBlock(
    parsePlan(`${line}\n`).blocks![0],
    deps,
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

function namesTheKeyboard(result: Walked, what: 'text' | 'element') {
  const { outcome, subreason, next } = result;
  assert.deepEqual(
    { outcome, subreason, next },
    {
      outcome: 'fail',
      subreason: 'keyboard-covered',
      next: `The keyboard covers this ${what}. Wait on the field or on text above the keyboard, or dismiss the keyboard with an in-app control first.`,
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

test('iOS names the keyboard over a note in the strip it draws above the frame iOS reports', async () => {
  // The keyboard is drawn from y 566 and reported from 583; the note's centre comes to 574.
  const shown = profileWith((rows) => moved(rows, 25, 'profile-note-0', 'Ready for the demo'));
  namesTheKeyboard(await walked('1. Wait for "Ready for the demo" to appear', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "profile-note-0" to appear', shown), 'element');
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

test('iOS names the keyboard over a button at the bottom edge of the screen', async () => {
  // iOS draws the row with the globe and the microphone there, below the frame it reports for the keyboard.
  const shown = profileWith((rows) => moved(rows, 90, 'quick-add-fab', 'Quick add'));
  namesTheKeyboard(await walked('✓ "Quick add"', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Quick add" to appear', shown), 'text');
});

test('iOS names the keyboard over a button that has no testID', async () => {
  // React's entry for it can then be matched only by label, which the bare view around it repeats.
  const shown = profileWith((rows) =>
    rows.map(
      ([parent, type, testID, ...row]): Row => [
        parent,
        type,
        testID === 'quick-add-fab' ? null : testID,
        ...row,
      ],
    ),
  );
  namesTheKeyboard(await walked('✓ "Quick add"', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Quick add" to appear', shown), 'text');
});

// The same screen once the keyboard has closed.
const closed = (read: 'wait' | 'full'): Screen => {
  const rows = PROFILE[read];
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
const keyboardClosed = { wait: closed('wait'), full: closed('full') };

test('iOS still passes on those targets once the keyboard is gone', async () => {
  for (const [line] of covered) {
    const { outcome, seen } = await walked(line, keyboardClosed);
    assert.equal(outcome, 'pass', `${line}: ${seen}`);
  }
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
  const later: [Promise<Walked>, 'text' | 'element'][] = [
    [walked('1. Wait for "tab-tasks" to appear\n✓ "1 note"', profile), 'element'],
    [walked('✓ "Tasks, tab, 3 of 4"\n✓ "1 note"', profile), 'text'],
    [walked(`${FIELD}\n2. Tap "qa-kb-input-1"`, form, { platform: 'android' }), 'element'],
  ];
  for (const [result, what] of later) {
    const read = await result;
    namesTheKeyboard(read, what);
    // Nothing was in front to dismiss.
    assert.doesNotMatch(read.seen, /an app screen is in front/);
  }
});

test('Android names the keyboard over a field a Wait names by its testID', async () => {
  namesTheKeyboard(await walked(FIELD, form, { platform: 'android' }), 'element');
});

test('Android names the keyboard when the configured login block could not be loaded', async () => {
  const login = { marker: { id: 'qa-kb-input-1' } };
  const result = await walked(FIELD, form, { platform: 'android', login });
  namesTheKeyboard(result, 'element');
  assert.match(result.seen, /the login block did not pass/);
});

test('Android blames a login block that ran and failed, not the keyboard', async () => {
  const [block] = parsePlan('### Login\n✓ "Welcome back"\n').blocks!;
  const login = { marker: { id: 'qa-kb-input-1' }, block };
  const result = await walked(FIELD, form, { platform: 'android', login });
  assert.equal(result.outcome, 'fail');
  assert.match(result.seen, /the login block did not pass/);
  assert.notEqual(result.subreason, 'keyboard-covered', result.seen);
});
