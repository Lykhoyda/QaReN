import {
  clippingViewport,
  duplicateNodes,
  offscreenNodes,
  outsideViewport,
} from './native-presence.js';
import { INPUT_HOST_TYPES } from './input-host-types.js';
import { reactHitTest, touchReaches } from './react-hit-test.js';
import type { NativePresence } from './native-presence.js';
import type { NativeNode, ReactHostEvidence } from './screen.js';
import type { HostTypography } from './host-typography.js';

type Rect = NonNullable<NativeNode['rect']>;
export type HostAssociation = { nativeIndex: number; anchorIndex: number };

// React frame → native frame: native = host × scale + origin, each edge within tolerance.
// iOS is (1, the window's origin, 0), the exact rule; Android calibrates its origin per capture.
interface FrameTransform {
  scale: number;
  x: number;
  y: number;
  tolerance: number;
}

// Android accessibility bounds against React's measured points, both in the probe's terms.
export const ANDROID_FRAME_TOLERANCE_PX = 2;
const ANDROID_TEXT = 'android.widget.TextView';
export const MODAL_HOST_TYPES: ReadonlySet<string> = new Set(['Modal', 'RCTModalHostView']);

export interface HostAssociationDiagnostic {
  identity:
    | 'evidence-unavailable'
    | 'window-count'
    | 'window-frame'
    | 'origin-unknown'
    | 'inline'
    | 'no-test-id'
    | 'host-id-ambiguous'
    | 'native-id-count'
    | 'outside-window'
    | 'incompatible-type'
    | 'frame-mismatch'
    | 'matched';
  // Null means the association path never evaluated that check.
  nativeIdentityCandidateCount: number | null;
  compatibleCount: number | null;
  sameFrameCount: number | null;
  inputContainmentCount?: number;
  presenceProofCount: number | null;
  ancestorPath:
    | 'not-evaluated'
    | 'valid'
    | 'self-anchor-missing'
    | 'ancestor-structure-missing'
    | 'ancestor-path-mismatch';
  collisions: number | null;
  frameMismatch?: {
    nativeKind: 'TextField' | 'SecureTextField' | 'TextView' | 'other';
    hostFinite: boolean;
    nativeFinite: boolean;
    windowOriginFinite: boolean;
    delta: { x: number | null; y: number | null; width: number | null; height: number | null };
  };
}

export function hostPath(snapshot: HostTypography, start: number): number[] | undefined {
  const path: number[] = [];
  let current: number | null = start;
  while (current !== null) {
    if (path.includes(current) || !snapshot.nodes[current]) return undefined;
    path.push(current);
    current = snapshot.nodes[current].parentHostIndex;
  }
  return path;
}

// The InputAccessoryView that holds a host, if any. iOS shows such a bar on the keyboard, while React lays out what it
// holds from the bar's own corner and the bar itself where it stands among the app's views.
export function accessoryBarOf(snapshot: HostTypography, host: number): number | undefined {
  return hostPath(snapshot, host)?.find(
    (at) => at !== host && snapshot.nodes[at].hostType === 'RCTInputAccessoryView',
  );
}

export interface ModalCoverFacts {
  // Absent when the cover is proven.
  refused?: 'evidence-incomplete' | 'no-association' | 'modal-count' | 'associated-outside';
  modalCount: number;
  associatedCount: number;
  associatedOutside: number;
  // Host types naming a modal, recognized or not; React component names, never app text.
  modalTypes: string[];
}

// Hosts outside the one presented modal, proven only while every associated host sits inside it.
export function modalCover(
  evidence: ReactHostEvidence | undefined,
  associated: ReadonlySet<number>,
): { hosts: ReadonlySet<number>; facts: ModalCoverFacts } {
  const snapshot = evidence?.typography;
  const facts: ModalCoverFacts = {
    modalCount: 0,
    associatedCount: associated.size,
    associatedOutside: 0,
    modalTypes: [
      ...new Set(
        (snapshot?.nodes ?? []).flatMap((host) =>
          host.hostType && /modal/i.test(host.hostType) ? [host.hostType.slice(0, 64)] : [],
        ),
      ),
    ].slice(0, 4),
  };
  const refuse = (refused: NonNullable<ModalCoverFacts['refused']>) => ({
    hosts: new Set<number>(),
    facts: { ...facts, refused },
  });
  if (!evidence?.complete || !snapshot?.complete) return refuse('evidence-incomplete');
  const modals = snapshot.nodes.filter(
    (host) =>
      MODAL_HOST_TYPES.has(host.hostType ?? '') &&
      snapshot.nodes.some((child) => child.parentHostIndex === host.hostIndex),
  );
  facts.modalCount = modals.length;
  if (modals.length !== 1) return refuse('modal-count');
  if (!associated.size) return refuse('no-association');
  const modal = modals[0].hostIndex;
  const paths = snapshot.nodes.map((_, index) => hostPath(snapshot, index));
  facts.associatedOutside = [...associated].filter(
    (index) => !paths[index]?.includes(modal),
  ).length;
  if (facts.associatedOutside) return refuse('associated-outside');
  return {
    hosts: new Set(paths.flatMap((path, index) => (path && !path.includes(modal) ? [index] : []))),
    facts,
  };
}

