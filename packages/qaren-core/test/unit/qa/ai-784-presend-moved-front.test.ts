import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recoverAndroidFront } from '../../../dist/qa/android-front.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import { checkQaNativeOutcome } from '../../../dist/runners/qa-native-policy.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join } from '../../../dist/qa/screen.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const appId = 'dev.qaren.testfixture';
const promptFocus = (token: string) =>
  `mCurrentFocus=Window{${token} u0 com.android.vending/com.google.android.finsky.verifier.impl.PlayProtectDialogsActivity}`;
const appFocus = `mCurrentFocus=Window{a0 u0 ${appId}/${appId}.MainActivity}`;

function native(y: number, extra: { label: string; id: string }[] = []): Screen {
  const nodes = [{ label: 'Save', id: 'save' }, ...extra].map(({ label, id }, index) => ({
    ref: `@${id}`,
    index,
    type: 'Button',
    label,
    identifier: id,
    hittable: true,
    rect: { x: 0, y: y + index * 60, width: 120, height: 44 },
  }));
  return {
    ...join(nodes, []),
    front: 'app',
    pointScale: 3,
    coverage: { native: 'complete', react: 'complete' },
  };
}

type Focus = 'app' | 'prompt' | 'unreadable';
type Scenario = {
  // What covers the app once the pre-send pixel baseline is taken.
  cover: Focus;
  // The decline reply of the controlled stand-in.
  reply?: string;
  // The screen after the cover is gone.
  after?: () => Screen;
  // A possibly delivered scroll before the press, which also opens the item's dispatch history.
  scrollFirst?: boolean;
  // The cover arrives with the press, which reports its own target move instead of the pixel baseline.
  atPress?: boolean;
};

let serials = 0;

// A controlled stand-in for the device: the real recovery reads its focus line and sends its one decline.
async function walk(plan: string, scenario: Scenario) {
  const serial = `presend-moved-${++serials}`;
  const f = walker(
    [native(100)],
    scriptedJudge(() => ({})),
  );
  f.deps.platform = 'android';
  const counts = { presses: 0, scrolls: 0, declines: 0, focusReads: 0, cuts: [] as string[] };
  const notes: string[] = [];
  let covered = false;
  let gone = false;
  let shots = 0;
  let offscreen = scenario.scrollFirst === true;
  f.deps.note = (line) => notes.push(line);
  f.deps.captureScreen = async () => {
    if (offscreen) return screen([element('@save', 'Save', { testID: 'save', offscreen: true })]);
    if (gone) return (scenario.after ?? (() => native(100)))();
    return covered ? native(400) : native(100);
  };
  f.deps.comparisonScreenshot = async () => {
    if (++shots === 1 && !scenario.atPress) covered = true;
    return undefined;
  };
  f.deps.press = async (_ref, context) => {
    counts.presses++;
    if (scenario.atPress) {
      covered = true;
      throw new QaDispatchError('TARGET_MOVED_BEFORE_DISPATCH');
    }
    context.authorize();
    context.settleSend?.('completed');
    return { ok: true, proven: true };
  };
  f.deps.scroll = async (_direction, context) => {
    counts.scrolls++;
    context.authorize();
    context.settleSend?.('possible');
    offscreen = false;
    return { ok: true, proven: true };
  };
  f.deps.failureFront = async () => undefined;
  f.deps.recoverFront = (request) =>
    recoverAndroidFront(
      serial,
      appId,
      {
        ...request,
        cut: () => {
          const cut = request.cut();
          counts.cuts.push(String(cut));
          return cut;
        },
      },
      {
        shell: async () => {
          counts.focusReads++;
          if (gone || !covered) return appFocus;
          if (scenario.cover === 'unreadable') throw new Error('focus read failed');
          return scenario.cover === 'prompt' ? promptFocus('f1') : appFocus;
        },
        process: async () => true,
        log: () => undefined,
        decline: async () => {
          counts.declines++;
          const reply = scenario.reply ?? 'closed';
          if (reply === 'closed') gone = true;
          return reply as never;
        },
      },
    );
  const result = await runPlan(parsePlan(plan).blocks!, f.deps);
  return { result, counts, notes };
}

