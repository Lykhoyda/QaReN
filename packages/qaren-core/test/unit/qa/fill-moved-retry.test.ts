// Interim rule for the moved iOS Fill: an iOS Fill whose bound input was lost before typing
// fails at once with TARGET_MOVED_BEFORE_DISPATCH and is never sent again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join, type Screen } from '../../../dist/qa/screen.js';
import { renderReason, segments } from '../../../dist/qa/untrusted.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import type { ActResult, WalkerDeps } from '../../../dist/qa/walker.js';

const MOVED =
  "TARGET_MOVED_BEFORE_DISPATCH: The fill's native attempt was refused before mutation: target moved before dispatch (retained 20.0,400.0,300.0,44.0; live 20.0,300.0,300.0,44.0; delta 0.0,-100.0,0.0,0.0; tolerance 1.0); no tap or typing was performed.";

function form(
  y: number,
  { id = 'street', keyboard = true }: { id?: string; keyboard?: boolean } = {},
): Screen {
  return {
    ...join(
      [
        {
          ref: '@app',
          index: 0,
          type: 'Application',
          rect: { x: 0, y: 0, width: 400, height: 800 },
        },
        {
          ref: '@field',
          index: 1,
          parentIndex: 0,
          type: 'TextField',
          identifier: id,
          hittable: true,
          rect: { x: 20, y, width: 300, height: 44 },
        },
      ],
      [],
    ),
    keyboardVisible: keyboard,
    coverage: { native: 'complete', react: 'complete' },
  };
}

// The runner refusing the bound field at its input edge throws through the dispatch context.
type EdgeRefusal = { edge: 'none' | 'possible' };

function fake(
  screens: Screen[],
  fills: (ActResult | EdgeRefusal)[],
  platform: WalkerDeps['platform'] = 'ios',
) {
  const calls: string[] = [];
  const notes: string[] = [];
  const queue = [...screens];
  let clock = 0;
  const deps: WalkerDeps = {
    platform,
    async captureScreen() {
      calls.push('capture');
      return queue.length > 1 ? queue.shift()! : queue[0];
    },
    async press() {
      calls.push('press');
      return { ok: true, proven: false };
    },
    async fill(ref, _text, context) {
      calls.push(`fill ${ref}`);
      const next = fills.shift() ?? { ok: true, proven: true };
      if (!('edge' in next)) return next;
      context.authorize();
      return context.diagnoseRefusal(
        () => ({ stage: 'dispatch', mutating: true, nativeCode: 'STALE_REF' }),
        () => context.refuseFrontEdge(next.edge),
      );
    },
    async scroll() {
      calls.push('scroll');
      return { ok: true, proven: false };
    },
    async back() {
      return { ok: true, proven: false };
    },
    async dialog() {
      return { ok: true, proven: true };
    },
    async screenshot(name) {
      return name;
    },
    now: () => (clock += 100),
    async sleep(ms) {
      clock += ms;
    },
    row: () => undefined,
    note: (line) => notes.push(line),
  };
  return { deps, calls, notes };
}

const fill = parsePlan('1. Fill "street" with "synthetic-street"\n').blocks![0];
const fills = (f: ReturnType<typeof fake>) => f.calls.filter((c) => c.startsWith('fill')).length;
const moved: ActResult = { ok: false, proven: false, mutation: 'none', error: MOVED };
const seen = (outcome: Awaited<ReturnType<typeof walkBlock>>) =>
  renderReason(outcome.failure?.seen ?? '', (text) => text);
const REFUSED =
  /; nothing was typed \(keyboard shown\); QaReN does not send a moved Fill again on iOS; let the form settle before this Fill, for example wait for the field first/;
const origins = (f: ReturnType<typeof fake>) =>
  f.notes
    .filter((note) => note.startsWith('fill-moved-refused '))
    .map((note) => JSON.parse(note.slice('fill-moved-refused '.length)));