function nativePath(nodes: NativeNode[], start: number): number[] {
  const path: number[] = [];
  let current: number | undefined = start;
  while (current !== undefined && nodes[current] && !path.includes(current)) {
    path.push(current);
    current = nodes[current].parentIndex;
  }
  return path;
}

export function nativeWindowIndex(nodes: NativeNode[], start: number): number | undefined {
  const path = nativePath(nodes, start);
  if (
    !path.length ||
    nodes[path.at(-1)!].parentIndex !== undefined ||
    path.some((index, depth) => depth + 1 < path.length && path[depth + 1] >= index)
  )
    return undefined;
  const windows = path.filter((i) => nodes[i].type === 'Window');
  return windows.length === 1 ? windows[0] : undefined;
}

function compatible(
  host: string | null,
  native: string | undefined,
  scrollsBeneath = false,
  android = false,
): boolean {
  if (host === 'RNCSafeAreaView' || host === 'RNCSafeAreaProvider')
    return [
      'Other',
      'Button',
      'Cell',
      'android.view.ViewGroup',
      'android.view.View',
      'android.widget.Button',
    ].includes(native ?? '');
  if (android) {
    if (INPUT_HOST_TYPES.includes(host ?? '')) return native === 'android.widget.EditText';
    if (host === 'RCTText' || host === 'Text') return native === ANDROID_TEXT;
    if (host === 'RCTView' || host === 'View')
      return (
        native === 'android.view.ViewGroup' ||
        native === 'android.view.View' ||
        native === 'android.widget.Button'
      );
    if (host === 'RCTScrollView' || host === 'ScrollView')
      return (
        native === 'android.widget.ScrollView' || native === 'android.widget.HorizontalScrollView'
      );
    return false;
  }
  if (host === 'RCTSinglelineTextInputView')
    return native === 'TextField' || native === 'SecureTextField';
  if (host === 'RCTMultilineTextInputView') return native === 'TextView';
  if (INPUT_HOST_TYPES.includes(host ?? ''))
    return native === 'TextField' || native === 'SecureTextField' || native === 'TextView';
  if (host === 'RCTText' || host === 'Text') return native === 'StaticText';
  if (host === 'RCTView' || host === 'View')
    return native === 'Other' || native === 'Button' || native === 'Cell';
  // On iOS the identifier sits on the scroll view's container view, directly above the native ScrollView.
  if (host === 'RCTScrollView' || host === 'ScrollView')
    return native === 'ScrollView' || (native === 'Other' && scrollsBeneath);
  return false;
}

function near(a: number, b: number, tolerance: number): boolean {
  return Math.abs(a - b) <= tolerance;
}

export function sameFrame(
  host: Rect | undefined,
  native: Rect | undefined,
  { scale, x, y, tolerance }: FrameTransform,
): boolean {
  return (
    !!host &&
    !!native &&
    near(host.x * scale + x, native.x, tolerance) &&
    near(host.y * scale + y, native.y, tolerance) &&
    near(host.width * scale, native.width, tolerance) &&
    near(host.height * scale, native.height, tolerance)
  );
}

