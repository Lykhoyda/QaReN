// Scroll right until / Swipe left until: the walker drags only the target's own sideways list,
// places the target inside it, and stops with a typed refusal that says whether the list moved.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { join, type DigestEntry, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import {
  horizontalPlacement,
  horizontalScrollBand,
  horizontalScrollOwner,
  sameScrollOwner,
} from '../../../dist/qa/resolve.js';
import { horizontalMotion } from '../../../dist/qa/scroll-motion.js';
import type { HitProbeResult } from '../../../dist/qa/live-hit.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const WIDTH = 402;
const HEIGHT = 874;
const ROW = { x: 0, y: 199, width: WIDTH, height: 49 };
const CHIPS = ['a', 'b', 'c', 'd', 'e'];
const CHIP_WIDTH = 101;
const GAP = 8;

// The chip row screen: a vertical page holding one or two sideways rows of chips; `offset` is how
// far the first row's content has moved left.
function chipScreen(
  offset: number,
  options: {
    rows?: number;
    sideways?: boolean;
    native?: 'complete' | 'incomplete';
    seen?: boolean;
    // Chips that appear in the second row, beside its own.
    secondRow?: string[];
    // An app-owned alert open below the rows, its box clear of them.
    alert?: boolean;
    // A button on the page below the rows, in no sideways list.
    outside?: string;
    // That button's testID, when it is not its label.
    outsideId?: string;
  } = {},
): Screen {
  const nodes: NativeNode[] = [
    {
      ref: '@app',
      index: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    },
    {
      ref: '@win',
      index: 1,
      parentIndex: 0,
      type: 'Window',
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    },
    {
      ref: '@page',
      index: 2,
      parentIndex: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    },
    {
      ref: '@title',
      index: 3,
      parentIndex: 2,
      type: 'StaticText',
      label: 'Chip row',
      hittable: true,
      rect: { x: 16, y: 120, width: 200, height: 30 },
    },
  ];
  const rows = options.rows ?? 1;
  for (let r = 0; r < rows; r += 1) {
    const rowIndex = nodes.length;
    const y = ROW.y + r * 100;
    nodes.push({
      ref: `@row-${r}`,
      index: rowIndex,
      parentIndex: 2,
      type: 'ScrollView',
      identifier: `chip-row-${r}`,
      rect: { ...ROW, y },
    });
    const shift = r === 0 ? offset : 0;
    for (const [i, name] of CHIPS.entries()) {
      // A row that does not scroll sideways keeps all its chips inside its own frame.
      const x = options.sideways === false ? 8 + i * 70 : 8 + i * (CHIP_WIDTH + GAP) - shift;
      const width = options.sideways === false ? 60 : CHIP_WIDTH;
      const id = r === 0 ? `chip-${name}` : `toggle-${name}`;
      nodes.push({
        ref: `@${id}`,
        index: nodes.length,
        parentIndex: rowIndex,
        type: 'Button',
        identifier: id,
        label: name.toUpperCase(),
        hittable: x >= 0 && x + width <= WIDTH,
        rect: { x, y: y + 8, width, height: 33 },
      });
    }
    if (r === 1)
      for (const id of options.secondRow ?? [])
        nodes.push({
          ref: `@${id}`,
          index: nodes.length,
          parentIndex: rowIndex,
          type: 'Button',
          identifier: id,
          label: id,
          hittable: true,
          rect: { x: 120, y: y + 8, width: CHIP_WIDTH, height: 33 },
        });
  }
  if (options.outside)
    nodes.push({
      ref: `@${options.outside}`,
      index: nodes.length,
      parentIndex: 2,
      type: 'Button',
      identifier: options.outsideId ?? options.outside,
      label: options.outside,
      hittable: true,
      rect: { x: 16, y: 420, width: 200, height: 44 },
    });
  if (options.alert)
    nodes.push(
      {
        ref: '@alert',
        index: nodes.length,
        parentIndex: 0,
        type: 'Alert',
        label: 'Discard changes?',
        rect: { x: 60, y: 560, width: 280, height: 160 },
      },
      {
        ref: '@discard',
        index: nodes.length + 1,
        parentIndex: nodes.length,
        type: 'Button',
        label: 'Discard',
        hittable: true,
        rect: { x: 60, y: 676, width: 280, height: 44 },
      },
    );
  const screen = join(nodes, [], 'app', {
    native: options.native ?? 'complete',
    react: 'complete',
  });
  // A phrase target is judged by the model, which reads only elements with proven visibility.
  if (options.seen)
    for (const element of screen.elements)
      if (element.semantic && !element.offscreen)
        element.semantic = { ...element.semantic, visibility: 'visible' };
  return screen;
}

