import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { NativePresence } from '../../../dist/qa/native-presence.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { INPUT_SCREEN_TEXT_WITHHELD, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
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

// Neither reading carries React hosts, so both screens say React had none to report.
function screenOf(nodes: NativeNode[], presence: NativePresence, keyboardVisible: boolean): Screen {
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
  const coverage = { native: 'complete', react: 'complete' } as const;
  return { ...join(nodes, [], 'app', coverage, react, presence), keyboardVisible };
}

const box = ([x, y, width, height]: Frame) => ({ x, y, width, height });

function ios(rows: Row[], keyboardVisible = true): Screen {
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
  const seen = nodes.map(() => ({ status: 'observed', labelSource: 'direct' }) as const);
  return screenOf(nodes, { source: 'xcui-live', nodes: seen }, keyboardVisible);
}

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
  return screenOf(nodes, presence, true);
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
}

const profile = { wait: ios(PROFILE.wait), full: ios(PROFILE.full) };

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
  // The saved note, recorded just above the keyboard, moved 100 pt down in its list.
  const lower = (rows: Row[]) =>
    ios(
      rows.map(([parent, type, testID, label, frame, hittable]): Row => {
        const note = testID === 'profile-note-0' || label === 'Ready for the demo';
        const [x, y, width, height] = frame;
        return [parent, type, testID, label, [x, note ? y + 100 : y, width, height], hittable];
      }),
    );
  const shown = { wait: lower(PROFILE.wait), full: lower(PROFILE.full) };
  namesTheKeyboard(await walked('✓ "Ready for the demo"', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "Ready for the demo" to appear', shown), 'text');
  namesTheKeyboard(await walked('1. Wait for "profile-note-0" to appear', shown), 'element');
});

test('iOS still passes on those targets once the keyboard is gone', async () => {
  const gone = (rows: Row[]) => {
    const windowOf = (i: number): number =>
      rows[i][1] === 'Window' || rows[i][0] === null ? i : windowOf(rows[i][0]!);
    const windows = [
      windowOf(rows.findIndex(([, type]) => type === 'Keyboard')),
      windowOf(rows.findIndex(([, , testID]) => testID === 'inputView')),
    ];
    // Empty rows in place of the keyboard's windows keep the other rows' parents right.
    return ios(
      rows.map((row, i) =>
        windows.includes(windowOf(i)) ? [row[0], 'Other', null, null, [0, 0, 0, 0], false] : row,
      ),
      false,
    );
  };
  const open = { wait: gone(PROFILE.wait), full: gone(PROFILE.full) };
  for (const [line] of covered) {
    const { outcome, seen } = await walked(line, open);
    assert.equal(outcome, 'pass', `${line}: ${seen}`);
  }
});

test("iOS keeps another reason when a window above the app's shows something over the target", async () => {
  const over = (rows: Row[]): Screen => {
    const windows = rows.length;
    return ios([
      ...rows,
      [0, 'Window', null, null, [0, 0, 402, 874], true],
      [windows, 'Button', 'chat-bubble', 'Chat', [220, 780, 64, 64], true],
    ]);
  };
  const shown = { wait: over(PROFILE.wait), full: over(PROFILE.full) };
  for (const line of ['✓ "Tasks, tab, 3 of 4"', '1. Wait for "tab-tasks" to appear']) {
    const result = await walked(line, shown);
    assert.equal(result.outcome, 'fail');
    assert.notEqual(result.subreason, 'keyboard-covered', result.seen);
    assert.doesNotMatch(result.seen, /the on-screen keyboard covers this/);
  }
});

const form = { wait: android(), full: android() };
const FIELD = '1. Wait for "qa-kb-input-6" to appear';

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
