import { hostPath, MODAL_HOST_TYPES } from './host-association.js';
import type { NativeNode, ReactHostEvidence } from './screen.js';

type Rect = NonNullable<NativeNode['rect']>;

// The host a touch at a point reaches, nothing, or unresolved when the evidence cannot order the hosts.
export type ReactHit = number | 'none' | 'unresolved';

function inside(rect: Rect, x: number, y: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    x >= rect.x &&
    x < rect.x + rect.width &&
    y >= rect.y &&
    y < rect.y + rect.height
  );
}

/**
 * React Native's own hit test over one capture's hosts, at a point in [frame]'s space: siblings from the
 * top of their paint order (zIndex, then fiber order), children before their parent, `none` and hidden
 * subtrees skipped, `box-none` passing to its children and `box-only` keeping them out. A sibling without
 * a known paint position (a missing or repeated order) leaves the hit unresolved only when its subtree
 * holds a frame over the point; elsewhere it cannot take the touch.
 * Hidden subtrees are skipped unless hiddenIntercepts is set.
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
  const children = new Map<number | null, number[]>();
  for (const node of nodes) {
    const siblings = children.get(node.parentHostIndex) ?? [];
    siblings.push(node.hostIndex);
    children.set(node.parentHostIndex, siblings);
  }
  // Topmost first among the siblings with a known paint position; a lone child needs none.
  const ranked = new Map<number, { painted: number[]; unknown: number[] }>();
  const rank = (parent: number) => {
    const cached = ranked.get(parent);
    if (cached) return cached;
    const siblings = children.get(parent) ?? [];
    const order = (i: number) => evidence.hosts[i]?.order;
    const placed = (i: number) =>
      siblings.length === 1 ||
      (order(i) !== undefined && siblings.filter((j) => order(j) === order(i)).length === 1);
    const z = (i: number) => evidence.hosts[i].zIndex ?? 0;
    const result = {
      painted: siblings.filter(placed).sort((a, b) => z(b) - z(a) || order(b)! - order(a)!),
      unknown: siblings.filter((i) => !placed(i)),
    };
    ranked.set(parent, result);
    return result;
  };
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
    const visit = (i: number): ReactHit => {
      const host = evidence.hosts[i];
      const pointerEvents = host.pointerEvents ?? 'auto';
      if ((host.hidden && !hiddenIntercepts) || pointerEvents === 'none') return 'none';
      if (pointerEvents !== 'box-only') {
        const { painted, unknown } = rank(i);
        if (unknown.some(holdsPoint)) return 'unresolved';
        for (const child of painted) {
          const hit = visit(child);
          if (hit !== 'none') return hit;
        }
      }
      const rect = nodes[i].rect;
      if (pointerEvents !== 'box-none' && unmeasured(i)) return 'unresolved';
      return pointerEvents !== 'box-none' && rect && inside(frame(rect), x, y) ? i : 'none';
    };
    // Separate roots carry no paint order between them.
    const roots = children.get(null) ?? [];
    return roots.length === 1 ? visit(roots[0]) : 'unresolved';
  };
}

// The touch reaches a host when it lands on the host itself, one of its descendants or an ancestor.
export function touchReaches(evidence: ReactHostEvidence, target: number, hit: ReactHit): boolean {
  if (typeof hit !== 'number' || !evidence.typography) return false;
  return (
    !!hostPath(evidence.typography, hit)?.includes(target) ||
    !!hostPath(evidence.typography, target)?.includes(hit)
  );
}

/**
 * Whether one host may be drawn over another; its own content never is. React Native sorts a view with a zIndex among
 * everything in its layer, so out of the plain views that hold it. The evidence tells only some of the views that have
 * a layer of their own, so each side has a lowest and a highest place where their paths part, and what stays open
 * counts as over.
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
  const zIndex = (at: number) => (hosts[at].positionStatic ? undefined : hosts[at].zIndex);
  const type = (at: number) => typography.nodes[at].hostType ?? '';
  const layer = (at: number) =>
    zIndex(at) !== undefined || hosts[at].ownLayer || type(at) !== 'RCTView';
  const places = (path: number[]): [number, number] => {
    // Presented over the whole app, wherever it stands in the tree.
    if (path.some((at) => MODAL_HOST_TYPES.has(type(at)))) return [Infinity, Infinity];
    // No order: the capture could not read a zIndex there.
    if (path.some((at) => hosts[at].order === undefined)) return [-Infinity, Infinity];
    const own = zIndex(path[0]) ?? 0;
    const stop = path.find(layer);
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