function chipWalker(
  move: (direction: string, distance?: number) => number,
  rows = 1,
  later: (offset: number, drags: number) => Screen = (offset) => chipScreen(offset, { rows }),
) {
  let offset = 0;
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const drags: {
    direction: string;
    distance?: number;
    within?: unknown;
    endAtRest?: boolean;
  }[] = [];
  f.deps.captureScreen = async () => later(offset, drags.length);
  f.deps.scroll = async (direction, _context, distance, within, endAtRest) => {
    drags.push({ direction, distance, within, endAtRest });
    f.actions.push(`scroll ${direction}`);
    offset += move(direction, distance);
    return { ok: true, proven: true };
  };
  return { f, drags, offset: () => offset };
}

const target = (phrase: string) => ({ phrase, quoted: phrase });

test('the owner of an off-screen chip is its own sideways row, not the vertical page', () => {
  const screen = chipScreen(0);
  const owner = horizontalScrollOwner(target('chip-e'), screen);
  assert.ok(typeof owner !== 'string');
  assert.equal(owner.testID, 'chip-row-0');
  const later = chipScreen(120);
  assert.ok(sameScrollOwner(owner, horizontalScrollOwner(target('chip-e'), later) as never, later));
});

test('placement says the off-screen chip lies to the right and how far from the row centre', () => {
  const screen = chipScreen(0);
  const owner = horizontalScrollOwner(target('chip-e'), screen);
  assert.ok(typeof owner !== 'string');
  const placement = horizontalPlacement(target('chip-e'), screen, owner, 'right');
  const centre = 8 + 4 * (CHIP_WIDTH + GAP) + CHIP_WIDTH / 2;
  assert.deepEqual(placement, {
    placed: false,
    direction: 'right',
    distance: centre - WIDTH / 2,
  });
  assert.equal(horizontalPlacement(target('chip-a'), screen, owner, 'right')?.placed, true);
});

test('owners refuse rather than guess: no sideways row, or two rows for an absent target', () => {
  assert.equal(
    horizontalScrollOwner(target('chip-z'), chipScreen(0, { sideways: false })),
    'no-row',
  );
  assert.equal(horizontalScrollOwner(target('chip-z'), chipScreen(0, { rows: 2 })), 'several-rows');
  assert.equal(horizontalScrollOwner(target('Chip row'), chipScreen(0)), 'not-in-row');
});

// The trimmed band for the full-width row: 24 points from each side edge of the screen.
const ROW_BAND = { x: 24, y: 199, width: 354, height: 49 };

function reasonOf(result: unknown): string {
  return JSON.stringify(result);
}

function assertAbsent(result: { verdict: string }, reason: RegExp) {
  assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
  const text = reasonOf(result);
  assert.match(text, /"cause":"scroll_target_absent"/);
  assert.match(text, reason);
}

test('Scroll right until places the chip inside its row with one in-row drag, then Tap acts on it', async () => {
  const { f, drags } = chipWalker((direction, distance) =>
    direction === 'right' ? (distance ?? 150) : -(distance ?? 150),
  );
  const result = await runPlan(
    parsePlan('1. Scroll right until "chip-e"\n2. Tap "chip-e"').blocks!,
    f.deps,
  );
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(f.actions, ['scroll right', 'press @chip-e']);
  assert.equal(drags.length, 1);
  const [drag] = drags;
  assert.equal(drag.endAtRest, true);
  assert.equal(drag.distance, 8 + 4 * (CHIP_WIDTH + GAP) + CHIP_WIDTH / 2 - WIDTH / 2);
  assert.deepEqual(drag.within, ROW_BAND);
});

