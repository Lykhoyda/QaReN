// QARE-1752: a quoted Wait on the line directly after a Tap also counts the readings taken after the Tap
// was sent. It passes on them only when the words were nowhere on the old screen, one of those readings
// showed them, and the Wait's own complete reading no longer lists them; its row then says when.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import type { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import type { DigestEntry, Screen } from '../../../dist/qa/screen.js';
import {
  androidDialog,
  iosDialog,
  keyboard,
  list,
  MAIL_LINE,
  node,
  phone,
  save,
  screens,
  toast,
  TOAST_ID,
  walkAfterTap,
  WORDS,
  type Story,
} from './early-wait-fixtures.ts';

const SEEN = /^seen \d+\.\d s after the Tap was sent; no longer seen when this step looked$/;
const text = { text: WORDS };

const during =
  (from: number, to: number, on: () => Screen = screens.open, off: () => Screen = screens.gone) =>
  (age: number): Screen =>
    age >= from && age < to ? on() : off();
// The settle reads of a two-second message, then what the Wait's own reading holds.
const then = (late: () => Screen, early: () => Screen = screens.open): Story['after'] =>
  during(0, 1_700, early, late);
const ONLY_EFFECT = [() => phone([save, toast()]), () => phone([save])] as const;

type Walked = Awaited<ReturnType<typeof walkAfterTap>>;
function passedEarly(w: Walked, line = 2): NonNullable<ReturnType<Walked['row']>> {
  assert.equal(w.ledger.verdict, 'PASS', JSON.stringify(w.ledger.failure));
  const row = w.row(line)!;
  assert.equal(row.outcome, 'pass');
  assert.match(row.reason ?? '', SEEN);
  assert.equal(w.sends(), 1);
  return row;
}
function failedAt(w: Walked, line: number, verdict = 'FAIL'): void {
  assert.equal(w.ledger.verdict, verdict);
  assert.equal(w.ledger.steps.at(-1)!.line, line, JSON.stringify(w.ledger.failure));
  assert.doesNotMatch(JSON.stringify(w.ledger), /no longer seen when this step looked/);
  assert.equal(w.sends(), 1);
}

test('R1: a two-second message on a busy screen passes the Wait and its row says when it was seen', async () => {
  let coverAsked = 0;
  const cover = async (): Promise<never> => {
    coverAsked += 1;
    throw new Error('the words are gone, so no cover is read');
  };
  const w = await walkAfterTap({
    after: during(0, 2_000),
    setup: (deps) => {
      deps.coverReads = { layout: cover, everyView: cover };
    },
  });
  assert.equal(w.ledger.verdict, 'PASS', JSON.stringify(w.ledger.failure));
  const row = w.row(2)!;
  assert.equal(
    row.reason,
    'seen 0.8 s after the Tap was sent; no longer seen when this step looked',
  );
  assert.deepEqual(row.selector, text);
  assert.equal(row.coverUnproven, 'unchecked');
  assert.equal(coverAsked, 0);
  // Before the Tap, after it, and one look by the Wait: no poll and no added read.
  assert.equal(w.captures.length, 3);
});

test('R2: a message that is the only effect of the Tap also proves the Tap', async () => {
  const w = await walkAfterTap({ after: during(0, 2_000, ...ONLY_EFFECT) });
  passedEarly(w);
  assert.equal(w.row(1)!.outcome, 'pass');
});

// The scroll view around the button takes the first touch while the keyboard is open.
for (const closesFirst of [true, false])
  test(`R2: a brief message while the keyboard closes ${closesFirst ? 'before' : 'at'} the Tap still counts, and proves the Tap only ${closesFirst ? 'there' : 'as unverified'}`, async () => {
    const button = {
      testID: 'save',
      text: 'Save reminder',
      role: 'button',
      firstTouch: 'scroll-view',
    } as const;
    let open = true;
    const w = await walkAfterTap({
      before: () => phone(open ? [save, keyboard] : [save], [button]),
      after: during(0, 2_000, ...ONLY_EFFECT),
      setup: (deps) => {
        if (closesFirst)
          deps.dismissKeyboard = async (context) => {
            context.authorize();
            open = false;
            return 'js';
          };
      },
    });
    passedEarly(w);
    const tap = w.row(1)!;
    assert.deepEqual(
      [tap.outcome, tap.firstTouchTaken === true, tap.unverifiedPress === true],
      ['pass', closesFirst, !closesFirst],
    );
  });

