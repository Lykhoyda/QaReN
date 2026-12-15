// Interim rule for the moved iOS Fill: an iOS Fill whose bound input was lost before typing
// fails at once with TARGET_MOVED_BEFORE_DISPATCH and is never sent again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join, type Screen } from '../../../dist/qa/screen.js';
import { renderReason, segments } from '../../../dist/qa/untrusted.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import { checkQaNativeOutcome } from '../../../dist/runners/qa-native-policy.js';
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

// Fill fixtures that act on the real dispatch context:
// edge: the Android runner refused at its input edge after the send;
// native: the iOS client authorized the send and the runner answered with this code and mutation,
// as qaren-ios-runner-client.ts does;
// lose: the handler or wrapper lost the bound input before any send;
// invalidate: an unrelated pre-send invalidation.
type Fixture =
  | ActResult
  | { edge: 'none' | 'possible' }
  | { native: string; nativeMutation: 'none' | 'possible'; error?: string }
  | { lose: 'bind-lost' | 'no-input-at-edge' }
  | { invalidate: true };

function fake(screens: Screen[], fills: Fixture[], platform: WalkerDeps['platform'] = 'ios') {
  const calls: string[] = [];
  const notes: string[] = [];
  const shots: string[] = [];
  const queue = [...screens];
  let clock = 0;
  // Native codes of the sends authorized through the dispatch context, in order; a returned
  // ActResult fixture authorizes none.
  const sent: string[] = [];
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
      if ('lose' in next) return context.loseBinding(next.lose);
      if ('invalidate' in next) return context.invalidate();
      if (!('edge' in next) && !('native' in next)) return next;
      context.authorize();
      sent.push('edge' in next ? 'STALE_REF' : next.native);
      if ('edge' in next)
        return context.diagnoseRefusal(
          () => ({ stage: 'dispatch', mutating: true, nativeCode: 'STALE_REF' }),
          () => context.refuseFrontEdge(next.edge),
        );
      context.diagnoseRefusal(
        () => ({
          stage: 'native-response',
          mutating: true,
          responseOk: false,
          nativeCode: next.native,
          nativeMutation: next.nativeMutation,
        }),
        () => checkQaNativeOutcome(context, next.native, undefined, undefined, next.nativeMutation),
      );
      return {
        ok: false,
        proven: false,
        mutation: next.nativeMutation,
        error: next.error ?? next.native,
      };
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
      shots.push(name);
      return name;
    },
    now: () => (clock += 100),
    async sleep(ms) {
      clock += ms;
    },
    row: () => undefined,
    note: (line) => notes.push(line),
  };
  return {
    deps,
    calls,
    notes,
    shots,
    sent,
    get sends() {
      return sent.length;
    },
  };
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

const SETTLE =
  'Let the form settle before the Fill at line 1, for example add a Wait step for the field before it.';

function refusedOnce(f: ReturnType<typeof fake>, outcome: Awaited<ReturnType<typeof walkBlock>>) {
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(seen(outcome), /^TARGET_MOVED_BEFORE_DISPATCH: /);
  assert.equal(outcome.failure?.suggestion, SETTLE);
  assert.equal(outcome.failure?.screenshot, undefined);
  assert.equal(
    outcome.rows.some((row) => row.outcome === 'retry'),
    false,
  );
}