test('P1: a pre-send pixel move under the optional prompt declines once, re-reads and presses the app once', async () => {
  const { result, counts, notes } = await walk('1. Tap "Save"', { cover: 'prompt' });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(counts.presses, 1);
  assert.equal(counts.declines, 1);
  assert.deepEqual(counts.cuts, ['restartable']);
  assert.ok(
    notes.includes(
      'play-protect-recovery scope=item line=1 cut=restartable result=restored proof=none',
    ),
    notes.join('\n'),
  );
});

test('P2: an ordinary pre-send move with the app in front keeps its refusal and sends nothing', async () => {
  const { result, counts } = await walk('1. Tap "Save"', { cover: 'app' });
  assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
  assert.match(JSON.stringify(result.steps), /TARGET_MOVED_BEFORE_DISPATCH/);
  assert.deepEqual(
    { presses: counts.presses, declines: counts.declines, cuts: counts.cuts },
    { presses: 0, declines: 0, cuts: [] },
  );
  assert.equal(counts.focusReads, 1);
});

test('P3: an unreadable front owner keeps the refusal with no cut, decline or press', async () => {
  const { result, counts } = await walk('1. Tap "Save"', { cover: 'unreadable' });
  assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
  assert.match(JSON.stringify(result.steps), /TARGET_MOVED_BEFORE_DISPATCH/);
  assert.deepEqual(
    { presses: counts.presses, declines: counts.declines, cuts: counts.cuts },
    { presses: 0, declines: 0, cuts: [] },
  );
  assert.equal(counts.focusReads, 1);
});