for (const [name, after, at] of [
  ["R3: a message that only the Tap's own next reading lists", during(1_800, 2_400), 'seen 2.4 s'],
  [
    'R4: an only effect that the late reads of an unproven Tap list',
    during(2_500, 4_600, ...ONLY_EFFECT),
    'seen 3.1 s',
  ],
] as const)
  test(name, async () => {
    const row = passedEarly(await walkAfterTap({ after }));
    assert.ok(row.reason!.startsWith(at), row.reason);
  });

for (const [exact, plan, selector] of [
  ['text', WORDS, text],
  ['id', TOAST_ID, { id: TOAST_ID }],
] as const)
  test(`R5: a saved Wait replayed by ${exact} counts the message`, async () => {
    const w = await walkAfterTap({
      after: during(0, 2_000),
      plan: `1. Tap "save"\n2. Wait for "${plan}" to appear`,
      exact,
    });
    assert.deepEqual(passedEarly(w).selector, selector);
  });

const TWO_BLOCKS = `### One\n1. Tap "save"\n### Two\n1. Wait for "${WORDS}" to appear`;

test('R6: a Wait that opens the next block counts the message', async () => {
  passedEarly(await walkAfterTap({ after: during(0, 2_000), plan: TWO_BLOCKS }), 4);
});

test('R6: both blocks replayed from the store count the message without a new walk', async () => {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'wait-after-tap-'));
  mkdirSync(joinPath(appRoot, '.qaren'));
  const store = { appRoot, platform: 'ios', appId: 'com.example.app' } as const;
  const seed = await walkAfterTap({ after: screens.open, plan: TWO_BLOCKS }, store);
  assert.equal(seed.ledger.verdict, 'PASS', JSON.stringify(seed.ledger.failure));
  assert.equal(seed.ledger.blocksWritten?.length, 2, JSON.stringify(seed.ledger.blocks));
  const w = await walkAfterTap({ after: during(0, 2_000), plan: TWO_BLOCKS }, store);
  passedEarly(w, 4);
  assert.equal(w.ledger.path, 'replay');
});

// The first run saves the message's testID for a Wait that quotes its words.
async function replayById(story: Story): Promise<Walked> {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'wait-after-tap-'));
  mkdirSync(joinPath(appRoot, '.qaren'));
  const store = { appRoot, platform: 'ios', appId: 'com.example.app' } as const;
  const seed = await walkAfterTap({ after: screens.open }, store);
  assert.equal(seed.ledger.verdict, 'PASS', JSON.stringify(seed.ledger.failure));
  assert.deepEqual(seed.row(2)!.selector, { id: TOAST_ID });
  return walkAfterTap(story, store);
}
const otherWords = (label: string) => toast({ label });

// The bug: a replay looked only for the saved testID, so it passed on whatever words that element showed.
test('G11: other words that stay in the saved element fail the replayed Wait as they fail a walk', async () => {
  const story = { after: () => phone([list, otherWords('Reminder not saved')]) };
  const [replayed, walked] = [await replayById(story), await walkAfterTap(story)];
  failedAt(replayed, 2);
  assert.match(JSON.stringify(replayed.ledger.failure!.seen), /did not appear within 15s/);
  assert.deepEqual(replayed.ledger.failure, walked.ledger.failure);
  assert.equal(replayed.ledger.path, 'replay');
  assert.deepEqual(replayed.ledger.blocksWritten, []);
});

test('G10: a brief message with other words in the saved element does not pass the replayed Wait', async () => {
  const failed = () => phone([list, otherWords('Reminder not saved')]);
  failedAt(await replayById({ after: then(screens.gone, failed) }), 2);
});

