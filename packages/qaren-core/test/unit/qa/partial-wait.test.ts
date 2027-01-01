// The asked behavior: a quoted Wait that fails although a read showed its words inside a longer text says so
// and names the edit, and QaReN takes no extra picture for it on either platform. The whole-text rule and the
// Wait's reads stay as they were.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockStore } from '../../../dist/qa/blocks.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import type { Screen } from '../../../dist/qa/screen.js';
import {
  iosDialog,
  list,
  LOW,
  node,
  phone,
  toast as toastNode,
  TOAST_ID,
  save,
  screens,
  walkAfterTap,
  WORDS,
  type Story,
} from './early-wait-fixtures.ts';

const PART = 'Reminder set for';
const plan = `1. Tap "save"\n2. Wait for "${PART}" to appear`;
const SAID = /a read showed the quoted words only inside a longer text/;

// Long enough that the Wait's own first reading lists it, and gone well before the Wait gives up.
const shownFor =
  (until = 5_000) =>
  (age: number): Screen =>
    age < until ? screens.open() : screens.gone();

async function walk(story: Story, store?: BlockStore) {
  const names: string[] = [];
  const w = await walkAfterTap(
    {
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
    },
    store,
  );
  return { ...w, failure: w.ledger.failure!, names };
}

test('a Wait whose words showed only inside a longer text says so and names the edit', async () => {
  const w = await walk({ after: shownFor() });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, /^VISIBILITY_UNSURE: ITEM_DEADLINE_EXCEEDED/);
  assert.match(w.failure.seen, SAID);
  assert.match(w.failure.suggestion!, /quote the whole text/);
  assert.match(w.failure.suggestion!, /check line \(✓\)/);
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

for (const [ending, later] of [
  [
    'a render error',
    (): Screen => ({ ...screens.gone(), devError: { message: 'Render error' } }) as Screen,
  ],
  ['an app alert', () => iosDialog('Allow notifications')],
  ['a system dialog', (): Screen => ({ ...iosDialog('Allow notifications'), front: 'dialog' })],
  [
    'a listed testID of those words, off screen',
    () => phone([node('StaticText', 'Later', { ...LOW, y: 1200 }, { identifier: PART })]),
  ],
] as const)
  test(`after a sighting, ${ending} claims no partial miss`, async () => {
    const w = await walk({ after: (age) => (age < 5_000 ? screens.open() : later()) });
    assert.equal(w.ledger.verdict, 'FAIL');
    assert.doesNotMatch(w.failure.seen, SAID);
  });

test('a Wait replayed by a stored testID names its quoted words', async () => {
  const appRoot = mkdtempSync(join(tmpdir(), 'partial-wait-'));
  mkdirSync(join(appRoot, '.qaren'));
  const store = { appRoot, platform: 'android', appId: 'com.example.app' } as const;
  const seed = await walk({ after: () => phone([list, toastNode({ label: PART })]) }, store);
  assert.equal(seed.ledger.verdict, 'PASS', JSON.stringify(seed.ledger.failure));
  assert.deepEqual(seed.row(2)!.selector, { id: TOAST_ID });
  const moved = () => phone([list, toastNode({ identifier: 'reminder-banner' })]);
  const w = await walk({ after: (age) => (age < 5_000 ? moved() : screens.gone()) }, store);
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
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

// The message is fixed text: nothing of the longer label may ride along with it.
test('a protected rest of the longer text stays out of the message, the edits and the ledger', async () => {
  const secret = 'zz-synthetic-7731';
  const w = await walk({
    after: () => phone([node('StaticText', `${PART} ${secret}`, save.rect!)]),
    setup: (deps) => {
      deps.privacy = new ObservedPrivacy([secret]);
    },
  });
  assert.match(w.failure.seen, SAID);
  assert.match(w.failure.suggestion!, /quote the whole text.*check line \(✓\)/);
  assert.ok(!JSON.stringify([w.ledger, w.row(2)]).includes(secret), JSON.stringify(w.ledger));
});

test('words seen only while the Tap settled are named too', async () => {
  const w = await walk({ after: shownFor(1_700) });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.match(w.failure.suggestion!, /quote the whole text/);
});
