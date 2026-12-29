import { hostPath, MODAL_HOST_TYPES } from './host-association.js';
import type { NativeNode, ReactHostEvidence } from './screen.js';

type Rect = NonNullable<NativeNode['rect']>;

// The host a touch at a point reaches, nothing, or unresolved when the evidence cannot order the hosts.
export type ReactHit = number | 'none' | 'unresolved';

export function inside(rect: Rect, x: number, y: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    x >= rect.x &&
    x < rect.x + rect.width &&
    y >= rect.y &&
    y < rect.y + rect.height
  );
}

// React Native ignores the zIndex of a static view.
function zIndexOf({ hosts }: ReactHostEvidence, at: number): number | undefined {
  return hosts[at].positionStatic ? undefined : hosts[at].zIndex;
}

/** Whether a host's own zIndex lifts it, with all it holds, over the views around it that have none. */
export const isRaised = (evidence: ReactHostEvidence, host: number): boolean =>
  (zIndexOf(evidence, host) ?? 0) > 0;

/** Whether React Native sorts the views inside a host among themselves only. It flattens any other View. */
export function keepsLayer(evidence: ReactHostEvidence, at: number): boolean {
  const { ownLayer, pointerEvents } = evidence.hosts[at];
  return (
    ownLayer === true ||
    zIndexOf(evidence, at) !== undefined ||
    pointerEvents === 'none' ||
    pointerEvents === 'box-only' ||
    evidence.typography?.nodes[at].hostType !== 'RCTView'
  );
}

interface Layers {
  children: ReadonlyMap<number | null, readonly number[]>;
  // Presented over the whole app, wherever they stand in the tree; the last one is on top.
  modals: readonly number[];
  // The views drawn in a host's own layer, the first drawn first, and those whose place there is not known.
  layerOf(top: number): { drawn: readonly number[]; unknown: readonly number[] };
}

// How React Native sorts one capture's hosts, without those [skipped] names.
function layersOf(evidence: ReactHostEvidence, skipped: (host: number) => boolean): Layers {
  const nodes = evidence.typography?.nodes ?? [];
  const children = new Map<number | null, number[]>();
  for (const node of nodes) {
    const siblings = children.get(node.parentHostIndex) ?? [];
    siblings.push(node.hostIndex);
    children.set(node.parentHostIndex, siblings);
  }
  const modal = (i: number) => MODAL_HOST_TYPES.has(nodes[i].hostType ?? '') && children.has(i);
  const layers = new Map<number, { drawn: number[]; unknown: number[] }>();
  const layerOf = (top: number) => {
    const cached = layers.get(top);
    if (cached) return cached;
    const drawn: number[] = [];
    const unknown: number[] = [];
    // React Native puts a static view at the start of the views around it, after the static ones before it, and any other
    // view at the end. So of what a flat static view holds, only the static views stay with it; [start] moves with each.
    const add = (parent: number, start: { at: number }) => {
      const siblings = children.get(parent) ?? [];
      const order = (i: number) => evidence.hosts[i].order;
      // A lone view needs no order in its own layer; beyond it, a missing order may hide a zIndex that lifts it out.
      const placed = (i: number) =>
        order(i) === undefined
          ? siblings.length === 1 && parent === top
          : siblings.filter((j) => order(j) === order(i)).length === 1;
      unknown.push(...siblings.filter((i) => !placed(i)));
      for (const i of siblings.filter(placed).sort((a, b) => order(a)! - order(b)!)) {
        if (skipped(i) || modal(i)) continue;
        const flat = !keepsLayer(evidence, i);
        if (evidence.hosts[i].positionStatic) {
          drawn.splice(start.at++, 0, i);
          if (flat) add(i, start);
        } else {
          drawn.push(i);
          if (flat) add(i, { at: drawn.length });
        }
      }
    };
    add(top, { at: 0 });
    const z = (i: number) => zIndexOf(evidence, i) ?? 0;
    const layer = { drawn: drawn.sort((a, b) => z(a) - z(b)), unknown };
    layers.set(top, layer);
    return layer;
  };
  return { children, modals: nodes.map((node) => node.hostIndex).filter(modal), layerOf };
}

/**
 * React Native's own hit test over one capture's hosts, at a point in [frame]'s space: the views of one layer from the
 * last drawn to the first, the views inside a view before that view, `none` and hidden subtrees skipped, `box-none`
 * passing to its children and `box-only` keeping them out. A `Modal` comes before all of them. A host without a known
 * paint position (a missing or repeated order) leaves the hit unresolved only when its subtree holds a frame over the
 * point; elsewhere it cannot take the touch. Hidden subtrees are skipped unless hiddenIntercepts is set.
 */