test('R8: the words count on replay when the saved element held other words before the Tap', async () => {
  const w = await replayById({
    before: () => phone([save, otherWords('No reminder yet')]),
    after: then(screens.gone),
  });
  assert.deepEqual(passedEarly(w).selector, { id: TOAST_ID });
  assert.equal(w.ledger.path, 'replay');
});

test('G10: words still listed under the keyboard in another element do not count as gone on replay', async () => {
  const moved = () => phone([list, toast({ identifier: 'reminder-banner' }), keyboard]);
  failedAt(await replayById({ after: then(moved) }), 2);
});

for (const [name, late, plan, exact] of [
  ['the words went off screen but are still listed', screens.slidOff],
  [
    'the words went off screen but are still listed, in a text replay',
    screens.slidOff,
    WORDS,
    'text',
  ],
  ['only part of a longer text is left', screens.longerText],
  ['the named testID stays mounted in React only', screens.onlyInReact, TOAST_ID],
  ['a field line has gone', screens.gone, MAIL_LINE],
] as const)
  test(`R7: ${name}: the Wait passes and says so`, async () => {
    const w = await walkAfterTap({
      after: then(late, plan === MAIL_LINE ? screens.mailOpen : screens.open),
      plan: `1. Tap "save"\n2. Wait for "${plan ?? WORDS}" to appear`,
      exact,
    });
    passedEarly(w);
  });

test('R7: words first listed under the keyboard and gone while the Wait polls pass then', async () => {
  const w = await walkAfterTap({
    after: (age) =>
      age < 1_700
        ? screens.open()
        : age < 6_000
          ? screens.underKeyboard()
          : phone([list, keyboard]),
  });
  passedEarly(w);
  assert.ok(w.captures.at(-1)! >= 6_000, String(w.captures));
});

for (const [name, story] of [
  ['old words that leave after the Tap', { after: during(0, 500) }],
  ['old words, then a new message with the same words', { after: during(200, 1_700) }],
] as const)
  test(`G1: ${name} do not pass the Wait`, async () => {
    failedAt(await walkAfterTap({ before: () => phone([save, toast()]), ...(story as Story) }), 2);
  });

for (const [name, story] of [
  ['lists the words', { presend: () => phone([save, toast()]) }],
  ['lists the words under the keyboard', { presend: () => phone([save, toast(), keyboard]) }],
] as const)
  test(`G2: a reading before the send that ${name} is the old screen`, async () => {
    failedAt(await walkAfterTap({ after: then(screens.gone), ...story }), 2);
  });

// Drawn on the old screen, though the phone's list left the words out. React's part of the same reading held them.
const control = (label?: string) =>
  node('Button', label, { x: 21, y: 500, width: 200, height: 44 }, { identifier: 'open' });
const heldByReact: Record<string, DigestEntry> = {
  'as the text of a control with a label of its own': {
    role: 'button',
    testID: 'open',
    label: 'Open',
    text: WORDS,
  },
  // `Reminder set for 9:{'00'}`: the app joins the parts of a text with a space.
  'as a text built from parts': {
    role: 'button',
    testID: 'open',
    label: 'Open',
    text: 'Reminder set for 9: 00',
  },
  'as the placeholder of an empty field': {
    role: 'textinput',
    testID: 'open',
    placeholder: WORDS,
  },
  'in a control hidden from accessibility': { role: 'button', text: WORDS, hidden: true },
};
for (const [name, entry] of Object.entries(heldByReact))
  test(`G10: words React held before the Tap ${name} are not new`, async () => {
    const before = () => phone([save, control(entry.label)], [entry]);
    assert.doesNotMatch(JSON.stringify(before().elements.map((e) => e.label)), new RegExp(WORDS));
    failedAt(await walkAfterTap({ before, after: then(screens.gone) }), 2);
  });

test('G10: other words React held before the Tap do not stop the early pass', async () => {
  const entry = { role: 'button', testID: `${WORDS} row`, label: 'Open', text: 'Reminder' };
  const before = () => phone([save, control('Open')], [entry]);
  passedEarly(await walkAfterTap({ before, after: then(screens.gone) }));
});

