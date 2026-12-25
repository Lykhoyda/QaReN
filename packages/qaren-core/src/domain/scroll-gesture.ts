// shortcut: 48px clears touch slop up to 6x density; prefer runner-provided slop when available.
export const MIN_DRAG_TRAVEL = 48;
export const MIN_SCROLL_BAND_HEIGHT = MIN_DRAG_TRAVEL + 2;
const CLEARANCE_BAND_FRACTION = 0.6;
const SWIPE_FRACTION = 0.4;

export type ScrollBand = { x?: number; y?: number; width: number; height: number };

// Plan and walker directions name the side the content comes from: `right` reveals what lies to the right.
export type ScrollDirection = 'down' | 'up' | 'left' | 'right';
export type ScrollAxis = 'vertical' | 'horizontal';

export const scrollAxis = (direction: ScrollDirection): ScrollAxis =>
  direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical';

// The scroll handler takes left and right as finger directions; the walker names the content side.
export const FINGER_DIRECTION = {
  down: 'down',
  up: 'up',
  left: 'right',
  right: 'left',
} as const satisfies Record<ScrollDirection, ScrollDirection>;

// Points kept clear of each side screen edge by a horizontal drag: iOS and Android gesture
// navigation start Back from there. Multiplied by the dispatch unit scale (pixels per point).
export const HORIZONTAL_EDGE_INSET = 24;

// Points kept clear of the top and bottom screen edges by an Android drag inside a caller's band.
// Multiplied by the dispatch unit scale (pixels per point).
export const ANDROID_EDGE_INSET = 48;

export type VerticalInsets = { top: number; bottom: number };

const IOS_VERTICAL_INSETS: VerticalInsets = { top: 20, bottom: 34 };

// The Android runner refuses a touch that crosses another program's window, so a status bar taller
// than the edge inset moves the top inset to the bar's bottom edge, in pixels.
export function androidVerticalInsets(
  pointScale: number,
  statusBarBottom: number | undefined,
): VerticalInsets {
  const edge = ANDROID_EDGE_INSET * pointScale;
  return { top: Math.max(edge, statusBarBottom ?? 0), bottom: edge };
}

