import { ANDROID_EDGE_INSET } from '../domain/scroll-gesture.js';
import { clip, holds, sameRect, type Rect } from './native-presence.js';
import {
  ancestorsOf,
  applicationFrame,
  drawnBelow,
  elementFrame,
  elementViewport,
  hasOwnText,
  inEmptyDevMenuLayer,
  isDebuggingOverlay,
  isScrollContainer,
  isWindow,
  keyboardCoversElement,
  nativeTypeOf,
  reportedNotVisibleToUser,
  scrollContainerType,
  type Element,
  type Screen,
} from './screen.js';

// Android lists a view before a list whether it lies over the list or under it, and its drawing order is wrong for
// raised views. So the words of the list decide: a view that hides every word it holds lies over them.

const area = ({ width, height }: Rect): number => width * height;

const solid = (element: Element): Rect | undefined => {
  const frame = elementFrame(element);
  return frame && frame.width > 0 && frame.height > 0 ? frame : undefined;
};

const inside = (element: Element, outer: Element): boolean => ancestorsOf(element).includes(outer);

const centreIn = (frame: Rect, outer: Rect): boolean => {
  const x = frame.x + frame.width / 2;
  const y = frame.y + frame.height / 2;
  return x >= outer.x && x < outer.x + outer.width && y >= outer.y && y < outer.y + outer.height;
};

// Two copies of a text at one place are one word on the screen.
const places = (words: readonly Element[]): number =>
  new Set(
    words.map((word) => {
      const { x, y, width, height } = elementFrame(word)!;
      return [x, y, width, height].join(',');
    }),
  ).size;

export const nearestList = (element: Element): Element | undefined =>
  ancestorsOf(element).find(isScrollContainer);

// The views outside a list that could lie over it, smallest first.
function foreignViews(list: Element, screen: Screen): Element[] {
  const frame = elementFrame(list);
  const visible = frame && clip(frame, elementViewport(list));
  if (!visible) return [];
  return screen.elements
    .filter((view) => {
      const rect = solid(view);
      if (
        !rect ||
        view === list ||
        view.offscreen ||
        isWindow(view) ||
        inside(list, view) ||
        inside(view, list) ||
        inEmptyDevMenuLayer(view) ||
        isDebuggingOverlay(view) ||
        (view.kind === 'text' && !holds(rect, visible))
      )
        return false;
      const shared = clip(rect, visible);
      return shared.width > 0 && shared.height > 0;
    })
    .sort((a, b) => area(elementFrame(a)!) - area(elementFrame(b)!));
}

const held = (view: Element, words: readonly Element[]): Element[] =>
  words.filter((word) => holds(elementFrame(view), elementFrame(word)!));

// The words of a list a picture may judge. Android's navigation handles paint over the last 48 dp without a window of
// their own, so a word there never asks for one; the runner cuts at the same whole pixel.
function wordsOf(list: Element, screen: Screen): Element[] {
  const root = applicationFrame(screen);
  if (!root || screen.pointScale === undefined) return [];
  const bottom = root.y + root.height - Math.ceil(ANDROID_EDGE_INSET * screen.pointScale);
  return screen.elements.filter((word) => {
    const frame = solid(word);
    return (
      !!frame &&
      hasOwnText(word) &&
      inside(word, list) &&
      !word.offscreen &&
      !reportedNotVisibleToUser(word) &&
      !keyboardCoversElement(word) &&
      frame.y + frame.height <= bottom
    );
  });
}

// A header the list keeps at its top hides the list's own rows, so no view outside the list answers for them.
const hiddenByOwnList = (word: Element, list: Element, screen: Screen): boolean =>
  screen.elements.some(
    (view) =>
      view !== word &&
      inside(view, list) &&
      !inside(word, view) &&
      !view.offscreen &&
      !!solid(view) &&
      holds(elementFrame(view), elementFrame(word)!) &&
      drawnBelow(word, view),
  );

