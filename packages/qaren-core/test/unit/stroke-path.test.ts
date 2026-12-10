import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  inkBox,
  innerFrame,
  segmentCrosses,
  strokePlan,
  type Box,
  type Segment,
} from '../../dist/domain/stroke-path.js';

const pad: Box = { x: 20, y: 300, width: 350, height: 180 };

// "QA" in an ink box of 294x151.2 at (48, 314.4): the Q's four sides and its tail, then the A's two
// legs and its bar, each drawn right to left.
const EXPECTED_SIGN: Segment[] = [
  { x1: 166, y1: 331, x2: 63, y2: 331 },
  { x1: 166, y1: 331, x2: 166, y2: 434 },
  { x1: 166, y1: 434, x2: 63, y2: 434 },
  { x1: 63, y1: 434, x2: 63, y2: 331 },
  { x1: 183, y1: 456, x2: 130, y2: 408 },
  { x1: 271, y1: 328, x2: 219, y2: 449 },
  { x1: 327, y1: 449, x2: 271, y2: 328 },
  { x1: 307, y1: 402, x2: 239, y2: 402 },
];

function inside(s: Segment, b: Box): boolean {
  return [
    [s.x1, s.y1],
    [s.x2, s.y2],
  ].every(([x, y]) => x! > b.x && x! < b.x + b.width && y! > b.y && y! < b.y + b.height);
}

test('the ink box keeps an 8% margin, at least 6 points', () => {
  assert.deepEqual(innerFrame(pad), {
    x: 48,
    y: 314.4,
    width: 294,
    height: 151.2,
  });
  const small = innerFrame({ x: 0, y: 0, width: 60, height: 40 });
  assert.equal(small.x, 6);
  assert.equal(small.y, 6);
});

test('Sign plans 8 strokes and Draw 4, each strictly inside the ink box and drawn right to left', () => {
  const result = inkBox(pad, []);
  assert.ok(result.ok);
  const sign = strokePlan('sign', result.box);
  const line = strokePlan('line', result.box);
  assert.equal(sign.length, 8);
  assert.equal(line.length, 4);
  for (const s of [...sign, ...line]) assert.ok(inside(s, result.box), JSON.stringify(s));
  for (const s of sign) for (const v of Object.values(s)) assert.equal(v, Math.round(v));
  for (const s of [...sign, ...line])
    assert.ok(s.x2 <= s.x1, `runs rightward: ${JSON.stringify(s)}`);
});

test('the plan is fixed coordinates for a known ink box', () => {
  const result = inkBox(pad, []);
  assert.ok(result.ok);
  assert.deepEqual(strokePlan('sign', result.box), EXPECTED_SIGN);
});

test('a control inside the pad is never crossed', () => {
  const clear: Box = { x: 300, y: 430, width: 60, height: 40 };
  const result = inkBox(pad, [{ kind: 'control', frame: clear }]);
  assert.ok(result.ok);
  for (const s of strokePlan('sign', result.box)) assert.equal(segmentCrosses(s, clear), false);
});

test('a pad smaller than 40x20 points after the margin is refused', () => {
  const result = inkBox({ x: 0, y: 0, width: 50, height: 30 }, []);
  assert.equal(result.ok, false);
});

test('the keyboard is subtracted, and a pad it alone makes too small refuses with keyboard', () => {
  const half: Box = { x: 0, y: 400, width: 400, height: 400 };
  const partly = inkBox(pad, [{ kind: 'keyboard', frame: half }]);
  assert.ok(partly.ok);
  assert.ok(partly.box.y + partly.box.height <= half.y);
  for (const s of strokePlan('sign', partly.box)) assert.equal(segmentCrosses(s, half), false);

  const covering: Box = { x: 0, y: 310, width: 400, height: 500 };
  const covered = inkBox(pad, [{ kind: 'keyboard', frame: covering }]);
  assert.equal(covered.ok, false);
  assert.equal(!covered.ok && covered.subreason, 'keyboard');
});

test('system gesture insets are outside the ink box', () => {
  const homeIndicator: Box = { x: 0, y: 818, width: 402, height: 56 };
  const lowPad: Box = { x: 20, y: 700, width: 360, height: 170 };
  const result = inkBox(lowPad, [{ kind: 'inset', frame: homeIndicator }]);
  assert.ok(result.ok);
  assert.ok(result.box.y + result.box.height <= homeIndicator.y);
  const backEdge: Box = { x: 0, y: 0, width: 30, height: 900 };
  const edgePad = inkBox({ x: 0, y: 200, width: 300, height: 150 }, [
    { kind: 'inset', frame: backEdge },
  ]);
  assert.ok(edgePad.ok);
  assert.ok(edgePad.box.x >= 30);
});

test('Android frames in pixels scale the point minimums', () => {
  const scale = 3;
  const tooSmall = inkBox({ x: 0, y: 0, width: 150, height: 90 }, [], scale);
  assert.equal(tooSmall.ok, false);
  const fine = inkBox({ x: 0, y: 0, width: 150, height: 90 }, []);
  assert.ok(fine.ok);
});

test('a frame without finite numbers refuses', () => {
  assert.equal(inkBox({ x: Number.NaN, y: 0, width: 100, height: 100 }, []).ok, false);
});
