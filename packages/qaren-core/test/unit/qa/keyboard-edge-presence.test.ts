import '../../helpers/private-tmp.ts';
// A Wait on something shown right above the open iOS keyboard. A real check failed a saved note, whole on screen
// above the keyboard, as "has its centre covered (overlay)"; what the keyboard or the app hides must keep failing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import {
  centreCovered,
  fieldView,
  scrollUntilEvidence,
  targetVisible,
} from '../../../dist/qa/resolve.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';
import { noteScreen, RECORDED, type NoteScreen } from './keyboard-edge-fixtures.ts';

// Runs one plan line on a screen that stays as it is, and lists the readings the line took. The first [cutShort] lists
// of every view come back cut short.
async function check(line: string, shape: NoteScreen = {}, cutShort = 0) {
  const { deps } = walker(
    [],
    scriptedJudge(() => assert.fail('a quoted line is model-free')),
  );
  const readings: string[] = [];
  const shots: string[] = [];
  deps.platform = 'ios';
  deps.screenshot = async (name) => {
    shots.push(name);
    return name;
  };
  deps.captureScreen = async (options) => {
    assert.ok(!options?.platformPresence, 'a slow reading would outlast the line');
    const everyView = options?.everyView === true;
    readings.push(everyView ? 'every view' : 'short');
    const lists = readings.filter((reading) => reading === 'every view').length;
    await deps.sleep(100);
    return noteScreen(everyView, shape, everyView && lists <= cutShort);
  };
  const result = await runPlan(parsePlan(`1. ${line}`).blocks!, deps);
  const { verdict, videoPublication: video, nonStrictPublication: nonStrictVideo } = result;
  return { verdict, seen: result.failure?.seen ?? '', readings, shots, video, nonStrictVideo };
}
const wait = (quoted: string, shape?: NoteScreen) => check(`Wait for "${quoted}" to appear`, shape);
const field = (testID: string, shape?: NoteScreen) =>
  check(`Expect field "${testID}" on screen`, shape);

// A list of suggestions under the screen's field, over the note's centre.
const SUGGESTIONS = [16, 522.67, 300, 40] as const;

const shown: [string, NoteScreen][] = [
  ['in its list', {}],
  ['on a screen without a list', { unlisted: true }],
  ['in a list that ends at the keyboard', { listBottom: 566 }],
  ['in a sideways list one row high', { rowList: true }],
  ['over a button of the screen', { under: ['Button', 'row-like', [180, 536, 42, 26]] }],
  ['over a card that ends under it', { under: ['Other', 'feed-card', [16, 440, 370, 115]] }],
  ['over an untagged card that ends under it', { under: ['Other', null, [16, 440, 370, 115]] }],
  [
    'over a button, on a screen that keeps touches from its content',
    { under: ['Button', 'row-like', [180, 536, 42, 26]], boxOnly: 'app-root' },
  ],
  [
    'with a picture of its own that it keeps touches from',
    { state: 'a picture of its own', boxOnly: 'profile-note-0' },
  ],
  ['that lets touches through itself', { notePassesTouches: 'none' }],
  [
    'under a whole-screen view inside a layer that lets touches through',
    { over: [[0, 0, 402, 874]], barPassesTouches: 'in a layer' },
  ],
  [
    'over a view whose zIndex holds only inside a view with one of its own',
    { raised: { frame: SUGGESTIONS, zIndex: 10, holder: ['RCTView', 0] } },
  ],
  [
    'over a view whose zIndex holds only inside a view React says is a layer',
    { raised: { frame: SUGGESTIONS, zIndex: 10, holder: ['RCTView', undefined, 'own layer'] } },
  ],
  [
    'over a view whose zIndex holds only inside a native one',
    { raised: { frame: SUGGESTIONS, zIndex: 10, holder: ['RCTScrollView'] } },
  ],
];
for (const [where, shape] of shown)
  test(`a Wait passes on a note shown whole above the keyboard ${where}`, async () => {
    const { verdict, seen, readings } = await wait('profile-note-0', shape);
    assert.equal(verdict, 'PASS', seen);
    assert.deepEqual(readings, ['short', 'every view']);
  });