export type ListView = readonly [list: Element, view: Element];

interface Judged {
  covers: Element[];
  // Views the picture showed to hide nothing of their own.
  clear: Element[];
  // Those of them that a word of the list shows through.
  seeThrough: Element[];
}

const NOTHING: Judged = { covers: [], clear: [], seeThrough: [] };
const judgedLists = new WeakMap<Screen, Map<Element, Judged>>();

function judge(list: Element, screen: Screen): Judged {
  const paint = screen.wordPaint;
  if (!paint) return NOTHING;
  let lists = judgedLists.get(screen);
  if (!lists) judgedLists.set(screen, (lists = new Map()));
  const known = lists.get(list);
  if (known) return known;
  const words = [...paint.keys()].filter((word) => inside(word, list) && !!solid(word));
  const missing = words.filter((word) => !paint.get(word));
  const own = new Set(missing.filter((word) => !hiddenByOwnList(word, list, screen)));
  const views = foreignViews(list, screen);
  const covers: Element[] = [];
  const clear: Element[] = [];
  const seeThrough: Element[] = [];
  for (const view of views) {
    const under = held(view, missing);
    const shows = held(view, words).length > under.length;
    if (shows) seeThrough.push(view);
    // One missing word can be a row that is still empty.
    if (!shows && places(under) < 2) continue;
    // A page background holds what a smaller cover hides, and is not blamed for it. A list is, for what its own rows
    // hide: a finger between two of them is still on that list.
    const smaller = views.filter(
      (other) =>
        area(elementFrame(other)!) < area(elementFrame(view)!) &&
        (!inside(other, view) || (covers.includes(other) && !isScrollContainer(view))),
    );
    const hides =
      !shows &&
      under.some(
        (word) =>
          own.has(word) &&
          !smaller.some((other) => holds(elementFrame(other), elementFrame(word)!)),
      );
    (hides ? covers : clear).push(view);
  }
  const judged = { covers, clear, seeThrough };
  lists.set(list, judged);
  return judged;
}

/** The views a picture shows to lie over a list, on this read or on an earlier one of the step. */
export function coversByPicture(list: Element, screen: Screen): readonly Element[] {
  const { covers } = judge(list, screen);
  const kept = screen.keptCovers?.get(list)?.filter((view) => !covers.includes(view));
  return kept?.length ? [...covers, ...kept] : covers;
}

/** The view a picture shows to hide an element of a list; `shown` is the part of a long one that is in view. */
export function hiddenBy(element: Element, screen: Screen, shown?: Rect): Element | undefined {
  const list = nearestList(element);
  const frame = shown ?? solid(element);
  if (!list || !frame) return undefined;
  const cover = coversByPicture(list, screen).find((view) => centreIn(frame, elementFrame(view)!));
  if (!cover) return undefined;
  const ownWordShows = [...(screen.wordPaint ?? [])].some(
    ([word, painted]) => painted && (word === element || inside(word, element)),
  );
  return ownWordShows ? undefined : cover;
}

/** The views over a list that only a picture can judge: each holds two words the tree leaves in view. */
export function viewsInDoubt(list: Element, screen: Screen): Element[] {
  const words = wordsOf(list, screen);
  return words.length < 2
    ? []
    : foreignViews(list, screen).filter((view) => places(held(view, words)) >= 2);
}

/** Whether a view lies over the middle of an element, or of the `shown` part of a long one. */
export const viewHolds = (view: Element, element: Element, shown?: Rect): boolean => {
  const frame = shown ?? solid(element);
  return !!frame && centreIn(frame, elementFrame(view)!);
};

/** Whether a read's picture says of a view over a list that it hides the list's words, or that it does not. */
export function judgedOn(view: Element, list: Element, screen: Screen): boolean {
  const { covers, clear } = judge(list, screen);
  return covers.includes(view) || clear.includes(view);
}

