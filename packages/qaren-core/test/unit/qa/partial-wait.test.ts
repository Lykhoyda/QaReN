// The asked behavior: a quoted Wait that fails although a read showed its words inside a longer text says so,
// names the edit, and on Android keeps one picture from that first sighting, under the rules every picture
// passes today. iOS takes no extra picture. The whole-text rule and the Wait's pace stay as they were.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
      android: true,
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

// The whole text is on screen for exactly one of the Wait's reads, so a read that moves or is skipped while
// the picture is still being taken misses it. A walk that waited for the picture would take no further read:
// the timer ends that and records it.
test('a sighting picture longer than many polls moves no read of the Wait', async () => {
  const run = async (wholeAt: number | undefined, slow: boolean) => {
    let release: (() => void) | undefined;
    let stalled = false;
    let reads = 0;
    let heldFrom = 0;
    let heldTo = 0;
    const discarded: string[] = [];
    const w = await walkAfterTap({
      plan,
      android: true,
      after: (age, settle) => {
        // `age` is the middle of a read, `captures` has its end.
        if (settle || wholeAt === undefined || age !== wholeAt - 360) return screens.open();
        heldTo = reads;
        release?.();
        return phone([node('StaticText', PART, save.rect!)]);
      },
      setup: (deps) => {
        const capture = deps.captureScreen;
        deps.captureScreen = (options) => {
          reads += 1;
          return capture(options);
        };
        let shots = 0;
        deps.screenshot = async (name) => {
          shots += 1;
          if (shots !== 2 || !slow) return name;
          heldFrom = reads;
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
    return { ...w, stalled, heldFrom, heldTo, discarded };
  };
  const unaffected = await run(undefined, false);
  assert.equal(unaffected.ledger.verdict, 'FAIL');
  const wholeAt = unaffected.captures.filter((at) => at > 0).at(-3)!;
  const instant = await run(wholeAt, false);
  const slow = await run(wholeAt, true);
  assert.equal(instant.ledger.verdict, 'PASS', JSON.stringify(instant.ledger.failure));
  assert.equal(slow.stalled, false);
  assert.equal(slow.ledger.verdict, 'PASS', JSON.stringify(slow.ledger.failure));
  assert.deepEqual(slow.captures, instant.captures);
  assert.deepEqual(instant.captures, unaffected.captures.slice(0, instant.captures.length));
  assert.equal(instant.captures.at(-1), wholeAt);
  // The picture was still being taken across several reads and their pauses.
  assert.ok(slow.heldTo - slow.heldFrom > 2, `${slow.heldFrom} to ${slow.heldTo}`);
  assert.equal(slow.discarded.length, 1);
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
  const store = { appRoot, platform: 'android', appId: 'com.example.app' } as const;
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

// The iOS runner answers one request at a time, so a picture there would hold back the Wait's next read.
test('an iOS Wait says so and takes no extra picture, and its reads stay as they were', async () => {
  const after = (until: number, text: string) => (age: number) =>
    age < until ? phone([node('StaticText', text, save.rect!)]) : screens.gone();
  const w = await walk({ android: false, after: after(5_000, WORDS) });
  const never = await walk({ android: false, after: after(5_000, 'Saved at nine') });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.doesNotMatch(w.failure.seen, FROM_THAT_READ);
  assert.equal(w.failure.screenshot, w.row(2)!.screenshot);
  assert.deepEqual(w.captures, never.captures);
  assert.deepEqual(w.names, never.names);
});

test('words seen only while the Tap settled are named too, with no picture claimed from that reading', async () => {
  const w = await walk({ after: shownFor(1_700) });
  assert.equal(w.ledger.verdict, 'FAIL');
  assert.match(w.failure.seen, SAID);
  assert.doesNotMatch(w.failure.seen, FROM_THAT_READ);
  assert.match(w.failure.suggestion!, /quote the whole text/);
  assert.equal(w.failure.screenshot, w.row(2)!.screenshot);
});

// The real entry and walker write the picture into the run folder; only the device is scripted. A private
// run whose teardown fails answers with a refusal, which shows no picture.
for (const [teardown, exit, kept] of [
  ['closes', 1, true],
  ['fails to close', 4, false],
] as const)
  test(`a run that ${teardown} ${kept ? 'keeps' : 'removes'} the sighting picture`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'partial-wait-entry-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const script = `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { dirname, join } from 'node:path';
      import { mainRequest } from ${JSON.stringify(new URL('../../../dist/qa/walk.js', import.meta.url).href)};
      import { parsePlan, preparePlan } from ${JSON.stringify(new URL('../../../dist/qa/plan.js', import.meta.url).href)};
      import { ObservedPrivacy } from ${JSON.stringify(new URL('../../../dist/qa/privacy.js', import.meta.url).href)};
      import { element, screen, walker, scriptedJudge } from ${JSON.stringify(new URL('./judgment-fixtures.ts', import.meta.url).href)};
      const root = ${JSON.stringify(root)};
      const privacy = new ObservedPrivacy();
      const f = walker([], scriptedJudge(() => { throw new Error('unexpected model call'); }));
      f.deps.platform = 'android';
      f.deps.privacy = privacy;
      f.deps.videoPolicy = 'non-strict';
      f.deps.captureScreen = async () => screen([element('@toast', ${JSON.stringify(WORDS)})]);
      f.deps.screenshot = async (name) => {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), 'synthetic-pixels');
        process.stderr.write('shot ' + name + '\\n');
        return name;
      };
      f.deps.discardScreenshot = undefined;
      const plan = ${JSON.stringify(`1. Wait for "${PART}" to appear`)};
      const lease = 'synthetic-lease';
      process.env.QAREN_DEVICE_LEASE = lease;
      const request = { runId: 'synthetic-wait', t0: Date.now(), walkBudgetMs: 60000, attachBudgetMs: 10000, plan, prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'android', appId: 'com.example.synthetic', appRoot: root, runDir: root, lease, videoPolicy: 'non-strict', requestFixtures: 'synthetic', target: { deviceId: 'synthetic', deviceName: 'Synthetic', metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: root } };
      await mainRequest(request, privacy, process.ppid, undefined, async (_request, row) => {
        f.deps.row = row;
        return { deps: f.deps, admittedAtMs: request.t0, close: async () => { if (${!kept}) throw new Error('teardown'); } };
      }, async () => undefined);
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, TYPESAFE_API_KEY: '' },
    });
    assert.equal(child.status, exit, child.stderr + child.stdout);
    const lines = child.stdout.trim().split('\n');
    const result = JSON.parse(lines.at(-1)!).payload;
    // The run's first picture is the sighting's; the failing row lists its own, which stays.
    const [sighting, row] = [...child.stderr.matchAll(/^shot (.+)$/gm)].map((match) => match[1]);
    assert.ok(existsSync(join(root, row)), child.stderr);
    assert.equal(existsSync(join(root, sighting)), kept, sighting);
    if (kept) assert.equal(result.failure.screenshot, sighting, child.stdout);
    else assert.equal(result.code, 'CORE_REFUSED');
  });