// Thirteen states of the note recorded on the simulator, and what a Wait on it and on its text answers.
const recorded: [keyof typeof RECORDED, 'PASS' | 'FAIL', ('PASS' | 'FAIL')?][] = [
  ['only its text', 'PASS', 'PASS'],
  ['a word of its own with a testID', 'PASS', 'PASS'],
  ['a plain bar over its middle', 'FAIL', 'FAIL'],
  ['a bar with a testID over its middle', 'FAIL', 'FAIL'],
  ['a picture over its middle', 'FAIL', 'FAIL'],
  ['a button over its middle', 'FAIL', 'FAIL'],
  ['a picture of its own', 'PASS', 'PASS'],
  ['a button of its own', 'PASS', 'PASS'],
  ['a field of its own', 'PASS'],
  ['a field of its own with a testID', 'PASS'],
  // iOS lists the shapes an SVG draws, in frames React does not report.
  ['an icon of its own with a testID', 'PASS', 'PASS'],
  ['an icon of its own', 'PASS', 'PASS'],
  ['a view over the whole of it', 'FAIL', 'FAIL'],
];
for (const [state, note, text] of recorded)
  test(`a Wait on a note recorded with ${state}: ${note}${text ? `, on its text: ${text}` : ''}`, async () => {
    assert.equal((await wait('profile-note-0', { state })).verdict, note);
    if (text) assert.equal((await wait('Ready for the demo', { state })).verdict, text);
  });

// The middle of the note's own icon, and the frames of the note and of the list that holds it.
const IN_ICON = [193.7, 542.7, 15, 13] as const;
const NOTE = [16, 529.67, 370, 38] as const;
const NOTE_LIST = [0, 116, 402, 675] as const;
const BAR = [141, 537.67, 120, 18] as const;

// None of these was recorded: each adds to a recorded state one view that hides the middle of the note.
const overOwnDrawing: [string, NoteScreen][] = [
  [
    'its own icon and a view as large as its list that lets touches through',
    {
      state: 'an icon of its own',
      added: {
        hosts: [[-1, 'RCTView', null, NOTE_LIST, 'none']],
        rows: [[0, 'Other', null, null, NOTE_LIST]],
      },
    },
  ],
  [
    'its own icon and a view inside the icon that lets touches through',
    {
      state: 'an icon of its own',
      added: {
        hosts: [[-1, 'RCTView', null, IN_ICON, 'none']],
        rows: [[0, 'Other', null, null, IN_ICON]],
      },
    },
  ],
  [
    'its own icon and a view inside the icon that React does not list',
    { state: 'an icon of its own', added: { rows: [[0, 'Other', null, null, IN_ICON]] } },
  ],
  [
    'its own icon and a view that an animation moved there from where React lists it',
    {
      state: 'an icon of its own',
      added: {
        hosts: [[-1, 'RCTView', 'badge', [300, 200, 15, 13]]],
        rows: [[0, 'Other', 'badge', null, IN_ICON]],
      },
    },
  ],
  [
    'its own picture and a view inside the picture that React does not list',
    { state: 'a picture of its own', added: { rows: [[0, 'Other', null, null, IN_ICON]] } },
  ],
];
for (const [what, shape] of overOwnDrawing)
  test(`a Wait keeps failing on a note under ${what}`, async () => {
    assert.equal((await wait('profile-note-0', shape)).verdict, 'FAIL');
  });

test('a Wait passes on a note its own SVG fills, and fails with a view over that SVG', async () => {
  const filled = (...over: NonNullable<NonNullable<NoteScreen['added']>['rows']>): NoteScreen => ({
    added: {
      hosts: [[0, 'RNSVGSvgView', null, NOTE]],
      rows: [
        [0, 'Other', null, null, NOTE],
        [1, 'Other', null, null, [20, 533, 362, 31]],
        [2, 'Other', null, null, [20, 533, 362, 31]],
        ...over,
      ],
    },
  });
  const open = await wait('profile-note-0', filled());
  assert.equal(open.verdict, 'PASS', open.seen);
  const covered = await wait('profile-note-0', filled([0, 'Other', null, null, BAR]));
  assert.equal(covered.verdict, 'FAIL');
});

