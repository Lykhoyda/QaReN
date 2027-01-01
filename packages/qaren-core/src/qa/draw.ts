import {
  type Blocker,
  type Box,
  type DrawStyle,
  type Segment,
  inkBox,
  innerFrame,
  segmentCrosses,
  strokePlan,
} from '../domain/stroke-path.js';
import { androidVerticalInsets } from '../domain/scroll-gesture.js';
import type { Target } from './plan.js';
import {
  KEYBOARD_EDGE_INSET,
  bindSurface,
  describeCandidate,
  emptyLayer,
  layersOver,
  surfaceLabels,
} from './resolve.js';
import type { LayersOver } from './resolve.js';
import { identifierBeside } from './privacy.js';
import {
  type Element,
  type ReactHostEvidence,
  type Screen,
  ancestorsOf,
  applicationFrame,
  dockedBarOf,
  elementFrame,
  elementViewport,
  isBarWithoutDock,
  isWindow,
  keyboardPlace,
  keyboardViews,
  nativeTypeOf,
  reportedNotVisibleToUser,
} from './screen.js';
import { clip } from './native-presence.js';
import { type PixelCrop, blankCrop, drawPixelChange } from './tap-pixels.js';

// Sign "<area>" and Draw on "<area>": strokes inside one proven drawing surface, each sent once,
// and a pass only on ink seen inside the ink box or a change of the surface itself.

export const DRAW_REFUSALS = [
  'DRAW_NOT_REGISTERED',
  'DRAW_SURFACE_CHANGED',
  'DRAW_AREA_TOO_SMALL',
  'DRAW_PROOF_UNAVAILABLE',
  'DRAW_NOT_PROVEN',
] as const;
export type DrawRefusalCode = (typeof DRAW_REFUSALS)[number];

export type DrawSubreason =
  | 'front-changed'
  | 'surface-moved'
  | 'blocker-on-path'
  | 'keyboard'
  | 'keyboard-unplaced'
  | 'keyboard-and-others'
  | 'contents-moved'
  | 'cover-unproven'
  | 'layout-unread';

export const DRAW_MESSAGES = {
  notRegistered:
    'every stroke went to the drawing area, but no ink appeared inside it and the area did not change',
  frontChanged:
    'another view came in front of the drawing area while strokes were sent; nothing more was sent',
  surfaceMoved:
    'the drawing area moved or left the screen while strokes were sent; nothing more was sent',
  blockerOnPath:
    'another view, a control, a prompt or the keyboard came onto the path of the remaining strokes; nothing more was sent',
  tooSmall:
    'the drawing area has no free part of at least 40x20 points clear of its controls and the screen edges; nothing was sent',
  keyboard: 'the keyboard covers too much of the drawing area; nothing was sent',
  keyboardUnplaced:
    'the keyboard is open, but QaReN cannot tell which part of the screen it covers; nothing was sent',
  coverUnproven:
    'iOS lists an empty Toolbar over the whole page, and QaReN cannot prove that nothing else lies over the drawing area: ',
  layoutUnread:
    "iOS lists an empty Toolbar over the whole page, and React's layout could not be read, so QaReN cannot tell what else lies over the drawing area; the app is not the cause",
  noLayout: 'only an iOS development build lets QaReN read what React draws there',
  proofUnavailable:
    'QaReN could not take a stable picture of the drawing area, so it cannot tell whether ink appeared; the app is not the cause',
  contentsMoved:
    'the keyboard, a prompt or other contents of the drawing area moved or came into view inside the pictured part after the strokes, so the pictures cannot tell ink from that change',
  unsettled:
    'the drawing area kept changing before the first stroke, so QaReN cannot tell ink from its own changes; nothing was sent',
  notProvenBefore:
    'screenshots are withheld for privacy in this run, so the strokes can be proven only by the next step, and the next step is not a Tap, Fill, Wait or check; nothing was sent',
  notProvenAfter:
    'screenshots became withheld for privacy after the strokes were sent, so only the next step could prove them, and the next step is not a Tap, Fill, Wait or check',
} as const;

// Opens a DRAW_NOT_PROVEN refusal for a drawing in a saved login block, before the block's own number
// for the line that refused: the drawing's line, or the later step whose reason then names the
// drawing's line. The CLI matches this prefix to advise editing the login block, not the plan.
export const LOGIN_DRAW_NOT_PROVEN = 'in the saved login block, line ';

export const DRAW_PASS = {
  ink: 'ink appeared inside the drawing area',
  surface: 'the drawing area changed after the strokes',
  unverified:
    'UNVERIFIED_DRAW: screenshots are withheld for privacy in this run and the drawing area did not change, so the strokes were not verified; the next step must prove them',
} as const;

export interface DrawObservation {
  screen: Screen;
  id: number;
}

export type DrawSend =
  | { kind: 'sent' }
  // Refused before the stroke could reach the app.
  | { kind: 'not-sent'; code: string }
  // The stroke may have reached the app; its outcome is unknown.
  | { kind: 'uncertain'; code: string };