// The origin React measures from, out of identified hosts whose unclipped native frames agree on it.
function calibratedOrigin(
  snapshot: HostTypography,
  evidence: ReactHostEvidence,
  nodes: NativeNode[],
  scale: number,
  tolerance: number,
  scope?: ReadonlySet<number>,
): { x: number; y: number } | undefined {
  const finiteRect = (rect: Rect | undefined): rect is Rect =>
    !!rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite);
  const candidates: Array<{ x: number; y: number }> = [];
  for (const host of snapshot.nodes) {
    if (scope && !scope.has(host.hostIndex)) continue;
    const id = evidence.hosts[host.hostIndex].testID;
    if (!id || evidence.hosts.filter((h) => h.testID === id).length !== 1) continue;
    const matches = nodes.filter((node) => node.identifier === id);
    const native = matches[0]?.rect;
    if (matches.length !== 1 || !finiteRect(host.rect) || !finiteRect(native)) continue;
    // A frame the viewport clips has moved its own edge; it cannot speak for the origin.
    if (
      native.width <= 0 ||
      native.height <= 0 ||
      !near(host.rect.width * scale, native.width, tolerance) ||
      !near(host.rect.height * scale, native.height, tolerance)
    )
      continue;
    candidates.push({ x: native.x - host.rect.x * scale, y: native.y - host.rect.y * scale });
  }
  if (candidates.length < 2) return undefined;
  // Agreeing anchors lie within the tolerance of each other, so each also lies within it of the median.
  const axis = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted[sorted.length - 1] - sorted[0] <= tolerance
      ? sorted.length % 2
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2
      : undefined;
  };
  const x = axis(candidates.map((c) => c.x));
  const y = axis(candidates.map((c) => c.y));
  return x === undefined || y === undefined ? undefined : { x, y };
}

// Android reports the visible part of a frame: cut by its clip, or, wholly clipped, an empty rect at its
// own top below the clip or at the clip's top above it.
function clippedFrame(
  host: Rect | undefined,
  native: Rect | undefined,
  t: FrameTransform,
  clip: Rect | undefined,
): boolean {
  if (!host || !native || !clip) return false;
  const frame = {
    x: host.x * t.scale + t.x,
    y: host.y * t.scale + t.y,
    width: host.width * t.scale,
    height: host.height * t.scale,
  };
  if (!near(frame.x, native.x, t.tolerance) || !near(frame.width, native.width, t.tolerance))
    return false;
  if (native.height === 0) {
    if (frame.y >= clip.y + clip.height) return near(native.y, frame.y, t.tolerance);
    if (frame.y + frame.height <= clip.y) return near(native.y, clip.y, t.tolerance);
    return false;
  }
  const top = Math.max(frame.y, clip.y);
  const bottom = Math.min(frame.y + frame.height, clip.y + clip.height);
  return (
    bottom > top &&
    near(native.y, top, t.tolerance) &&
    near(native.y + native.height, bottom, t.tolerance)
  );
}

function frameMismatchDiagnostic(
  host: Rect | undefined,
  native: NativeNode,
  transform: FrameTransform,
): NonNullable<HostAssociationDiagnostic['frameMismatch']> {
  const rectFinite = (rect: Rect | undefined) =>
    !!rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite);
  const delta = (a: number | undefined, b: number | undefined, offset: number | undefined) => {
    if (![a, b, offset].every(Number.isFinite)) return null;
    const difference = a! - (b! * transform.scale + offset!);
    return Number.isFinite(difference) ? difference : null;
  };
  const type = native.type;
  return {
    nativeKind:
      type === 'TextField' || type === 'SecureTextField' || type === 'TextView' ? type : 'other',
    hostFinite: rectFinite(host),
    nativeFinite: rectFinite(native.rect),
    windowOriginFinite: Number.isFinite(transform.x) && Number.isFinite(transform.y),
    // Native minus host, through the same transform as the comparison.
    delta: {
      x: delta(native.rect?.x, host?.x, transform.x),
      y: delta(native.rect?.y, host?.y, transform.y),
      width: delta(native.rect?.width, host?.width, 0),
      height: delta(native.rect?.height, host?.height, 0),
    },
  };
}

export function contains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function containsInputFrame(
  host: Rect | undefined,
  native: Rect | undefined,
  window: Rect,
  { scale, x, y, tolerance }: FrameTransform,
): boolean {
  try {
    if (!host || !native) return false;
    const outer = {
      x: host.x * scale + x - tolerance,
      y: host.y * scale + y - tolerance,
      width: host.width * scale + 2 * tolerance,
      height: host.height * scale + 2 * tolerance,
    };
    return (
      [host, outer, native, window].every(
        (r) =>
          r.width > 0 &&
          r.height > 0 &&
          [r.x, r.y, r.width, r.height, r.x + r.width, r.y + r.height].every(Number.isFinite),
      ) && contains(outer, native)
    );
  } catch {
    return false;
  }
}

function possibleTextOwner(host: HostTypography['nodes'][number], content: string): boolean {
  const accessibility = host.accessibility;
  if (
    (!accessibility && host.hostType !== 'RCTVirtualText') ||
    accessibility?.accessible === 'true' ||
    accessibility?.accessible === 'unknown' ||
    accessibility?.authoredLabel === 'present' ||
    accessibility?.authoredLabel === 'unknown'
  )
    return true;
  switch (host.text.kind) {
    case 'block':
      return host.text.content === content;
    case 'inline':
      return host.hostType !== 'RCTVirtualText';
    case 'none':
      // A generic host type cannot rule out native accessibility text traits.
      return true;
    case 'unsupported':
      return true;
  }
}