export function reactHitTest(
  evidence: ReactHostEvidence,
  frame: (rect: Rect) => Rect,
  // Hosts hidden from accessibility still take touches; only the iOS frame-only press opts in.
  hiddenIntercepts = false,
  // A non-text host with no measured frame may lie over the point: unresolved. Frame-only press only.
  unmeasuredIntercepts = false,
): (x: number, y: number) => ReactHit {
  const nodes = evidence.typography?.nodes ?? [];
  const skipped = (i: number) => evidence.hosts[i].hidden === true && !hiddenIntercepts;
  const { children, modals, layerOf } = layersOf(evidence, skipped);
  const unmeasured = (i: number) =>
    unmeasuredIntercepts && !nodes[i].rect && nodes[i].text.kind === 'none';
  return (x, y) => {
    const holds = new Map<number, boolean>();
    const holdsPoint = (i: number): boolean => {
      if (!holds.has(i)) {
        const rect = nodes[i].rect;
        holds.set(
          i,
          (!!rect && inside(frame(rect), x, y)) ||
            unmeasured(i) ||
            (children.get(i) ?? []).some(holdsPoint),
        );
      }
      return holds.get(i)!;
    };
    const itself = (i: number): ReactHit => {
      if (evidence.hosts[i].pointerEvents === 'box-none') return 'none';
      const rect = nodes[i].rect;
      if (unmeasured(i)) return 'unresolved';
      return rect && inside(frame(rect), x, y) ? i : 'none';
    };
    const visit = (i: number): ReactHit => {
      const { pointerEvents } = evidence.hosts[i];
      if (skipped(i) || pointerEvents === 'none') return 'none';
      if (pointerEvents !== 'box-only') {
        const { drawn, unknown } = layerOf(i);
        if (unknown.some(holdsPoint)) return 'unresolved';
        for (const view of [...drawn].reverse()) {
          const hit = keepsLayer(evidence, view) ? visit(view) : itself(view);
          if (hit !== 'none') return hit;
        }
      }
      return itself(i);
    };
    // Separate roots carry no paint order between them.
    const roots = children.get(null) ?? [];
    if (roots.length !== 1) return 'unresolved';
    for (const top of [...[...modals].reverse(), roots[0]]) {
      const hit = visit(top);
      if (hit !== 'none') return hit;
    }
    return 'none';
  };
}

/**
 * The hosts of one root in the order React Native draws them, the first drawn first, views hidden from accessibility
 * included. `unknown` holds the hosts whose place the evidence does not tell, with all they hold. Undefined without
 * exactly one root, since separate roots carry no paint order between them.
 */
export function paintOrder(
  evidence: ReactHostEvidence,
): { order: number[]; unknown: number[] } | undefined {
  const { children, modals, layerOf } = layersOf(evidence, () => false);
  const roots = children.get(null) ?? [];
  if (roots.length !== 1) return undefined;
  const order: number[] = [];
  const unknown: number[] = [];
  const lose = (i: number): void => {
    if (modals.includes(i)) return;
    unknown.push(i);
    (children.get(i) ?? []).forEach(lose);
  };
  const draw = (top: number): void => {
    order.push(top);
    const layer = layerOf(top);
    layer.unknown.forEach(lose);
    for (const view of layer.drawn)
      if (keepsLayer(evidence, view)) draw(view);
      else order.push(view);
  };
  for (const top of [roots[0], ...modals]) draw(top);
  return { order, unknown };
}

// The touch reaches a host when it lands on the host itself, one of its descendants or an ancestor.
export function touchReaches(evidence: ReactHostEvidence, target: number, hit: ReactHit): boolean {
  if (typeof hit !== 'number' || !evidence.typography) return false;
  return (
    !!hostPath(evidence.typography, hit)?.includes(target) ||
    !!hostPath(evidence.typography, target)?.includes(hit)
  );
}

/** Whether a touch on a host lands beyond it, on its own children or on what lies beneath. */
export function letsTouchesThrough(
  { hosts, typography }: ReactHostEvidence,
  host: number,
): boolean {
  const { pointerEvents } = hosts[host];
  return (
    pointerEvents === 'none' ||
    pointerEvents === 'box-none' ||
    !!(typography && hostPath(typography, host)?.some((i) => hosts[i]?.pointerEvents === 'none'))
  );
}

/**
 * Whether one host may be drawn over another; its own content never is. React Native sorts a view with a zIndex among
 * everything in its layer, so out of the plain views that hold it. Each side gets a range, from its place where their
 * paths part to that of the first layer on its path. The range is wider than what React Native draws, and what it leaves
 * open counts as over, so a Wait fails rather than passes on a covered element.
 */
export function mayLieOver(evidence: ReactHostEvidence, other: number, host: number): boolean {
  const { typography, hosts } = evidence;
  const theirs = typography && hostPath(typography, other)?.reverse();
  const ours = typography && hostPath(typography, host)?.reverse();
  if (!theirs || !ours) return true;
  const fork = ours.findIndex((at, depth) => at !== theirs[depth]);
  if (fork < 0) return false;
  // Separate roots carry no paint order between them.
  if (fork === 0) return true;
  const zIndex = (at: number) => zIndexOf(evidence, at);
  const type = (at: number) => typography.nodes[at].hostType ?? '';
  const places = (path: number[]): [number, number] => {
    // Presented over the whole app, wherever it stands in the tree.
    if (path.some((at) => MODAL_HOST_TYPES.has(type(at)))) return [Infinity, Infinity];
    // No order: the capture could not read how React Native draws it.
    if (path.some((at) => hosts[at].order === undefined)) return [-Infinity, Infinity];
    const own = zIndex(path[0]) ?? 0;
    const stop = path.find((at) => keepsLayer(evidence, at));
    const lifted = stop === undefined ? 0 : (zIndex(stop) ?? 0);
    return [Math.min(own, lifted), Math.max(own, lifted)];
  };
  const [lowest] = places(ours.slice(fork));
  // A view around the host lies under it, unless the host may be sorted below it.
  if (fork === theirs.length) return lowest < 0;
  // React Native draws a static view under its siblings, so one listed before the host may lie over it.
  if (ours.slice(fork).some((at) => hosts[at].positionStatic)) return true;
  const [, highest] = places(theirs.slice(fork));
  return (
    highest > lowest ||
    (highest === lowest && hosts[theirs[fork]].order! > hosts[ours[fork]].order!)
  );
}