test('G2: a reading before the send without the words does not stop the early pass', async () => {
  passedEarly(await walkAfterTap({ after: then(screens.gone), presend: () => phone([save]) }));
});

test("G3: words still on screen pass by the Wait's own reading, without the sentence", async () => {
  const w = await walkAfterTap({ after: screens.open });
  assert.equal(w.ledger.verdict, 'PASS', JSON.stringify(w.ledger.failure));
  assert.equal(w.row(2)!.reason, undefined);
});

test("G4: a dev error in the Wait's own reading does not count as gone", async () => {
  failedAt(await walkAfterTap({ after: then(screens.devError) }), 2);
});

// The README: an early reading with an alert in front is not used.
test("G6: words in the app's own iOS alert, closed before the Wait looks, do not pass the Wait", async () => {
  failedAt(await walkAfterTap({ after: during(1_800, 2_400, () => iosDialog(WORDS)) }), 2);
});

test("G6: words in the app's own Android dialog, closed before the Wait looks, do not pass the Wait", async () => {
  const dialog = await androidDialog(WORDS);
  failedAt(await walkAfterTap({ after: during(0, 1_700, () => dialog), android: true }), 2);
});

// Only the iOS runner counts open alerts.
test('G6: words in Android readings, which carry no count of open alerts, pass the Wait', async () => {
  const uncounted = (screen: Screen): Screen => {
    delete screen.noAlertOpen;
    return screen;
  };
  passedEarly(
    await walkAfterTap({
      before: () => uncounted(phone([save])),
      after: during(
        0,
        1_700,
        () => uncounted(screens.open()),
        () => uncounted(screens.gone()),
      ),
      android: true,
    }),
  );
});

test('G6: words an Android dialog may have covered before the Tap are not new', async () => {
  const dialog = await androidDialog('Heads up');
  failedAt(
    await walkAfterTap({
      before: () => dialog,
      after: during(0, 1_700),
      plan: `1. Tap "button1"\n2. Wait for "${WORDS}" to appear`,
      android: true,
    }),
    2,
  );
});

test('G6: a message still counts when an Android dialog with other words follows it', async () => {
  const dialog = await androidDialog('Heads up');
  passedEarly(await walkAfterTap({ after: then(() => dialog), android: true }));
});

test('G5: a step between gets no early reading', async () => {
  const plan = `1. Tap "save"\n2. Wait for "Reminders"\n3. Wait for "${WORDS}" to appear`;
  failedAt(await walkAfterTap({ after: during(0, 2_000), plan }), 3);
});

// The message is the Tap's only effect, so an early reading taken for the check would pass the Tap.
test('G5: a check on the next line gets no early reading', async () => {
  const plan = `1. Tap "save"\n✓ "${WORDS}"`;
  failedAt(await walkAfterTap({ after: during(0, 2_000, ...ONLY_EFFECT), plan }), 1);
});

test('G11: only a Tap directly before a quoted Wait asks for more settle readings', async () => {
  const asked = async (plan: string): Promise<unknown> => {
    let watched: unknown;
    await walkAfterTap({
      plan,
      after: screens.gone,
      setup: (deps) => {
        const press = deps.press!;
        deps.press = async (ref, context, ...rest) => {
          watched = (context as QaDispatchContext).settleReadsWatched;
          return press(ref, context, ...rest);
        };
      },
    });
    return watched;
  };
  const wait = `Wait for "${WORDS}" to appear`;
  assert.equal(await asked(`1. Tap "save"\n2. ${wait}`), true);
  assert.equal(await asked('1. Tap "save"'), false);
  assert.equal(await asked(`1. Tap "save"\n✓ "Reminders"\n2. ${wait}`), false);
});

test('G7: a dead Tap still fails at the Tap', async () => {
  failedAt(await walkAfterTap({ after: () => phone([save]) }), 1);
});

