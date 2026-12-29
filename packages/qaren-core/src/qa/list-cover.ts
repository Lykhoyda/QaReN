import { hostPath, MODAL_HOST_TYPES, sameFrame } from './host-association.js';
import { readWhole } from './host-typography.js';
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
  list: Rect;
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

/**
 * What covers the list a scroll step for [target] would drag, on an iOS screen, by [layout], a read of React alone.
 * iOS 27.2 leaves a list out of its tree under most views that take touches, so on a screen that lists no list the
 * question is what lies over the list's middle. It keeps listing a list under a view that draws nothing, such as a
 * clear Pressable: with [drag], the question is what takes the touch where the drag of that list starts. `clear` when
 * the read shows no cover, and where dragging the cover may bring the target. No answer when the read does not tell.
 */
export function listCover(
  target: Target,
  screen: Screen,
  layout: ReactHostEvidence,
  drag?: ListedDrag,
): ListCover | 'clear' | undefined {
  const { hosts, typography } = layout;
  const app = applicationFrame(screen);
  // A text without a size takes no touch, so a read that only such a text cut short tells of a cover all the same.
  const whole = layout.complete && typography && readWhole(typography);
  const paint = whole ? paintOrder(layout) : undefined;
  if (!typography || !paint || !app) return undefined;
  // A target that iOS lists is not in the list that it leaves out; it may be further down in the cover.
  if (!drag && exactIdentities(screen, target, 'scroll').some(({ tag }) => tag !== 'react-only'))
    return 'clear';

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

  // The outermost view that takes a touch on this point of the list, or the outermost one with a testID. Each of
  // [doubted] may pass the touch on, with all it holds: a view under it that takes it covers the list either way.
  const viewOver = (
    list: number,
    x: number,
    y: number,
    doubted: readonly number[] = [],
  ): number | 'unresolved' | undefined => {
    // iOS lists no list inside an accessible group, covered or not, so a missing list says nothing of a cover there.
    if (lineage[list].some((at) => nodes[at].accessibility?.accessible === 'true'))
      return undefined;
    // A stack, a tab bar and a pager keep pages mounted that do not show, and React does not say which one does.
    const pagesBeside = lineage[list].flatMap((page) => {
      const holder = nodes[page].parentHostIndex;
      // The last page of a stack is the one that shows, so its views cover a list on a page before it.
      const shows = (other: number) =>
        !!drag &&
        typeOf(holder) === 'RNSScreenStack' &&
        typeOf(other) === 'RNSScreen' &&
        (place.get(other) ?? -1) > (place.get(page) ?? Infinity);
      return isPage(typeOf(page), typeOf(holder))
        ? all.filter(
            (other) => other !== page && nodes[other].parentHostIndex === holder && !shows(other),
          )
        : [];
    });
    const around = presentedAround(list);
    const apart = (host: number) =>
      pagesBeside.includes(host) ||
      (around !== undefined && !holds(around, host) && !holds(host, around));
    const at = (host: number) => !!nodes[host].rect && inside(nodes[host].rect!, x, y);
    const passing = (
      host: number,
      unmeasured: boolean,
    ): ReactHostEvidence['hosts'][number]['pointerEvents'] => {
      if (apart(host) || doubted.includes(host)) return 'none';
      if (unmeasured && host !== list && drawnIn(host).includes(list)) return 'none';
      if (clips(host) && !at(host) && !(unmeasured && !nodes[host].rect)) return 'none';
      const { fade, testID, pointerEvents } = hosts[host];
      if (drag && !holds(host, list)) {
        if (fade === 'out') return 'none';
        // React Native mounts no view for a View that keeps no layer and has no testID, unless it draws something, and
        // iOS leaves the list out under one that does.
        if (!fade && !testID && !keepsLayer(layout, host)) return 'box-none';
      }
      // A view that holds the list does not cover it. Navigation containers and drawings let touches through in ways
      // the evidence does not tell.
      const passes = (host !== list && holds(host, list)) || typeOf(host).startsWith('RNS');
      return passes && pointerEvents !== 'none' ? 'box-none' : pointerEvents;
    };
    const hitBy = (unmeasured: boolean) => {
      const reached = hosts.map((host, i) => ({ ...host, pointerEvents: passing(i, unmeasured) }));
      return reactHitTest({ ...layout, hosts: reached }, (rect) => rect, true, unmeasured)(x, y);
    };
    const onList = (hit: ReactHit) =>
      hit === 'none' || (hit !== 'unresolved' && drawnIn(hit).includes(list));
    const uncovered = doubted.length ? 'unresolved' : undefined;
    const hit = hitBy(false);
    if (hit === 'unresolved') return hit;
    // A view whose frame this read lost may still lie over the list.
    if (hit === 'none' || onList(hit)) return onList(hitBy(true)) ? uncovered : 'unresolved';
    const over = drawnIn(hit);
    // The drag scrolls a page that holds both the list and what lies over it, and that may bring the target.
    if (drag && !drag.sideways && over.some((at) => holds(at, list) && scrollsUp(at)))
      return uncovered;
    const takers = over.filter((host) => at(host) && passing(host, false) !== 'box-none');
    // iOS lists the list, so only a view that is sure to take the drag covers it. A native view of a type that is not
    // known here may pass touches on by rules of its own.
    const known = (host: number) => typeOf(host) === 'RCTView' || presentedKind(typeOf(host));
    const uncertain = (host: number) => hosts[host].fade === 'unknown' && !holds(host, list);
    const doubt = over.find(uncertain) ?? (takers.some(known) ? undefined : hit);
    if (drag && doubt !== undefined) return viewOver(list, x, y, [...doubted, doubt]);
    return takers.filter((host) => hosts[host].testID !== undefined).at(-1) ?? takers.at(-1);
  };

  const named = (cover: number): ListCover | 'clear' => {
    const held = all.filter((host) => holds(cover, host));
    // iOS does not list the scroll view of a web page, so a drag may scroll the cover.
    if (held.some((host) => typeOf(host).includes('WebView'))) return 'clear';
    const kind = presentedKind(typeOf(cover));
    if (!kind) return { kind: 'view', testID: hosts[cover].testID, frame: nodes[cover].rect! };
    const inner = held.find((host) => hosts[host].testID !== undefined);
    return { kind, holds: inner === undefined ? undefined : hosts[inner].testID };
  };

  // The list drawn last is the one in front.
  const lists = paint.order.filter(isList).reverse();
  if (drag) {
    const { testID } = drag;
    const same = all.filter((host) => testID !== undefined && hosts[host].testID === testID);
    const own = same.length === 1 && isList(same[0]) ? same : undefined;
    // iOS lists a pager as a scroll view too, often at the frame of the list on its page.
    const pagers = drag.sideways ? all.filter((host) => isPager(typeOf(host))) : [];
    const candidates = own ?? [...lists, ...paint.unknown.filter(isList), ...pagers];
    if (candidates.some((host) => !nodes[host].rect || paint.unknown.includes(host)))
      return undefined;
    // An upright drag does not move a pager. It moves the long list that the pager holds where the drag starts. A list
    // that this read lost a frame of may be that list.
    const moved = (list: number): number[] => {
      const long = (host: number) =>
        scrollsUp(host) || nodes.some((node) => node.parentHostIndex === host && !node.rect);
      const held = all.filter((host) => {
        const { rect } = nodes[host];
        return (
          host !== list &&
          isList(host) &&
          holds(list, host) &&
          (!rect || (inside(rect, drag.x, drag.y) && long(host)))
        );
      });
      return drag.sideways || !held.length ? [list] : held;
    };
    // React may keep a list at the same place on a page that does not show, and does not say which one shows.
    const covers = candidates
      .filter((host) => sameFrame(nodes[host].rect, drag.list, SAME_PLACE))
      .flatMap(moved)
      .map((host) => viewOver(host, drag.x, drag.y));
    // The two reads may also place one list apart.
    if (covers.every((cover) => cover === undefined)) return covers.length ? 'clear' : undefined;
    return covers.every((cover) => typeof cover === 'number') ? named(covers[0]) : undefined;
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
