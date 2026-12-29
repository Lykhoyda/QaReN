// On iOS a Wait passed on an element that another view hid, and the run did not say so. The pass now carries a note, and
// what the note takes to make ends or changes no run, but for what must stay private once it has seen a private value or
// could not read the screen.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CaptureDeadline, NativeCaptureError } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy, UNREAD_SECURE_SCREEN_TEXT_WITHHELD } from '../../../dist/qa/privacy.js';
import {
  NativeSnapshotIncomplete,
  PrivateInputCaptureError,
  ReactCaptureIncomplete,
} from '../../../dist/qa/private-input.js';
import type { Screen } from '../../../dist/qa/screen.js';
import type { Judge } from '../../../dist/qa/questions.js';
import { runPlan, type WalkerDeps } from '../../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';
import { noteScreen } from './keyboard-edge-fixtures.ts';
import {
  keyboardClosed,
  layout,
  reading,
  recorded,
  type Recorded,
  type RowFact,
} from './paint-cover-fixtures.ts';

const plain = keyboardClosed('plain-cover');
const open = keyboardClosed('milk-and-bread');
const covered = await reading(plain, false);
const coveredEvery = await reading(plain, true);
const clear = await reading(open, false);

const WAIT = 'Wait for "profile-note-0" to appear';
const TAP = 'Tap "profile-avatar-picker"';

type Reads = NonNullable<WalkerDeps['coverReads']>;
interface Setup {
  seen?: (now: number) => Screen;
  layout?: Reads['layout'];
  everyView?: Reads['everyView'];
  judge?: Judge;
  change?: (deps: WalkerDeps, seen: { readings: string[]; actions: string[] }) => void;
}

// Runs plan lines on a screen, counting its readings, and the two reads a passed Wait may take.
async function run(lines: string[], setup: Setup = {}) {
  const { deps, rows, actions } = walker(
    [],
    setup.judge ?? scriptedJudge(() => assert.fail('a quoted line is model-free')),
  );
  const readings: string[] = [];
  const reads = { layout: [] as number[], everyView: [] as (number | undefined)[] };
  const seen = setup.seen ?? (() => covered);
  deps.platform = 'ios';
  deps.captureScreen = async (options) => {
    readings.push(options?.everyView ? 'every view' : 'short');
    await deps.sleep(100);
    return seen(deps.now());
  };
  deps.coverReads = {
    async layout(budgetMs) {
      reads.layout.push(budgetMs);
      return setup.layout ? setup.layout(budgetMs) : layout(plain);
    },
    async everyView(budgetMs) {
      reads.everyView.push(budgetMs);
      return setup.everyView ? setup.everyView(budgetMs) : coveredEvery;
    },
    dragStart: () => assert.fail('no step here asks where a drag starts'),
  };
  setup.change?.(deps, { readings, actions });
  const plan = parsePlan(
    lines.map((line, i) => (line.startsWith('✓') ? line : `${i + 1}. ${line}`)).join('\n'),
  );
  const result = await runPlan(plan.blocks!, deps);
  return { result, rows, actions, readings, reads, now: deps.now() };
}