test('an Expect field line counts a cover above the keyboard as a Wait does', async () => {
  for (const [state, cover] of [
    ['an icon of its own', 'none'],
    ['an icon of its own with a testID', 'none'],
    ['a plain bar over its middle', 'overlay'],
  ] as const) {
    const { carriers } = fieldView(await noteScreen(true, { state }), 'profile-note-0', 'ios');
    assert.deepEqual(
      carriers.map((carrier) => carrier.cover),
      [cover],
      state,
    );
  }
});

test('a Wait passes on what stands in the middle of the note, the views under it included', async () => {
  for (const [quoted, state] of [
    ['phosphor-react-native-heart-fill', 'an icon of its own'],
    ['own-input', 'a field of its own with a testID'],
    ['own-picture', 'a picture of its own'],
    ['own-button', 'a button of its own'],
  ] as const) {
    const { verdict, seen } = await wait(quoted, { state });
    assert.equal(verdict, 'PASS', `${quoted}: ${seen}`);
  }
});

test("a Wait passes on the label of a row's button though an earlier row's has the same testID", async () => {
  const shape: NoteScreen = { state: 'a button of its own', earlierButton: true };
  const { verdict, seen } = await wait('Share', shape);
  assert.equal(verdict, 'PASS', seen);
});

test("a Wait and an Expect field pass on a button under the list's scroll indicator", async () => {
  // Centred at x 397.5, under both the strip and the thumb inside it.
  const shape: NoteScreen = { inRow: [[389, 536, 17, 26]] };
  for (const line of [wait, field]) {
    const { verdict, seen } = await line('in-row-0', shape);
    assert.equal(verdict, 'PASS', seen);
  }
});

test('a Wait and an Expect field pass on a field with a border', async () => {
  const shape: NoteScreen = { borderedField: [26, 536, 300, 26] };
  for (const line of [wait, field]) {
    const { verdict, seen } = await line('bordered-field', shape);
    assert.equal(verdict, 'PASS', seen);
  }
});

test('a Wait and an Expect field fail on a button behind an app bar above the keyboard', async () => {
  const shape: NoteScreen = { inRow: [[358, 536, 26, 26]], over: [[0, 536, 402, 24]] };
  assert.match((await wait('in-row-0', shape)).seen, /has its centre covered \(overlay\)/);
  assert.match((await field('in-row-0', shape)).seen, /^FIELD_PRESENCE_UNSURE: covered;/);
});

test("a Wait keeps failing on a note's text behind the note's own button", async () => {
  const inRow: NoteScreen['inRow'] = [[180, 536, 42, 26]];
  for (const boxOnly of [undefined, 'profile-note-0'] as const)
    assert.equal((await wait('Ready for the demo', { inRow, boxOnly })).verdict, 'FAIL');
});

test('a Wait keeps failing on a button React does not list, behind a backdrop', async () => {
  const shape: NoteScreen = { nativeButton: [26, 535, 175, 28], backdrop: 'holding a text' };
  assert.equal((await wait('Week', shape)).verdict, 'FAIL');
});

test("a Wait passes on an alert's button above the keyboard, over the app's own bar and backdrop", async () => {
  const { verdict, seen } = await wait('OK', {
    alertButton: [57, 514, 288, 48],
    over: [[0, 520, 402, 40]],
    backdrop: 'empty',
  });
  assert.equal(verdict, 'PASS', seen);
});

test("a Wait keeps failing on an alert's button behind the drawn top of the keyboard", async () => {
  // Centre at y 574, as for the note below.
  assert.equal((await wait('OK', { alertButton: [57, 550, 288, 48] })).verdict, 'FAIL');
});

