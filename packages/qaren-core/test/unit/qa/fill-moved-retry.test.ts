// AI-871: a Fill the runner refused as moved before typing settles and retries once on the same field.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join, type Screen } from '../../../dist/qa/screen.js';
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
  };
  return { deps, calls };
}

const fill = parsePlan('1. Fill "street" with "synthetic-street"\n').blocks![0];
const fills = (f: ReturnType<typeof fake>) => f.calls.filter((c) => c.startsWith('fill')).length;
const moved: ActResult = { ok: false, proven: false, mutation: 'none', error: MOVED };

test('a Fill refused as moved retries once on the same field after its frame holds still', async () => {
  // Attempt 1 reads y=400; the refusal's readback sees the field mid-scroll; it then settles at y=300.
  const f = fake([form(400), form(350), form(300), form(300), form(300)], [moved]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure?.seen));
  assert.equal(fills(f), 2);
  const retry = outcome.rows.find((row) => row.outcome === 'retry');
  assert.match(
    String(retry?.reason),
    /^TARGET_MOVED_BEFORE_DISPATCH: .*; nothing was typed \(keyboard shown\); retrying once on the same target after its frame holds still$/,
  );
  const pass = outcome.rows.find((row) => row.outcome === 'pass');
  assert.match(
    String(pass?.reason),
    /the target moved before the first dispatch \(keyboard shown\) and nothing was typed then; on the retry the same target held still at 20,300,300,44 and was filled once/,
  );
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('a moved Fill whose field keeps moving is not typed again', async () => {
  const f = fake([form(400), form(380), form(360), form(340), form(320), form(300)], [moved]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(
    JSON.stringify(outcome.failure?.seen),
    /TARGET_MOVED_BEFORE_DISPATCH: .*did not settle across \d+ captures .*it was not dispatched again/,
  );
});

test('a moved Fill whose field stops resolving is not typed again', async () => {
  // The field under the same frame now carries another id, so the moved target is absent.
  const f = fake([form(400), form(300, { id: 'city' })], [moved]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(
    JSON.stringify(outcome.failure?.seen),
    /TARGET_MOVED_BEFORE_DISPATCH: .*did not settle across \d+ captures \(absent \| absent \| absent \| absent\); it was not dispatched again/,
  );
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('a moved Fill whose phrase resolves another field after the settle is not typed again', async () => {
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
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(
    JSON.stringify(outcome.failure?.seen),
    /TARGET_MOVED_BEFORE_DISPATCH: .*the retry resolved .*addr-b.* at 20,600,300,44.*not the target that settled .*addr-a.* at 20,300,300,44\); it was not dispatched/,
  );
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('a moved refusal that may have typed is never retried', async () => {
  const f = fake([form(400), form(300)], [{ ...moved, mutation: 'possible' }]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(
    JSON.stringify(outcome.failure?.seen),
    /the fill may have mutated the field; not retrying/,
  );
});

test('a moved Fill with the keyboard hidden names that state', async () => {
  const hidden = { keyboard: false };
  const f = fake(
    [form(400, hidden), form(350, hidden), form(300, hidden), form(300, hidden), form(300, hidden)],
    [moved],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure?.seen));
  assert.match(
    String(outcome.rows.find((row) => row.outcome === 'retry')?.reason),
    /\(keyboard hidden\)/,
  );
});

test('a Fill the iOS runner refused at its input edge with nothing typed settles and retries once', async () => {
  const f = fake([form(400), form(350), form(300), form(300), form(300)], [{ edge: 'none' }]);
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure?.seen));
  assert.equal(fills(f), 2);
  assert.match(
    String(outcome.rows.find((row) => row.outcome === 'retry')?.reason),
    /^TARGET_MOVED_BEFORE_DISPATCH: the runner refused the bound field at its input edge \(STALE_REF\); nothing was typed \(keyboard shown\); retrying once on the same target after its frame holds still$/,
  );
  assert.match(
    String(outcome.rows.find((row) => row.outcome === 'pass')?.reason),
    /on the retry the same target held still at 20,300,300,44 and was filled once/,
  );
  assert.doesNotMatch(JSON.stringify(outcome), /synthetic-street/);
});

test('an input-edge refusal whose field keeps moving is not typed again', async () => {
  const f = fake(
    [form(400), form(380), form(360), form(340), form(320), form(300)],
    [{ edge: 'none' }],
  );
  const outcome = await walkBlock(fill, f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(fills(f), 1);
  assert.match(
    JSON.stringify(outcome.failure?.seen),
    /TARGET_MOVED_BEFORE_DISPATCH: the runner refused .*did not settle across \d+ captures .*it was not dispatched again/,
  );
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
