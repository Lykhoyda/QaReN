// Stroke paths for the Sign and Draw on plan steps.
//
// Boxes and segments are in capture-frame units: points on iOS, physical pixels on Android.
// `scale` is the frame units per point (the Android capture's pointScale, 1 on iOS), so the
// point-sized minimums below hold on both. Each stroke is one straight touch (press, drag,
// lift), so a glyph is a list of straight segments.

export type DrawStyle = 'sign' | 'line';

export type Box = { x: number; y: number; width: number; height: number };

export type Segment = { x1: number; y1: number; x2: number; y2: number };

export type BlockerKind = 'control' | 'keyboard' | 'inset';

export type Blocker = { kind: BlockerKind; frame: Box };

export const INK_MARGIN_FRACTION = 0.08;
export const MIN_INK_MARGIN = 6;
export const MIN_INK_WIDTH = 40;
export const MIN_INK_HEIGHT = 20;

// The search tries every way around each blocker; past this count the remaining blockers are
// only subtracted greedily, which keeps the search bounded on a pad crowded with controls.
const EXHAUSTIVE_BLOCKERS = 6;

export type InkBoxResult =
  | { ok: true; box: Box }
  | { ok: false; subreason?: 'keyboard'; width: number; height: number };

function intersects(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function area(b: Box): number {
  return Math.max(0, b.width) * Math.max(0, b.height);
}

function fits(b: Box, scale: number): boolean {
  return b.width >= MIN_INK_WIDTH * scale && b.height >= MIN_INK_HEIGHT * scale;
}

// The four boxes left of, right of, above and below the blocker, each clipped to `box`.
function around(box: Box, blocker: Box): Box[] {
  const right = box.x + box.width;
  const bottom = box.y + box.height;
  const bRight = blocker.x + blocker.width;
  const bBottom = blocker.y + blocker.height;
  return [
    { x: box.x, y: box.y, width: blocker.x - box.x, height: box.height },
    { x: bRight, y: box.y, width: right - bRight, height: box.height },
    { x: box.x, y: box.y, width: box.width, height: blocker.y - box.y },
    { x: box.x, y: bBottom, width: box.width, height: bottom - bBottom },
  ].filter((b) => b.width > 0 && b.height > 0);
}

function largestFree(box: Box, blockers: Box[], scale: number, depth: number): Box | undefined {
  const hit = blockers.findIndex((b) => intersects(box, b));
  if (hit < 0) return box;
  const rest = blockers.filter((_, i) => i !== hit);
  let best: Box | undefined;
  for (const part of around(box, blockers[hit]!)) {
    if (area(part) <= area(best ?? { x: 0, y: 0, width: 0, height: 0 })) continue;
    const found =
      depth < EXHAUSTIVE_BLOCKERS
        ? largestFree(part, rest, scale, depth + 1)
        : rest.some((b) => intersects(part, b))
          ? undefined
          : part;
    if (
      found &&
      fits(found, scale) &&
      area(found) > area(best ?? { x: 0, y: 0, width: 0, height: 0 })
    )
      best = found;
  }
  return best;
}

export function innerFrame(frame: Box, scale = 1): Box {
  const mx = Math.max(MIN_INK_MARGIN * scale, frame.width * INK_MARGIN_FRACTION);
  const my = Math.max(MIN_INK_MARGIN * scale, frame.height * INK_MARGIN_FRACTION);
  return {
    x: frame.x + mx,
    y: frame.y + my,
    width: frame.width - 2 * mx,
    height: frame.height - 2 * my,
  };
}

// The largest box inside the surface's inner frame that touches no blocker. A box smaller than
// MIN_INK_WIDTH x MIN_INK_HEIGHT is refused; the refusal says `keyboard` when the surface would
// fit without the keyboard, so the next step can say to hide it.
export function inkBox(frame: Box, blockers: readonly Blocker[], scale = 1): InkBoxResult {
  const inner = innerFrame(frame, scale);
  const finite = [inner.x, inner.y, inner.width, inner.height].every(Number.isFinite);
  if (!finite || !fits(inner, scale)) {
    return {
      ok: false,
      width: Math.max(0, inner.width || 0),
      height: Math.max(0, inner.height || 0),
    };
  }
  const frames = blockers.map((b) => b.frame).filter((b) => intersects(inner, b));
  const box = largestFree(inner, frames, scale, 0);
  if (box) return { ok: true, box };
  const withoutKeyboard = blockers
    .filter((b) => b.kind !== 'keyboard')
    .map((b) => b.frame)
    .filter((b) => intersects(inner, b));
  const keyboardOnly =
    withoutKeyboard.length < frames.length && largestFree(inner, withoutKeyboard, scale, 0);
  return keyboardOnly
    ? { ok: false, subreason: 'keyboard', width: 0, height: 0 }
    : { ok: false, width: 0, height: 0 };
}

// Glyphs in a unit box with x across and y down. "QA" sits in a 2:1 box: Q is a box with a tail
// on the left half, A two legs and a crossbar on the right half. Every stroke runs right to left or
// straight up or down: on a pushed iOS screen a rightward drag anywhere in the content can start
// the system back gesture, which cuts the stroke short or leaves the screen. The ink is the same.
const QA: readonly Segment[] = [
  { x1: 0.4, y1: 0.1, x2: 0.05, y2: 0.1 },
  { x1: 0.4, y1: 0.1, x2: 0.4, y2: 0.8 },
  { x1: 0.4, y1: 0.8, x2: 0.05, y2: 0.8 },
  { x1: 0.05, y1: 0.8, x2: 0.05, y2: 0.1 },
  { x1: 0.46, y1: 0.95, x2: 0.28, y2: 0.62 },
  { x1: 0.76, y1: 0.08, x2: 0.58, y2: 0.9 },
  { x1: 0.95, y1: 0.9, x2: 0.76, y2: 0.08 },
  { x1: 0.88, y1: 0.58, x2: 0.65, y2: 0.58 },
];

const ZIGZAG: readonly Segment[] = [
  { x1: 0.28, y1: 0.2, x2: 0.05, y2: 0.8 },
  { x1: 0.5, y1: 0.8, x2: 0.28, y2: 0.2 },
  { x1: 0.72, y1: 0.2, x2: 0.5, y2: 0.8 },
  { x1: 0.95, y1: 0.8, x2: 0.72, y2: 0.2 },
];

const GLYPH_ASPECT = 2;

// The glyph box: the widest 2:1 box centred in the ink box. Points are rounded to whole units
// and clamped one point inside the ink box, so no touch lands on its edge.
export function strokePlan(style: DrawStyle, box: Box, scale = 1): Segment[] {
  const width = Math.min(box.width, box.height * GLYPH_ASPECT);
  const height = width / GLYPH_ASPECT;
  const left = box.x + (box.width - width) / 2;
  const top = box.y + (box.height - height) / 2;
  const minX = Math.ceil(box.x + scale);
  const maxX = Math.floor(box.x + box.width - scale);
  const minY = Math.ceil(box.y + scale);
  const maxY = Math.floor(box.y + box.height - scale);
  const px = (u: number) => Math.min(maxX, Math.max(minX, Math.round(left + u * width)));
  const py = (v: number) => Math.min(maxY, Math.max(minY, Math.round(top + v * height)));
  return (style === 'sign' ? QA : ZIGZAG).map((s) => ({
    x1: px(s.x1),
    y1: py(s.y1),
    x2: px(s.x2),
    y2: py(s.y2),
  }));
}

export function pointInside(x: number, y: number, b: Box): boolean {
  return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
}

// Whether a straight segment crosses a box: sampled along its length at half-unit steps, finer
// than any control a finger could hit.
export function segmentCrosses(s: Segment, b: Box): boolean {
  const length = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
  const steps = Math.max(1, Math.ceil(length * 2));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    if (pointInside(s.x1 + (s.x2 - s.x1) * t, s.y1 + (s.y2 - s.y1) * t, b)) return true;
  }
  return false;
}