export type DrawPixels =
  | { kind: 'crop'; crop: PixelCrop }
  // Withheld by the privacy rule: declared inputs or the privacy screenshot latch.
  | { kind: 'withheld' }
  // Missing for a reason privacy did not cause.
  | { kind: 'unavailable' };

export interface DrawLinePort {
  platform?: 'ios' | 'android';
  style: DrawStyle;
  target: Target;
  // A fresh read of the screen.
  capture(): Promise<DrawObservation>;
  // React's own layout, read just after a capture; iOS development builds only.
  layout?(): Promise<ReactHostEvidence | undefined>;
  // The walker's one mutate around the runner's drag, for one stroke.
  send(observation: DrawObservation, segment: Segment): Promise<DrawSend>;
  // One screenshot cropped to the box, in frame units.
  pixels(box: Box, screen: Screen): Promise<DrawPixels>;
  // Whether the item after this one is a Tap, Fill, Wait or check that could prove the strokes.
  nextProves: boolean;
  pause(ms: number): Promise<void>;
}

export type DrawLineResult =
  | {
      kind: 'pass';
      proof: 'ink' | 'surface';
      surface: Element;
      sent: number;
      planned: number;
      observation: DrawObservation;
    }
  | {
      kind: 'unverified';
      surface: Element;
      sent: number;
      planned: number;
      observation: DrawObservation;
    }
  | {
      kind: 'target';
      code: 'TARGET_NOT_FOUND' | 'TARGET_AMBIGUOUS';
      reason: string;
      observation: DrawObservation;
    }
  | {
      kind: 'refuse';
      code: DrawRefusalCode | string;
      message: string;
      subreason?: DrawSubreason;
      sent: number;
      observation: DrawObservation;
    };

// A wait between the last stroke and the proof read, and between the two proof crops.
const SETTLE_MS = 300;
const CROP_GAP_MS = 250;
// How often the start is taken again while the area keeps changing before the first stroke.
const SETTLE_TRIES = 2;
// Controls are kept this far from any stroke, in points.
const BLOCKER_PADDING = 8;
// System gesture areas, in points: the iOS home indicator band, and Android's back-gesture edges.
const IOS_HOME_INDICATOR = 34;
const ANDROID_BACK_EDGE = 24;

type Rect = NonNullable<ReturnType<typeof elementFrame>>;

const unitsPerPoint = (screen: Screen): number =>
  screen.pointScale !== undefined && Number.isFinite(screen.pointScale) && screen.pointScale > 0
    ? screen.pointScale
    : 1;

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// The part of the surface shown on screen: its frame clipped by the screen, its window and any
// scroll container around it. A pad partly scrolled out keeps its whole frame.
const shownPart = (screen: Screen, surface: Element, frame: Rect): Rect =>
  clip(frame, elementViewport(surface) ?? applicationFrame(screen));

const within = (inner: Box, outer: Box): boolean =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

const pad = (r: Rect, by: number): Box => ({
  x: r.x - by,
  y: r.y - by,
  width: r.width + 2 * by,
  height: r.height + 2 * by,
});

// `what` names the blocker in a refusal, value-free: its kind, testID or its absence, frame and why
// it blocks.
interface DrawBlocker extends Blocker {
  what: string;
  // iOS 27.2 lists an empty Toolbar over each whole page of a native stack, after its content. It takes no touch, yet it
  // stays a blocker until React's layout proves what else lies over the area: iOS lists some covers before the area, and
  // those without a testID, label or text not at all. This says why it is not proven.
  unproven?: Unproven;
}

interface Unproven {
  subreason: 'cover-unproven' | 'layout-unread';
  why: string;
}

// iOS can list Keyboard directly under a window, without the container that identifies its
// keys in keyboardViews. The rest of that window can still belong to the app.
function drawingKeyboard(screen: Screen, platform: DrawLinePort['platform']) {
  const views = keyboardViews(screen);
  const nativeKeyboard = (e: Element) => nativeTypeOf(e) === 'Keyboard';
  return (e: Element) =>
    views.has(e) ||
    (platform === 'ios' && (nativeKeyboard(e) || ancestorsOf(e).some(nativeKeyboard)));
}

// The bar an app docks on the iOS keyboard, unless the area stands on it. It can start above all that strokes keep clear
// of for the keyboard alone, and in the picture it would pass for ink when it changes its colour, still slides in, or
// opens late.
function barOnKeyboard({ elements }: Screen, surface: Element): Rect[] {
  const barOf = (e: Element) =>
    dockedBarOf(e) ?? (isBarWithoutDock(e) ? elementFrame(e) : undefined);
  if ([surface, ...ancestorsOf(surface)].some(barOf)) return [];
  return [...new Set(elements.map(barOf))].filter((r): r is Rect => !!r);
}

