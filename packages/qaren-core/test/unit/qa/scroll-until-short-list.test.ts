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
// Home's floating add button, which cuts the drag band 53 pt above the list's end.
const ADD_BUTTON = { x: 340, y: 742, width: 42, height: 42 };
// Test App Home rows and their centres in the list's content, as captured on that device.
const ROWS = {
  'home-feature-0': 988.7,
  'qa-open-press-guard': 1665,
  'home-end': 4000,
} as const;
const ROW_HEIGHT = 38;

function home(listHeight: number, offset: number): Screen {
  const top = LIST_BOTTOM - listHeight;
  const nodes: NativeNode[] = [
    { ref: '@app', index: 0, type: 'Application', rect: WINDOW },
    { ref: '@win', index: 1, parentIndex: 0, type: 'Window', rect: WINDOW },
    {
      ref: '@list',
      index: 2,
      parentIndex: 1,
      type: 'ScrollView',
      identifier: 'home-welcome',
      rect: { x: 0, y: top, width: WINDOW.width, height: listHeight },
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
        hittable: y >= top && y < LIST_BOTTOM,
        rect: { x: 14, y: y - ROW_HEIGHT / 2, width: 374, height: ROW_HEIGHT },
      };
    }),
    {
      ref: '@add',
      index: 3 + Object.keys(ROWS).length,
      parentIndex: 1,
      type: 'Button',
      identifier: 'quick-add-fab',
      label: 'Quick add',
      hittable: true,
      rect: ADD_BUTTON,
    },
  ];
  return join(nodes, [], 'app', { native: 'complete', react: 'complete' });
}

// The list answers with the drag the real gesture builder draws, and glides on unless the drag is held.
function homeWalker(listHeight: Height, start = 0, platform: 'ios' | 'android' = 'ios') {
  let offset = start;
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  f.deps.platform = platform;
  const drags: { direction: string; distance?: number; held: boolean }[] = [];
  f.deps.captureScreen = async () => home(listHeight, offset);
  f.deps.scroll = async (direction, _context, distance, within, endAtRest) => {
    assert.ok(within && (direction === 'down' || direction === 'up'));
    const band = trimScrollBand(within, WINDOW, null);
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
