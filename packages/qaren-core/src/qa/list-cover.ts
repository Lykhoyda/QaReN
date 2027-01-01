import { hostPath, MODAL_HOST_TYPES, sameFrame } from './host-association.js';
import { readWhole, type HostTypography } from './host-typography.js';
import { exactIdentities } from './identity.js';
import { clip } from './native-presence.js';
import type { Target } from './plan.js';
import { inside, keepsLayer, paintOrder, reactHitTest, type ReactHit } from './react-hit-test.js';
import { applicationFrame } from './screen.js';
import type { NativeNode, ReactHostEvidence, Screen } from './screen.js';

type Rect = NonNullable<NativeNode['rect']>;

/** What lies over a list and takes its touches. */
export type ListCover =
  // Shown over the whole app, whatever its frame; [holds] is a testID inside it.
  | { kind: 'modal' | 'sheet' | 'screen'; holds?: string }
  | { kind: 'view'; testID?: string; frame: Rect };

/** A list that iOS lists, and where the drag for it touches down, both from the origin that React measures from. */
export interface ListedDrag {
  // Undefined to ask whether the drag is sure to scroll a web page, which iOS does not list as something that scrolls.
  list: Rect | undefined;
  // The list's testID, when no other element that iOS lists has it.
  testID?: string;
  sideways: boolean;
  x: number;
  y: number;
}

const LIST_TYPES: ReadonlySet<string> = new Set(['RCTScrollView', 'ScrollView']);
const SHEET_TYPE = 'TrueSheetView';
const isPager = (type: string): boolean => type.endsWith('ViewPager');
// iOS and React round a frame apart by less than a point.
const SAME_PLACE = { scale: 1, x: 0, y: 0, tolerance: 1 };

function presentedKind(type: string): Exclude<ListCover['kind'], 'view'> | undefined {
  if (MODAL_HOST_TYPES.has(type)) return 'modal';
  if (type === SHEET_TYPE) return 'sheet';
  return type === 'RNSModalScreen' ? 'screen' : undefined;
}

// One of the pages a stack, a tab bar or a pager holds.
const isPage = (type: string, holder: string): boolean =>
  (/^RNS\w*Screen(IOS)?$/.test(type) && !presentedKind(type)) || isPager(holder);

// A stack, tab bar or pager can keep pages mounted that do not show. For a touch at a known
// point, count a later stack screen: it shows over the one that holds the target.
export function pagesBeside(
  path: Iterable<number>,
  { nodes }: HostTypography,
  place?: ReadonlyMap<number, number>,
): Set<number> {
  const beside = new Set<number>();
  for (const page of path) {
    const { hostType, parentHostIndex: holder } = nodes[page];
    const type = holder === null ? '' : (nodes[holder].hostType ?? '');
    if (!isPage(hostType ?? '', type)) continue;
    for (const { hostIndex: other, parentHostIndex, hostType } of nodes) {
      if (parentHostIndex !== holder || other === page) continue;
      if (
        type === 'RNSScreenStack' &&
        hostType === 'RNSScreen' &&
        place &&
        (place.get(other) ?? -1) > (place.get(page) ?? Infinity)
      )
        continue;
      beside.add(other);
    }
  }
  return beside;
}

export const iosLists = (target: Target, screen: Screen): boolean =>
  exactIdentities(screen, target, 'scroll').some(({ tag }) => tag !== 'react-only');

/**
 * What covers the list a scroll step for [target] would drag, on an iOS screen, by [layout], a read of React alone.
 * iOS 27.2 leaves a list out of its tree under most views that take touches, so on a screen that lists no list the
 * question is what lies over the list's middle. It keeps listing a list under a view that draws nothing, such as a
 * clear Pressable: with [drag], the question is what takes the touch where the drag of that list starts. `clear` when
 * the read shows no cover, and `page` where a web page in the cover, or one that shows the target, may take the drag. No
 * answer when the read does not tell.
 */