// Where iOS draws its open keyboard, with its own bar or an app's docked on it: from above the frame it reports. Only a
// view that starts up there tells how far above; without one, all that strokes keep clear of counts. Unplaced, the
// keyboard may be anywhere.
function keyboardDrawn(screen: Screen, surface: Element, anywhere: Rect): Rect[] {
  const place = keyboardPlace(screen, 'ios');
  if (!place) return [];
  if (place === 'unplaced') return [anywhere];
  const top = applicationFrame(screen)?.y ?? 0;
  const around = [...keyboardViews(screen)]
    .map((e) => elementFrame(e))
    .filter((r): r is Rect => !!r && r.y > top);
  const inset = around.some((r) => r.y < place.y) ? 0 : KEYBOARD_EDGE_INSET * unitsPerPoint(screen);
  return [
    { ...place, y: place.y - inset, height: place.height + inset },
    ...around,
    ...barOnKeyboard(screen, surface),
  ];
}

// Elements a stroke must not touch: hittable controls in front of the surface or inside it, the
// same-label elements drawn over it, the keyboard with an app's bar on it, and the system gesture
// areas.
export function drawBlockers(
  screen: Screen,
  surface: Element,
  frame: Rect,
  others: readonly Element[],
  platform: 'ios' | 'android' | undefined,
  over: LayersOver | Unproven,
): DrawBlocker[] {
  const scale = unitsPerPoint(screen);
  const lineage = new Set<Element>([surface, ...ancestorsOf(surface)]);
  const at = screen.elements.indexOf(surface);
  const blockers: DrawBlocker[] = [];
  const drawable = innerFrame(frame, scale);
  const shown = shownPart(screen, surface, frame);
  const gestures = 'a screen edge kept for system gestures';
  const ofKeyboard = drawingKeyboard(screen, platform);
  for (const [i, e] of screen.elements.entries()) {
    if (lineage.has(e) || e.offscreen || e.ref.startsWith('react:')) continue;
    const rect = elementFrame(e);
    if (!rect || !intersects(rect, frame)) continue;
    const inside = ancestorsOf(e).includes(surface);
    const control =
      ['button', 'input', 'switch', 'link', 'cell'].includes(e.kind) ||
      e.semantic?.press === 'supported';
    const covering = i > at && e.kind !== 'text' && e.hittable;
    const emptyToolbar =
      covering && nativeTypeOf(e) === 'Toolbar' && emptyLayer(e, rect, shown, screen);
    if (emptyToolbar && 'layers' in over) continue;
    // A same-label element inside the surface is the pad's own layer: iOS can report an accessible
    // pad's label on its bordered container too, which then binds as the surface. It blocks only as
    // any descendant would. A same-label element drawn over the pad, such as a prompt, stays one.
    const labelOver = others.includes(e) && !inside;
    const reason = labelOver
      ? "carries the area's name and is drawn over it"
      : e.hittable && control
        ? inside
          ? 'a control inside the area'
          : 'a control overlapping the area'
        : !inside && covering
          ? 'drawn after the area and over it'
          : !inside && e.hittable && 'layers' in over && !over.holds(e)
            ? 'over the area, where React has no such view'
            : undefined;
    // A child over everything that could be drawn on leaves no other place to draw, so it is the
    // layer that takes the ink (a pressable wrapper around a canvas), not a control beside it.
    if (!reason || (inside && within(drawable, rect))) continue;
    blockers.push({
      ...(ofKeyboard(e)
        ? { kind: 'keyboard', what: 'the keyboard' }
        : { kind: 'control', what: `${describeCandidate(e)} (${reason})` }),
      frame: pad(rect, BLOCKER_PADDING * scale),
      ...(emptyToolbar && 'why' in over ? { unproven: over } : {}),
    });
  }
  for (const layer of 'layers' in over ? over.layers : []) {
    const id = identifierBeside(surface, layer.testID);
    const { x, y, width, height } = layer.frame;
    blockers.push({
      kind: 'control',
      frame: pad(layer.frame, BLOCKER_PADDING * scale),
      what: `view ${id ? `id=${id}` : 'no-id'} frame=${[x, y, width, height].map(Math.round).join(',')} (drawn over the area)`,
    });
  }
  // iOS draws its row with the globe and the microphone below the frame it reports, so the whole cover counts.
  const keyboard = keyboardPlace(screen, platform);
  if (keyboard === 'unplaced') blockers.push({ kind: 'keyboard', what: 'the keyboard', frame });
  else if (keyboard) {
    const inset = KEYBOARD_EDGE_INSET * scale;
    blockers.push({
      kind: 'keyboard',
      what: 'the keyboard',
      frame: {
        x: keyboard.x,
        y: keyboard.y - inset,
        width: keyboard.width,
        height: keyboard.height + inset,
      },
    });
  }
  for (const bar of platform === 'ios' ? barOnKeyboard(screen, surface) : [])
    blockers.push({
      kind: 'keyboard',
      what: 'the keyboard',
      frame: pad(bar, BLOCKER_PADDING * scale),
    });
  const root = applicationFrame(screen);
  if (root) {
    const bottom = root.y + root.height;
    if (platform === 'android') {
      const edge = ANDROID_BACK_EDGE * scale;
      const { top, bottom: band } = androidVerticalInsets(scale, screen.statusBarBottom);
      blockers.push(
        {
          kind: 'inset',
          what: gestures,
          frame: { x: root.x, y: root.y, width: edge, height: root.height },
        },
        {
          kind: 'inset',
          what: gestures,
          frame: {
            x: root.x + root.width - edge,
            y: root.y,
            width: edge,
            height: root.height,
          },
        },
        {
          kind: 'inset',
          what: gestures,
          frame: { x: root.x, y: root.y, width: root.width, height: top },
        },
        {
          kind: 'inset',
          what: gestures,
          frame: {
            x: root.x,
            y: bottom - band,
            width: root.width,
            height: band,
          },
        },
      );
    } else {
      const band = IOS_HOME_INDICATOR * scale;
      blockers.push({
        kind: 'inset',
        what: gestures,
        frame: { x: root.x, y: bottom - band, width: root.width, height: band },
      });
    }
  }
  return blockers;
}

