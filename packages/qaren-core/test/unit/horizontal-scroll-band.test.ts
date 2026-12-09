// A sideways drag inside a list stays on the list's row and clear of both side screen edges.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { buildDirectionalScrollCliArgs } = await import('../../dist/handlers/device-interact.js');
const { updateRefMapFromFlat, clearRefMap } = await import('../../dist/fast-runner-ref-map.js');
const { placingDragEndHold, PLACING_DRAG_END_HOLD_MS, scrollBandTooSmall } =
  await import('../../dist/domain/scroll-gesture.js');

const SCREEN = { width: 402, height: 874 };

function drag(
  direction: 'left' | 'right',
  within: { x: number; y: number; width: number; height: number },
  options: {
    distance?: number;
    pointScale?: number;
    width?: number;
    height?: number;
  } = {},
): { x1: number; y1: number; x2: number; y2: number } {
  clearRefMap();
  const scale = options.pointScale ?? 1;
  updateRefMapFromFlat(
    [
      {
        ref: '@e0',
        type: 'Window',
        hittable: true,
        rect: {
          x: 0,
          y: 0,
          width: options.width ?? SCREEN.width,
          height: options.height ?? SCREEN.height,
        },
      },
    ] as never,
    { snapshotGeneration: 1, keyboardVisible: false, pointScale: scale },
  );
  try {
    const [, x1, y1, x2, y2] = buildDirectionalScrollCliArgs(
      direction,
      0.6,
      undefined,
      options.distance,
      within,
    ).map(Number);
    return { x1, y1, x2, y2 };
  } finally {
    clearRefMap();
  }
}

const ROW = { x: 0, y: 199, width: 402, height: 49 };

test('a finger-left drag in a full-width row starts right, ends left, and keeps 24 points from each edge', () => {
  const { x1, y1, x2, y2 } = drag('left', ROW);
  assert.equal(y1, y2);
  assert.equal(y1, Math.round(ROW.y + ROW.height / 2));
  assert.ok(x1 > x2, `${x1} -> ${x2}`);
  for (const x of [x1, x2]) assert.ok(x >= 24 && x <= SCREEN.width - 24, `${x}`);
  assert.ok(x1 - x2 >= 200, `travel ${x1 - x2}`);
});

test('a finger-right drag mirrors it inside the same edge insets', () => {
  const { x1, y1, x2, y2 } = drag('right', ROW);
  assert.equal(y1, y2);
  assert.ok(x2 > x1, `${x1} -> ${x2}`);
  for (const x of [x1, x2]) assert.ok(x >= 24 && x <= SCREEN.width - 24, `${x}`);
});

test('a placing distance sizes the sideways drag', () => {
  const { x1, x2 } = drag('left', ROW, { distance: 120 });
  assert.equal(x1 - x2, 120);
});

test('on Android the edge inset is in pixels: 24 points times the point scale', () => {
  const { x1, x2 } = drag(
    'left',
    { x: 0, y: 600, width: 1080, height: 150 },
    { pointScale: 2.625, width: 1080, height: 2400 },
  );
  for (const x of [x1, x2]) assert.ok(x >= 63 && x <= 1080 - 63, `${x}`);
});

test('a row narrower than a drag after the edge insets is refused before any dispatch', () => {
  assert.throws(
    () => drag('left', { x: 0, y: 199, width: 60, height: 49 }),
    /SCROLL_BAND_TOO_SMALL/,
  );
});

test('a short row is wide enough for a sideways drag; the vertical size check would refuse it', () => {
  const band = { x: 24, y: 199, width: 354, height: 33 };
  assert.equal(scrollBandTooSmall(band, 'horizontal'), undefined);
  assert.match(String(scrollBandTooSmall(band)), /band cannot host/);
});

test('a sideways placing drag holds still before lifting only when it covers the distance asked', () => {
  assert.equal(
    placingDragEndHold('left', { x1: 300, y1: 220, x2: 180, y2: 220 }, 120, true),
    PLACING_DRAG_END_HOLD_MS,
  );
  assert.equal(
    placingDragEndHold('left', { x1: 300, y1: 220, x2: 200, y2: 220 }, 120, true),
    undefined,
  );
  assert.equal(
    placingDragEndHold('right', { x1: 100, y1: 220, x2: 220, y2: 220 }, 120, false),
    undefined,
  );
});
