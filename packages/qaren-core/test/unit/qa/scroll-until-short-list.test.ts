// Scroll until in a list shorter than one drag's travel. A target the capture already places must not
// be jumped over in both directions until the six scrolls run out (seen on iOS simulator runs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeScrollFromDirection,
  placingDragEndHold,
  trimScrollBand,
} from '../../../dist/domain/scroll-gesture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { runPlan, SCROLL_ATTEMPTS } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const WINDOW = { x: 0, y: 0, width: 402, height: 874 };
// The tab bar's top edge on the measured device; the list ends there.
const LIST_BOTTOM = 791;
// How many points further than its drag the content moved after the finger lifted, measured per list
// height on that device.
const GLIDES = { 570: 134, 470: 145, 270: 150, 220: 186, 170: 196, 140: 211 } as const;
type Height = keyof typeof GLIDES;
// A held drag moved the content this much less than the finger moved.
const HELD_LOSS = 10;
// Test App Home rows and their centres in the list's content, as captured on that device.
const ROWS = {
  'home-feature-0': 988.7,
  'qa-open-press-guard': 1665,
  'home-end': 4000,
} as const;
const ROW_HEIGHT = 38;

const LISTED = 3 + Object.keys(ROWS).length;
type Bounds = { top: number; bottom: number };
type Layout = { list: Bounds; cover: NativeNode };

// Home, whose floating add button cuts the drag band 53 pt above the list's end.
const homeLayout = (listHeight: number): Layout => ({
  list: { top: LIST_BOTTOM - listHeight, bottom: LIST_BOTTOM },
  cover: {
    ref: '@add',
    index: LISTED,
    parentIndex: 1,
    type: 'Button',
    identifier: 'quick-add-fab',
    label: 'Quick add',
    hittable: true,
    rect: { x: 340, y: 742, width: 42, height: 42 },
  },
});

// A list that runs on behind an open keyboard, whose drag margin of 48 pt leaves 270 pt free.
const UNDER_KEYBOARD: Layout = {
  list: { top: 220, bottom: WINDOW.height },
  cover: {
    ref: '@keyboard',
    index: LISTED,
    parentIndex: 0,
    type: 'Keyboard',
    rect: { x: 0, y: 538, width: 402, height: 336 },
  },
};
// The same free 270 pt under a bar drawn over the list's top.
const UNDER_TOP_BAR: Layout = {
  list: { top: 401, bottom: LIST_BOTTOM },
  cover: {
    ref: '@bar',
    index: LISTED,
    parentIndex: 1,
    type: 'Button',
    identifier: 'top-bar',
    label: 'Filters',
    hittable: true,
    rect: { x: 0, y: 401, width: 402, height: 120 },
  },
};

function home({ list: { top, bottom }, cover }: Layout, offset: number): Screen {
  const nodes: NativeNode[] = [
    { ref: '@app', index: 0, type: 'Application', rect: WINDOW },
    { ref: '@win', index: 1, parentIndex: 0, type: 'Window', rect: WINDOW },
    {
      ref: '@list',
      index: 2,
      parentIndex: 1,
      type: 'ScrollView',
      identifier: 'home-welcome',
      rect: { x: 0, y: top, width: WINDOW.width, height: bottom - top },
    },
    ...Object.entries(ROWS).map(([id, centre], i): NativeNode => {
      const y = top + centre - offset;
      return {
        ref: `@${id}`,
        index: 3 + i,
        parentIndex: 2,
        type: 'Button',
        identifier: id,
        label: id,
        hittable: y >= top && y < bottom,
        rect: { x: 14, y: y - ROW_HEIGHT / 2, width: 374, height: ROW_HEIGHT },
      };
    }),
    cover,
  ];
  return {
    ...join(nodes, [], 'app', { native: 'complete', react: 'complete' }),
    keyboardVisible: cover.type === 'Keyboard',
  };
}

// The list answers with the drag the real gesture builder draws, and glides on unless the drag is held.
function homeWalker(
  listHeight: Height,
  start = 0,
  platform: 'ios' | 'android' = 'ios',
  layout = homeLayout(listHeight),
) {
  let offset = start;
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  f.deps.platform = platform;
  const drags: { direction: string; distance?: number; held: boolean }[] = [];
  f.deps.captureScreen = async () => home(layout, offset);
  f.deps.scroll = async (direction, _context, distance, within, endAtRest) => {
    assert.ok(within && (direction === 'down' || direction === 'up'));
    const band = trimScrollBand(
      within,
      WINDOW,
      layout === UNDER_KEYBOARD ? layout.cover.rect!.y : null,
    );
    const coords = computeScrollFromDirection(direction, 0.6, band, distance);
    assert.ok(coords);
    const held = placingDragEndHold(direction, coords, distance, endAtRest) !== undefined;
    drags.push({ direction, distance, held });
    const travel = Math.abs(coords.y2 - coords.y1) + (held ? -HELD_LOSS : GLIDES[listHeight]);
    offset = Math.max(0, offset + (direction === 'down' ? travel : -travel));
    return { ok: true, proven: true };
  };
  return { f, drags };
}

const scrollUntil = async (w: ReturnType<typeof homeWalker>, line: string) =>
  runPlan(parsePlan(`1. ${line}`).blocks!, w.f.deps);

// Every start 10 pt apart within three drags of the row, so some starts land the row in each gap.
for (const height of [570, 470, 270, 220, 170, 140] as const)
  test(`Scroll until reaches a listed row from every start in a ${height} pt list`, async () => {
    const centre = ROWS['qa-open-press-guard'];
    for (const [direction, side] of [
      ['down', -1],
      ['up', 1],
    ] as const)
      for (let away = height; away <= height + 700; away += 10) {
        const w = homeWalker(height, centre + side * away);
        const result = await scrollUntil(w, `Scroll ${direction} until "qa-open-press-guard"`);
        assert.equal(result.verdict, 'PASS', `${direction}, ${away}: ${JSON.stringify(w.drags)}`);
      }
  });

// iOS does not mark a row covered inside its list as off screen, so its position must count there too.
for (const [name, layout] of [
  ['the open keyboard', UNDER_KEYBOARD],
  ['a bar over the top of the list', UNDER_TOP_BAR],
] as const)
  for (const direction of ['down', 'up'] as const)
    test(`Scroll ${direction} until reaches a row that comes to rest under ${name}`, async () => {
      // The row's first place on screen, from above the list to below it.
      for (let y = -600; y <= 1200; y += 10) {
        const start = ROWS['qa-open-press-guard'] + layout.list.top - y;
        const w = homeWalker(270, start, 'ios', layout);
        const result = await scrollUntil(w, `Scroll ${direction} until "qa-open-press-guard"`);
        assert.equal(result.verdict, 'PASS', `from ${y}: ${JSON.stringify(w.drags)}`);
      }
    });

test('an unlisted target still gets six full gliding drags and the same failure', async () => {
  const w = homeWalker(270);
  const result = await scrollUntil(w, 'Scroll down until "not-on-home"');
  assert.equal(result.verdict, 'FAIL');
  assert.match(JSON.stringify(result), /"cause":"scroll_target_absent"/);
  assert.deepEqual(
    w.drags,
    Array.from({ length: SCROLL_ATTEMPTS }, () => ({
      direction: 'down',
      distance: undefined,
      held: false,
    })),
  );
});

test('Android sends no distance, since its drag cannot hold still before it lifts', async () => {
  const w = homeWalker(270, 0, 'android');
  await scrollUntil(w, 'Scroll down until "home-feature-0"');
  assert.ok(w.drags.length > 0 && w.drags.every((drag) => drag.distance === undefined));
});