// Why a capture cannot name who takes a touch: a capture-wide evidence gap, or a fact about the point.
export type TouchOwnerGap =
  | 'no-native-presence'
  | 'android'
  | 'react-evidence-incomplete'
  | 'typography-incomplete'
  | 'no-associations'
  | 'multiple-windows'
  | 'separate-roots';
export type TouchPointGap = 'unordered-siblings' | 'unassociated-host' | 'clipped';

// iOS: the native node whose React host takes a touch at a screen point, by React Native's own hit test.
// 'none' when no host takes it; a gap names the evidence condition that withholds the owner.
export function touchOwner(
  nodes: NativeNode[],
  evidence: ReactHostEvidence | undefined,
  presence: NativePresence | undefined,
  associations: ReadonlyMap<number, HostAssociation>,
): ((x: number, y: number) => number | 'none' | TouchPointGap) | TouchOwnerGap {
  // Association needs native presence, which only a platform-presence capture carries.
  if (!presence) return 'no-native-presence';
  if (presence.source === 'android-a11y-live') return 'android';
  if (!evidence?.complete) return 'react-evidence-incomplete';
  const typography = evidence.typography;
  if (!typography?.complete) return 'typography-incomplete';
  if (!associations.size) return 'no-associations';
  // Host frames are in their one window's points.
  const windows = new Set(
    [...associations.values()].map(({ nativeIndex }) => nativeWindowIndex(nodes, nativeIndex)),
  );
  const [only] = windows;
  const window = windows.size === 1 && only !== undefined ? nodes[only].rect : undefined;
  if (!window) return 'multiple-windows';
  // Separate roots carry no paint order between them, so the hit test cannot rank them.
  if (typography.nodes.filter((node) => node.parentHostIndex === null).length !== 1)
    return 'separate-roots';
  const hit = reactHitTest(evidence, (rect) => ({
    ...rect,
    x: rect.x + window.x,
    y: rect.y + window.y,
  }));
  const viewport = outsideViewport(nodes);
  return (x, y) => {
    const host = hit(x, y);
    if (host === 'unresolved') return 'unordered-siblings';
    if (host === 'none') return host;
    // Only the hit host's own native node is proven; an ancestor would only contain the touch.
    const index = associations.get(host)?.nativeIndex;
    if (index === undefined) return 'unassociated-host';
    const bounds = clippingViewport(viewport, index);
    if (
      bounds &&
      (x < bounds.x ||
        x >= bounds.x + bounds.width ||
        y < bounds.y ||
        y >= bounds.y + bounds.height)
    )
      return 'clipped';
    return index;
  };
}

