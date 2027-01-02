// The asked behavior: a quoted Wait that fails although a read showed its words inside a longer text says so,
// names no edit, and QaReN takes no extra picture for it on either platform. The whole-text rule and the
// Wait's reads stay as they were.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import {
  list,
  LOW,
  node,
  phone,
  save,
  screens,
  walkAfterTap,
  WORDS,
  type Story,
} from './early-wait-fixtures.ts';

const PART = 'Reminder set for';
const plan = `1. Tap "save"\n2. Wait for "${PART}" to appear`;
const SAID = /a read showed the quoted words inside a longer text/;

// Long enough that the Wait's own first reading lists it, and gone well before the Wait gives up.
const shownFor =
  (until = 5_000) =>
  (age: number): Screen =>
    age < until ? screens.open() : screens.gone();

async function walk(story: Story) {
  const names: string[] = [];
  const w = await walkAfterTap({
    plan,
    android: true,
    ...story,
    setup: (deps) => {
      deps.screenshot = async (name) => {
        names.push(name);
        return name;
      };
      story.setup?.(deps);
    },
  });
  return { ...w, failure: w.ledger.failure!, names };
}

test('a Wait whose words showed inside a longer text says so', async () => {
  const w = await walk({ after: shownFor() });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, /^VISIBILITY_UNSURE: ITEM_DEADLINE_EXCEEDED/);
  assert.match(w.failure.seen, SAID);
});

test('words that stay inside a longer text still fail the Wait, and a whole quote passes', async () => {
  const part = await walk({ after: screens.open });
  assert.equal(part.ledger.verdict, 'FAIL');
  assert.match(part.failure.seen, SAID);
  const whole = await walk({ plan: undefined, after: screens.open });
  assert.equal(whole.ledger.verdict, 'PASS', JSON.stringify(whole.ledger.failure));
});

test('a Wait whose words never showed keeps the old wording', async () => {
  const w = await walk({ after: screens.gone });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.doesNotMatch(JSON.stringify(w.ledger), SAID);
});

for (const [platform, android] of [
  ['an Android', true],
  ['an iOS', false],
] as const)
  test(`${platform} Wait that says so takes no extra picture, and its reads stay as they were`, async () => {
    const after = (text: string) => (age: number) =>
      age < 5_000 ? phone([node('StaticText', text, save.rect!)]) : screens.gone();
    const w = await walk({ android, after: after(WORDS) });
    const never = await walk({ android, after: after('Saved at nine') });
    assert.match(w.failure.seen, SAID);
    assert.equal(w.failure.screenshot, w.row(2)!.screenshot);
    assert.deepEqual(w.names, never.names);
    assert.deepEqual(w.captures, never.captures);
  });

// The message is fixed text: nothing of the longer label may ride along with it, in the ledger or the stream.
test('a protected rest of the longer text stays out of the message, the ledger and the stream', async () => {
  const secret = 'zz-synthetic-7731';
  const w = await walk({
    after: () => phone([node('StaticText', `${PART} ${secret}`, save.rect!)]),
    setup: (deps) => {
      deps.privacy = new ObservedPrivacy([secret]);
    },
  });
  assert.match(w.failure.seen, SAID);
  assert.ok(w.rows.some((row) => row.line === 2 && row.outcome === 'fail'));
  assert.ok(!JSON.stringify(w.ledger).includes(secret), JSON.stringify(w.ledger));
  assert.ok(!JSON.stringify(w.rows).includes(secret), JSON.stringify(w.rows));
  assert.doesNotMatch(JSON.stringify(w.rows), SAID);
});

// The sentence rests only on words the app shows as one text. A field's `name: value` line and the label QaReN
// joins from a header's texts are QaReN's own wording, and a text field gives no sentence at all.
const field = (extra: Partial<NativeNode>, label?: string): Screen =>
  phone([list, node('TextField', label, LOW, extra)]);