test('Swipe left until is the same step: the content comes from the right', async () => {
  const { f } = chipWalker((direction, distance) =>
    direction === 'right' ? (distance ?? 150) : 0,
  );
  const result = await runPlan(parsePlan('1. Swipe left until "chip-e"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(f.actions, ['scroll right']);
});

test('a target that never arrives fails after six in-row drags and says the list did not move', async () => {
  const { f, drags } = chipWalker(() => 0);
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: \\"chip-z\\" did not come into view after 6 sideways scrolls; the list did not move on any of 6 scrolls/,
  );
  assert.equal(drags.length, 6);
  for (const drag of drags) assert.deepEqual(drag.within, ROW_BAND);
});

test('a moving list that never shows the target reports how many drags moved it', async () => {
  const { f, drags } = chipWalker((direction) => (direction === 'right' ? 40 : -40));
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assertAbsent(result, /the list moved on 6 of 6 scrolls/);
  assert.equal(drags.length, 6);
});

test('with no sideways list on screen the step fails before any drag', async () => {
  const f = walker(
    [chipScreen(0, { sideways: false })],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: \\"chip-z\\" is not on screen, and no list on screen scrolls sideways; nothing was scrolled/,
  );
  assert.deepEqual(f.actions, []);
});

test('two sideways lists and an absent target fail before any drag', async () => {
  const { f } = chipWalker(() => 0, 2);
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: \\"chip-z\\" could be in more than one list that scrolls sideways; nothing was scrolled/,
  );
  assert.deepEqual(f.actions, []);
});

test('a target that appears in another sideways list after a drag is not a pass', async () => {
  const { f, drags } = chipWalker(
    () => 40,
    1,
    (offset, sent) =>
      sent ? chipScreen(offset, { rows: 2, secondRow: ['chip-z'] }) : chipScreen(offset),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: \\"chip-z\\" is no longer in the list the earlier scrolls moved; the list moved on 1 of 1 scrolls/,
  );
  assert.equal(drags.length, 1);
});

test('a target that appears outside every sideways list after a drag is not a pass', async () => {
  const { f, drags } = chipWalker(
    () => 40,
    1,
    (offset, sent) => (sent ? chipScreen(offset, { outside: 'chip-z' }) : chipScreen(offset)),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: \\"chip-z\\" is in no list that scrolls sideways; the list moved on 1 of 1 scrolls/,
  );
  assert.equal(drags.length, 1);
});

test('a first drag that expires before dispatch is not sent, so an outside target then in view passes', async () => {
  let expired = false;
  const { f, drags } = chipWalker(
    () => 40,
    1,
    (offset) => (expired ? chipScreen(offset, { outside: 'chip-z' }) : chipScreen(offset)),
  );
  const send = f.deps.scroll;
  f.deps.scroll = async (direction, context, ...rest) => {
    if (!expired) {
      expired = true;
      await f.deps.sleep(60_000);
      context.authorize();
    }
    return send(direction, context, ...rest);
  };
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(drags.length, 0);
});