// Android: an observed anchor's touch must also reach its host in React Native's own hit test at the
// node's centre; [reactCovered] collects the native nodes where a React view above takes it. They stay
// anchored, as the native observation still proves identity, but are not observed at this capture.
export function associateHosts(
  nodes: NativeNode[],
  evidence: ReactHostEvidence | undefined,
  presence: NativePresence | undefined,
  diagnostics?: Map<number, HostAssociationDiagnostic>,
  reactCovered?: Set<number>,
): Map<number, HostAssociation> {
  const associations = new Map<number, HostAssociation>();
  const note = (index: number, facts: Partial<HostAssociationDiagnostic>) => {
    if (!diagnostics) return;
    try {
      diagnostics.set(index, {
        identity: 'evidence-unavailable',
        nativeIdentityCandidateCount: null,
        compatibleCount: null,
        sameFrameCount: null,
        presenceProofCount: null,
        ancestorPath: 'not-evaluated',
        collisions: null,
        ...diagnostics.get(index),
        ...facts,
      });
    } catch {
      // Diagnostics cannot change association results.
    }
  };
  const unavailable = (identity: HostAssociationDiagnostic['identity']) => {
    if (diagnostics) evidence?.hosts.forEach((_, index) => note(index, { identity }));
    return associations;
  };
  const snapshot = evidence?.typography;
  if (!evidence?.complete || !snapshot?.complete || !presence)
    return unavailable('evidence-unavailable');
  const windows = nodes.flatMap((node, i) => (node.type === 'Window' ? [i] : []));
  if (!windows.length) return unavailable('window-count');
  const android = presence.source === 'android-a11y-live';
  // Android lists only a React Native Modal's own window, so hosts outside the one presented modal show
  // only in React: association and the origin come from that modal's subtree, and several modals refuse.
  let scope: ReadonlySet<number> | undefined;
  if (android) {
    const modals = snapshot.nodes.filter(
      (host) =>
        MODAL_HOST_TYPES.has(host.hostType ?? '') &&
        snapshot.nodes.some((child) => child.parentHostIndex === host.hostIndex),
    );
    if (modals.length > 1) return unavailable('window-count');
    if (modals.length === 1) {
      const modal = modals[0].hostIndex;
      scope = new Set(
        snapshot.nodes.flatMap((host) =>
          hostPath(snapshot, host.hostIndex)?.includes(modal) ? [host.hostIndex] : [],
        ),
      );
    }
  }
  let androidTransform: FrameTransform | undefined;
  if (android) {
    const scale = presence.pointScale!;
    const origin = calibratedOrigin(
      snapshot,
      evidence,
      nodes,
      scale,
      ANDROID_FRAME_TOLERANCE_PX,
      scope,
    );
    if (!origin) return unavailable('origin-unknown');
    androidTransform = { scale, ...origin, tolerance: ANDROID_FRAME_TOLERANCE_PX };
  }
  // iOS compares exactly against the node's own window origin; Android uses the capture's calibrated one.
  const transformFor = (window: Rect): FrameTransform =>
    androidTransform ?? { scale: 1, x: window.x, y: window.y, tolerance: 0 };
  const text = android ? ANDROID_TEXT : 'StaticText';
  const viewport = android ? outsideViewport(nodes) : undefined;
  const paths = snapshot.nodes.map((node) => hostPath(snapshot, node.hostIndex)!);
  const nativePaths = nodes.map((_, i) => nativePath(nodes, i));
  const nativeWindows = nodes.map((_, i) => nativeWindowIndex(nodes, i));
  const inWindow = (i: number) =>
    nativeWindows[i] !== undefined &&
    typeof nodes[i].ref === 'string' &&
    !!nodes[i].ref.trim() &&
    nodes.filter((node) => node.ref === nodes[i].ref).length === 1;
  const positive = (i: number) => presence.nodes[i]?.status === 'observed' && inWindow(i);
  const inline = (i: number) =>
    snapshot.nodes[i].hostType === 'RCTVirtualText' && snapshot.nodes[i].text.kind === 'inline';
  const duplicates = duplicateNodes(nodes, presence);
  const structural = new Map<number, number>();
  for (const host of snapshot.nodes) {
    if (scope && !scope.has(host.hostIndex)) {
      note(host.hostIndex, { identity: 'window-count' });
      continue;
    }
    if (inline(host.hostIndex)) {
      note(host.hostIndex, { identity: 'inline' });
      continue;
    }
    const id = evidence.hosts[host.hostIndex].testID;
    if (!id) {
      note(host.hostIndex, { identity: 'no-test-id' });
      continue;
    }
    if (evidence.hosts.filter((h) => h.testID === id).length !== 1) {
      note(host.hostIndex, { identity: 'host-id-ambiguous' });
      continue;
    }
    const inputHost =
      host.hostType === 'RCTSinglelineTextInputView' ||
      host.hostType === 'RCTMultilineTextInputView' ||
      (android && host.hostType === 'AndroidTextInput');
    const matches = nodes.flatMap((node, i) =>
      node.identifier === id && (inputHost || !duplicates.has(i)) ? [i] : [],
    );
    note(host.hostIndex, {
      identity: 'native-id-count',
      nativeIdentityCandidateCount: matches.length,
    });
    if (matches.length !== 1) continue;
    const nativeIndex = matches[0];
    if (!inWindow(nativeIndex)) {
      note(host.hostIndex, { identity: 'outside-window' });
      continue;
    }
    const window = nodes[nativeWindows[nativeIndex]!].rect;
    if (
      !window ||
      !Object.values(window).every(Number.isFinite) ||
      window.width <= 0 ||
      window.height <= 0
    ) {
      note(host.hostIndex, { identity: 'window-frame' });
      continue;
    }
    const transform = transformFor(window);
    const compatibleType = compatible(
      host.hostType,
      nodes[nativeIndex].type,
      nodes.some((n) => n.parentIndex === nativeIndex && n.type === 'ScrollView'),
      android,
    );
    note(host.hostIndex, {
      identity: 'incompatible-type',
      compatibleCount: Number(compatibleType),
    });
    if (!compatibleType) continue;
    const matchingFrame =
      sameFrame(host.rect, nodes[nativeIndex].rect, transform) ||
      (viewport !== undefined &&
        clippedFrame(
          host.rect,
          nodes[nativeIndex].rect,
          transform,
          clippingViewport(viewport, nativeIndex),
        ));
    // Native input accessibility frames can be inset from their React host's outer frame.
    const matchingGeometry = inputHost
      ? !evidence.hosts[host.hostIndex].hidden &&
        containsInputFrame(host.rect, nodes[nativeIndex].rect, window, transform)
      : matchingFrame;
    note(host.hostIndex, {
      identity: 'frame-mismatch',
      sameFrameCount: Number(matchingFrame),
      ...(inputHost ? { inputContainmentCount: Number(matchingGeometry) } : {}),
    });
    if (!matchingGeometry) {
      if (diagnostics) {
        try {
          note(host.hostIndex, {
            frameMismatch: frameMismatchDiagnostic(host.rect, nodes[nativeIndex], transform),
          });
        } catch {
          // Frame diagnostics cannot change association decisions.
        }
      }
      continue;
    }
    structural.set(host.hostIndex, nativeIndex);
    note(host.hostIndex, { identity: 'matched' });
  }
  if (androidTransform && reactCovered) {
    const { scale, x, y } = androidTransform;
    const hit = reactHitTest(evidence, (rect) => ({
      x: rect.x * scale + x,
      y: rect.y * scale + y,
      width: rect.width * scale,
      height: rect.height * scale,
    }));
    for (const [hostIndex, i] of structural) {
      const rect = nodes[i].rect;
      if (!positive(i) || !rect) continue;
      // The runner's own centre: integer pixels, as the native rule tests it.
      const centre = hit(Math.trunc(rect.x + rect.width / 2), Math.trunc(rect.y + rect.height / 2));
      if (!touchReaches(evidence, hostIndex, centre)) reactCovered.add(i);
    }
  }
  const offscreen = offscreenNodes(nodes, presence);
  const anchors = new Map(
    [...structural].filter(([hostIndex, i]) => {
      const eligible = positive(i) || offscreen.has(i);
      note(hostIndex, { presenceProofCount: Number(eligible) });
      return eligible;
    }),
  );
  // Identified ancestors may be hoisted beside the native path; only the host needs presence.
  const onNativePath = (child: number, ancestor: number) => {
    if (nativeWindows[child] !== nativeWindows[ancestor]) return false;
    if (child === ancestor || nativePaths[ancestor].includes(child)) return false;
    // Direct native ancestry proves itself, even when the child overflows its parent.
    if (nativePaths[child].includes(ancestor)) return true;
    const parent = nodes[ancestor].parentIndex;
    return (
      parent !== undefined &&
      nativePaths[child].slice(1).includes(parent) &&
      !!nodes[ancestor].rect &&
      !!nodes[child].rect &&
      contains(nodes[ancestor].rect!, nodes[child].rect!)
    );
  };
  const anchoredPath = (i: number): boolean => {
    // A presented modal is its own native surface: React ancestors above it are not native ancestors.
    const modalAt = paths[i].findIndex(
      (p) => p !== i && MODAL_HOST_TYPES.has(snapshot.nodes[p].hostType ?? ''),
    );
    const named = (modalAt === -1 ? paths[i] : paths[i].slice(0, modalAt)).filter(
      (p) => !inline(p) && !!evidence.hosts[p].testID,
    );
    let reason: HostAssociationDiagnostic['ancestorPath'] = 'valid';
    const valid = named.every((p, n) => {
      const nativeIndex = (p === i ? anchors : structural).get(p);
      if (nativeIndex === undefined) {
        reason = p === i ? 'self-anchor-missing' : 'ancestor-structure-missing';
        return false;
      }
      if (n + 1 === named.length) return true;
      const ancestor = structural.get(named[n + 1]);
      if (ancestor === undefined) {
        reason = 'ancestor-structure-missing';
        return false;
      }
      if (!onNativePath(nativeIndex, ancestor)) {
        reason = 'ancestor-path-mismatch';
        return false;
      }
      return true;
    });
    note(i, { ancestorPath: reason });
    return valid;
  };
  for (const host of snapshot.nodes) {
    if (!anchoredPath(host.hostIndex)) continue;
    const direct = anchors.get(host.hostIndex);
    if (direct !== undefined) {
      associations.set(host.hostIndex, { nativeIndex: direct, anchorIndex: direct });
      continue;
    }
    if (
      host.text.kind !== 'block' ||
      !host.text.content.trim() ||
      !host.rect ||
      !compatible(host.hostType, text, false, android)
    )
      continue;
    // The nearest identified ancestor scopes the search, even without measured presence.
    const anchorHost = paths[host.hostIndex].slice(1).find((i) => structural.has(i));
    if (anchorHost === undefined) continue;
    const anchorIndex = structural.get(anchorHost)!;
    const windowIndex = nativeWindows[anchorIndex]!;
    const transform = transformFor(nodes[windowIndex].rect!);
    const ancestors = paths[host.hostIndex].slice(1).map((i) => snapshot.nodes[i]);
    if (
      ancestors.some(
        (h) =>
          h.text.kind === 'unsupported' ||
          h.hostType === null ||
          (['RCTText', 'Text', 'RCTVirtualText'].includes(h.hostType) && h.text.kind === 'none'),
      ) ||
      !contains(snapshot.nodes[anchorHost].rect!, host.rect)
    )
      continue;
    const content = host.text.content;
    const matches = nodes.flatMap((node, i) =>
      i !== anchorIndex &&
      nativeWindows[i] === windowIndex &&
      !duplicates.has(i) &&
      nativePaths[i].includes(anchorIndex) &&
      node.type === text &&
      node.label === content &&
      sameFrame(host.rect, node.rect, transform)
        ? [i]
        : [],
    );
    if (
      matches.length !== 1 ||
      !!nodes[matches[0]].identifier ||
      !positive(matches[0]) ||
      presence.nodes[matches[0]].labelSource !== 'direct'
    )
      continue;
    const owners = snapshot.nodes.filter((h) => {
      const identified = anchors.get(h.hostIndex);
      if (identified !== undefined && identified !== matches[0] && anchoredPath(h.hostIndex))
        return false;
      return (
        possibleTextOwner(h, content) &&
        (!h.rect || sameFrame(h.rect, nodes[matches[0]].rect, transform))
      );
    });
    if (owners.length !== 1) continue;
    associations.set(host.hostIndex, { nativeIndex: matches[0], anchorIndex });
  }
  const admitted = [...associations.values()];
  for (const [hostIndex, association] of associations) {
    const collides = (other: HostAssociation) =>
      other !== association && other.nativeIndex === association.nativeIndex;
    if (admitted.some(collides)) associations.delete(hostIndex);
    if (diagnostics) note(hostIndex, { collisions: admitted.filter(collides).length });
  }
  return associations;
}