test('G7: words that never come still fail at the Wait', async () => {
  failedAt(await walkAfterTap({ after: screens.gone }), 2);
});

test('G7: a longer text that holds the words does not pass the Wait', async () => {
  failedAt(await walkAfterTap({ after: during(0, 2_000, screens.longerText) }), 2);
});

test('G7: a message does not prove a selection control that stayed as it was', async () => {
  const chips = [
    node('ScrollView', undefined, { x: 0, y: 290, width: 402, height: 64 }),
    ...['Male', 'Female'].map((label, i) =>
      node(
        'Button',
        label,
        { x: 20 + i * 180, y: 300, width: 160, height: 44 },
        {
          identifier: `gender_${i}`,
          depth: 3,
          parentIndex: 2,
          ...(i === 1 ? { selected: true } : {}),
        },
      ),
    ),
  ];
  failedAt(
    await walkAfterTap({
      before: () => phone(chips),
      after: during(
        0,
        2_000,
        () => phone([...chips, toast()]),
        () => phone(chips),
      ),
      plan: `1. Tap "gender_0"\n2. Wait for "${WORDS}" to appear`,
    }),
    1,
    'REFUSED',
  );
});

test('G8: a withheld walk stores only the words of the plan', async () => {
  const privacy = new ObservedPrivacy();
  privacy.withholdScreens({ cause: 'run-policy', pictures: true });
  const w = await walkAfterTap({
    after: during(0, 2_000),
    setup: (deps) => {
      deps.privacy = privacy;
    },
  });
  assert.equal(privacy.screensWithheld, true);
  const row = passedEarly(w);
  assert.deepEqual(row.selector, text);
  assert.doesNotMatch(JSON.stringify(w.ledger), new RegExp(TOAST_ID));
});

test('G8: a testID the plan did not name is not stored; the one it names is', async () => {
  const byText = await walkAfterTap({ after: during(0, 2_000) });
  assert.deepEqual(passedEarly(byText).selector, text);
  assert.doesNotMatch(JSON.stringify(byText.ledger), new RegExp(TOAST_ID));
  const byId = await walkAfterTap({
    after: during(0, 2_000),
    plan: `1. Tap "save"\n2. Wait for "${TOAST_ID}" to appear`,
  });
  assert.deepEqual(passedEarly(byId).selector, { id: TOAST_ID });
});

interface Covered {
  late: () => Screen;
  early?: () => Screen;
  plan?: string;
  exact?: 'text';
  android?: boolean;
}
const covered: Record<string, Covered> = {
  'under the keyboard': { late: screens.underKeyboard },
  'under a native view': { late: screens.underView },
  'behind an app alert': { late: screens.behindAlert },
  'as unresolved text': { late: screens.unresolved },
};
const stillListed: Record<string, Covered> = {
  ...covered,
  ...Object.fromEntries(
    Object.entries(covered).map(([name, c]) => [
      `${name}, in a text replay`,
      { ...c, exact: 'text' },
    ]),
  ),
  'under the keyboard, named by testID': { late: screens.underKeyboard, plan: TOAST_ID },
  'as a tall element behind an app alert, named by testID': {
    early: screens.tallOpen,
    late: screens.tallBehindAlert,
    plan: TOAST_ID,
  },
  'as an input whose place is unknown, named by testID': {
    early: screens.fieldOpen,
    late: screens.fieldPlaceUnknown,
    plan: TOAST_ID,
  },
  'as a field line under the keyboard': {
    early: screens.mailOpen,
    late: screens.mailUnderKeyboard,
    plan: MAIL_LINE,
  },
  'hidden in place on Android': { late: screens.hiddenInPlace, android: true },
};
for (const [name, c] of Object.entries(stillListed))
  test(`G9: words still listed ${name} never pass early`, async () => {
    failedAt(
      await walkAfterTap({
        after: then(c.late, c.early),
        plan: `1. Tap "save"\n2. Wait for "${c.plan ?? WORDS}" to appear`,
        exact: c.exact,
        android: c.android,
      }),
      2,
    );
  });
