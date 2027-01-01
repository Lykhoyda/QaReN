// The asked behavior: a quoted Wait that fails although a read showed its words inside a longer text says so,
// names the edit, and keeps one picture from that first sighting, under the rules every picture passes today.
// The whole-text rule and the Wait's pace stay as they were.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetForTest, _setForTest } from '../../../dist/handlers/device-screenshot-raw.js';
import type { BlockStore } from '../../../dist/qa/blocks.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { captureQaScreenshot } from '../../../dist/qa/screenshot.js';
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
const FROM_THAT_READ = /the failure picture was taken at that read/;

// Long enough that the Wait's own first reading lists it, and gone well before the Wait gives up.
const shownFor =
  (until = 5_000) =>
  (age: number): Screen =>
    age < until ? screens.open() : screens.gone();

async function walk(story: Story, store?: BlockStore) {
  const names: string[] = [];
  const taken = new Map<string, string[]>();
  const discarded: string[] = [];
  let shown: string[] = [];
  const w = await walkAfterTap(
    {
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
          names.push(name);
          taken.set(name, shown);
          return name;
        };
        deps.discardScreenshot = (name) => {
          discarded.push(name);
        };
        story.setup?.(deps);
      },
    },
    store,
  );
  const failure = w.ledger.failure!;
  return {
    ...w,
    failure,
    // What was on screen when the failure's picture was taken.
    pictured: failure?.screenshot ? taken.get(failure.screenshot) : undefined,
    taken,
    names,
    discarded,
  };
}

test('a Wait whose words showed only inside a longer text says so and keeps the picture of that sighting', async () => {
  const w = await walk({ after: shownFor() });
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
    after: shownFor(),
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

// A walk that waited for the picture would hang here; the timer ends it and records that it did.
test('a slow sighting picture holds back no read, and a short-lived whole match still passes', async () => {
  let release: (() => void) | undefined;
  let stalled = false;
  const discarded: string[] = [];
  const w = await walkAfterTap({
    plan,
    after: (age) => (age < 4_000 ? screens.open() : phone([node('StaticText', PART, save.rect!)])),
    setup: (deps) => {
      const capture = deps.captureScreen;
      let shots = 0;
      deps.captureScreen = async (options) => {
        release?.();
        return capture(options);
      };
      deps.screenshot = async (name) => {
        shots += 1;
        if (shots !== 2) return name;
        await new Promise<void>((resolve) => {
          const giveUp = setTimeout(() => {
            stalled = true;
            resolve();
          }, 2_000);
          release = () => {
            clearTimeout(giveUp);
            release = undefined;
            resolve();
          };
        });
        return name;
      };
      deps.discardScreenshot = (name) => {
        discarded.push(name);
      };
    },
  });
  assert.equal(stalled, false);
  assert.equal(w.ledger.verdict, 'PASS', JSON.stringify(w.ledger.failure));
  assert.equal(discarded.length, 1);
});

test('the failure picture is from the first of the reads that showed the words inside a longer text', async () => {
  const at = (minute: string): Screen =>
    phone([node('StaticText', `${PART} 9:0${minute}`, save.rect!)]);
  const w = await walk({
    after: (age) => (age < 5_000 ? at('1') : age < 8_000 ? at('2') : screens.gone()),
  });
  assert.match(w.failure.seen, FROM_THAT_READ);
  assert.ok(w.pictured!.includes(`${PART} 9:01`), String(w.pictured));
  // The Tap's picture, the sighting's, and the one the failed step ends with.
  assert.equal(w.names.indexOf(w.failure.screenshot!), 1);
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
  test(`after a sighting, ${ending} keeps no sighting picture and claims no partial miss`, async () => {
    const w = await walk({ after: (age) => (age < 5_000 ? screens.open() : later()) });
    assert.equal(w.ledger.verdict, 'FAIL');
    assert.doesNotMatch(w.failure.seen, SAID);
    const sighting = w.names[1];
    assert.ok(w.taken.get(sighting)!.includes(WORDS));
    assert.notEqual(w.failure.screenshot, sighting);
    assert.deepEqual(w.discarded, [sighting]);
  });

test('a Wait replayed by a stored testID sights the quoted words, and no walk reuses a file name', async () => {
  const appRoot = mkdtempSync(join(tmpdir(), 'partial-wait-'));
  mkdirSync(join(appRoot, '.qaren'));
  const store = { appRoot, platform: 'ios', appId: 'com.example.app' } as const;
  const seed = await walk({ after: () => phone([list, toastNode({ label: PART })]) }, store);
  assert.equal(seed.ledger.verdict, 'PASS', JSON.stringify(seed.ledger.failure));
  assert.deepEqual(seed.row(2)!.selector, { id: TOAST_ID });
  const moved = () => phone([list, toastNode({ identifier: 'reminder-banner' })]);
  const w = await walk({ after: (age) => (age < 5_000 ? moved() : screens.gone()) }, store);
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.ok(w.pictured?.includes(WORDS), String(w.pictured));
  assert.equal(new Set(w.names).size, w.names.length, w.names.join());
});

test('on an iOS simulator a picture taken beside the reads does not go through the runner', async () => {
  const captured: string[] = [];
  _setForTest({
    iosCapturer: async (_device, path) => {
      captured.push(path);
      return true;
    },
  });
  try {
    const shot = await captureQaScreenshot(
      'ios',
      '/unused.png',
      '11111111-2222-3333-4444-555555555555',
      'com.example.app',
      undefined,
      true,
    );
    assert.equal(shot.ok, true);
    assert.deepEqual(captured, ['/unused.png']);
  } finally {
    _resetForTest();
  }
});

test('words seen only while the Tap settled are named too, with no picture claimed from that reading', async () => {
  const w = await walk({ after: shownFor(1_700) });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.doesNotMatch(w.failure.seen, FROM_THAT_READ);
  assert.match(w.failure.suggestion!, /quote the whole text/);
  assert.equal(w.failure.screenshot, w.row(2)!.screenshot);
});