// One Fill dispatch, the step failed with the moved code, and no retry row.
function refusedOnce(f: ReturnType<typeof fake>, outcome: Awaited<ReturnType<typeof walkBlock>>) {
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(seen(outcome), /^TARGET_MOVED_BEFORE_DISPATCH: /);
  assert.equal(
    outcome.rows.some((row) => row.outcome === 'retry'),
    false,
  );
}

test('a Fill the iOS runner refused as moved is not sent again, even when the field then holds still', async () => {
  // develop retried here once the field held still at y=300 and passed.
  const f = fake(
    [form(400), form(350), form(300), form(300), form(300)],
    [{ ...moved, bindingLost: 'moved' }],
  );
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
  assert.match(seen(outcome), REFUSED);
  assert.match(seen(outcome), /the target \(.*input.*testID "street".*\)/);
  assert.deepEqual(origins(f), [{ v: 1, line: 1, origin: 'moved', keyboard: 'shown' }]);
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('a moved Fill result that lost its classification still fails closed on the moved code', async () => {
  const f = fake([form(400), form(350), form(300), form(300), form(300)], [moved]);
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
  assert.match(seen(outcome), REFUSED);
  assert.deepEqual(origins(f), [{ v: 1, line: 1, origin: 'unclassified', keyboard: 'shown' }]);
});

test('a moved Fill whose field keeps moving is refused without a second send', async () => {
  const f = fake([form(400), form(380), form(360), form(340), form(320), form(300)], [moved]);
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
  assert.match(seen(outcome), REFUSED);
});

test('a moved Fill whose field stops resolving is refused without a second send', async () => {
  // The field under the same frame now carries another id, so the moved target is absent.
  const f = fake([form(400), form(300, { id: 'city' })], [moved]);
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('a moved Fill whose phrase would resolve another field is refused before any re-resolution', async () => {
  const address = (y: number, label: string, other?: string): Screen => {
    const fields = [
      { ref: '@a', identifier: 'addr-a', label, y },
      ...(other ? [{ ref: '@b', identifier: 'addr-b', label: other, y: 600 }] : []),
    ];
    return {
      ...join(
        [
          {
            ref: '@app',
            index: 0,
            type: 'Application',
            rect: { x: 0, y: 0, width: 400, height: 800 },
          },
          ...fields.map(({ y: top, ...field }, index) => ({
            ...field,
            index: index + 1,
            parentIndex: 0,
            type: 'TextField',
            hittable: true,
            rect: { x: 20, y: top, width: 300, height: 44 },
          })),
        ],
        [],
      ),
      keyboardVisible: true,
      coverage: { native: 'complete', react: 'complete' },
    };
  };
  // addr-a settles at y=300 under its id, but the label "Street" now belongs to addr-b.
  const f = fake([address(400, 'Street'), address(300, 'Old', 'Street')], [moved]);
  const outcome = await walkBlock(
    parsePlan('1. Fill "Street" with "synthetic-street"\n').blocks![0],
    f.deps,
  );
  refusedOnce(f, outcome);
  assert.equal(f.calls.includes('fill @b'), false);
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('a moved refusal that may have typed is never retried', async () => {
  const f = fake([form(400), form(300)], [{ ...moved, mutation: 'possible' }]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(seen(outcome), /the fill may have mutated the field; not retrying/);
});

test('a moved Fill with the keyboard hidden names that state', async () => {
  const hidden = { keyboard: false };
  const f = fake(
    [form(400, hidden), form(350, hidden), form(300, hidden), form(300, hidden), form(300, hidden)],
    [moved],
  );
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
  assert.match(seen(outcome), /; nothing was typed \(keyboard hidden\); QaReN does not send/);
  assert.deepEqual(origins(f), [{ v: 1, line: 1, origin: 'unclassified', keyboard: 'hidden' }]);
});

test('a Fill the iOS runner refused at its input edge with nothing typed is not sent again', async () => {
  // develop settled and retried this once on the same target.
  const f = fake([form(400), form(350), form(300), form(300), form(300)], [{ edge: 'none' }]);
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
  assert.match(
    seen(outcome),
    /^TARGET_MOVED_BEFORE_DISPATCH: the runner refused the bound field at its input edge \(STALE_REF\); the target \(/,
  );
  assert.match(seen(outcome), REFUSED);
  assert.deepEqual(origins(f), [{ v: 1, line: 1, origin: 'dispatch-context', keyboard: 'shown' }]);
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('an input-edge refusal whose field keeps moving is refused without a second send', async () => {
  const f = fake(
    [form(400), form(380), form(360), form(340), form(320), form(300)],
    [{ edge: 'none' }],
  );
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
});

test('an input-edge refusal that may have typed stays uncertain and is not retried', async () => {
  const f = fake([form(400), form(300)], [{ edge: 'possible' }]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(JSON.stringify(outcome.failure?.seen), /ACTION_OUTCOME_UNCERTAIN/);
});

test('an Android input-edge refusal keeps failing at once', async () => {
  const f = fake([form(400), form(300), form(300)], [{ edge: 'none' }], 'android');
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.equal(
    outcome.rows.find((row) => row.outcome === 'retry'),
    undefined,
  );
});

for (const [origin, error] of [
  [
    'no-input-at-edge',
    "NO_TEXT_INPUT_TARGET: The fill's native attempt was refused before mutation: no text input at the bound target",
  ],
  [
    'bind-lost',
    'NO_TEXT_INPUT_TARGET: The fill could not bind an exact input: ref @e3 identity is absent in the current snapshot. No text was entered.',
  ],
] as const) {
  test(`an iOS Fill whose handler lost its bound input (${origin}) is refused under the moved code`, async () => {
    // develop sent this again through the generic retry.
    const f = fake(
      [form(400), form(400), form(400)],
      [{ ok: false, proven: false, mutation: 'none', error, bindingLost: origin }],
    );
    const outcome = await walkBlock(fill, f.deps);
    refusedOnce(f, outcome);
    assert.match(
      seen(outcome),
      new RegExp(
        `^TARGET_MOVED_BEFORE_DISPATCH: the fill lost its bound input before typing \\(NO_TEXT_INPUT_TARGET: `,
      ),
    );
    assert.deepEqual(origins(f), [{ v: 1, line: 1, origin, keyboard: 'shown' }]);
  });
}

test('an iOS no-mutation Fill refusal that names no lost binding still retries once', async () => {
  // The handler's own snapshot refusal proves nothing about the field, so the gate stays shut.
  const f = fake(
    [form(400), form(400), form(400)],
    [
      {
        ok: false,
        proven: false,
        mutation: 'none',
        error:
          'NO_TEXT_INPUT_TARGET: The fill could not snapshot the screen to bind "@field" (timeout); no text was entered.',
      },
    ],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'pass', seen(outcome));
  assert.equal(fills(f), 2);
  assert.deepEqual(origins(f), []);
});

test('an iOS Tap refused as moved keeps its own path', async () => {
  const f = fake([form(400), form(400), form(400)], []);
  let presses = 0;
  f.deps.press = async () => {
    presses += 1;
    return {
      ok: false,
      proven: false,
      mutation: 'none',
      error: MOVED,
      bindingLost: 'moved',
    };
  };
  const outcome = await walkBlock(parsePlan('1. Tap "street"\n').blocks![0], f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.ok(presses >= 1);
  assert.doesNotMatch(seen(outcome), /QaReN does not send a moved Fill again/);
  assert.deepEqual(origins(f), []);
});

// The field inside a scroll view, below the fold until the walker's clearance scroll.
function scrollForm(y: number, { secure = false }: { secure?: boolean } = {}): Screen {
  return {
    ...join(
      [
        {
          ref: '@app',
          index: 0,
          type: 'Application',
          rect: { x: 0, y: 0, width: 400, height: 800 },
        },
        {
          ref: '@scroll',
          index: 1,
          parentIndex: 0,
          type: 'ScrollView',
          rect: { x: 0, y: 0, width: 400, height: 800 },
        },
        {
          ref: '@field',
          index: 2,
          parentIndex: 1,
          type: 'TextField',
          identifier: 'street',
          hittable: true,
          rect: { x: 20, y, width: 300, height: 44 },
        },
        ...(secure
          ? [
              {
                ref: '@pin',
                index: 3,
                parentIndex: 1,
                type: 'SecureTextField',
                identifier: 'pin',
                hittable: true,
                rect: { x: 20, y: 100, width: 300, height: 44 },
              },
            ]
          : []),
      ],
      [],
    ),
    keyboardVisible: true,
    coverage: { native: 'complete', react: 'complete' },
  };
}

test('a Fill refused as moved after a clearance scroll in the same step is not sent again', async () => {
  // develop skipped the identity check after any scroll and sent the Fill again.
  const f = fake(
    [scrollForm(1000), scrollForm(300), scrollForm(300), scrollForm(300), scrollForm(300)],
    [moved],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(f.calls.filter((call) => call === 'scroll').length, 1, f.calls.join(','));
  refusedOnce(f, outcome);
});

const OCCLUDED: ActResult = {
  ok: false,
  proven: false,
  mutation: 'none',
  error: 'FOCUS_TARGET_OCCLUDED: the focus or tap point is covered by another element',
};

test('a Fill refused as moved after an occlusion clearance in the same step is not sent again', async () => {
  // develop scrolled clear of the cover, sent the Fill, and on the moved refusal sent it a third time.
  const f = fake(
    [scrollForm(700), scrollForm(500), scrollForm(500), scrollForm(500), scrollForm(500)],
    [OCCLUDED, moved],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 2, f.calls.join(','));
  assert.match(seen(outcome), /^TARGET_MOVED_BEFORE_DISPATCH: /);
  assert.match(seen(outcome), REFUSED);
});

test('a single-attempt Fill refused as moved is not sent again through recovery', async () => {
  // develop's last-attempt recovery declined the system alert and re-entered the Fill.
  const alertUp: Screen = {
    ...join(
      [
        { ref: '@alert', index: 0, type: 'Alert', rect: { x: 0, y: 0, width: 400, height: 800 } },
        { ref: '@allow', index: 1, parentIndex: 0, type: 'Button', label: 'Allow', hittable: true },
        {
          ref: '@deny',
          index: 2,
          parentIndex: 0,
          type: 'Button',
          label: "Don't Allow",
          hittable: true,
        },
      ],
      [],
    ),
    front: 'dialog',
    coverage: { native: 'incomplete', react: 'complete' },
    captureCoverage: { native: 'complete', react: 'complete' },
  };
  let alert = false;
  const f = fake([form(400)], [moved]);
  const capture = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => (alert ? alertUp : capture(options));
  const fillOnce = f.deps.fill;
  f.deps.fill = async (ref, text, context) => {
    const result = await fillOnce(ref, text, context);
    alert = fills(f) === 1;
    return result;
  };
  f.deps.dialog = async () => {
    f.calls.push('dialog');
    alert = false;
    return { ok: true, proven: true, executed: true };
  };
  f.deps.hideDevMenu = async () => ({ ok: true, proven: true });
  const outcome = await walkBlock(fill, f.deps, undefined, undefined, undefined, undefined, {
    singleAttempt: true,
  });
  refusedOnce(f, outcome);
});

for (const videoPolicy of ['strict', 'non-strict'] as const) {
  test(`a moved Fill on a concealing screen masks the target and notes no identity (${videoPolicy})`, async () => {
    const screen = scrollForm(300, { secure: true });
    const f = fake([screen], [{ ...moved, bindingLost: 'moved' }]);
    f.deps.videoPolicy = videoPolicy;
    const outcome = await walkBlock(fill, f.deps);
    refusedOnce(f, outcome);
    const identity = segments(outcome.failure!.seen).find(
      (segment) => typeof segment !== 'string' && segment.app.includes('street'),
    );
    assert.ok(identity && typeof identity !== 'string');
    assert.ok(identity.withheld, 'a concealing screen withholds the target identity');
    assert.doesNotMatch(seen(outcome), /street|synthetic-street/);
    assert.deepEqual(origins(f), [{ v: 1, line: 1, origin: 'moved', keyboard: 'shown' }]);
    assert.doesNotMatch(f.notes.join('\n'), /street|synthetic-street/);
  });
}