test('P4: after the decline the target no longer resolves, so the app gets no press', async () => {
  const { result, counts } = await walk('1. Tap "Save"', {
    cover: 'prompt',
    after: () => screen([element('@other', 'Other', { testID: 'other' })]),
  });
  assert.notEqual(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(counts.presses, 0);
  assert.equal(counts.declines, 1);
  assert.deepEqual(counts.cuts, ['restartable']);
});

test('P5: a possibly delivered earlier input makes the cut verify-only: no press and no successor pass', async () => {
  const { result, counts, notes } = await walk('1. Tap "Save"\n✓ "Review"', {
    cover: 'prompt',
    scrollFirst: true,
    after: () => native(100, [{ label: 'Review', id: 'review' }]),
  });
  assert.equal(counts.scrolls, 1);
  assert.deepEqual(counts.cuts, ['verify-only']);
  assert.equal(counts.presses, 0);
  assert.notEqual(result.verdict, 'PASS', JSON.stringify(result));
  assert.ok(
    notes.includes(
      'play-protect-recovery scope=item line=1 cut=verify-only result=restored proof=none',
    ),
    notes.join('\n'),
  );
});

for (const reply of ['not-closed', 'press-refused']) {
  test(`P6: a prompt that does not close (${reply}) stays held for the user with no app press`, async () => {
    const { result, counts } = await walk('1. Tap "Save"', { cover: 'prompt', reply });
    assert.equal(result.verdict, 'REFUSED', JSON.stringify(result));
    assert.equal(result.code, 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT');
    assert.match(result.message ?? '', new RegExp(`hold: ${reply}$`));
    assert.equal(counts.presses, 0);
    assert.equal(counts.declines, 1);
  });
}

test('P7: a second pre-send move after the one recovery keeps the plain refusal with no second probe', async () => {
  let moves = 0;
  const { result, counts } = await walk('1. Tap "Save"', {
    cover: 'prompt',
    after: () => native(++moves % 2 ? 100 : 400),
  });
  assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
  assert.match(result.failure?.seen ?? '', /^TARGET_MOVED_BEFORE_DISPATCH/);
  assert.deepEqual(
    { presses: counts.presses, declines: counts.declines, focusReads: counts.focusReads },
    { presses: 0, declines: 1, focusReads: 2 },
  );
});

test('P8: a target move reported by the press itself is not offered to the front check', async () => {
  const { result, counts } = await walk('1. Tap "Save"', { cover: 'prompt', atPress: true });
  assert.notEqual(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(
    { presses: counts.presses, declines: counts.declines, focusReads: counts.focusReads },
    { presses: 1, declines: 0, focusReads: 0 },
  );
});

// native(100) once a keyboard opened over it.
function underKeyboard(): Screen {
  const nodes = [
    {
      ref: '@save',
      index: 0,
      type: 'Button',
      label: 'Save',
      identifier: 'save',
      hittable: true,
      rect: { x: 0, y: 100, width: 120, height: 44 },
    },
    {
      ref: '@keyboard',
      index: 1,
      type: 'Keyboard',
      rect: { x: 0, y: 90, width: 400, height: 300 },
    },
  ];
  return { ...native(100), ...join(nodes, []), front: 'app', pointScale: 3 };
}

// A refused Tap says which check stopped it, so the reader knows what to look at.
for (const [name, closing, words] of [
  ['moved', () => native(400), /: moved: the target had another frame on the last check/],
  [
    'missing',
    () => screen([element('@other', 'Other', { testID: 'other' })]),
    /: missing: the target was not found as the only match on the last check/,
  ],
  [
    'matched more than once',
    () =>
      screen([
        element('@save', 'Save', { testID: 'save' }),
        element('@again', 'Save', { testID: 'save' }),
      ]),
    /: missing: the target was not found as the only match on the last check/,
  ],
  [
    'unproven: the same frame at an unknown scale',
    () => ({ ...native(100), pointScale: Number.NaN }),
    /: unproven: the check before the action could not be completed/,
  ],
  ['covered', () => underKeyboard(), /: covered: something lay over the target/],
  [
    'front blocked',
    () => ({ ...native(100), front: 'dialog' as const }),
    /: front blocked: another window was in front/,
  ],
] as const) {
  test(`a Tap stopped before it is sent names the failed check (${name})`, async () => {
    const f = walker(
      [native(100)],
      scriptedJudge(() => ({})),
    );
    f.deps.platform = 'android';
    let shot = false;
    let presses = 0;
    f.deps.captureScreen = async () => (shot ? closing() : native(100));
    f.deps.comparisonScreenshot = async () => {
      shot = true;
      return undefined;
    };
    f.deps.press = async () => {
      presses++;
      return { ok: true, proven: true };
    };
    const result = await runPlan(parsePlan('1. Tap "Save"').blocks!, f.deps);
    assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
    assert.match(result.failure!.seen, /^TARGET_MOVED_BEFORE_DISPATCH: /);
    assert.match(result.failure!.seen, words);
    assert.equal(presses, 0);
  });
}

for (const [code, reason, words] of [
  ['QA_FRONT_BLOCKED', undefined, /: front blocked: /],
  ['INTERACTION_NOT_ACTUATED', 'exact-target-missing', /: missing: /],
  ['INTERACTION_NOT_ACTUATED', 'exact-target-not-hittable', /: not hittable: /],
  ['INTERACTION_NOT_ACTUATED', 'exact-target-unresolved', /: unproven: /],
] as const) {
  test(`a Tap the runner refuses unsent names the failed check (${reason ?? code})`, async () => {
    const f = walker(
      [native(100)],
      scriptedJudge(() => ({})),
    );
    f.deps.platform = 'android';
    f.deps.press = async (_ref, context) => {
      context.authorize();
      if (code === 'QA_FRONT_BLOCKED') context.refuseFrontEdge('none');
      checkQaNativeOutcome(context, code, {}, reason, 'none');
      return { ok: true, proven: true };
    };
    const result = await runPlan(parsePlan('1. Tap "Save"').blocks!, f.deps);
    assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
    assert.match(result.failure!.seen, /^TARGET_MOVED_BEFORE_DISPATCH: /);
    assert.match(result.failure!.seen, words);
  });
}
