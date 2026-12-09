// Scroll right until / Swipe left until: the walker drags only the target's own sideways list,
// places the target inside it, and stops with a typed refusal that says whether the list moved.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import {
  horizontalPlacement,
  horizontalScrollOwner,
  sameScrollOwner,
} from '../../../dist/qa/resolve.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const WIDTH = 402;
const HEIGHT = 874;
const ROW = { x: 0, y: 199, width: WIDTH, height: 49 };
const CHIPS = ['a', 'b', 'c', 'd', 'e'];
const CHIP_WIDTH = 101;
const GAP = 8;

// The chip row screen: a vertical page holding one or two sideways rows of chips; `offset` is how
// far the first row's content has moved left.
function chipScreen(offset: number, options: { rows?: number; sideways?: boolean } = {}): Screen {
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
  }
  return join(nodes, [], 'app', { native: 'complete', react: 'complete' });
}

function chipWalker(move: (direction: string, distance?: number) => number, rows = 1) {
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
  f.deps.captureScreen = async () => chipScreen(offset, { rows });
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
  assert.ok(
    sameScrollOwner(
      owner,
      horizontalScrollOwner(target('chip-e'), chipScreen(120)) as never,
      screen,
    ),
  );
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
  assert.deepEqual(drag.within, ROW);
});

test('Swipe left until is the same step: the content comes from the right', async () => {
  const { f } = chipWalker((direction, distance) =>
    direction === 'right' ? (distance ?? 150) : 0,
  );
  const result = await runPlan(parsePlan('1. Swipe left until "chip-e"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(f.actions, ['scroll right']);
});

test('a target that never arrives stops after six in-row drags and says the list did not move', async () => {
  const { f, drags } = chipWalker(() => 0);
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assert.notEqual(result.verdict, 'PASS');
  const text = JSON.stringify(result);
  assert.match(text, /"cause":"scroll_target_absent"/);
  assert.match(text, /did not come into view after 6 sideways scrolls; the list did not move/);
  assert.equal(drags.length, 6);
  for (const drag of drags) assert.deepEqual(drag.within, ROW);
});

test('a moving list that never shows the target reports how many drags moved it', async () => {
  const { f, drags } = chipWalker((direction) => (direction === 'right' ? 40 : -40));
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assert.notEqual(result.verdict, 'PASS');
  assert.match(JSON.stringify(result), /the list moved on 6 of 6/);
  assert.equal(drags.length, 6);
});

test('with no sideways list on screen the step refuses before any drag', async () => {
  const f = walker(
    [chipScreen(0, { sideways: false })],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assert.notEqual(result.verdict, 'PASS');
  assert.match(
    JSON.stringify(result),
    /"chip-z\\" is not on screen, and no list on screen scrolls sideways; nothing was scrolled/,
  );
  assert.deepEqual(f.actions, []);
});

test('two sideways lists and an absent target refuse before any drag', async () => {
  const { f } = chipWalker(() => 0, 2);
  const result = await runPlan(parsePlan('1. Scroll right until "chip-z"').blocks!, f.deps);
  assert.notEqual(result.verdict, 'PASS');
  assert.match(JSON.stringify(result), /could be in more than one list that scrolls sideways/);
  assert.deepEqual(f.actions, []);
});