// What left no room in `shown`: each blocker that alone takes all of it, else every one that takes a
// part, largest part first.
const BLOCKERS_NAMED = 3;
function blockedBy(shown: Box, blockers: readonly DrawBlocker[], scale: number): DrawBlocker[] {
  if (!inkBox(shown, [], scale).ok) return [];
  const inner = innerFrame(shown, scale);
  const taken = (b: DrawBlocker): number => {
    const part = clip(b.frame, inner);
    return part.width * part.height;
  };
  const parts = blockers.filter((b) => intersects(inner, b.frame));
  const alone = parts.filter((b) => !inkBox(shown, [b], scale).ok);
  return (alone.length ? alone : parts).sort((a, b) => taken(b) - taken(a));
}

function named(blockers: readonly DrawBlocker[]): string {
  const whats = [...new Set(blockers.map((b) => b.what))];
  const more = whats.length - BLOCKERS_NAMED;
  return `; blocked by ${whats.slice(0, BLOCKERS_NAMED).join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

// What re-proves the surface on a later read: never its label, which a pad may change once inked.
interface SurfaceKey {
  ref: string;
  kind: Element['kind'];
  testID?: string;
  nativeType?: string;
  depth: number;
  frame: Rect;
  window: number;
  windowsAfter: number;
}

function windowsOf(screen: Screen): Element[] {
  return screen.elements.filter(isWindow);
}

function keyOf(screen: Screen, surface: Element, frame: Rect): SurfaceKey {
  const windows = windowsOf(screen);
  const window = ancestorsOf(surface).find(isWindow);
  const index = window ? windows.indexOf(window) : -1;
  return {
    ref: surface.ref,
    kind: surface.kind,
    testID: surface.testID,
    nativeType: nativeTypeOf(surface),
    depth: ancestorsOf(surface).length,
    frame: { ...frame },
    window: index,
    windowsAfter: index >= 0 ? windows.length - index - 1 : 0,
  };
}

const near = (a: Rect, b: Rect, tolerance: number): boolean =>
  Math.abs(a.x - b.x) <= tolerance &&
  Math.abs(a.y - b.y) <= tolerance &&
  Math.abs(a.width - b.width) <= tolerance &&
  Math.abs(a.height - b.height) <= tolerance;

export type Reproof =
  | { kind: 'same'; surface: Element; frame: Rect }
  | { kind: 'moved' }
  | { kind: 'front' };

export function reproveSurface(screen: Screen, key: SurfaceKey): Reproof {
  if (screen.front !== 'app') return { kind: 'front' };
  const tolerance = unitsPerPoint(screen);
  const matches = screen.elements.filter((e) => {
    const frame = elementFrame(e);
    return (
      !e.ref.startsWith('react:') &&
      !e.offscreen &&
      e.kind === key.kind &&
      e.testID === key.testID &&
      nativeTypeOf(e) === key.nativeType &&
      ancestorsOf(e).length === key.depth &&
      !!frame &&
      near(frame, key.frame, tolerance)
    );
  });
  const surface = matches.length === 1 ? matches[0] : matches.find((e) => e.ref === key.ref);
  if (!surface) return { kind: 'moved' };
  const windows = windowsOf(screen);
  const window = ancestorsOf(surface).find(isWindow);
  const index = window ? windows.indexOf(window) : -1;
  if (index >= 0 && windows.length - index - 1 > key.windowsAfter) return { kind: 'front' };
  return { kind: 'same', surface, frame: elementFrame(surface)! };
}

// Shown to the user: a frame of some size whose part within its own clip (a scroll view inside the
// pad included) meets `region`, and not reported hidden by Android for a reason other than the
// keyboard over it.
const shownIn = (e: Element, rect: Rect, region: Rect): boolean => {
  if (reportedNotVisibleToUser(e) && e.offscreen) return false;
  const part = clip(clip(rect, elementViewport(e)), region);
  return part.width > 0 && part.height > 0;
};

// What the pad holds on one read: its own label and value, and per entry (kind, label, test ID,
// value, disabled) how many of its native descendants and of the elements drawn strictly inside its
// frame carry that entry, and how many of those the read shows inside `region`. Same-label elements
// drawn independently of the pad are never its contents, even inside its frame: they move on their
// own, and the blocker and picture checks judge them. Frames and hittability are left out: a scroll
// or a clip changes them without the pad doing anything.
interface PadContents {
  own: string;
  entries: Map<string, { count: number; shown: number }>;
}

// The pad's native contents (its descendants and anything drawn strictly inside its frame) and its
// same-label prompts drawn independently of it, each with a frame.
function padMembers(
  screen: Screen,
  surface: Element,
  frame: Rect,
  target: Target,
): { contents: Element[]; prompts: Element[] } {
  const prompts = surfaceLabels(screen, target, surface).filter(
    (e) => !ancestorsOf(e).includes(surface) && !!elementFrame(e),
  );
  const contents = screen.elements.filter((e) => {
    if (e === surface || e.ref.startsWith('react:') || prompts.includes(e)) return false;
    const rect = elementFrame(e);
    if (!rect) return false;
    return (
      ancestorsOf(e).includes(surface) ||
      (!ancestorsOf(surface).includes(e) &&
        rect.x >= frame.x &&
        rect.y >= frame.y &&
        rect.x + rect.width <= frame.x + frame.width &&
        rect.y + rect.height <= frame.y + frame.height)
    );
  });
  return { contents, prompts };
}

function padContents(
  screen: Screen,
  surface: Element,
  frame: Rect,
  { target, platform }: Pick<DrawLinePort, 'target' | 'platform'>,
  region: Rect,
  descendantsOnly: boolean,
): PadContents {
  const entries = new Map<string, { count: number; shown: number }>();
  // Neither the keys nor a bar docked on them can answer for the pad. Both can still change
  // the ink picture, and controls on the app's bar remain blockers in their own right.
  const ofKeyboard = platform === 'ios' && drawingKeyboard(screen, platform);
  for (const e of padMembers(screen, surface, frame, target).contents) {
    if (descendantsOnly && !ancestorsOf(e).includes(surface)) continue;
    if (ofKeyboard && (isWindow(e) || ofKeyboard(e) || dockedBarOf(e))) continue;
    const rect = elementFrame(e)!;
    const key = JSON.stringify([e.kind, e.label, e.testID, e.value, e.disabled]);
    const entry = entries.get(key) ?? { count: 0, shown: 0 };
    entry.count += 1;
    if (shownIn(e, rect, region)) entry.shown += 1;
    entries.set(key, entry);
  }
  return {
    own: JSON.stringify([surface.label, surface.value, surface.disabled]),
    entries,
  };
}

// The pad answered between two reads when its own label or value changed, or when an entry was
// added or removed and a shown one must be among those added or removed: the read holding more of it
// shows more than the other read holds in all. An element mounted on both reads never counts,
// whatever each read's clips hide; one hint coming into view while a hidden copy mounts cannot be
// told from a new one shown, so it is no answer and the pictures decide.
function padAnswered(before: PadContents, after: PadContents): boolean {
  if (before.own !== after.own) return true;
  const none = { count: 0, shown: 0 };
  for (const key of new Set([...before.entries.keys(), ...after.entries.keys()])) {
    const a = before.entries.get(key) ?? none;
    const b = after.entries.get(key) ?? none;
    if (a.count === b.count) continue;
    const [more, fewer] = a.count > b.count ? [a, b] : [b, a];
    if (more.shown > fewer.count) return true;
  }
  return false;
}

// drawBlockers with React's layout, read only where an empty Toolbar lies over the area.
async function blockersNow(
  port: DrawLinePort,
  screen: Screen,
  surface: Element,
  frame: Rect,
  others: readonly Element[],
): Promise<DrawBlocker[]> {
  const find = (over: LayersOver | Unproven) =>
    drawBlockers(screen, surface, frame, others, port.platform, over);
  const unread = find({ subreason: 'layout-unread', why: DRAW_MESSAGES.layoutUnread });
  if (!unread.some((b) => b.unproven)) return unread;
  const layout = await port.layout?.();
  if (port.layout && !(layout?.complete && layout.typography?.complete)) return unread;
  const over = layout
    ? layersOver(surface, shownPart(screen, surface, frame), screen, layout)
    : DRAW_MESSAGES.noLayout;
  if (typeof over === 'object') return find(over);
  return find({ subreason: 'cover-unproven', why: DRAW_MESSAGES.coverUnproven + over });
}

const unprovenOf = (blockers: readonly DrawBlocker[]): Unproven | undefined =>
  blockers.find((b) => b.unproven)?.unproven;

interface DrawPlan {
  box: Box;
  segments: Segment[];
}

export async function runDrawLine(port: DrawLinePort): Promise<DrawLineResult> {
  let observation: DrawObservation;
  let surface: Element;
  let frame: Rect;
  let blockers: DrawBlocker[];
  // A layout that came late or incomplete is read once more, beside a new reading of the screen.
  for (let again = true; ; again = false) {
    observation = await port.capture();
    const bound = bindSurface(observation.screen, port.target);
    if ('code' in bound)
      return {
        kind: 'target',
        code: bound.code,
        reason: bound.reason,
        observation,
      };
    ({ surface, frame } = bound);
    blockers = await blockersNow(port, observation.screen, surface, frame, bound.others);
    if (!again || unprovenOf(blockers)?.subreason !== 'layout-unread') break;
  }
  const ios = port.platform === 'ios';
  const scale = unitsPerPoint(observation.screen);
  const refuse = (
    code: DrawRefusalCode | string,
    message: string,
    sent: number,
    subreason?: DrawSubreason,
  ): DrawLineResult => ({
    kind: 'refuse',
    code,
    message,
    sent,
    observation,
    ...(subreason ? { subreason } : {}),
  });
  const refuseUnproven = ({ subreason, why }: Unproven, sent: number): DrawLineResult => {
    const uncovered = sent ? 'DRAW_SURFACE_CHANGED' : 'DRAW_AREA_TOO_SMALL';
    const code = subreason === 'layout-unread' ? 'DRAW_PROOF_UNAVAILABLE' : uncovered;
    const told = sent
      ? `${sent} of ${segments.length} strokes sent, nothing more`
      : 'nothing was sent';
    return refuse(code, `${why}; ${told}`, sent, subreason);
  };
  // Where the strokes go on the last read, clear of its blockers, or why none can be sent.
  const planOn = (blockers: readonly DrawBlocker[]): DrawPlan | DrawLineResult => {
    const shown = shownPart(observation.screen, surface, frame);
    const known = blockers.filter((b) => !b.unproven);
    const free = inkBox(shown, known, scale);
    if (!free.ok) {
      if (free.subreason !== 'keyboard') {
        const by = blockedBy(shown, known, scale);
        return refuse(
          'DRAW_AREA_TOO_SMALL',
          `${DRAW_MESSAGES.tooSmall}${by.length ? named(by) : ''}`,
          0,
          by.some((b) => b.kind === 'keyboard') ? 'keyboard-and-others' : undefined,
        );
      }
      return keyboardPlace(observation.screen, port.platform) === 'unplaced'
        ? refuse('DRAW_AREA_TOO_SMALL', DRAW_MESSAGES.keyboardUnplaced, 0, 'keyboard-unplaced')
        : refuse('DRAW_AREA_TOO_SMALL', DRAW_MESSAGES.keyboard, 0, 'keyboard');
    }
    const unproven = unprovenOf(blockers);
    if (unproven) return refuseUnproven(unproven, 0);
    return { box: free.box, segments: strokePlan(port.style, free.box, scale) };
  };
  const plan = planOn(blockers);
  if ('kind' in plan) return plan;
  let { box, segments } = plan;
  const key = keyOf(observation.screen, surface, frame);
  let start = { screen: observation.screen, surface, frame };
  // The pad at the start and now, each read in the part of its frame shown at both reads.
  const changedSinceStart = (screen: Screen, atPictures = false): boolean => {
    // Without a keyboard position, iOS's input layer is indistinguishable from a pad sibling.
    const descendantsOnly = atPictures || (ios && keyboardPlace(screen, 'ios') === 'unplaced');
    const region = clip(
      shownPart(start.screen, start.surface, start.frame),
      shownPart(screen, surface, frame),
    );
    return padAnswered(
      padContents(start.screen, start.surface, start.frame, port, region, descendantsOnly),
      padContents(screen, surface, frame, port, region, descendantsOnly),
    );
  };
  // Scrolling around a pad leaves its frame alone, yet can clip the strokes, the pad's children and
  // the ink picture: no stroke is sent and no change counts as proof once the part shown loses it.
  const shownHoldsInk = (screen: Screen): boolean => within(box, shownPart(screen, surface, frame));
  // What the read shows of the pad's prompts and drawn contents (text, images, controls, anything
  // labelled) inside the ink picture, and of the iOS keyboard. A prompt moving there, a hint coming
  // into view or the keyboard's edge changes the picture with no ink, so the pictures prove ink only
  // when these places are the baseline's. The keyboard's stay apart: it can fill exactly the place a
  // hint has left.
  const cropPlaces = (screen: Screen): Rect[][] => {
    const { contents, prompts } = padMembers(screen, surface, frame, port.target);
    const members = [...prompts, ...contents]
      .filter((e) => e.kind !== 'other' || !!e.label || !!e.value)
      .filter((e) => !(reportedNotVisibleToUser(e) && e.offscreen))
      .map((e) => clip(elementFrame(e)!, elementViewport(e)));
    return [members, ios ? keyboardDrawn(screen, surface, frame) : []].map((places) =>
      places
        .map((r) => clip(r, box))
        .filter((r) => r.width > 0 && r.height > 0)
        .sort((a, b) => a.y - b.y || a.x - b.x || a.width - b.width || a.height - b.height),
    );
  };
  // Compared edge by edge where the screenshot crop puts them: one dark row gained across the
  // picture already passes for ink, so a point of tolerance here would let a hint's reveal count.
  // The crop's own scale, never its width over the box's, which rounding has already moved.
  const samePlaces = (a: Rect[][], b: Rect[][]): boolean => {
    const scale = baseline.kind === 'crop' ? baseline.crop.scale : 1;
    const edges = (r: Rect): number[] =>
      [r.x, r.y, r.x + r.width, r.y + r.height].map((v) => Math.round(v * scale));
    const inCrop = (places: Rect[][]): string =>
      JSON.stringify(places.map((rects) => rects.map(edges)));
    return inCrop(a) === inCrop(b);
  };

  const picture = async (screen: Screen): Promise<DrawPixels> => {
    const first = await port.pixels(box, screen);
    return first.kind === 'unavailable' ? port.pixels(box, screen) : first;
  };
  let baseline = await picture(observation.screen);
  let baselinePlaces = cropPlaces(observation.screen);
  if (baseline.kind === 'withheld' && !port.nextProves)
    return refuse('DRAW_NOT_PROVEN', DRAW_MESSAGES.notProvenBefore, 0);

  let sent = 0;
  let surfaceChanged = false;
  let settles = 0;
  let reread = false;
  const readBlockers = (): Promise<DrawBlocker[]> =>
    blockersNow(
      port,
      observation.screen,
      surface,
      frame,
      surfaceLabels(observation.screen, port.target, surface),
    );
  // Every stroke goes out on a fresh read that re-proves the surface: the first one too, since
  // the baseline picture took time after the binding read.
  for (let i = 0; i < segments.length; ) {
    const segment = segments[i]!;
    {
      observation = await port.capture();
      const proof = reproveSurface(observation.screen, key);
      if (proof.kind === 'front')
        return refuse('DRAW_SURFACE_CHANGED', DRAW_MESSAGES.frontChanged, sent, 'front-changed');
      if (proof.kind === 'moved')
        return refuse('DRAW_SURFACE_CHANGED', DRAW_MESSAGES.surfaceMoved, sent, 'surface-moved');
      ({ surface, frame } = proof);
      if (!shownHoldsInk(observation.screen))
        return refuse('DRAW_SURFACE_CHANGED', DRAW_MESSAGES.surfaceMoved, sent, 'surface-moved');
      const changed = changedSinceStart(observation.screen);
      // Before the first stroke a change is the pad still settling (a counter, a late WebView
      // render, a hint or the keyboard coming into view in the ink picture), never proof: the start
      // read and the baseline picture are taken again, and the stroke waits for a fresh read.
      if (sent === 0 && (changed || !samePlaces(cropPlaces(observation.screen), baselinePlaces))) {
        if (settles === SETTLE_TRIES)
          return refuse('DRAW_PROOF_UNAVAILABLE', DRAW_MESSAGES.unsettled, 0);
        // A new picture alone could show an iOS keyboard that still slides into the place iOS
        // already lists, so once it comes into the picture the strokes on the same area are planned
        // again, clear of that place. After any other change the plan stands, and what came onto the
        // strokes stops them on the next read.
        const keyboard = cropPlaces(observation.screen).slice(1);
        if (keyboard[0]?.length && !samePlaces(keyboard, baselinePlaces.slice(1))) {
          const now = await readBlockers();
          reread = !reread && unprovenOf(now)?.subreason === 'layout-unread';
          if (reread) continue;
          const again = planOn(now);
          if ('kind' in again) return again;
          ({ box, segments } = again);
        }
        settles += 1;
        start = { screen: observation.screen, surface, frame };
        baseline = await picture(observation.screen);
        baselinePlaces = cropPlaces(observation.screen);
        if (baseline.kind === 'withheld' && !port.nextProves)
          return refuse('DRAW_NOT_PROVEN', DRAW_MESSAGES.notProvenBefore, 0);
        continue;
      }
      // A pad that reacts to the first strokes (a cleared prompt, a new Clear button) has proven
      // them; no more strokes go to a pad that is no longer the one that was read.
      if (changed) {
        surfaceChanged = true;
        break;
      }
      const now = await readBlockers();
      reread = !reread && unprovenOf(now)?.subreason === 'layout-unread';
      if (reread) continue;
      const crossed = now.filter((b) => segments.slice(i).some((s) => segmentCrosses(s, b.frame)));
      const known = crossed.filter((b) => !b.unproven);
      if (known.length)
        return refuse(
          'DRAW_SURFACE_CHANGED',
          DRAW_MESSAGES.blockerOnPath + named(known),
          sent,
          'blocker-on-path',
        );
      const unproven = unprovenOf(crossed);
      if (unproven) return refuseUnproven(unproven, sent);
    }
    const result = await port.send(observation, segment);
    if (result.kind === 'uncertain')
      return refuse(
        result.code,
        `stroke ${i + 1} of ${
          segments.length
        } may have reached the app, but its outcome is unknown; no stroke was sent again`,
        sent,
      );
    if (result.kind === 'not-sent')
      return refuse(
        result.code,
        i === 0
          ? 'the first stroke was refused before it reached the app; nothing was sent'
          : `stroke ${i + 1} of ${segments.length} was refused before it reached the app; ${sent} ${
              sent === 1 ? 'stroke was' : 'strokes were'
            } sent before it and nothing more was sent`,
        sent,
      );
    sent += 1;
    i += 1;
  }

  // A read after the strokes: the same surface, still showing the whole ink picture, and a pass
  // when the pad's contents answered. Undefined leaves the verdict to the pictures. At the pictures
  // only the pad's own descendants can answer: anything else drawn inside its frame, such as a
  // banner, may be what changed both pictures, and the crop check must judge it.
  const judgeRead = (atPictures: boolean): DrawLineResult | undefined => {
    const after = reproveSurface(observation.screen, key);
    if (after.kind === 'front')
      return refuse('DRAW_SURFACE_CHANGED', DRAW_MESSAGES.frontChanged, sent, 'front-changed');
    if (after.kind === 'moved')
      return refuse('DRAW_SURFACE_CHANGED', DRAW_MESSAGES.surfaceMoved, sent, 'surface-moved');
    ({ surface, frame } = after);
    // A change already read between strokes was read with the strokes shown; a later scroll keeps it.
    if (!surfaceChanged && !shownHoldsInk(observation.screen))
      return refuse('DRAW_SURFACE_CHANGED', DRAW_MESSAGES.surfaceMoved, sent, 'surface-moved');
    if (surfaceChanged || changedSinceStart(observation.screen, atPictures))
      return {
        kind: 'pass',
        proof: 'surface',
        surface,
        sent,
        planned: segments.length,
        observation,
      };
    return undefined;
  };

  await port.pause(SETTLE_MS);
  observation = await port.capture();
  const settled = judgeRead(false);
  if (settled) return settled;

  if (baseline.kind === 'withheld')
    return {
      kind: 'unverified',
      surface,
      sent,
      planned: segments.length,
      observation,
    };
  if (baseline.kind === 'crop') {
    if (!samePlaces(cropPlaces(observation.screen), baselinePlaces))
      return refuse('DRAW_PROOF_UNAVAILABLE', DRAW_MESSAGES.contentsMoved, sent, 'contents-moved');
    const before = baseline.crop;
    for (let attempt = 0; attempt < 2; attempt++) {
      const first = await port.pixels(box, observation.screen);
      await port.pause(CROP_GAP_MS);
      // On iOS the read goes between the pictures: whatever both show was there for it too, also a
      // keyboard that closes again right after the second one.
      if (ios) observation = await port.capture();
      const second = await port.pixels(box, observation.screen);
      if (first.kind === 'withheld' || second.kind === 'withheld')
        return !port.nextProves
          ? refuse('DRAW_NOT_PROVEN', DRAW_MESSAGES.notProvenAfter, sent)
          : {
              kind: 'unverified',
              surface,
              sent,
              planned: segments.length,
              observation,
            };
      // An all-black picture is one the screen withheld, as Android does for a secure window; a
      // change into or out of it is no ink, so no picture of the line counts once one is blank,
      // even beside a picture that failed and would otherwise only be retried. A pad that is
      // itself all black reads the same, so pictures never prove ink on one: a known limit,
      // kept so a withheld screen can never pass as a signature.
      const blank = [first, second].some((p) => p.kind === 'crop' && blankCrop(p.crop));
      if (blankCrop(before) || blank) break;
      if (first.kind !== 'crop' || second.kind !== 'crop') continue;
      const verdict = drawPixelChange(before, first.crop, second.crop);
      if (verdict === 'changed') {
        // The pictures came after the read that placed the pad's contents; a prompt that moved in, a
        // scroll that clipped the pad or a keyboard that opened since would show in both and pass as
        // ink, so a read at the pictures must pass the same checks and still place the same contents.
        if (!ios) observation = await port.capture();
        const reread = judgeRead(true);
        if (reread) return reread;
        if (!samePlaces(cropPlaces(observation.screen), baselinePlaces))
          return refuse(
            'DRAW_PROOF_UNAVAILABLE',
            DRAW_MESSAGES.contentsMoved,
            sent,
            'contents-moved',
          );
        return {
          kind: 'pass',
          proof: 'ink',
          surface,
          sent,
          planned: segments.length,
          observation,
        };
      }
      if (verdict === 'unchanged')
        return refuse('DRAW_NOT_REGISTERED', DRAW_MESSAGES.notRegistered, sent);
    }
  }
  return refuse('DRAW_PROOF_UNAVAILABLE', DRAW_MESSAGES.proofUnavailable, sent);
}
