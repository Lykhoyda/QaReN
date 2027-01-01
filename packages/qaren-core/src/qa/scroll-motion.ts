import { SYSTEM_SCROLL_BAR_LABEL } from './privacy.js';
import {
  ancestorsOf,
  elementFrame,
  isScrollContainer,
  nativeTypeOf,
  reportsNotScrollable,
  type Element,
  type NativeNode,
  type Screen,
} from './screen.js';

type Frame = NonNullable<NativeNode['rect']>;
const sameFrame = (a: Frame, b: Frame) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

const identity = (element: Element, labelled = true) =>
  JSON.stringify([
    nativeTypeOf(element),
    element.testID ?? null,
    element.testID === undefined && labelled ? (element.label ?? null) : null,
    element.testID === undefined ? (element.placeholder ?? null) : null,
  ]);

const listsAt = (container: Element, frame: Frame, screen: Screen): Element[] => {
  const matches = screen.elements.filter((e) => {
    const rect = elementFrame(e);
    return (
      isScrollContainer(e) &&
      nativeTypeOf(e) === nativeTypeOf(container) &&
      rect &&
      sameFrame(rect, frame)
    );
  });
  // A same-frame twin that reports it cannot scroll (a navigation wrapper) cannot hide the list.
  return matches.length <= 1 || reportsNotScrollable(container)
    ? matches
    : matches.filter((e) => !reportsNotScrollable(e));
};

const contentOf = (list: Element, screen: Screen): Element[] =>
  screen.elements.filter(
    (e) => ancestorsOf(e).includes(list) && elementFrame(e) && nativeTypeOf(e),
  );

/**
 * Whether every view inside a list stands exactly where it stood in the earlier capture. Repeats are counted, not
 * refused as in scrollMotion: a presence capture lists a list's content view and its scroll bars twice at one frame.
 * `false` is no answer, never proof that the list moved.
 */
export function listStayed(container: Element, before: Screen, after: Screen): boolean {
  const frame = elementFrame(container);
  if (!frame) return false;
  const was = listsAt(container, frame, before);
  const now = listsAt(container, frame, after);
  if (was.length !== 1 || now.length !== 1) return false;
  const placed = (list: Element, screen: Screen) => {
    const content = contentOf(list, screen);
    // iOS gives the view around a list's content the label of the first thing in it. That view is taller than the list
    // and moves with it, so its frame tells. In a smaller one, such as a recycled row, the label can be the only trace.
    const borrows = (view: Element) =>
      elementFrame(view)!.height > frame.height &&
      content.some((e) => e.label === view.label && ancestorsOf(e).includes(view));
    return content
      .map((e) => {
        const { x, y, width, height } = elementFrame(e)!;
        return `${identity(e, !borrows(e))} ${x} ${y} ${width} ${height}`;
      })
      .sort();
  };
  const previous = contentOf(was[0], before);
  // Rows without a name look alike, so a list of them can move by one row and show the same frames.
  const named = (e: Element) =>
    e.testID !== undefined || (!!e.label && !SYSTEM_SCROLL_BAR_LABEL.test(e.label));
  if (!previous.some(named)) return false;
  const current = placed(now[0], after);
  const earlier = placed(was[0], before);
  return earlier.length === current.length && earlier.every((view, i) => view === current[i]);
}

export function scrollMotion(
  container: Element,
  before: Screen,
  after: Screen,
  direction: 'up' | 'down',
): 'moved' | 'still' | 'still-overflow' | 'unknown' {
  const frame = elementFrame(container);
  if (!frame) return 'unknown';
  const was = listsAt(container, frame, before);
  const rebound = listsAt(container, frame, after);
  if (was.length !== 1 || rebound.length !== 1) return 'unknown';
  const previous = contentOf(was[0], before);
  const current = contentOf(rebound[0], after);
  if (!previous.length || previous.length !== current.length) return 'unknown';
  const group = (elements: Element[]) => {
    const groups = new Map<string, Element[]>();
    for (const e of elements) {
      const key = identity(e);
      const matches = groups.get(key);
      if (matches) matches.push(e);
      else groups.set(key, [e]);
    }
    return groups;
  };
  const previousGroups = group(previous);
  const currentGroups = group(current);
  let moved = false;
  const frames = (elements: Element[]) =>
    new Set(
      elements.map((e) => {
        const r = elementFrame(e)!;
        return JSON.stringify([r.x, r.y, r.width, r.height]);
      }),
    );
  for (const [key, old] of previousGroups) {
    const current = currentGroups.get(key);
    if (!current || old.length !== current.length) return 'unknown';
    const oldFrames = frames(old);
    const newFrames = frames(current);
    if (oldFrames.size !== old.length || newFrames.size !== current.length) return 'unknown';
    const removed = [...oldFrames].filter((f) => !newFrames.has(f));
    const added = [...newFrames].filter((f) => !oldFrames.has(f));
    if (removed.length > 1 || added.length > 1) return 'unknown';
    if (removed.length === 1 && added.length === 1) moved = true;
  }
  if (moved) return 'moved';
  const overflow = current.some((e) => {
    const rect = elementFrame(e)!;
    return direction === 'down' ? rect.y + rect.height > frame.y + frame.height : rect.y < frame.y;
  });
  return overflow ? 'still-overflow' : 'still';
}

// Whether a sideways list's own content moved along x between two captures: matched by identity,
// each identity once on both sides, measured from the list's own left edge so a list that moves
// with its content does not count. `after` is the same list rebound in the later capture.
export function horizontalMotion(
  owner: Element,
  after: Element,
  before: Screen,
  later: Screen,
): 'moved' | 'still' | 'unknown' {
  const content = (screen: Screen, list: Element) => {
    const byIdentity = new Map<string, number | null>();
    const origin = elementFrame(list)?.x;
    if (origin === undefined) return byIdentity;
    for (const element of screen.elements) {
      if (ancestorsOf(element).find(isScrollContainer) !== list) continue;
      const rect = elementFrame(element);
      if (!rect || !nativeTypeOf(element)) continue;
      const key = identity(element);
      byIdentity.set(key, byIdentity.has(key) ? null : rect.x - origin);
    }
    return byIdentity;
  };
  const previous = content(before, owner);
  const current = content(later, after);
  let compared = 0;
  for (const [key, x] of previous) {
    const next = current.get(key);
    if (x === null || next === null || next === undefined) continue;
    compared += 1;
    if (Math.abs(next - x) >= 1) return 'moved';
  }
  return compared ? 'still' : 'unknown';
}