export function trimScrollBand(
  within: ScrollBand | undefined,
  screen: { width: number; height: number },
  keyboardTop: number | null,
  vertical: VerticalInsets = IOS_VERTICAL_INSETS,
  edgeInset?: number,
): ScrollBand {
  const height =
    keyboardTop !== null && keyboardTop > 0 && keyboardTop < screen.height
      ? keyboardTop
      : screen.height;
  if (!within) return { width: screen.width, height };
  const bandTop = Math.max(within.y ?? 0, 0);
  const bandBottom = Math.min((within.y ?? 0) + within.height, height);
  if (bandBottom <= bandTop) return { ...within, height: 0 };
  const top = Math.max(bandTop, vertical.top);
  const bottom = Math.min(bandBottom, screen.height - vertical.bottom);
  if (edgeInset === undefined)
    return { x: within.x, y: top, width: within.width, height: Math.max(0, bottom - top) };
  const left = Math.max(within.x ?? 0, edgeInset);
  const right = Math.min((within.x ?? 0) + within.width, screen.width - edgeInset);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

export const PLACING_DRAG_END_HOLD_MS = 250;

// `always` holds a placing drag even when the band cuts it short.
export type EndAtRest = boolean | 'always';

// A placing scroll holds still before lifting only when its drag covers the distance asked.
// A drag the band cuts short, even by a rounded point, keeps its momentum, which may carry a far
// target in, unless the caller asks it to hold always.
export function placingDragEndHold(
  direction: 'up' | 'down' | 'left' | 'right',
  coords: { x1: number; y1: number; x2: number; y2: number },
  distance: number | undefined,
  endAtRest: EndAtRest | undefined,
): number | undefined {
  if (!endAtRest || distance === undefined) return undefined;
  if (endAtRest === 'always') return PLACING_DRAG_END_HOLD_MS;
  const travel =
    direction === 'up' || direction === 'down' ? coords.y2 - coords.y1 : coords.x2 - coords.x1;
  return Math.abs(travel) >= Math.round(distance) ? PLACING_DRAG_END_HOLD_MS : undefined;
}

export function scrollBandTooSmall(
  band: ScrollBand,
  axis: ScrollAxis = 'vertical',
): string | undefined {
  if (axis === 'horizontal')
    return band.height < 2 || band.width < MIN_SCROLL_BAND_HEIGHT
      ? `the ${Math.round(band.width)}px wide band cannot host a ${MIN_DRAG_TRAVEL}px drag`
      : undefined;
  return band.width < 2 || band.height < MIN_SCROLL_BAND_HEIGHT
    ? `the ${Math.round(band.height)}px band cannot host a ${MIN_DRAG_TRAVEL}px drag`
    : undefined;
}

export function computeScrollFromDirection(
  direction: 'up' | 'down' | 'left' | 'right',
  amount: number,
  screen: ScrollBand,
  distance?: number,
): { x1: number; y1: number; x2: number; y2: number } | undefined {
  const cx = Math.round((screen.x ?? 0) + screen.width / 2);
  const cy = Math.round((screen.y ?? 0) + screen.height / 2);
  const caller = screen.x !== undefined || screen.y !== undefined;
  const deadZone = Math.max(1, Math.min(screen.height * 0.1, screen.height - MIN_DRAG_TRAVEL - 1));
  const span = caller
    ? Math.floor(screen.height - deadZone - 1)
    : screen.height * CLEARANCE_BAND_FRACTION;
  const dy = Math.round(
    distance !== undefined && Number.isFinite(distance) && distance > 0
      ? caller
        ? Math.max(Math.min(distance, span), Math.min(MIN_DRAG_TRAVEL, span))
        : Math.min(distance, span)
      : caller
        ? span
        : screen.height * SWIPE_FRACTION * amount,
  );
  const dx = Math.round(screen.width * SWIPE_FRACTION * amount);
  // Inside a caller's band `left` and `right` are finger directions, as below: `left` reveals the right.
  if (caller && (direction === 'left' || direction === 'right')) {
    const x0 = screen.x ?? 0;
    const deadZoneX = Math.max(1, Math.min(screen.width * 0.1, screen.width - MIN_DRAG_TRAVEL - 1));
    const spanX = Math.floor(screen.width - deadZoneX - 1);
    const travel = Math.round(
      distance !== undefined && Number.isFinite(distance) && distance > 0
        ? Math.max(Math.min(distance, spanX), Math.min(MIN_DRAG_TRAVEL, spanX))
        : spanX,
    );
    const start =
      direction === 'left' ? Math.floor(x0 + screen.width - deadZoneX) : Math.ceil(x0 + deadZoneX);
    const end =
      direction === 'left'
        ? Math.max(start - travel, Math.ceil(x0 + 1))
        : Math.min(start + travel, Math.floor(x0 + screen.width - 1));
    if (Math.abs(end - start) < MIN_DRAG_TRAVEL) return undefined;
    return { x1: start, y1: cy, x2: end, y2: cy };
  }
  if (caller && (direction === 'down' || direction === 'up')) {
    const start =
      direction === 'down'
        ? Math.floor((screen.y ?? 0) + screen.height - deadZone)
        : Math.ceil((screen.y ?? 0) + deadZone);
    const end =
      direction === 'down'
        ? Math.max(start - dy, Math.ceil((screen.y ?? 0) + 1))
        : Math.min(start + dy, Math.floor((screen.y ?? 0) + screen.height - 1));
    if (Math.abs(end - start) < MIN_DRAG_TRAVEL) return undefined;
    return { x1: cx, y1: start, x2: cx, y2: end };
  }
  // Rounding the centre and the half-span up together can land an end on the band's edge row.
  const top = Math.max(cy - Math.round(dy / 2), Math.ceil((screen.y ?? 0) + 1));
  const bottom = Math.min(cy + Math.round(dy / 2), Math.floor((screen.y ?? 0) + screen.height - 1));
  switch (direction) {
    case 'down':
      return { x1: cx, y1: bottom, x2: cx, y2: top };
    case 'up':
      return { x1: cx, y1: top, x2: cx, y2: bottom };
    case 'left':
      return { x1: cx + Math.round(dx / 2), y1: cy, x2: cx - Math.round(dx / 2), y2: cy };
    case 'right':
      return { x1: cx - Math.round(dx / 2), y1: cy, x2: cx + Math.round(dx / 2), y2: cy };
  }
}