export function listCover(
  target: Target,
  screen: Screen,
  layout: ReactHostEvidence,
  drag?: ListedDrag,
): ListCover | 'clear' | 'page' | undefined {
  const { hosts, typography } = layout;
  const app = applicationFrame(screen);
  // A text without a size takes no touch, so a read that only such a text cut short tells of a cover all the same.
  const whole = layout.complete && typography && readWhole(typography);
  const paint = whole ? paintOrder(layout) : undefined;
  if (!typography || !paint || !app) return undefined;
  // A target that iOS lists is not in the list that it leaves out; it may be further down in the cover.
  if (!drag && iosLists(target, screen)) return 'page';

  const { nodes } = typography;
  const typeOf = (host: number | null) => (host === null ? '' : (nodes[host].hostType ?? ''));
  const all = nodes.map((_, host) => host);
  const lineage = all.map((host) => hostPath(typography, host) ?? []);
  const holds = (holder: number, host: number) => lineage[host].includes(holder);
  const isList = (host: number) => LIST_TYPES.has(typeOf(host));
  const clips = (host: number) => hosts[host].clips || isList(host);
  const place = new Map(paint.order.map((host, index) => [host, index]));
  // React keeps the host of a closed sheet, with nothing in it.
  const presented = all.filter(
    (host) => presentedKind(typeOf(host)) && nodes.some((node) => node.parentHostIndex === host),
  );

  const visiblePart = (list: number): Rect | 'unresolved' | undefined => {
    let part: Rect = { x: 0, y: 0, width: app.width, height: app.height };
    for (const at of lineage[list]) {
      const { rect } = nodes[at];
      if (at !== list && !clips(at)) continue;
      if (!rect) return 'unresolved';
      part = clip(part, rect);
    }
    return part.width > 0 && part.height > 0 ? part : undefined;
  };

  // The sheet or Modal the list is in, if any: only what is in there with the list can cover it.
  const presentedAround = (list: number) => lineage[list].find((host) => presented.includes(host));
  // A host with what holds it on the phone. A sheet or Modal lies over the app, whatever renders it: a row of the list too.
  const drawnIn = (host: number) => {
    const end = lineage[host].findIndex((at) => presented.includes(at));
    return end < 0 ? lineage[host] : lineage[host].slice(0, end + 1);
  };

  const presentedOver = (list: number): number | undefined => {
    const around = presentedAround(list);
    return (
      presented
        .filter((at) => around === undefined || (at !== around && holds(around, at)))
        // A sheet's host is laid under the page that it is shown over.
        .filter((at) => typeOf(at) === SHEET_TYPE || (place.get(at) ?? -1) > place.get(list)!)
        .sort((a, b) => (place.get(a) ?? -1) - (place.get(b) ?? -1))
        .at(-1)
    );
  };

  // Whether a list's content runs past its top or bottom edge.
  const scrollsUp = (list: number) =>
    isList(list) &&
    nodes.some(
      ({ parentHostIndex, rect }) =>
        parentHostIndex === list && !!rect && rect.height > (nodes[list].rect?.height ?? Infinity),
    );

  // iOS lists no list inside an accessible group, covered or not.
  const grouped = (list: number) =>
    lineage[list].some((at) => nodes[at].accessibility?.accessible === 'true');
  // iOS does not list the scroll view of a web page.
  const isWebPage = (host: number) => typeOf(host).includes('WebView');
  const holdsWebPage = (cover: number) => all.some((host) => holds(cover, host) && isWebPage(host));
  const forPage = drag && !drag.list;
  // A view around the web page may keep the touch for itself, or let it through while it is faded out.
  const scrollsPage = (hit: ReactHit) =>
    typeof hit === 'number' &&
    lineage[hit].some(isWebPage) &&
    !grouped(hit) &&
    !lineage[hit].some((at) => hosts[at].pointerEvents === 'box-only' || hosts[at].fade === 'out');

  // The outermost view that takes a touch on this point of the list, or the outermost one with a testID.
  const viewOver = (list: number, x: number, y: number): number | 'unresolved' | undefined => {
    // A list that is missing for its group says nothing of a cover.
    if (grouped(list)) return undefined;
    const beside = pagesBeside(lineage[list], typography, drag && place);
    const around = presentedAround(list);
    const apart = (host: number) =>
      beside.has(host) || (around !== undefined && !holds(around, host) && !holds(host, around));
    const at = (host: number) => !!nodes[host].rect && inside(nodes[host].rect!, x, y);
    const passing = (
      host: number,
      unmeasured: boolean,
    ): ReactHostEvidence['hosts'][number]['pointerEvents'] => {
      if (apart(host)) return 'none';
      if (unmeasured && host !== list && drawnIn(host).includes(list)) return 'none';
      if (clips(host) && !at(host) && !(unmeasured && !nodes[host].rect)) return 'none';
      const { fade, testID, pointerEvents } = hosts[host];
      if (drag && !holds(host, list)) {
        if (fade === 'out') return 'none';
        // React Native mounts no view for a View that keeps no layer and has no testID, unless it draws something, and
        // iOS leaves the list out under one that does. Of a web page it does not tell that.
        if (!forPage && !fade && !testID && !keepsLayer(layout, host)) return 'box-none';
      }
      // A view that holds the list does not cover it. Navigation containers and drawings let touches through in ways
      // the evidence does not tell.
      const passes = (host !== list && holds(host, list)) || typeOf(host).startsWith('RNS');
      return passes && pointerEvents !== 'none' ? 'box-none' : pointerEvents;
    };
    const reachedBy = (unmeasured: boolean) =>
      hosts.map((host, i) => ({ ...host, pointerEvents: passing(i, unmeasured) }));
    const reached = reachedBy(false);
    const hitTest = reactHitTest({ ...layout, hosts: reached }, (rect) => rect, true);
    const onList = (hit: ReactHit) =>
      forPage
        ? scrollsPage(hit)
        : hit === 'none' || (hit !== 'unresolved' && drawnIn(hit).includes(list));
    // A view whose frame this read lost may still lie over the list.
    const allMeasured = () =>
      onList(reactHitTest({ ...layout, hosts: reachedBy(true) }, (rect) => rect, true, true)(x, y));
    // iOS lists the list, so only a view that is sure to take the drag covers it. A native view of a type that is not
    // known here may pass touches on by rules of its own.
    const known = (host: number) => typeOf(host) === 'RCTView' || presentedKind(typeOf(host));
    const uncertain = (host: number) => hosts[host].fade === 'unknown' && !holds(host, list);
    // A view in doubt may pass the touch on, with all it holds. A view under it that takes the touch covers the list
    // either way; anything else under it tells nothing.
    for (let doubted = false; ; doubted = true) {
      const hit = hitTest(x, y);
      if (hit === 'unresolved' || (forPage && !onList(hit))) return 'unresolved';
      if (hit === 'none' || onList(hit))
        return !doubted && allMeasured() ? undefined : 'unresolved';
      const over = drawnIn(hit);
      // The drag scrolls a page that holds both the list and what lies over it, and that may bring the target.
      if (drag && !drag.sideways && over.some((at) => holds(at, list) && scrollsUp(at)))
        return doubted ? 'unresolved' : undefined;
      const takers = over.filter((host) => at(host) && reached[host].pointerEvents !== 'box-none');
      const doubt = over.find(uncertain) ?? (takers.some(known) ? undefined : hit);
      if (!drag || doubt === undefined) {
        const cover =
          takers.filter((host) => hosts[host].testID !== undefined).at(-1) ?? takers.at(-1);
        return doubted && cover !== undefined && holdsWebPage(cover) ? 'unresolved' : cover;
      }
      // The drag may scroll a web page, and what lies under that page says nothing of it.
      if (holdsWebPage(doubt)) return 'unresolved';
      // The hit test keeps the order of the views and reads anew which of them take touches.
      for (const host of all) if (holds(doubt, host)) reached[host].pointerEvents = 'none';
    }
  };

  const named = (cover: number): ListCover | 'page' => {
    if (holdsWebPage(cover)) return 'page';
    const kind = presentedKind(typeOf(cover));
    if (!kind) return { kind: 'view', testID: hosts[cover].testID, frame: nodes[cover].rect! };
    const inner = all.find((host) => holds(cover, host) && hosts[host].testID !== undefined);
    return { kind, holds: inner === undefined ? undefined : hosts[inner].testID };
  };

  // The list drawn last is the one in front.
  const lists = paint.order.filter(isList).reverse();
  if (drag) {
    const { list, testID } = drag;
    const over = (host: number) => viewOver(host, drag.x, drag.y);
    if (!list) {
      // React may keep a web page in a tab that does not show, so the touch must land on one for each that may show.
      const pages = all.filter((host) => isWebPage(host) && !grouped(host));
      return pages.length && pages.every((page) => over(page) === undefined) ? 'clear' : undefined;
    }
    const same = all.filter((host) => testID !== undefined && hosts[host].testID === testID);
    const placed = (host: number) => sameFrame(nodes[host].rect, list, SAME_PLACE);
    // iOS lists a pager as a scroll view too, often at the frame of the list on its page.
    const pagers = all.filter((host) => isPager(typeOf(host)));
    const [known] = same;
    const sure = same.length === 1 && (isList(known) || (pagers.includes(known) && placed(known)));
    const candidates = sure
      ? same
      : [...lists, ...paint.unknown.filter(isList), ...(drag.sideways ? pagers : [])];
    if (candidates.some((host) => !nodes[host].rect || paint.unknown.includes(host)))
      return undefined;
    const listed = candidates.filter(placed);
    const free = (host: number) => !grouped(host);
    const long = (host: number) =>
      !nodes[host].rect ||
      scrollsUp(host) ||
      nodes.some((node) => node.parentHostIndex === host && !node.rect);
    // An upright drag does not move a pager. It moves a list that the pager holds where the drag starts, a long one
    // first. A list that this read lost a frame of may be one of them.
    const movedIn = (holder: number) => {
      const held = all.filter((host) => {
        const { rect } = nodes[host];
        const inHolder = host !== holder && isList(host) && drawnIn(host).includes(holder);
        return inHolder && free(host) && (!rect || inside(rect, drag.x, drag.y));
      });
      return isList(holder) || held.some(long) ? held.filter(long) : held;
    };
    // React may keep a list at the same place on a page that does not show, and does not say which one shows. A list
    // in a group is not the one that iOS lists.
    const scrolled =
      [listed.filter(free), sure ? [] : pagers.filter(placed), listed].find(
        ({ length }) => length,
      ) ?? [];
    const covers = scrolled.flatMap((host) => {
      const moved = drag.sideways ? [] : movedIn(host);
      return (moved.length ? moved : [host]).map(over);
    });
    // The two reads may also place one list apart.
    if (covers.every((cover) => cover === undefined)) return covers.length ? 'clear' : undefined;
    if (!covers.every((cover) => typeof cover === 'number')) return undefined;
    const [front, ...others] = covers.map(named);
    return front === 'page' && others.some((cover) => cover !== 'page') ? undefined : front;
  }
  let told = !paint.unknown.some(isList);
  for (const list of lists) {
    const part = visiblePart(list);
    const cover =
      part === 'unresolved'
        ? part
        : part &&
          (presentedOver(list) ??
            viewOver(list, part.x + part.width / 2, part.y + part.height / 2));
    if (cover === 'unresolved') told = false;
    if (typeof cover === 'number') return named(cover);
  }
  return told ? 'clear' : undefined;
}