// An Android header with no label of its own: QaReN names it from its texts, joined by a comma.
function header(): Screen {
  const at = { x: 0, y: 0, width: 402, height: 874 };
  const text = (label: string, x: number) =>
    node('android.widget.TextView', label, { ...LOW, x, width: 100 }, { depth: 3, parentIndex: 2 });
  const nodes = [
    node('Application', undefined, at, { depth: 0, parentIndex: undefined }),
    node('Window', undefined, at, { depth: 1, parentIndex: 0 }),
    node('android.view.ViewGroup', '', LOW, { heading: true }),
    text('Search tasks', 21),
    text('feed', 130),
  ].map((n, index) => ({ ...n, index, ref: `@${index}` }));
  const screen = join(nodes, [], 'app', undefined, undefined, {
    source: 'android-a11y-live',
    pointScale: 1,
    nodes: nodes.map((_, i) => ({
      status: 'observed',
      labelSource: i === 2 ? 'descendant' : 'direct',
    })),
  });
  screen.coverage = { native: 'complete', react: 'complete' };
  screen.appProcessIdentifier = 41;
  screen.noAlertOpen = true;
  screen.keyboardVisible = false;
  return screen;
}

for (const [name, words, screen] of [
  ['a labelled field holding just the words', 'Berlin', field({ value: 'Berlin' }, 'City')],
  ['a field label', 'Cit', field({ value: 'Berlin' }, 'City')],
  ['a field testID', 'kb-input', field({ value: 'Berlin', identifier: 'qa-kb-input-1' })],
  ['the name QaReN gives an unnamed field', 'inpu', field({ value: 'Berlin' })],
  ['a part of a field value', 'Berlin', field({ value: 'Berlin Mitte' }, 'City')],
  ['a part of an empty field label', 'Cit', field({}, 'City')],
  ['the join of a header’s texts', 'tasks, feed', header()],
] as const)
  test(`no sentence from ${name}`, async () => {
    const w = await walk({
      plan: `1. Tap "save"\n2. Wait for "${words}" to appear`,
      after: () => screen,
    });
    assert.equal(w.ledger.verdict, 'FAIL', JSON.stringify(w.ledger));
    assert.doesNotMatch(JSON.stringify(w.ledger), SAID);
  });

// A container with nothing of its own takes its label from the field inside it, on an iOS read with no word on
// where a label came from.
const around = (
  type: string,
  label: string,
  name?: string,
  extra: Partial<NativeNode> = {},
): Screen =>
  phone([
    list,
    node(type, label, { ...LOW, height: 60 }),
    node('TextField', name, LOW, { value: 'Berlin Mitte', depth: 3, parentIndex: 3, ...extra }),
  ]);
const emptied = { value: undefined, placeholder: 'Search tasks...' };

for (const [name, words, screen] of [
  ['an iOS cell that repeats its field’s value', 'Berlin', around('Cell', 'Berlin Mitte')],
  ['an iOS view that repeats its field’s value', 'Berlin', around('Other', 'Berlin Mitte')],
  [
    'an iOS cell named by its field’s name and value',
    'Berlin',
    around('Cell', 'City, Berlin Mitte', 'City'),
  ],
  [
    'an iOS cell that repeats an empty field’s placeholder',
    'Search tas',
    around('Cell', 'Search tasks...', undefined, emptied),
  ],
] as const)
  test(`no sentence from ${name}`, async () => {
    const w = await walk({
      android: false,
      plan: `1. Tap "save"\n2. Wait for "${words}" to appear`,
      after: () => screen,
    });
    assert.equal(w.ledger.verdict, 'FAIL', JSON.stringify(w.ledger));
    assert.doesNotMatch(JSON.stringify(w.ledger), SAID);
  });

test('a separate longer text beside a field and its cell still says so once', async () => {
  const w = await walk({
    android: false,
    plan: '1. Tap "save"\n2. Wait for "Berlin" to appear',
    after: () =>
      phone([
        list,
        node('Cell', 'Berlin Mitte', { ...LOW, height: 60 }),
        node('TextField', 'City', LOW, { value: 'Berlin Mitte', depth: 3, parentIndex: 3 }),
        node('StaticText', 'Berlin tour', save.rect!),
      ]),
  });
  const said = (text: string) => text.split(SAID).length - 1;
  assert.equal(said(String(w.row(2)!.reason)), 1);
  assert.equal(said(w.failure.seen), 1);
});