test('a Wait under a plain view passes with a note, after one read of the layout and one of every view', async () => {
  const { result, rows, readings, reads } = await run([WAIT]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  assert.deepEqual(readings, ['short']);
  assert.deepEqual([reads.layout.length, reads.everyView.length], [1, 1]);
  assert.equal(rows[0].coverUnproven, 'suspect');
  // The same Wait without the view over its note.
  const bare = await run([WAIT], { seen: () => clear, layout: async () => layout(open) });
  assert.equal(rows[0].screenshot, 'screenshots/01-line1.png');
  assert.deepEqual(
    { ...rows[0], coverUnproven: undefined },
    { ...bare.rows[0], coverUnproven: undefined },
  );
});

test('a clear Wait costs one read of the layout, taken beside its screenshot', async () => {
  const order: string[] = [];
  const { result, rows, readings, reads } = await run([WAIT], {
    seen: () => clear,
    layout: async () => {
      order.push('layout read');
      return layout(open);
    },
    change: (deps) => {
      deps.screenshot = async (name) => {
        order.push('screenshot begins');
        await new Promise((resolve) => setImmediate(resolve));
        order.push('screenshot ends');
        return name;
      };
    },
  });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(readings, ['short']);
  assert.deepEqual([reads.layout, reads.everyView], [[1_000], []]);
  assert.equal(rows[0].coverUnproven, undefined);
  assert.deepEqual(order, ['screenshot begins', 'layout read', 'screenshot ends']);
});

for (const [name, testID, note] of [
  ['sheet-open', 'rhf-preview-name', undefined],
  ['sheet-header', 't-gap', undefined],
  // The first look sees that iOS shows it smaller than React lays it out.
  ['half-sheet', 't-gap', 'unchecked'],
] as const) {
  const sheet = recorded(name);
  test(`a Wait on ${sheet.state} costs no reading of every view`, async () => {
    const ordinary = await reading(sheet, false);
    const { result, rows, reads } = await run([`Wait for "${testID}" to appear`], {
      seen: () => ordinary,
      layout: async () => layout(sheet),
    });
    assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
    assert.deepEqual([reads.layout.length, reads.everyView.length], [1, 0]);
    assert.equal(rows[0].coverUnproven, note);
  });
}

test('a Wait that passes at the end of its limit is still checked', async () => {
  const { result, rows, now } = await run([`${WAIT} within 2 s`], {
    seen: (at) =>
      at >= 1_900 ? covered : screen([element('@title', 'Loading', { kind: 'text' })]),
    everyView: async () => coveredEvery,
  });
  assert.equal(result.verdict, 'PASS');
  assert.ok(now >= 1_900, `passed at ${now}`);
  assert.equal(rows[0].coverUnproven, 'suspect');
});

const throws = (error: unknown) => async () => {
  throw error;
};
const seenAfter = (change: Partial<Screen>) => async () => ({ ...coveredEvery, ...change });
const faults: [string, Setup][] = [
  ['a layout that cannot be read', { layout: throws(new Error('helpers are gone')) }],
  ['a layout read that is late', { layout: throws(new CaptureDeadline()) }],
  ['a layout React did not finish', { layout: async () => undefined }],
  ['a system dialog in front', { everyView: seenAfter({ front: 'dialog' }) }],
  ['an app that failed to render', { everyView: seenAfter({ renderError: true }) }],
  ['an error overlay', { everyView: seenAfter({ devError: { variant: 'logbox' } }) }],
  ['another process of the app', { everyView: seenAfter({ appProcessIdentifier: 77 }) }],
  ['a screen the element left', { everyView: async () => screen([]) }],
];
// Asked for in the security review of the same pull request: a private field may have been on screen while the list of
// every view could not be read, and the video would show it.
const unread: [string, Error][] = [
  ['an incomplete list of views', new NativeSnapshotIncomplete(3, [])],
  ['a list of views with an unproven field', new PrivateInputCaptureError()],
  ['a list of views without React', new ReactCaptureIncomplete('deadline')],
  ['a list of views the runner did not give', new NativeCaptureError()],
];
for (const [what, error] of unread)
  test(`${what} keeps the video and later pictures private, and changes no verdict`, async () => {
    const { result, rows, actions, readings } = await run([WAIT, TAP], {
      everyView: throws(error),
    });
    const without = await run([WAIT, TAP]);
    assert.deepEqual(
      [result.videoPublication, result.nonStrictPublication, rows.map((row) => row.screenshot)],
      ['unknown', undefined, ['screenshots/01-line1.png', undefined]],
    );
    assert.equal(rows[0].coverUnproven, 'unchecked');
    const { screenshot, ...tapped } = without.rows[1];
    assert.equal(screenshot, 'screenshots/02-line2.png');
    assert.deepEqual(
      [result.verdict, rows[0].outcome, rows[1], actions, readings],
      ['PASS', 'pass', tapped, without.actions, without.readings],
    );
  });
for (const [what, fault] of faults)
  test(`${what} leaves the Wait passed and unchecked, and the next step as it was`, async () => {
    const { result, rows, actions, readings, reads } = await run([WAIT, TAP], fault);
    const without = await run([WAIT, TAP]);
    assert.equal(rows[0].outcome, 'pass');
    assert.equal(rows[0].coverUnproven, 'unchecked');
    assert.deepEqual([reads.layout.length, reads.everyView.length], [1, fault.layout ? 0 : 1]);
    assert.deepEqual(actions, ['press @42']);
    assert.deepEqual(
      [result.verdict, result.code, result.videoPublication, rows[1], actions, readings],
      [
        without.result.verdict,
        without.result.code,
        without.result.videoPublication,
        without.rows[1],
        without.actions,
        without.readings,
      ],
    );
  });

// A recorded screen with a password field open on it, and that field over the covered screen, empty or with dots.
const passwordForm: RowFact[] = JSON.parse(
  readFileSync(new URL('../../fixtures/keyboard-cover/iphone-se.json', import.meta.url), 'utf8'),
).password.map(([parent, type, testID, , frame]: unknown[]) => [parent, type, testID, frame]);
const [, fieldType, fieldID, fieldFrame] = passwordForm.find(
  (row) => row[1] === 'SecureTextField',
)!;
const withField = (dots?: string, testID = fieldID): Recorded => ({
  ...plain,
  rows: [...plain.rows, [2, fieldType, testID, fieldFrame, dots]],
});

// Asked for in the review of the pull request that added the note. The video runs on past the last Wait, so it may show a
// password form that only the list of every view saw; the README keeps a video private once a capture holds such a field.
test('a password field that only the list of every view shows keeps the video private', async () => {
  const beside = await reading(withField(), true);
  // Seen, and then no answer for the note.
  const dropped = async (change: Partial<Screen>) =>
    Object.assign(await reading(withField(), true), change);
  const instead = await reading({ ...plain, rows: passwordForm }, true);
  for (const [what, every, note] of [
    ['no field', coveredEvery, 'suspect'],
    ['a field beside the note', beside, 'suspect'],
    ["a form in the note's place", instead, 'unchecked'],
    ['a field as the app fails to render', await dropped({ renderError: true }), 'unchecked'],
    ['a field behind an error', await dropped({ devError: { variant: 'logbox' } }), 'unchecked'],
    ['a field behind a system dialog', await dropped({ front: 'dialog' }), 'unchecked'],
    ['a field in another process', await dropped({ appProcessIdentifier: 77 }), 'unchecked'],
  ] as const)
    for (const videoPolicy of ['strict', 'non-strict'] as const)
      for (const lines of [[WAIT], [WAIT, WAIT]]) {
        const name = `${what}, ${videoPolicy}, ${lines.length} lines`;
        let read = 0;
        const { result, rows } = await run(lines, {
          // The field is gone by the next step.
          everyView: async () => (read++ === 0 ? every : coveredEvery),
          change: (deps) => (deps.videoPolicy = videoPolicy),
        });
        const seen = every !== coveredEvery;
        assert.equal(result.verdict, 'PASS', `${name}: ${JSON.stringify(result.failure)}`);
        assert.equal(rows[0].coverUnproven, note, name);
        assert.deepEqual(
          rows.map((row) => row.screenshot),
          ['screenshots/01-line1.png', seen ? undefined : 'screenshots/02-line2.png'].slice(
            0,
            lines.length,
          ),
          name,
        );
        assert.deepEqual(
          [result.videoPublication, result.nonStrictPublication, result.mediaWithheld?.video],
          seen
            ? ['withheld-privacy', 'withheld-secret', { reason: 'secure-field', line: 1 }]
            : ['eligible', 'eligible', undefined],
          name,
        );
      }
});

// The README withholds every later screen once a secure field holds a value the run did not type, since that screen may
// show it as plain text. A field that only the list of every view saw counts the same. A password the run typed is known
// and masked, so the report keeps its text; without a testID the field is recognised only while every reading shows it.
test('a password only the list of every view saw keeps later screens out of the report, unless the run typed it', async () => {
  const PASSWORD = 'maple-Otter-4821';
  const dots = '•'.repeat(PASSWORD.length);
  const account = screen([
    element('@title', 'Your account', { kind: 'text' }),
    element('@word', `Recovery word ${PASSWORD}`, { kind: 'text' }),
  ]);
  for (const [name, target, testID] of [
    ['filled by the app', undefined, fieldID],
    ['typed by testID', fieldID, fieldID],
    ['typed by label', 'Password', null],
  ] as const) {
    const label = testID ? {} : { [plain.rows.length]: 'Password' };
    const shown = (every: boolean, value?: string) =>
      reading(withField(value, testID), every, label);
    const [empty, typed, listed] = [
      await shown(false),
      await shown(false, dots),
      await shown(true, dots),
    ];
    let current = target ? empty : covered;
    let read = 0;
    const lines = [WAIT, WAIT, 'Wait for "Order shipped" within 1 s'];
    const { result, rows } = await run(
      target ? [`Type "${PASSWORD}" into "${target}"`, ...lines] : lines,
      {
        seen: () => current,
        everyView: async () => {
          if (++read === 2) current = account;
          return listed;
        },
        change: (deps) => {
          deps.fill = async () => {
            current = typed;
            return { ok: true, proven: true };
          };
        },
      },
    );
    assert.equal(result.verdict, 'FAIL', `${name}: ${JSON.stringify(result)}`);
    assert.equal(read, 2, name);
    assert.ok(!JSON.stringify([result, rows]).includes(PASSWORD), name);
    const text = result.failure!.seen;
    assert.equal(text.includes('Your account'), target !== undefined, `${name}: ${text}`);
    assert.equal(text.includes(UNREAD_SECURE_SCREEN_TEXT_WITHHELD), !target, `${name}: ${text}`);
  }
});

// Asked for in the review of the pull request that added the note. A field may be on screen only while every view is
// listed; the README masks what a reading finds in a field wherever a later screen shows it as text.
test('a value only the list of every view saw in a field is masked in the report and in what the model is asked', async () => {
  const ACCOUNT = 'private-account-4821';
  const listed = await reading(
    { ...plain, rows: [...plain.rows, [2, 'TextField', 'account-number', fieldFrame, ACCOUNT]] },
    true,
  );
  const page = screen([
    element('@title', 'Your account', { kind: 'text' }),
    element('@number', `Signed in as ${ACCOUNT}`, { kind: 'text' }),
  ]);
  for (const [line, verdict] of [
    ['✓ The account page is shown', 'PASS'],
    ['Wait for "Order shipped" within 1 s', 'FAIL'],
  ] as const) {
    let current = covered;
    const judge = scriptedJudge((questions) => {
      assert.deepEqual(Object.keys(questions), ['check_2']);
      return { check_2: { type: 'noul', noul: 0.99 } };
    });
    const { result, rows } = await run([WAIT, line], {
      judge,
      seen: () => current,
      everyView: async () => {
        current = page;
        return listed;
      },
    });
    assert.equal(result.verdict, verdict, JSON.stringify(result.failure));
    assert.equal(rows[0].coverUnproven, 'suspect', line);
    assert.equal(judge.requests.length, verdict === 'PASS' ? 1 : 0, line);
    const out = JSON.stringify([result, rows, judge.requests]);
    assert.ok(out.includes('Signed in as '), `${line}: the later screen's text left the run`);
    assert.ok(!out.includes(ACCOUNT), line);
  }
});

// The README keeps a video private once a capture shows a known private value as plain text. After a Wait on the last
// line, only the list of every view can see the page that came after it.
test('a login value that only the list of every view shows as text keeps the video private', async () => {
  const ACCOUNT = 'private-account-4821';
  const page = await reading(
    { ...plain, rows: [...plain.rows, [2, 'StaticText', 'account-line', fieldFrame]] },
    true,
    { [plain.rows.length]: `Signed in as ${ACCOUNT}` },
  );
  for (const [name, values, publication, cause] of [
    [
      'the value of a login block',
      [ACCOUNT],
      'withheld-privacy',
      { reason: 'echo', source: 'typed', line: 1 },
    ],
    ['a text the run knows nothing about', [], 'eligible', undefined],
  ] as const) {
    const privacy = new ObservedPrivacy();
    privacy.classify(values);
    const { result } = await run([WAIT], {
      everyView: async () => page,
      change: (deps) => (deps.privacy = privacy),
    });
    assert.equal(result.verdict, 'PASS', `${name}: ${JSON.stringify(result.failure)}`);
    assert.deepEqual(
      [result.videoPublication, result.mediaWithheld?.video],
      [publication, cause],
      name,
    );
  }
});

// Why this list is not a step's reading in the run's privacy record. A filled field whose text could not be read
// back still holds the media after a login, which starts the publishable part anew, until a step no longer sees it.
test('a filled field keeps its hold on the media when only the list of every view lacks it', async () => {
  const privacy = new ObservedPrivacy();
  privacy.concealFallback('Milk, 2 pints', true, 'profile-avatar-picker');
  const { result } = await run([WAIT, TAP], {
    everyView: async () => screen([]),
    change: (deps) => (deps.privacy = privacy),
  });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  privacy.startWindow();
  assert.deepEqual(privacy.windowLatched(), { reason: 'concealed-fill' });
});

test("the list of every view is given the walk's time left, and is unchecked past it", async () => {
  let deps: WalkerDeps;
  const { rows, reads } = await run([WAIT], {
    everyView: async (budgetMs) => {
      await deps.sleep(budgetMs!);
      throw new CaptureDeadline();
    },
    change: (its) => {
      deps = its;
      its.walkDeadlineMs = 30_000;
    },
  });
  assert.deepEqual(reads.everyView, [29_900]);
  assert.equal(rows[0].outcome, 'pass');
  assert.equal(rows[0].coverUnproven, 'unchecked');
});

test('a run stopped while every view is read ends as a stopped run, with no pass for the Wait', async () => {
  const abort = Object.assign(new Error('stopped'), { name: 'AbortError' });
  const byScreenshot = await run([WAIT], {
    change: (deps) => (deps.screenshot = throws(abort)),
  }).catch((error) => error);
  const byRead = await run([WAIT], { everyView: throws(abort) }).catch((error) => error);
  assert.equal(byRead, byScreenshot);
  assert.equal(byRead, abort);

  let cancelled = false;
  const stopped = await run([WAIT], {
    everyView: async () => {
      cancelled = true;
      return coveredEvery;
    },
    change: (deps) => (deps.cancelled = () => cancelled),
  });
  assert.match(stopped.result.failure?.seen ?? '', /^RUN_CANCELLED/);
  assert.deepEqual(
    stopped.rows.map((row) => row.outcome),
    ['fail'],
  );
});

test('a lost React connection met after the last Wait passed does not refuse the run', async () => {
  const { result, rows } = await run([WAIT], { everyView: seenAfter({ reactConnection: 'lost' }) });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(rows, (await run([WAIT])).rows);
});

test('a sheet that arrives after a Wait passed is met by the next step', async () => {
  const sheet = () => screen([element('@close', 'Close')]);
  // The recording lacks the roles React gives, without which no recovery trusts a screen.
  const known: Screen = { ...covered, coverage: { native: 'complete', react: 'complete' } };
  let current = screen([element('@open', 'Open')]);
  const { result, rows, actions } = await run(['Tap "Open"', WAIT, 'Wait for "Ready" to appear'], {
    seen: () => current,
    everyView: async () => (current = sheet()),
    change: (deps, { actions }) => {
      deps.press = async (ref) => {
        actions.push(`press ${ref}`);
        current = ref === '@open' ? known : screen([element('@ready', 'Ready', { kind: 'text' })]);
        return { ok: true, proven: true, executed: true };
      };
      // Without this dependency the step loop turns all recovery off.
      deps.hideDevMenu = throws(new Error('no developer menu here'));
    },
  });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  assert.equal(rows[1].coverUnproven, 'unchecked');
  assert.deepEqual(actions, ['press @open', 'press @close']);
});

test('the step after a Wait never finds the runner still listing every view', async () => {
  let deps: WalkerDeps;
  let busyUntil = 0;
  let recoveries = 0;
  const { result, rows } = await run([WAIT, TAP], {
    // The runner answers one request at a time, and goes on with a reading its caller gave up.
    seen: (now) => {
      if (now < busyUntil) throw new NativeCaptureError();
      return covered;
    },
    everyView: async (budgetMs = Infinity) => {
      busyUntil = deps.now() + 5_000;
      await deps.sleep(Math.min(budgetMs, 5_000));
      if (budgetMs < 5_000) throw new CaptureDeadline();
      return coveredEvery;
    },
    change: (its) => {
      deps = its;
      its.recoverRunner = async () => {
        recoveries += 1;
        return { ok: false } as never;
      };
    },
  });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  assert.equal(rows[0].coverUnproven, 'suspect');
  assert.equal(recoveries, 0);
});

test('a Wait that already read every view is judged on that reading', async () => {
  const { rows, readings, reads } = await run([WAIT], {
    change: (deps, { readings }) => {
      deps.captureScreen = async (options) => {
        readings.push(options?.everyView ? 'every view' : 'short');
        await deps.sleep(100);
        return noteScreen(options?.everyView === true);
      };
    },
  });
  assert.equal(rows[0].outcome, 'pass');
  assert.equal(rows[0].coverUnproven, undefined);
  assert.deepEqual(readings, ['short', 'every view']);
  assert.deepEqual([reads.layout, reads.everyView], [[], []]);
});

test('no other line, platform or app takes the reads or carries the note', async () => {
  // iOS joins the texts a view holds into its label. Here no element carries one of them alone.
  const joined = await reading(open, false, { 52: 'Milk, 2 pints' });
  // A reading with a system dialog in front holds the dialog alone.
  const alert: RowFact = [null, 'Alert', null, [61, 330, 280, 180]];
  const allow: RowFact = [0, 'Button', null, [201, 460, 140, 44]];
  const dialog = await reading({ ...open, rows: [alert, allow] }, false, { 1: 'Allow' });
  assert.equal(dialog.front, 'dialog');
  for (const [line, setup] of [
    [WAIT, { change: (deps: WalkerDeps) => (deps.platform = 'android') }],
    [WAIT, { change: (deps: WalkerDeps) => delete deps.coverReads }],
    ['Wait for "Milk" to appear', { seen: () => joined }],
    ['Wait for "Allow" to appear', { seen: () => dialog }],
    ['Scroll down until "profile-note-0"', {}],
  ] as const) {
    const { result, rows, reads } = await run([line], setup);
    assert.equal(result.verdict, 'PASS', `${line}: ${JSON.stringify(result.failure)}`);
    assert.deepEqual([reads.layout, reads.everyView], [[], []], line);
    assert.ok(
      rows.every((row) => row.coverUnproven === undefined),
      line,
    );
  }
});