// A frame-only tie: `proven` allows a press; without it the button is only located, which allows one
// scroll. `covered` is set when React's hit test at the centre lands on a host outside the button.
export interface FrameMatch {
  host: number;
  proven: boolean;
  cutOff: boolean;
  covered: boolean;
  cover?: Rect;
}

// A native link or switch takes a tap as a button does, but only its label can corroborate the tie.
const LABELLED_CONTROL_TYPES = new Set(['Link', 'Switch', 'Toggle']);
const isRivalControl = ({ type, label }: NativeNode) =>
  type === 'Button' || (!!label && LABELLED_CONTROL_TYPES.has(type ?? ''));

// Frame-only ties require one native control across all windows and one pressable host. A labelled
// control also needs React to give that host the same name, and every labelled button, link or
// switch there competes for it. An unnamed button competes with buttons only.
export function frameTiedButtons(
  nodes: NativeNode[],
  evidence: ReactHostEvidence | undefined,
  presence: NativePresence | undefined,
  sameLabel: (host: number, label: string) => boolean,
): Map<number, FrameMatch> {
  const matches = new Map<number, FrameMatch>();
  const snapshot = evidence?.typography;
  if (!evidence?.complete || !snapshot?.complete || presence?.source !== 'xcui-live')
    return matches;
  const pressable = snapshot.nodes.filter(
    (host) => evidence.hosts[host.hostIndex]?.capabilities.press,
  );
  // An unmeasured pressable could share the frame unseen. Inline text is never measured: it is exempt,
  // but one inside a button, or in a text whose measured frame overlaps it, could take that button's
  // tap, so it declines that button.
  const inline = (host: HostTypography['nodes'][number]) =>
    host.hostType === 'RCTVirtualText' && host.text.kind === 'inline';
  const mayTake = (
    link: HostTypography['nodes'][number],
    button: HostTypography['nodes'][number],
  ) => {
    const owner =
      link.text.kind === 'inline' ? snapshot.nodes[link.text.ownerHostIndex]?.rect : undefined;
    const rect = button.rect;
    return (
      !!hostPath(snapshot, link.hostIndex)?.includes(button.hostIndex) ||
      !owner ||
      !rect ||
      (owner.x < rect.x + rect.width &&
        rect.x < owner.x + owner.width &&
        owner.y < rect.y + rect.height &&
        rect.y < owner.y + owner.height)
    );
  };
  const unmeasured = pressable.filter((host) => !host.rect);
  if (unmeasured.some((host) => !inline(host))) return matches;
  const links = unmeasured.filter(inline);
  // React rects are window points, the space the centre is taken in; hidden hosts still take touches,
  // and an unmeasured non-text host leaves the hit unresolved.
  const hitAt = reactHitTest(evidence, (rect) => rect, true, true);
  const viewport = outsideViewport(nodes);
  const duplicates = duplicateNodes(nodes, presence);
  const refs = new Map<string, number>();
  for (const node of nodes) refs.set(node.ref, (refs.get(node.ref) ?? 0) + 1);
  // Nodes whose window cannot be proven are never pressed, but still block a same-frame match.
  const unplaced: number[] = [];
  const candidates = nodes.flatMap((node, i) => {
    if (duplicates.has(i)) return [];
    const windowIndex = nativeWindowIndex(nodes, i);
    const window = windowIndex === undefined ? undefined : nodes[windowIndex].rect;
    if (
      !window ||
      !Object.values(window).every(Number.isFinite) ||
      window.width <= 0 ||
      window.height <= 0
    ) {
      unplaced.push(i);
      return [];
    }
    return [{ i, transform: { scale: 1, x: window.x, y: window.y, tolerance: 0 } }];
  });
  for (const host of pressable) {
    const facts = evidence.hosts[host.hostIndex];
    if (facts.hidden || facts.testID) continue;
    if (links.some((link) => mayTake(link, host))) continue;
    const atFrame = candidates.filter(({ i, transform }) =>
      sameFrame(host.rect, nodes[i].rect, transform),
    );
    const buttons = atFrame.filter(({ i }) => nodes[i].type === 'Button');
    const unnamed = buttons.length === 1 && !nodes[buttons[0].i].label;
    const found = unnamed ? buttons : atFrame.filter(({ i }) => isRivalControl(nodes[i]));
    if (found.length !== 1) continue;
    const [{ i, transform }] = found;
    const path = nativePath(nodes, i);
    if (
      unplaced.some(
        (other) =>
          ((unnamed ? nodes[other].type === 'Button' : isRivalControl(nodes[other])) ||
            compatible(host.hostType, nodes[other].type)) &&
          sameFrame(host.rect, nodes[other].rect, transform),
      ) ||
      atFrame.some(
        ({ i: other }) =>
          nodes[other].type !== 'Button' &&
          compatible(host.hostType, nodes[other].type) &&
          !path.includes(other),
      )
    )
      continue;
    const node = nodes[i];
    if (node.identifier || !node.ref?.trim() || refs.get(node.ref) !== 1) continue;
    if (node.label && !sameLabel(host.hostIndex, node.label)) continue;
    if (
      pressable.some((other) => other !== host && sameFrame(other.rect, nodes[i].rect, transform))
    )
      continue;
    // The tap lands on the centre; a pressable inside the button there, hidden or not, would take it.
    const { x, y, width, height } = host.rect!;
    const [cx, cy] = [x + width / 2, y + height / 2];
    if (
      pressable.some(
        (other) =>
          other !== host &&
          !!other.rect &&
          !!hostPath(snapshot, other.hostIndex)?.includes(host.hostIndex) &&
          other.rect.x <= cx &&
          cx <= other.rect.x + other.rect.width &&
          other.rect.y <= cy &&
          cy <= other.rect.y + other.rect.height,
      )
    )
      continue;
    // Anything painted over the centre takes the tap; React's hit test there must reach the button for a proof.
    const hit = hitAt(cx, cy);
    const reached = typeof hit === 'number' && !!hostPath(snapshot, hit)?.includes(host.hostIndex);
    const covered = typeof hit === 'number' && !reached;
    const clip = clippingViewport(viewport, i);
    const rect = node.rect!;
    const cutOff =
      !!clip &&
      (rect.x < clip.x - 0.01 ||
        rect.y < clip.y - 0.01 ||
        rect.x + rect.width > clip.x + clip.width + 0.01 ||
        rect.y + rect.height > clip.y + clip.height + 0.01 ||
        cx + transform.x < clip.x ||
        cx + transform.x >= clip.x + clip.width ||
        cy + transform.y < clip.y ||
        cy + transform.y >= clip.y + clip.height);
    const proven = reached && presence.nodes[i]?.status === 'observed';
    if (!proven && !cutOff && !covered) continue;
    const cover = covered && typeof hit === 'number' ? snapshot.nodes[hit]?.rect : undefined;
    matches.set(i, {
      host: host.hostIndex,
      proven,
      cutOff,
      covered,
      ...(cover ? { cover: { ...cover, x: cover.x + transform.x, y: cover.y + transform.y } } : {}),
    });
  }
  return matches;
}