test("a Tap or a scroll still keeps that note clear of the keyboard's edge", async () => {
  for (const shape of [{}, { unlisted: true }, { state: 'an icon of its own' }] as const) {
    const screen = await noteScreen(true, shape);
    const note = screen.elements.find((e) => e.testID === 'profile-note-0')!;
    assert.equal(centreCovered(note, screen), true);
    for (const quoted of ['profile-note-0', 'Ready for the demo'])
      assert.notEqual(scrollUntilEvidence({ quoted, phrase: quoted }, screen), 'pass');
  }
});

const hidden: [string, NoteScreen][] = [
  // Centre at y 574, under the keyboard's drawn background but above its Keyboard element.
  ['behind the drawn top of the keyboard', { noteY: 555 }],
  ['behind a taller keyboard, in a list that starts there', { drawnTop: 520, listTop: 525 }],
  ['behind the keys', { noteY: 600 }],
  ['behind an app bar resting on the keyboard', { over: [[0, 536, 402, 30]] }],
  ['behind an app bar floating above the keyboard', { over: [[0, 536, 402, 24]] }],
  ['behind a small app button', { over: [[180, 536, 42, 26]] }],
  ['behind an app bar, with no list around it', { unlisted: true, over: [[0, 520, 402, 46]] }],
  ['behind an app bar over its whole one-row list', { rowList: true, over: [[0, 520, 402, 46]] }],
  [
    'behind a bar over its whole one-row list that lets touches through',
    { rowList: true, over: [[0, 520, 402, 46]], barPassesTouches: 'none' },
  ],
  [
    'behind an app bar over its whole short list',
    { listTop: 525, listBottom: 566, over: [[0, 520, 402, 46]] },
  ],
  ['behind a small button, with no list', { unlisted: true, over: [[180, 536, 42, 26]] }],
  ['behind a thin bar, with no list', { unlisted: true, over: [[16, 536, 370, 24]] }],
  ['behind a small button floating over its list', { floating: [180, 536, 42, 26] }],
  ['behind an unnamed bar iOS lists before it', { earlyBar: [0, 520, 402, 30] }],
  [
    'behind an unnamed bar iOS lists before it that lets touches through',
    { earlyBar: [0, 520, 402, 30], barPassesTouches: 'none' },
  ],
  [
    'behind such a bar whose content alone takes touches',
    { earlyBar: [0, 520, 402, 30], barPassesTouches: 'box-none' },
  ],
  [
    'behind such a bar inside a layer that lets touches through',
    { earlyBar: [141, 537.67, 120, 18], barPassesTouches: 'in a layer' },
  ],
  [
    'behind such a bar as large as the card under both',
    {
      under: ['Other', null, [16, 440, 370, 115]],
      earlyBar: [16, 440, 370, 115],
      barPassesTouches: 'none',
    },
  ],
  [
    'behind an app bar, on a screen that keeps touches from its content',
    { over: [[0, 536, 402, 24]], boxOnly: 'app-root' },
  ],
  [
    'behind an unnamed bar iOS lists before it, on such a screen',
    { earlyBar: [0, 520, 402, 30], boxOnly: 'app-root' },
  ],
  ['behind a backdrop over the whole of such a screen', { backdrop: 'empty', boxOnly: 'app-root' }],
  ['behind an unnamed bar as large as its text', { earlyBar: [26.33, 540, 349, 17] }],
  ['behind a toolbar docked to the keyboard', { docked: [[0, 536, 402, 30]] }],
  ['behind a backdrop over the whole screen', { backdrop: 'empty' }],
  ['behind such a backdrop that React did not measure', { backdrop: 'unmeasured' }],
  ['behind a backdrop with a text of its own over the note', { backdrop: 'holding a text' }],
  [
    'behind a backdrop with a padded wrapper over the note',
    { backdrop: 'holding a padded wrapper' },
  ],
  // React Native draws these over the note, though the plain view that holds them stands before it.
  [
    'behind suggestions with a zIndex',
    { raised: { frame: SUGGESTIONS, zIndex: 10, holder: ['RCTView'] } },
  ],
  [
    'behind suggestions with a zIndex that hold the note whole',
    { raised: { frame: [16, 522.67, 370, 60], zIndex: 10, holder: ['RCTView'] } },
  ],
  [
    'behind suggestions whose zIndex the capture could not read',
    { raised: { frame: SUGGESTIONS, zIndex: 'unread', holder: ['RCTView'] } },
  ],
  [
    'behind suggestions with a zIndex, though a static view with one holds them',
    { raised: { frame: SUGGESTIONS, zIndex: 10, holder: ['RCTView', 0, 'static'] } },
  ],
  [
    'with the position static, behind a button that stands before it',
    { notePosition: 'static', under: ['Button', 'row-like', [180, 536, 42, 26]] },
  ],
  ['behind an app modal that stands before the screen', { front: 'modal' }],
  ['behind a view of a second React root', { front: 'root' }],
  ['with a zIndex that puts it behind its own card', { noteZIndex: -1 }],
  ['where React does not tell a backdrop from its see-through layers', { noReact: true }],
  ['above a keyboard whose drawn top the capture lacks', { bareKeyboard: true }],
];
for (const [where, shape] of hidden)
  test(`a Wait keeps failing on a note ${where}`, async () => {
    assert.equal((await wait('profile-note-0', shape)).verdict, 'FAIL');
    assert.equal((await wait('Ready for the demo', shape)).verdict, 'FAIL');
  });

