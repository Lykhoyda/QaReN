import { hostPath, MODAL_HOST_TYPES } from './host-association.js';
import { exactIdentities } from './identity.js';
import { clip } from './native-presence.js';
import type { Target } from './plan.js';
import { inside, paintOrder, reactHitTest } from './react-hit-test.js';
import { applicationFrame } from './screen.js';
import type { NativeNode, ReactHostEvidence, Screen } from './screen.js';

type Rect = NonNullable<NativeNode['rect']>;

/** What lies over a list and takes its touches. */
export type ListCover =
  // Shown over the whole app, whatever its frame; [holds] is a testID inside it.
  | { kind: 'modal' | 'sheet' | 'screen'; holds?: string }
  | { kind: 'view'; testID?: string; frame: Rect };

const LIST_TYPES: ReadonlySet<string> = new Set(['RCTScrollView', 'ScrollView']);
const SHEET_TYPE = 'TrueSheetView';

function presentedKind(type: string): Exclude<ListCover['kind'], 'view'> | undefined {
  if (MODAL_HOST_TYPES.has(type)) return 'modal';
  if (type === SHEET_TYPE) return 'sheet';
  return type === 'RNSModalScreen' ? 'screen' : undefined;
}

// One of the pages a stack, a tab bar or a pager holds.
const isPage = (type: string, holder: string): boolean =>
  (/^RNS\w*Screen(IOS)?$/.test(type) && !presentedKind(type)) || holder.endsWith('ViewPager');

/**
 * What covers the list a scroll step for [target] would drag, on an iOS screen that lists no list. iOS 27.2 usually
 * leaves a list out of its tree under a view that takes touches; then only [layout], a read of React alone, still
 * places the list and what lies over its middle. `clear` when the read shows no cover, and where dragging the cover may
 * bring the target. No answer when the read does not tell.
 */
export function listCover(
  target: Target,
  screen: Screen,
  layout: ReactHostEvidence,
): ListCover | 'clear' | undefined {
  const { hosts, typography } = layout;
  const app = applicationFrame(screen);
  const paint = layout.complete && typography?.complete ? paintOrder(layout) : undefined;
  if (!typography || !paint || !app) return undefined;
  // A target that iOS lists is not in the list that it leaves out; it may be further down in the cover.
  if (exactIdentities(screen, target, 'scroll').some(({ tag }) => tag !== 'react-only'))
    return 'clear';

  const { nodes } = typography;
  const typeOf = (host: number | null) => (host === null ? '' : (nodes[host].hostType ?? ''));
  const all = nodes.map((_, host) => host);
  const lineage = all.map((host) => hostPath(typography, host) ?? []);
  const holds = (holder: number, host: number) => lineage[host].includes(holder);
  const clips = (host: number) => hosts[host].clips || LIST_TYPES.has(typeOf(host));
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

  // The outermost view that takes a touch on the middle of the list, or the outermost one with a testID.
  const viewOver = (list: number, part: Rect): number | 'unresolved' | undefined => {
    // iOS lists no list inside an accessible group, covered or not, and React does not tell a faded view from a cover.
    if (lineage[list].some((at) => nodes[at].accessibility?.accessible === 'true'))
      return undefined;
    // A stack, a tab bar and a pager keep pages mounted that do not show, and React does not say which one does.
    const pagesBeside = lineage[list].flatMap((page) => {
      const holder = nodes[page].parentHostIndex;
      return isPage(typeOf(page), typeOf(holder))
        ? all.filter((other) => other !== page && nodes[other].parentHostIndex === holder)
        : [];
    });
    const around = presentedAround(list);
    const apart = (host: number) =>
      pagesBeside.includes(host) ||
      (around !== undefined && !holds(around, host) && !holds(host, around));
    const x = part.x + part.width / 2;
    const y = part.y + part.height / 2;
    const at = (host: number) => !!nodes[host].rect && inside(nodes[host].rect!, x, y);
    const passing = (host: number): ReactHostEvidence['hosts'][number]['pointerEvents'] => {
      if (apart(host) || (clips(host) && !at(host))) return 'none';
      // A view that holds the list does not cover it. Navigation containers and drawings let touches through in ways
      // the evidence does not tell.
      const passes = (host !== list && holds(host, list)) || typeOf(host).startsWith('RNS');
      const { pointerEvents } = hosts[host];
      return passes && pointerEvents !== 'none' ? 'box-none' : pointerEvents;
    };
    const reached = hosts.map((host, i) => ({ ...host, pointerEvents: passing(i) }));
    const hit = reactHitTest({ ...layout, hosts: reached }, (rect) => rect, true)(x, y);
    if (hit === 'unresolved') return hit;
    if (hit === 'none' || holds(list, hit)) return undefined;
    const takers = lineage[hit].filter(
      (host) => at(host) && reached[host].pointerEvents !== 'box-none',
    );
    return takers.filter((host) => hosts[host].testID !== undefined).at(-1) ?? takers.at(-1);
  };

  const isList = (host: number) => LIST_TYPES.has(typeOf(host));
  let told = !paint.unknown.some(isList);
  // The list drawn last is the one in front.
  for (const list of paint.order.filter(isList).reverse()) {
    const part = visiblePart(list);
    const cover =
      part === 'unresolved' ? part : part && (presentedOver(list) ?? viewOver(list, part));
    if (cover === 'unresolved') told = false;
    if (typeof cover !== 'number') continue;
    const held = all.filter((host) => holds(cover, host));
    // iOS does not list the scroll view of a web page, so a drag may scroll the cover.
    if (held.some((host) => typeOf(host).includes('WebView'))) return 'clear';
    const kind = presentedKind(typeOf(cover));
    if (!kind) return { kind: 'view', testID: hosts[cover].testID, frame: nodes[cover].rect! };
    const named = held.find((host) => hosts[host].testID !== undefined);
    return { kind, holds: named === undefined ? undefined : hosts[named].testID };
  }
  return told ? 'clear' : undefined;
}