test('a Fill the iOS runner refused as moved is not sent again, even when the field then holds still', async () => {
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
  assert.deepEqual(origins(f), []);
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

// The baseline's chain: one native send, the iOS runner answers NO_TEXT_INPUT_TARGET with mutation
// none, checkQaNativeOutcome invalidates the context as attested, and the dispatch context carries it.
for (const code of ['NO_TEXT_INPUT_TARGET', 'KEYBOARD_TARGET_STALE', 'STALE_REF']) {
  test(`an iOS runner ${code} refusal with nothing typed is refused through the dispatch context`, async () => {
    const f = fake(
      [form(400), form(350), form(300), form(300), form(300)],
      [{ native: code, nativeMutation: 'none' }],
    );
    const outcome = await walkBlock(fill, f.deps);
    refusedOnce(f, outcome);
    assert.equal(f.sends, 1);
    assert.match(
      seen(outcome),
      new RegExp(
        `^TARGET_MOVED_BEFORE_DISPATCH: the runner refused the bound field at its input edge \\(${code}\\); the target \\(`,
      ),
    );
    assert.match(seen(outcome), REFUSED);
    assert.deepEqual(origins(f), [
      { v: 1, line: 1, origin: 'dispatch-context', keyboard: 'shown' },
    ]);
    assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
  });
}

test('an iOS runner input-edge refusal whose field keeps moving is refused without settle reads', async () => {
  const f = fake(
    [form(400), form(380), form(360), form(340), form(320), form(300)],
    [{ native: 'STALE_REF', nativeMutation: 'none' }],
  );
  const outcome = await walkBlock(fill, f.deps);
  refusedOnce(f, outcome);
  assert.deepEqual(f.sent, ['STALE_REF']);
  // The refusal ends the step on the send itself: no capture follows it to watch the field settle.
  assert.deepEqual(f.calls, ['capture', 'fill @field']);
  assert.doesNotMatch(seen(outcome), /did not settle/);
});

test('an iOS runner refusal that may have typed stays uncertain and is not retried', async () => {
  const f = fake(
    [form(400), form(300)],
    [{ native: 'NO_TEXT_INPUT_TARGET', nativeMutation: 'possible' }],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.equal(f.sends, 1);
  assert.match(JSON.stringify(outcome.failure?.seen), /ACTION_OUTCOME_UNCERTAIN/);
  assert.deepEqual(origins(f), []);
});

for (const [origin, words] of [
  ['bind-lost', 'the bind snapshot no longer held the input the step bound'],
  ['no-input-at-edge', 'the bound input could not be rebound in the current snapshot'],
] as const) {
  test(`an iOS Fill that lost its bound input before any send (${origin}) is refused with no native send`, async () => {
    const f = fake([form(400), form(400), form(400)], [{ lose: origin }]);
    const outcome = await walkBlock(fill, f.deps);
    refusedOnce(f, outcome);
    assert.equal(f.sends, 0);
    assert.match(
      seen(outcome),
      new RegExp(`^TARGET_MOVED_BEFORE_DISPATCH: ${words}; the target \\(`),
    );
    assert.match(seen(outcome), REFUSED);
    assert.deepEqual(origins(f), [{ v: 1, line: 1, origin, keyboard: 'shown' }]);
  });
}

test('an unrelated pre-send invalidation of an iOS Fill is not reported as moved', async () => {
  const f = fake([form(400), form(400), form(400)], [{ invalidate: true }]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(f.sends, 0);
  assert.equal(fills(f), 1);
  assert.match(seen(outcome), /^ACTION_CONTEXT_CHANGED; /);
  assert.doesNotMatch(seen(outcome), /TARGET_MOVED_BEFORE_DISPATCH/);
  assert.deepEqual(origins(f), []);
});

test('an Android Fill that lost its binding before any send keeps its own refusal', async () => {
  const f = fake([form(400), form(400), form(400)], [{ lose: 'bind-lost' }], 'android');
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(f.sends, 0);
  assert.equal(fills(f), 1);
  assert.match(seen(outcome), /^ACTION_CONTEXT_CHANGED; /);
  assert.doesNotMatch(seen(outcome), /TARGET_MOVED_BEFORE_DISPATCH/);
  assert.deepEqual(origins(f), []);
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
  assert.deepEqual(origins(f), []);
});

for (const [name, error] of [
  [
    'a failed bind snapshot',
    'NO_TEXT_INPUT_TARGET: The fill could not snapshot the screen to bind "@field" (timeout); no text was entered.',
  ],
  [
    'an unproven live hit',
    'LIVE_HIT_UNPROVEN: the live hit at the focus point was not the bound input',
  ],
] as const) {
  test(`an iOS no-mutation Fill refusal from ${name} names no lost binding and retries once`, async () => {
    const f = fake(
      [form(400), form(400), form(400)],
      [{ ok: false, proven: false, mutation: 'none', error }],
    );
    const outcome = await walkBlock(fill, f.deps);
    assert.equal(outcome.block.outcome, 'pass', seen(outcome));
    assert.equal(fills(f), 2);
    assert.deepEqual(origins(f), []);
  });
}

// A synthetic ActResult carrying the moved code on a non-iOS walker. Real Android input-edge
// refusals leave through the dispatch context and fail at once (see the Android test above); this
// pins only that the walker adds no iOS-style settle reads around such a result. The field keeps
// moving across every capture, so any settle loop would exhaust its reads and fail the step.
test('a synthetic moved Fill result on a non-iOS walker is retried once without settle reads', async () => {
  const moving = Array.from({ length: 40 }, (_, i) => form(400 - i * 7));
  const f = fake(moving, [moved, { ok: true, proven: true }], 'android');
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'pass', seen(outcome));
  assert.equal(fills(f), 2);
  assert.equal(outcome.rows.filter((row) => row.outcome === 'retry').length, 1);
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
  // A refused Tap enters the observation window and is never sent again.
  assert.equal(presses, 1);
  assert.match(seen(outcome), /^ACTION_OUTCOME_UNCERTAIN: .*The original action was never sent/);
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
  const f = fake(
    [scrollForm(1000), scrollForm(300), scrollForm(300), scrollForm(300), scrollForm(300)],
    [{ native: 'NO_TEXT_INPUT_TARGET', nativeMutation: 'none' }],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(f.calls.filter((call) => call === 'scroll').length, 1, f.calls.join(','));
  refusedOnce(f, outcome);
  assert.equal(f.sends, 1);
});

test('a Fill refused as moved after an occlusion clearance in the same step is not sent again', async () => {
  const f = fake(
    [scrollForm(700), scrollForm(500), scrollForm(500), scrollForm(500), scrollForm(500)],
    [
      {
        native: 'FOCUS_TARGET_OCCLUDED',
        nativeMutation: 'none',
        error: 'FOCUS_TARGET_OCCLUDED: the focus or tap point is covered by another element',
      },
      { native: 'NO_TEXT_INPUT_TARGET', nativeMutation: 'none' },
    ],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  // The occluded send, the clearance, one type request after it, and nothing after the moved refusal.
  assert.deepEqual(f.sent, ['FOCUS_TARGET_OCCLUDED', 'NO_TEXT_INPUT_TARGET']);
  const firstFill = f.calls.indexOf('fill @field');
  const lastFill = f.calls.lastIndexOf('fill @field');
  assert.ok(
    f.calls.slice(firstFill + 1, lastFill).includes('scroll'),
    `a clearance scroll between the two sends: ${f.calls.join(',')}`,
  );
  assert.equal(fills(f), 2);
  assert.match(seen(outcome), /^TARGET_MOVED_BEFORE_DISPATCH: /);
  assert.match(seen(outcome), REFUSED);
  assert.equal(outcome.failure?.suggestion, SETTLE);
});

test('a single-attempt Fill refused as moved is not sent again through recovery', async () => {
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

  test(`a moved Fill takes no screenshot after a secure field appears (${videoPolicy})`, async () => {
    // Public when the step judged privacy; a secure field is on screen once the input has moved.
    const f = fake(
      [scrollForm(300), scrollForm(300, { secure: true })],
      [{ native: 'NO_TEXT_INPUT_TARGET', nativeMutation: 'none' }],
    );
    f.deps.videoPolicy = videoPolicy;
    const outcome = await walkBlock(fill, f.deps);
    refusedOnce(f, outcome);
    assert.deepEqual(f.shots, []);
    assert.equal(
      outcome.rows.some((row) => row.screenshot !== undefined),
      false,
    );
  });
}