test('an ordinary reading never shows the note uncovered, even with what React knows', async () => {
  // The short reading leaves this bar out, and React sends the touch through it.
  const shape: NoteScreen = { earlyBar: [0, 520, 402, 30], barPassesTouches: 'none' };
  const { reactHostEvidence } = await noteScreen(true, shape);
  const short = { ...(await noteScreen(false, shape)), reactHostEvidence };
  assert.equal(targetVisible({ quoted: 'profile-note-0', phrase: 'profile-note-0' }, short), false);
});

test('a Wait keeps failing above the keyboard while the list of every view is cut short', async () => {
  const { verdict, readings } = await check('Wait for "profile-note-0" to appear', {}, Infinity);
  assert.equal(verdict, 'FAIL');
  assert.ok(readings.filter((reading) => reading === 'short').length > 1);
});

// The bug: after a list cut short, the run still took pictures and offered its video, though nothing showed that no
// private input was on screen.
for (const [line, shape] of [
  ['Wait for "profile-note-0" to appear', {}],
  ['Expect field "bordered-field" on screen', { borderedField: [26, 536, 300, 26] }],
] as const)
  test(`${line}: a list of every view cut short withholds later pictures and the video`, async () => {
    const lines = `${line}\n2. Wait for "profile-notes-save" to appear`;
    const whole = await check(lines, shape);
    assert.equal(whole.verdict, 'PASS', whole.seen);
    assert.match(whole.shots.at(-1) ?? '', /line2/);
    assert.equal(whole.video, 'eligible');
    const cut = await check(lines, shape, 1);
    assert.equal(cut.verdict, 'PASS', cut.seen);
    assert.deepEqual(cut.readings, ['short', 'every view', 'short', 'every view', 'short']);
    assert.deepEqual(cut.shots, []);
    assert.equal(cut.video, 'unknown');
    assert.equal(cut.nonStrictVideo, undefined);
  });

test('a Wait or an Expect field for something clear of the keyboard, or not there, lists no more views', async () => {
  assert.deepEqual((await wait('profile-notes-save')).readings, ['short']);
  assert.deepEqual((await field('profile-notes-input')).readings, ['short']);
  for (const { verdict, readings } of [
    // The Save view is no field, wherever it stands.
    await field('profile-notes-save'),
    await wait('profile-note-9'),
    await field('profile-note-9'),
  ]) {
    assert.equal(verdict, 'FAIL');
    assert.ok(!readings.includes('every view'));
  }
});
