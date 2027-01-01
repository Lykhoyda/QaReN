// The asked behavior: a quoted Wait that fails although a read showed its words inside a longer text says so,
// names the edit, and keeps one picture from that first sighting, under the rules every picture passes today.
// The whole-text rule and the Wait's pace stay as they were.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import type { Screen } from '../../../dist/qa/screen.js';
import {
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
const SAID = /a read showed the quoted words only inside a longer text/;
const FROM_THAT_READ = /the failure picture was taken at that read/;

// Long enough that the Wait's own first reading lists it, and gone well before the Wait gives up.
const toast =
  (until = 5_000) =>
  (age: number): Screen =>
    age < until ? screens.open() : screens.gone();

async function walk(story: Story, shotMs = 0) {
  const taken = new Map<string, string[]>();
  const discarded: string[] = [];
  let shown: string[] = [];
  const w = await walkAfterTap({
    plan,
    ...story,
    setup: (deps) => {
      const capture = deps.captureScreen;
      deps.captureScreen = async (options) => {
        const screen = await capture(options);
        shown = screen.visibleText;
        return screen;
      };
      deps.screenshot = async (name) => {
        taken.set(name, shown);
        if (shotMs) await deps.sleep(shotMs);
        return name;
      };
      deps.discardScreenshot = (name) => {
        discarded.push(name);
      };
      story.setup?.(deps);
    },
  });
  const failure = w.ledger.failure!;
  return {
    ...w,
    failure,
    // What was on screen when the failure's picture was taken.
    pictured: failure?.screenshot ? taken.get(failure.screenshot) : undefined,
    taken,
    discarded,
  };
}

test('a Wait whose words showed only inside a longer text says so and keeps the picture of that sighting', async () => {
  const w = await walk({ after: toast() });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, /^VISIBILITY_UNSURE: ITEM_DEADLINE_EXCEEDED/);
  assert.match(w.failure.seen, SAID);
  assert.match(w.failure.seen, FROM_THAT_READ);
  assert.match(w.failure.suggestion!, /quote the whole text/);
  assert.match(w.failure.suggestion!, /check line \(✓\)/);
  assert.ok(w.pictured!.includes(WORDS), JSON.stringify(w.pictured));
  // This ending takes no picture of its own: the Tap's and the sighting's are all.
  assert.equal(w.row(2)!.screenshot, undefined);
  assert.equal(w.taken.size, 2);
  assert.deepEqual(w.discarded, []);
});

test('the words stay on screen for the whole Wait: one extra picture, and the whole-text rule holds', async () => {
  const w = await walk({ after: screens.open });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.ok(w.pictured!.includes(WORDS));
  // The Tap's, the first sighting's and the failing row's.
  assert.equal(w.taken.size, 3);
});

test('a whole quote passes, and a Wait that passes after a sighting keeps no extra picture', async () => {
  const whole = await walk({ plan: undefined, after: screens.open });
  assert.equal(whole.ledger.verdict, 'PASS', JSON.stringify(whole.ledger.failure));
  const grows = await walk({
    after: (age) => (age < 3_000 ? screens.open() : phone([node('StaticText', PART, save.rect!)])),
  });
  assert.equal(grows.ledger.verdict, 'PASS', JSON.stringify(grows.ledger.failure));
  assert.equal(grows.discarded.length, 1);
  assert.ok(grows.taken.get(grows.discarded[0])!.includes(WORDS));
});

test('a Wait whose words never showed keeps the old wording', async () => {
  const w = await walk({ after: screens.gone });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.doesNotMatch(JSON.stringify(w.ledger), SAID);
  assert.equal(w.failure.screenshot, w.row(2)!.screenshot);
});

test('a typed value on screen after the sighting leaves no picture of it', async () => {
  const typed = 'hunter2x9';
  const echo = (): Screen => phone([node('StaticText', `Signed in as ${typed}`, save.rect!)]);
  const w = await walk({
    after: (age) => (age < 5_000 ? screens.open() : echo()),
    setup: (deps) => {
      deps.privacy = new ObservedPrivacy([typed]);
    },
  });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.doesNotMatch(w.failure.seen, FROM_THAT_READ);
  assert.equal(w.failure.screenshot, undefined);
  assert.equal(w.discarded.length, 1);
  assert.ok(w.taken.get(w.discarded[0])!.includes(WORDS));
});

test('an Android project that lists private texts keeps no sighting picture', async () => {
  const privacy = new ObservedPrivacy([]);
  privacy.listTexts(['Robin']);
  const w = await walk({
    android: true,
    after: toast(),
    setup: (deps) => {
      deps.privacy = privacy;
    },
  });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.doesNotMatch(w.failure.seen, FROM_THAT_READ);
  assert.equal(w.failure.screenshot, undefined);
  // Only the Tap's picture.
  assert.equal(w.taken.size, 1);
});

test('the sighting picture does not move the Wait reads', async () => {
  const fast = await walk({ after: screens.open });
  const slow = await walk({ after: screens.open }, 300);
  // The first two readings are the Tap's; its own picture delays the Wait's start as it does today.
  const gaps = (captures: number[]) => captures.slice(3).map((t, i) => t - captures[i + 2]);
  assert.ok(gaps(fast.captures).length > 5);
  assert.deepEqual(gaps(slow.captures), gaps(fast.captures));
});

test('words seen only while the Tap settled are named too, with no picture claimed from that reading', async () => {
  const w = await walk({ after: toast(1_700) });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.doesNotMatch(w.failure.seen, FROM_THAT_READ);
  assert.match(w.failure.suggestion!, /quote the whole text/);
  assert.equal(w.failure.screenshot, w.row(2)!.screenshot);
});