const sameView = (a: Element, b: Element): boolean =>
  nativeTypeOf(a) === nativeTypeOf(b) &&
  a.testID === b.testID &&
  sameRect(elementFrame(a), elementFrame(b));

const inSamePlace = (a: Element, b: Element): boolean => {
  const [parent] = ancestorsOf(a);
  const [other] = ancestorsOf(b);
  return sameView(a, b) && !!parent && !!other && sameView(parent, other);
};

/** Words that a reading without a picture listed, with each view that may have hidden them there. */
export interface EarlySighting {
  on: Screen;
  over: readonly ListView[];
}

// A view as a later read lists it. Full-screen views without a testID look alike, so when their number has changed, it is
// not known which of them is still there.
function viewNow(view: Element, before: Screen, now: Screen): Element | undefined {
  const alike = before.elements.filter((other) => inSamePlace(view, other));
  const still = now.elements.filter((other) => inSamePlace(view, other));
  return still.length === alike.length ? still[alike.indexOf(view)] : undefined;
}

/** Each view of a sighting with its list as a later read lists them, or undefined for one not known to be in place. */
export const viewsNow = ({ on, over }: EarlySighting, screen: Screen): (ListView | undefined)[] =>
  over.map(([list, view]) => {
    const now = viewNow(list, on, screen);
    const still = now && viewNow(view, on, screen);
    return still && foreignViews(now, screen).includes(still) ? [now, still] : undefined;
  });

/**
 * What a later read tells of the words of a sighting; `gone` when it lists them no more, `whole` when it is a complete
 * read of the app. They count as `hidden` when its picture shows one of the views to be a cover, or when a whole read no
 * longer finds one in place, also while it lists the words: no later picture can then tell that the view it judges is
 * the one that lay over them. They were `shown` when they are gone and the list shows through every view. Any other read
 * tells nothing.
 */
export function judgeSighting(
  sighting: EarlySighting,
  { gone, whole }: { gone: boolean; whole: boolean },
  screen: Screen,
): 'shown' | 'hidden' | undefined {
  const views = viewsNow(sighting, screen);
  const hides = (pair: ListView | undefined): boolean =>
    pair ? coversByPicture(pair[0], screen).includes(pair[1]) : whole;
  if (views.some(hides)) return 'hidden';
  const shows = (pair: ListView | undefined): boolean =>
    !!pair && judge(pair[0], screen).seeThrough.includes(pair[1]);
  return gone && views.every(shows) ? 'shown' : undefined;
}

/**
 * Gives a later read the covers of an earlier one. A view stays a cover while the read lists it in the same parent with
 * the same testID and frame, and no picture of that read judges it.
 */
export function keepCovers(from: Screen, to: Screen): void {
  const kept = new Map<Element, Element[]>();
  for (const list of from.elements.filter(isScrollContainer)) {
    const covers = coversByPicture(list, from);
    if (!covers.length) continue;
    const alike = to.elements.filter(
      (other) =>
        isScrollContainer(other) &&
        scrollContainerType(other) === scrollContainerType(list) &&
        other.testID === list.testID,
    );
    const inPlace = alike.filter((other) => sameRect(elementFrame(other), elementFrame(list)));
    for (const other of inPlace.length ? inPlace : alike) {
      const still = foreignViews(other, to).filter(
        (view) => !judgedOn(view, other, to) && covers.some((cover) => inSamePlace(cover, view)),
      );
      if (still.length) kept.set(other, [...(kept.get(other) ?? []), ...still]);
    }
  }
  if (kept.size) to.keptCovers = kept;
}

/** A read as it is without any picture. */
export function withoutPaint(screen: Screen): Screen {
  if (!screen.wordPaint && !screen.keptCovers) return screen;
  const bare = { ...screen };
  dropPaint(bare);
  return bare;
}

export function dropPaint(screen: Screen): void {
  delete screen.wordPaint;
  delete screen.keptCovers;
}