test('a target already in view outside every sideways list passes without a drag', async () => {
  const { f, drags } = chipWalker(() => 0);
  const result = await runPlan(parsePlan('1. Scroll right until "Chip row"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(drags.length, 0);
});

test('a model-resolved target already in view passes without a drag, with or without a sideways list', async () => {
  for (const sideways of [true, false]) {
    const f = walker(
      [chipScreen(0, { sideways, seen: true })],
      scriptedJudge(() => ({ visibility_1: { type: 'noul', noul: 0.99 } })),
    );
    const result = await runPlan(parsePlan('1. Scroll right until the first chip').blocks!, f.deps);
    assert.equal(result.verdict, 'PASS', JSON.stringify(result));
    assert.deepEqual(f.actions, []);
  }
});

test('a label with two carriers in view in the same list passes without a drag', async () => {
  const screen = pageScreen('ScrollView', [
    { id: 'row', type: 'ScrollView', rect: { ...ROW } },
    ...chips(1, 207),
    ...[40, 160].map((x, i) => ({
      id: `same-${i}`,
      parent: 1,
      type: 'Button',
      label: 'Same',
      hittable: true,
      rect: { x, y: 207, width: 60, height: 33 },
    })),
  ]);
  const f = walker(
    [screen],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "Same"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(f.actions, []);
});

test('an incomplete capture refuses with its own cause instead of failing the step', async () => {
  const f = walker(
    [chipScreen(0, { sideways: false, native: 'incomplete' })],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assert.notEqual(result.verdict, 'PASS');
  assert.match(reasonOf(result), /SCREEN_EVIDENCE_INCOMPLETE/);
  assert.doesNotMatch(reasonOf(result), /scroll_target_absent/);
  assert.deepEqual(f.actions, []);
});

// Intent: a saved sideways Scroll whose stored testID is gone is walked again from its plan line,
// as other saved steps are.
async function replayAfterRename(platform: 'ios' | 'android', now: Screen, outsideId = 'chip-z') {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'qaren-sideways-'));
  mkdirSync(joinPath(appRoot, '.qaren'));
  const store = { appRoot, platform, appId: 'com.example.app' };
  const plan = parsePlan('1. Scroll right until "chip-z"').blocks!;
  const file = joinPath(appRoot, '.qaren', 'actions', `${plan[0].slug}.yaml`);
  const run = async (screen: Screen) => {
    const f = walker(
      [screen],
      scriptedJudge(() => assert.fail('quoted lines need no model')),
    );
    f.deps.platform = platform;
    const result = await runPlan(plan, f.deps, [], store);
    return { result, actions: f.actions, rows: result.steps.map((row) => row.outcome) };
  };
  const saved = await run(chipScreen(0, { sideways: false, outside: 'chip-z', outsideId }));
  assert.equal(saved.result.verdict, 'PASS', JSON.stringify(saved.result));
  const before = readFileSync(file, 'utf8');
  assert.match(before, outsideId ? /id: "chip-z"/ : /text: "chip-z"/);
  const replayed = await run(now);
  const after = readFileSync(file, 'utf8');
  rmSync(appRoot, { recursive: true, force: true });
  return { ...replayed, before, after };
}

for (const platform of ['ios', 'android'] as const) {
  test(`a saved sideways Scroll whose testID is gone is walked again and passes on the words (${platform})`, async () => {
    const { result, actions, after, rows } = await replayAfterRename(
      platform,
      chipScreen(0, { sideways: false, outside: 'chip-z', outsideId: 'renamed' }),
    );
    assert.equal(result.verdict, 'PASS', JSON.stringify(result));
    assert.deepEqual(actions, []);
    assert.deepEqual(rows, ['retry', 'pass']);
    assert.match(after, /id: "renamed"/);
  });

  for (const [saved, outsideId] of [
    ['testID', 'chip-z'],
    ['text', ''],
  ]) {
    test(`a sideways Scroll saved by ${saved} and walked again without its words fails on the screen (${platform})`, async () => {
      const { result, actions, before, after, rows } = await replayAfterRename(
        platform,
        chipScreen(0, { sideways: false }),
        outsideId,
      );
      assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
      assert.match(reasonOf(result), /is not on screen/);
      assert.deepEqual(actions, []);
      assert.deepEqual(rows, ['retry', 'fail']);
      assert.equal(after, before);
    });
  }
}

// Intent: a saved step's miss is the only new pass a sideways stop may add, so unresolved words
// still refuse without a recovery that dismisses a later prompt and passes on a retry.
test('unresolved words with no sideways list refuse without a recovery', async () => {
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const screen = chipScreen(0, { sideways: false });
  let reads = 0;
  let dismissed = false;
  f.deps.hideDevMenu = async () => assert.fail('unexpected overlay action');
  f.deps.dialog = async () => {
    dismissed = true;
    return { ok: true, proven: true };
  };
  f.deps.captureScreen = async () => {
    reads += 1;
    if (reads === 1) return { ...screen, unresolvedText: ['Offer'] };
    return dismissed
      ? chipScreen(0, { sideways: false, outside: 'Offer' })
      : { ...screen, front: 'dialog' as const };
  };
  await assert.rejects(
    runPlan(parsePlan('1. Scroll right until "Offer"').blocks!, f.deps),
    /VISIBILITY_UNSURE/,
  );
  assert.equal(dismissed, false);
});

// A screen made of the app, its window and a full-screen page of `pageType`, then `nodes`, whose
// indexes and parents are given relative to the page (0 is the page).
function pageScreen(
  pageType: string,
  nodes: (Omit<NativeNode, 'index' | 'parentIndex' | 'ref'> & { id: string; parent?: number })[],
  digest: DigestEntry[] = [],
): Screen {
  const all: NativeNode[] = [
    {
      ref: '@app',
      index: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    },
    {
      ref: '@win',
      index: 1,
      parentIndex: 0,
      type: 'Window',
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    },
    {
      ref: '@page',
      index: 2,
      parentIndex: 1,
      type: pageType,
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    },
  ];
  for (const { id, parent, ...node } of nodes)
    all.push({
      ...node,
      ref: `@${id}`,
      index: all.length,
      parentIndex: 2 + (parent ?? 0),
      identifier: id,
    });
  return join(all, digest, 'app', { native: 'complete', react: 'complete' });
}

const chips = (parent: number, y: number, from = 8) =>
  CHIPS.map((name, i) => ({
    id: `c${parent}-${name}`,
    parent,
    type: 'android.widget.Button',
    hittable: true,
    rect: { x: from + i * (CHIP_WIDTH + GAP), y, width: CHIP_WIDTH, height: 33 },
  }));

test('an Android vertical page with an over-wide child is not a sideways list', () => {
  const screen = pageScreen('android.widget.ScrollView', [
    {
      id: 'banner',
      type: 'android.widget.ImageView',
      rect: { x: 0, y: 300, width: 600, height: 120 },
    },
  ]);
  assert.equal(horizontalScrollOwner(target('chip-z'), screen), 'no-row');
});

test('an Android sideways list is one by its type, even when every captured child fits', () => {
  const screen = pageScreen('android.widget.ScrollView', [
    {
      id: 'carousel',
      type: 'android.widget.HorizontalScrollView',
      rect: { ...ROW },
    },
    {
      id: 'only-chip',
      parent: 1,
      type: 'android.widget.Button',
      hittable: true,
      rect: { x: 8, y: 207, width: 101, height: 33 },
    },
  ]);
  const owner = horizontalScrollOwner(target('chip-z'), screen);
  assert.ok(typeof owner !== 'string', String(owner));
  assert.equal(owner.testID, 'carousel');
});

// An Android chip row: the runner captures only the chips in view, while React knows every chip's
// testID, so the off-screen ones are React-only elements with no frame. `offset` moves the content left.
function androidChipRows(offset: number, rows = 1): Screen {
  const nodes: Parameters<typeof pageScreen>[1] = [];
  for (let r = 0; r < rows; r += 1) {
    const parent = nodes.length + 1;
    const y = ROW.y + r * 100;
    nodes.push({
      id: `chip-row-${r}`,
      type: 'android.widget.HorizontalScrollView',
      rect: { ...ROW, y },
    });
    for (const [i, name] of CHIPS.entries()) {
      const x = 8 + i * (CHIP_WIDTH + GAP) - (r === 0 ? offset : 0);
      if (x < 0 || x + CHIP_WIDTH > WIDTH) continue;
      nodes.push({
        id: r === 0 ? `chip-${name}` : `toggle-${name}`,
        parent,
        type: 'android.widget.Button',
        hittable: true,
        rect: { x, y: y + 8, width: CHIP_WIDTH, height: 33 },
      });
    }
  }
  const digest = Array.from({ length: rows }, (_, r) =>
    CHIPS.map((name) => ({
      role: 'button',
      testID: r === 0 ? `chip-${name}` : `toggle-${name}`,
      capabilities: { press: true, fill: false },
    })),
  ).flat();
  return pageScreen('android.widget.ScrollView', nodes, digest);
}

test('an Android chip known only to React leaves the owner to the one sideways row', () => {
  const screen = androidChipRows(0);
  assert.ok(screen.elements.some((element) => element.ref === 'react:chip-e'));
  const owner = horizontalScrollOwner(target('chip-e'), screen);
  assert.ok(typeof owner !== 'string', String(owner));
  assert.equal(owner.testID, 'chip-row-0');
  assert.equal(horizontalScrollOwner(target('chip-e'), androidChipRows(0, 3)), 'several-rows');
});

test('Scroll right until reaches an Android chip known only to React with one in-row drag', async () => {
  const { f, drags } = chipWalker(
    (direction, distance) => (direction === 'right' ? (distance ?? 150) : 0),
    1,
    (offset) => androidChipRows(offset),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-e"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(f.actions, ['scroll right']);
  assert.equal(drags.length, 1);
});

test('two Android sideways rows and a chip known only to React fail before any drag', async () => {
  const { f, drags } = chipWalker(
    () => 150,
    1,
    (offset) => androidChipRows(offset, 3),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-e"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: \\"chip-e\\" could be in more than one list that scrolls sideways; nothing was scrolled/,
  );
  assert.equal(drags.length, 0);
});

test('two lists sharing a testID at different heights are not the same list', () => {
  const screen = pageScreen('ScrollView', [
    { id: 'chip-row', type: 'ScrollView', rect: { ...ROW } },
    ...chips(1, 207),
    { id: 'chip-row', type: 'ScrollView', rect: { ...ROW, y: 360 } },
    ...chips(7, 368),
  ]);
  const rows = screen.elements.filter((element) => element.testID === 'chip-row');
  assert.equal(rows.length, 2);
  assert.equal(sameScrollOwner(rows[0], rows[1], screen), false);
  assert.equal(sameScrollOwner(rows[0], rows[0], screen), true);
});

test('a drag for an outer sideways list leaves out the nested sideways list inside it', () => {
  const screen = pageScreen('ScrollView', [
    { id: 'outer', type: 'ScrollView', rect: { x: 0, y: 199, width: WIDTH, height: 140 } },
    {
      id: 'inner',
      parent: 1,
      type: 'ScrollView',
      rect: { x: 0, y: 199, width: WIDTH, height: 60 },
    },
    ...chips(2, 207),
    ...chips(1, 290),
  ]);
  const outer = screen.elements.find((element) => element.testID === 'outer')!;
  const receipt = horizontalScrollBand(outer, screen);
  assert.equal(receipt.status, 'overlay-cut');
  const band = receipt.band!;
  assert.ok(band.y >= 199 + 60 + 4, JSON.stringify(band));
  assert.equal(band.x, 24);
  assert.equal(band.width, WIDTH - 48);
});

test('a cover a few points below the row top leaves the band beside it, not the sliver above it', () => {
  const screen = pageScreen('ScrollView', [
    { id: 'row', type: 'ScrollView', rect: { ...ROW } },
    ...chips(1, 207),
    {
      id: 'more',
      type: 'Button',
      hittable: true,
      rect: { x: WIDTH - 42, y: ROW.y + 5, width: 42, height: 44 },
    },
  ]);
  const row = screen.elements.find((element) => element.testID === 'row')!;
  const receipt = horizontalScrollBand(row, screen);
  assert.equal(receipt.status, 'overlay-cut');
  assert.deepEqual(receipt.band, {
    x: 24,
    y: ROW.y + 1,
    width: WIDTH - 42 - 4 - 24,
    height: ROW.height - 1,
  });
});

test('a narrow cover at the row end leaves a drag band beside it', () => {
  const screen = pageScreen('ScrollView', [
    { id: 'row', type: 'ScrollView', rect: { ...ROW } },
    ...chips(1, 207),
    {
      id: 'more',
      type: 'Button',
      hittable: true,
      rect: { x: WIDTH - 42, y: ROW.y, width: 42, height: ROW.height },
    },
  ]);
  const row = screen.elements.find((element) => element.testID === 'row')!;
  const receipt = horizontalScrollBand(row, screen);
  assert.equal(receipt.status, 'overlay-cut');
  assert.deepEqual(receipt.band, {
    x: 24,
    y: ROW.y,
    width: WIDTH - 42 - 4 - 24,
    height: ROW.height,
  });
});

test('a row too narrow for a drag after the edge insets fails before any drag', async () => {
  const narrow = pageScreen('ScrollView', [
    { id: 'row', type: 'ScrollView', rect: { x: 0, y: 199, width: 60, height: 49 } },
    ...chips(1, 207),
  ]);
  const f = walker(
    [narrow],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: the list holding \\"chip-z\\" has no room for a sideways drag; nothing was scrolled/,
  );
  assert.deepEqual(f.actions, []);
});

test('list motion is measured inside the list: moving the whole row with its chips is not motion', () => {
  const before = chipScreen(0);
  const shifted = pageScreen('ScrollView', [
    { id: 'chip-row-0', type: 'ScrollView', rect: { ...ROW, x: 20 } },
    ...CHIPS.map((name, i) => ({
      id: `chip-${name}`,
      parent: 1,
      type: 'Button',
      label: name.toUpperCase(),
      hittable: true,
      rect: { x: 28 + i * (CHIP_WIDTH + GAP), y: ROW.y + 8, width: CHIP_WIDTH, height: 33 },
    })),
  ]);
  const row = (screen: Screen) => screen.elements.find((e) => e.testID === 'chip-row-0')!;
  assert.equal(horizontalMotion(row(before), row(shifted), before, shifted), 'still');
  const scrolled = chipScreen(40);
  assert.equal(horizontalMotion(row(before), row(scrolled), before, scrolled), 'moved');
});

// The onboarding pager as an iOS capture lists it: the screen's own container comes after the pager
// as an empty view beside it, holding the whole pager; `offset` is how far the pages moved left.
const PAGER = { x: 0, y: 0, width: WIDTH, height: 758 };
function pagerScreen(offset: number, height = PAGER.height): Screen {
  const pager = { ...PAGER, height };
  const full = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
  const nodes: NativeNode[] = [
    { ref: '@app', index: 0, type: 'Application', rect: full },
    { ref: '@win', index: 1, parentIndex: 0, type: 'Window', rect: full },
    { ref: '@root', index: 2, parentIndex: 0, type: 'Other', identifier: 'app-root', rect: full },
    { ref: '@wrap', index: 3, parentIndex: 0, type: 'Other', rect: full },
    { ref: '@pager', index: 4, parentIndex: 3, type: 'ScrollView', rect: pager },
    {
      ref: '@content',
      index: 5,
      parentIndex: 4,
      type: 'Other',
      rect: { ...pager, x: -offset, width: 3 * WIDTH },
    },
  ];
  for (const page of [0, 1, 2]) {
    const x = page * WIDTH - offset;
    const pageIndex = nodes.length;
    nodes.push({
      ref: `@page-${page}`,
      index: pageIndex,
      parentIndex: 5,
      type: 'Other',
      identifier: `page-${page}`,
      rect: { ...pager, x },
    });
    nodes.push({
      ref: `@title-${page}`,
      index: pageIndex + 1,
      parentIndex: pageIndex,
      type: 'StaticText',
      identifier: `title-${page}`,
      label: `Title ${page}`,
      hittable: x >= 0 && x < WIDTH,
      rect: { x: x + 155, y: 425, width: 92, height: 28 },
    });
  }
  nodes.push(
    {
      ref: '@screen',
      index: nodes.length,
      parentIndex: 3,
      type: 'Other',
      identifier: 'onboarding-screen',
      hittable: true,
      rect: full,
    },
    {
      ref: '@next',
      index: nodes.length + 1,
      parentIndex: 3,
      type: 'Button',
      identifier: 'next',
      label: 'Next',
      hittable: true,
      rect: { x: 293, y: 794, width: 88, height: 38 },
    },
  );
  const screen = join(nodes, [], 'app', { native: 'complete', react: 'complete' });
  screen.keyboardVisible = false;
  screen.nativeGeneration = 1;
  return screen;
}

// `lastHeight` is the pager's height on its last page, where a taller button row below it may shrink it.
// `afterDrag`, when given, is the screen every capture after the first drag shows instead of the pager.
function pagerWalker(
  hit: (ref: string) => HitProbeResult,
  lastHeight = PAGER.height,
  afterDrag?: Screen,
) {
  let offset = 0;
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  f.deps.platform = 'ios';
  const log: string[] = [];
  const bands: unknown[] = [];
  f.deps.captureScreen = async (request) => {
    log.push(request?.platformPresence === true ? 'presence' : 'capture');
    if (afterDrag && offset > 0) return afterDrag;
    return pagerScreen(offset, offset === 2 * WIDTH ? lastHeight : PAGER.height);
  };
  f.deps.hitProbe = async (ref) => {
    log.push(`hit ${ref}`);
    return hit(ref);
  };
  f.deps.scroll = async (direction, _context, _distance, within) => {
    log.push(`scroll ${direction}`);
    bands.push(within);
    offset = Math.min(2 * WIDTH, offset + WIDTH);
    return { ok: true, proven: true };
  };
  return { f, log, bands };
}

test('a pager under its own empty screen container drags once a page element reads hittable, and its target passes on its own hit read', async () => {
  const { f, log, bands } = pagerWalker(() => 'hittable');
  const result = await runPlan(parsePlan('1. Swipe left until "title-1"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(
    log.filter((entry) => entry.startsWith('hit') || entry.startsWith('scroll')),
    // The empty screen container also reads as covering the placed target, so its own hit read decides.
    ['hit @title-0', 'scroll right', 'hit @title-1'],
  );
  // The drag stays on the pages, clear of the side edges and of the button row below the pager.
  assert.deepEqual(bands, [{ x: 24, y: 0, width: 354, height: 758 }]);
  assert.equal(f.rows.at(-1)?.groundProof?.status, 'proven');
});

// The question what takes the touch is only worth its answer for the drag that is then sent.
test('the cover check asks about the drag in the band that the hit read proved free', async () => {
  const { f, bands } = pagerWalker(() => 'hittable');
  const asked: unknown[] = [];
  f.deps.coverReads = {
    layout: async () => undefined,
    everyView: () => assert.fail('the check needs React alone'),
    dragStart: (...drag) => {
      asked.push(drag);
      return { x1: 353, y1: 379 };
    },
  };
  const result = await runPlan(parsePlan('1. Swipe left until "title-1"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  const [[direction, , within]] = asked as unknown[][];
  assert.deepEqual([asked.length, direction, [within]], [1, 'right', bands]);
});

test('a pager under its own empty screen container stays covered when no page element reads hittable', async () => {
  const { f, log } = pagerWalker(() => 'not-hittable');
  const result = await runPlan(parsePlan('1. Swipe left until "title-1"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: the list holding \\"title-1\\" is covered; nothing was scrolled/,
  );
  assert.equal(log.filter((entry) => entry.startsWith('scroll')).length, 0);
  assert.equal(f.rows.at(-1)?.groundProof?.status, 'witness-not-hittable');
});

test('a placed pager target whose own hit read is not hittable is not reached', async () => {
  const { f, log } = pagerWalker((ref) => (ref === '@title-1' ? 'not-hittable' : 'hittable'));
  const result = await runPlan(parsePlan('1. Swipe left until "title-1"').blocks!, f.deps);
  // After the first drag the target is the only page element left to read, so the list reads covered.
  assertAbsent(
    result,
    /the list holding \\"title-1\\" is covered; the list moved on 1 of 1 scrolls/,
  );
  assert.equal(log.filter((entry) => entry === 'hit @title-1').length, 2);
});

test('a pager that grows shorter on its last page is still the dragged list', async () => {
  const { f, log } = pagerWalker(() => 'hittable', 747);
  const reached = await runPlan(parsePlan('1. Swipe left until "title-2"').blocks!, f.deps);
  assert.equal(reached.verdict, 'PASS', JSON.stringify(reached));
  assert.equal(log.filter((entry) => entry.startsWith('scroll')).length, 2);

  const absent = pagerWalker(() => 'hittable', 747);
  const missed = await runPlan(parsePlan('1. Swipe left until "title-9"').blocks!, absent.f.deps);
  assertAbsent(missed, /TARGET_NOT_FOUND: [^"]*\\"title-9\\"/);
  assert.doesNotMatch(JSON.stringify(missed), /SCROLL_NAVIGATED/);
});

// A screen the drag opened by mistake: a vertical feed whose list takes the pager's place, with no
// testID, at its top edge and width.
function feedScreen(): Screen {
  const full = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
  const nodes: NativeNode[] = [
    { ref: '@app', index: 0, type: 'Application', rect: full },
    { ref: '@win', index: 1, parentIndex: 0, type: 'Window', rect: full },
    { ref: '@feed', index: 2, parentIndex: 0, type: 'ScrollView', rect: PAGER },
    {
      ref: '@feed-content',
      index: 3,
      parentIndex: 2,
      type: 'Other',
      rect: { ...PAGER, height: 3 * PAGER.height },
    },
    {
      ref: '@post',
      index: 4,
      parentIndex: 3,
      type: 'StaticText',
      identifier: 'post-0',
      label: 'Post 0',
      hittable: true,
      rect: { x: 20, y: 1200, width: 200, height: 28 },
    },
  ];
  const screen = join(nodes, [], 'app', { native: 'complete', react: 'complete' });
  screen.keyboardVisible = false;
  screen.nativeGeneration = 1;
  return screen;
}

test("a vertical list that takes an unidentified pager's place after a drag is a navigation", async () => {
  const { f } = pagerWalker(() => 'hittable', PAGER.height, feedScreen());
  const result = await runPlan(parsePlan('1. Swipe left until "title-2"').blocks!, f.deps);
  assert.match(JSON.stringify(result), /SCROLL_NAVIGATED: scrolled list disappeared or changed/);
});

// One app-owned alert, open below the chip row with its box clear of it: the row is behind a modal.
function alertWalker() {
  const run = chipWalker(
    (direction, distance) => (direction === 'right' ? (distance ?? 150) : -(distance ?? 150)),
    1,
    (offset) => {
      // A native iOS read, as the live hit reads need it.
      const screen = chipScreen(offset, { alert: true });
      screen.keyboardVisible = false;
      screen.nativeGeneration = 1;
      return screen;
    },
  );
  run.f.deps.platform = 'ios';
  const hits: string[] = [];
  run.f.deps.hitProbe = async (ref) => {
    hits.push(ref);
    return 'hittable';
  };
  return { ...run, hits };
}

test("behind the app's alert, a chip in view never passes on a hittable live read", async () => {
  const { f, drags, hits } = alertWalker();
  const result = await runPlan(parsePlan('1. Scroll right until "chip-a"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: the list holding \\"chip-a\\" is behind the app's alert; nothing was scrolled/,
  );
  assert.deepEqual(hits, []);
  assert.equal(drags.length, 0);
});

test("behind the app's alert, an off-screen chip sends no drag, even beside the alert's box", async () => {
  const { f, drags } = alertWalker();
  const result = await runPlan(parsePlan('1. Scroll right until "chip-e"').blocks!, f.deps);
  assertAbsent(
    result,
    /TARGET_NOT_FOUND: the list holding \\"chip-e\\" is behind the app's alert; nothing was scrolled/,
  );
  assert.equal(drags.length, 0);
});
