import {
  diagnosticField,
  diagnosticKind,
  diagnosticRect,
  emptyKindCounts,
} from './snapshot-diagnostics.js';
import { isRecord } from './questions.js';
import {
  captureInputPrivacy,
  isPossibleInput,
  nativeLabelMayBeValue,
  SCROLL_BAR_PERCENT,
  SYSTEM_SCROLL_BAR_LABEL,
} from './privacy.js';
import { drawnWords } from './absent-words.js';
import { PRIVATE_INPUT_LIMITS } from './private-input-limits.js';
import { INPUT_HOST_TYPES } from './input-host-types.js';
import {
  clippingViewport,
  duplicateNodes,
  frameContradictions,
  isScrollContainerType,
  navigationTitles,
  offscreenNodes,
  noVisiblePart,
  outsideViewport,
  scrollChromeNodes,
  NATIVE_PRESENCE_UNKNOWN_REASONS,
} from './native-presence.js';
import type { NativePresence, NativePresenceNode } from './native-presence.js';
import {
  associateHeadings,
  markZeroSize,
  sizeless,
  validateHostTypography,
} from './host-typography.js';
import type { HeadingEvidence, HostTypography } from './host-typography.js';
import {
  associateHosts,
  contains,
  hostPath,
  modalCover,
  nativeWindowIndex,
  type ModalCoverFacts,
  touchOwner,
  type TouchOwnerGap,
  type TouchPointGap,
  type HostAssociationDiagnostic,
  type FrameMatch,
  frameTiedButtons,
} from './host-association.js';
import { letsTouchesThrough } from './react-hit-test.js';

export type Kind = 'button' | 'input' | 'switch' | 'link' | 'cell' | 'text' | 'image' | 'other';
export type EvidenceStatus = 'supported' | 'unsupported' | 'unknown';
export type Visibility = 'visible' | 'offscreen' | 'hidden' | 'unknown';
export type VisibilityEvidence = 'visible' | 'offscreen' | 'unresolved';

export interface Element {
  ref: string;
  kind: Kind;
  nativeKind?: Kind;
  label?: string;
  testID?: string;
  value?: string;
  placeholder?: string;
  hittable: boolean;
  disabled: boolean;
  // A platform-reported selection-only change still proves a screen change.
  selected?: true;
  secure: boolean;
  offscreen: boolean;
  // Literal-text evidence from the node's own frame; `offscreen` stays the targeting flag.
  visibilityEvidence?: VisibilityEvidence;
  // Android only: not visible to the user although its frame is real, inside the viewport and clear of the keyboard.
  hiddenInView?: 'focused' | 'unfocused';
  where?: 'top' | 'middle' | 'bottom';
  side?: 'left' | 'center' | 'right';
  semantic?: {
    press: EvidenceStatus;
    fill: EvidenceStatus;
    visibility: Visibility;
    disabled?: boolean;
    heading?: HeadingEvidence;
    nativePresence?: {
      kind: Kind;
      labelSource: NativePresenceNode['labelSource'];
      structural: boolean;
    };
  };
}

export type Front = 'app' | 'dev-menu' | 'dev-fab' | 'dev-redbox' | 'picker' | 'dialog';

// React Native's own error overlay (native RedBox or LogBox inspector); dismissRef is its one Dismiss control.
export interface DevErrorOverlay {
  variant: 'redbox' | 'logbox';
  dismissRef?: string;
}

export const PAINT_MISSED = ['picture-failed', 'moved', 'bar-place-unknown'] as const;
export type PaintMissed = (typeof PAINT_MISSED)[number];

export function isPaintMissed(value: unknown): value is PaintMissed {
  return PAINT_MISSED.some((reason) => reason === value);
}

export type AndroidToast =
  | { state: 'absent' }
  | {
      state: 'shown' | 'pending';
      text: string;
      queuedTexts?: string[];
      queuedUnreadable?: boolean;
    }
  | {
      state: 'unreadable';
      // 'late': the look did not wait for it, and a later one brings it.
      reason: 'custom' | 'probe-unavailable' | 'late';
    };

export function validateAndroidToast(raw: unknown): AndroidToast {
  if (!isRecord(raw) || typeof raw.state !== 'string')
    return { state: 'unreadable', reason: 'probe-unavailable' };
  if (raw.state === 'absent') return { state: 'absent' };
  if (raw.state === 'shown' || raw.state === 'pending') {
    if (typeof raw.text !== 'string') return { state: 'unreadable', reason: 'probe-unavailable' };
    const queuedTexts = Array.isArray(raw.queuedTexts)
      ? raw.queuedTexts.every((item): item is string => typeof item === 'string')
        ? raw.queuedTexts
        : undefined
      : [];
    if (queuedTexts === undefined) return { state: 'unreadable', reason: 'probe-unavailable' };
    if (raw.queuedUnreadable !== undefined && typeof raw.queuedUnreadable !== 'boolean')
      return { state: 'unreadable', reason: 'probe-unavailable' };
    return {
      state: raw.state,
      text: raw.text,
      ...(queuedTexts.length > 0 ? { queuedTexts } : {}),
      ...(raw.queuedUnreadable === true ? { queuedUnreadable: true } : {}),
    };
  }
  if (raw.state === 'unreadable' && (raw.reason === 'custom' || raw.reason === 'late'))
    return { state: 'unreadable', reason: raw.reason };
  return { state: 'unreadable', reason: 'probe-unavailable' };
}

export interface Screen {
  nativeGeneration?: number;
  pointScale?: number;
  // Android only: the bottom edge of the status bar in front of the app, in physical pixels.
  statusBarBottom?: number;
  // Android only: the app's active/queued toast state from NotificationManagerService.
  toast?: AndroidToast;
  // Android, on a read that asked for it: whether the screen shows an element's own words. A word without an answer
  // is not in it.
  wordPaint?: ReadonlyMap<Element, boolean>;
  // Why such a read has words without an answer that another read may bring.
  paintMissed?: PaintMissed;
  // On a read without an answer: per list, the views an earlier read of the step showed to hide its words.
  keptCovers?: ReadonlyMap<Element, readonly Element[]>;
  renderError?: boolean;
  elements: Element[];
  // Set on a copy without the elements a user cannot reach: a field it does not list is still in the app.
  part?: true;
  visibleText: string[];
  paintedText?: string[];
  // Merged accessibility labels of visible label-only elements, and text on unresolved frames.
  labelText?: string[];
  unresolvedText?: string[];
  front: Front;
  // Android only: the dialog in front is a window of Android's permission controller. It names the window's
  // owner, not which app or action asked.
  permissionControllerFront?: true;
  // Present whenever an error overlay is captured, even behind an alert; its text is never reported.
  devError?: DevErrorOverlay;
  semanticUnassociatedReact?: number;
  coverage?: {
    native: 'complete' | 'incomplete' | 'unknown';
    react: 'complete' | 'incomplete' | 'unknown';
  };
  captureCoverage?: Screen['coverage'];
  reactConnection?: 'lost' | 'reconnected';
  nativeCaptureCauses?: string[];
  pressEvidenceGap?: string;
  pressGapCount?: number;
  fillGapCount?: number;
  reactHostEvidence?: ReactHostEvidence;
  appProcessIdentifier?: number;
  keyboardVisible?: boolean;
  // iOS only: the runner found no alert, sheet or system prompt. Absent when it found one or could not tell;
  // a read that ends at the runner's node limit may not list an open alert.
  noAlertOpen?: true;
  keyboardFrame?: NonNullable<NativeNode['rect']>;
  // iOS draws the keyboard from higher up than keyboardFrame reports; absent when the capture does not show where.
  keyboardDrawnTop?: number;
  // What the keyboard hides: its frame, and down to the screen's bottom edge when it is docked at full width.
  keyboardCover?: NonNullable<NativeNode['rect']>;
  // `read`: the read listed every view. An ordinary iOS read leaves out a view with no label, testID or value, so it
  // never shows that nothing lies over an element. `assumed` asks of an ordinary read what such a read could show.
  everyView?: 'read' | 'assumed';
  // A captured keyboard without its keys (Android's synthetic node); its presence alone is the visible change.
  keylessKeyboard?: true;
  // Literal text and merged labels the keyboard does not hide; present only when one is captured.
  uncoveredText?: string[];
  uncoveredLabelText?: string[];
}

const forwardedInputs = new WeakMap<Element, string>();

export function forwardedInputOf(element: Element): string | undefined {
  return forwardedInputs.get(element);
}

// A presence read keeps a control's native kind as its evidence, while an ordinary read names a generic view by its
// React role. One step can use both reads, so a presence read also keeps the kind an ordinary one gives.
const ordinaryKinds = new WeakMap<Element, Kind>();

export function ordinaryKindOf(element: Element): Kind {
  return ordinaryKinds.get(element) ?? element.kind;
}

// The one fill-capable React host a React-only element is proven to be or to contain.
const reactInputHosts = new WeakMap<Element, number>();

export function reactInputHostOf(element: Element): number | undefined {
  return reactInputHosts.get(element);
}

// A native element's own React entry: the host carrying its identity and the input hosts beneath that entry.
const reactEntryHosts = new WeakMap<Element, { host: number; inputs: readonly number[] }>();

export function reactEntryHostsOf(
  element: Element,
): { host: number; inputs: readonly number[] } | undefined {
  return reactEntryHosts.get(element);
}

// Android: elements whose native node this read reported with visibleToUser false, on an ordinary or a presence
// read alike (a presence read leaves hiddenInView unset for a node the runner calls clipped). Read only by the
// hidden-in-place diagnosis of a Wait's failure.
const reportedNotVisible = new WeakSet<Element>();

export function reportedNotVisibleToUser(element: Element): boolean {
  return reportedNotVisible.has(element);
}

// Elements proven to have no part on screen: their frame lies outside the screen. `offscreen` also covers a view whose
// centre alone lies outside, or that lies outside its scroll view. A frame that the view's own descendants contradict
// proves nothing, and neither does Android's visibleToUser alone: it is false for every view outside its scroll view's
// frame, also when that scroll view lets its content draw there.
const withoutVisiblePart = new WeakSet<Element>();

export function reachesNoVisiblePart(element: Element): boolean {
  return withoutVisiblePart.has(element);
}

// Value-free React facts for an element absent from the native capture; a missing field was not measured.
export interface ReactOnlyFacts {
  host?: number;
  // React's layout of the host, moved into native coordinates by its window's origin.
  rect?: NonNullable<NativeNode['rect']>;
  // The first host ancestor marked accessible; iOS exposes it as one element without descendants.
  accessibleAncestor?: { element?: Element };
  nativeAncestor?: Element;
}
const reactOnlyFacts = new WeakMap<Element, ReactOnlyFacts>();

export function reactOnlyFactsOf(element: Element): ReactOnlyFacts | undefined {
  return reactOnlyFacts.get(element);
}

const labelAncestors = new WeakMap<Element, Element[]>();
const soleLabelTexts = new WeakMap<Element, Element>();
const nativeTypes = new WeakMap<Element, string>();
// The value the phone listed. Element.value holds React's 'on' or 'off' instead where a switch has one.
export const listedValues = new WeakMap<Element, string>();
const elementFrames = new WeakMap<Element, NonNullable<NativeNode['rect']>>();
const elementWindowOrigins = new WeakMap<Element, { x: number; y: number }>();
const nativeAncestors = new WeakMap<Element, Element[]>();
const elementViewports = new WeakMap<Element, NonNullable<NativeNode['rect']>>();
const keyboardCoveredElements = new WeakSet<Element>();
const keyboardStripElements = new WeakSet<Element>();
const keyboardLayers = new WeakSet<Element>();
const dockedBars = new WeakMap<Element, NonNullable<NativeNode['rect']>>();
const possibleDockedBars = new WeakMap<Element, NonNullable<NativeNode['rect']>>();
const barsWithoutDock = new WeakSet<Element>();
const literalTextContributors = new WeakSet<Element>();
// Native scroll containers (iOS names, Android class suffixes); only native-backed elements are ever members.
const scrollContainers = new WeakMap<Element, string>();
// Elements whose native node reported `scrollable: false`; an absent report is never a member.
const notScrollable = new WeakSet<Element>();
const textHandles = new WeakSet<Element>();
const labelIdentities = new WeakSet<Element>();
const textFrames = new WeakSet<Element>();
const plainViewWords = new WeakSet<Element>();
const windows = new WeakSet<Element>();
const alerts = new WeakSet<Element>();
// The subset of alerts the runner sends as action sheets (XCUIElement type 5).
const actionSheets = new WeakSet<Element>();
const sheets = new WeakSet<Element>();
const keyboards = new WeakSet<Element>();
const keyboardParts = new WeakSet<Element>();
const applications = new WeakSet<Element>();
// Press/fill from the element's own React evidence, without the screen-wide capability gaps.
const localCapabilities = new WeakMap<
  Element,
  Pick<NonNullable<Element['semantic']>, 'press' | 'fill'>
>();

// An Android view without a testID goes by its accessibilityLabel. That finds the view, but other views may share it.
export function testIDIsLabel(element: Element): boolean {
  return labelIdentities.has(element);
}

export function isKeyboardElement(element: Element): boolean {
  return keyboards.has(element);
}

// The keys, the globe and the microphone, and whatever else stands in iOS's container around its keyboard.
export function isKeyboardPart(element: Element): boolean {
  return keyboardParts.has(element);
}

// The layer iOS docks its keyboard on and names `inputView`, never an app's view of that name.
export function isKeyboardLayer(element: Element): boolean {
  return keyboardLayers.has(element);
}

// iOS's own bar of suggestions and passwords. It can stand beside the views around the keyboard, not inside them.
const ASSISTANT_BAR = 'SystemInputAssistantView';

// Every view iOS lists for its open keyboard, the ones around it included: they all go when it closes. A bar an app docks
// on it is none of them, though the view that holds that bar and the keyboard's layer is one.
export function keyboardViews({ elements }: Screen): ReadonlySet<Element> {
  const views = new Set(
    elements
      .filter((e) => isKeyboardPart(e) || isKeyboardLayer(e))
      .flatMap((e) => [e, ...ancestorsOf(e)]),
  );
  // An app can use that name too, in a window of its own.
  const assistant = elements.filter(
    (e) => e.testID === ASSISTANT_BAR && ancestorsOf(e).some((a) => isWindow(a) && views.has(a)),
  );
  for (const e of elements)
    if (assistant.some((bar) => bar === e || ancestorsOf(e).includes(bar))) views.add(e);
  return views;
}

// The frame of the bar an app docks on the iOS keyboard, for whatever stands on that bar.
export function dockedBarOf(element: Element): NativeNode['rect'] {
  return dockedBars.get(element);
}

// The frame of what may be such a bar, for whatever stands on it, in an ordinary reading that does not list the view iOS
// docks it in. An app's page that ends where the keyboard starts looks the same there, so this proves no bar. It only
// decides whether a reading of every view is worth it, and which view stands for a word there.
export function possibleDockedBarOf(element: Element): NativeNode['rect'] {
  return possibleDockedBars.get(element);
}

// Such a bar itself, with or without anything listed on it, and never a page: an ordinary reading lists the top window
// first, so a bar comes before the keyboard's layer and every page of the app after it.
export function isBarWithoutDock(element: Element): boolean {
  return barsWithoutDock.has(element);
}

// The keyboard, its keys, and whatever else stands in a window of its own. isKeyboardPart is wider: where the keyboard
// has no such window, its container can also hold an app's bar, and a scroll view may take the touch from that one.
export function onKeyboard(element: Element): boolean {
  return keyboards.has(element) || ancestorsOf(element).some((a) => keyboards.has(a));
}

export function localPressCapability(element: Element): EvidenceStatus | undefined {
  return localCapabilities.get(element)?.press;
}

// Elements React lists as interactive: any matched entry, except one that is only a role on a label.
const reactInteractive = new WeakSet<Element>();

export function reactHintsInteractive(element: Element): boolean {
  return reactInteractive.has(element);
}

// Touch routing of the React host anchored by the element's own testID, absent when no such host is
// matched. A box-only ancestor still takes the touch itself, so it never makes a cover transparent.
const touchPolicies = new WeakMap<Element, 'transparent' | 'opaque'>();

export function touchPolicy(element: Element): 'transparent' | 'opaque' | undefined {
  return touchPolicies.get(element);
}

// What the capture proves about whether a user can reach an element; `unknown` is unproven, never hidden.
export type Reach =
  | 'reachable'
  | 'offscreen-by-frame'
  | 'clipped-by-viewport'
  | 'under-keyboard'
  | 'unlocated'
  | 'unknown';
const reaches = new WeakMap<Element, Reach>();

export function reachOf(element: Element): Reach {
  return reaches.get(element) ?? (element.ref.startsWith('react:') ? 'unlocated' : 'unknown');
}

function sizedFrame(rect: NativeNode['rect']): rect is NonNullable<NativeNode['rect']> {
  return (
    !!rect &&
    [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

// Whole-frame facts only: any part left on screen, inside its clip and off the keyboard stays reachable.
function frameReach(
  rect: NativeNode['rect'],
  screen: NativeNode['rect'],
  clip: NativeNode['rect'],
  keyboard: NativeNode['rect'],
): Reach | undefined {
  if (!sizedFrame(rect)) return undefined;
  const overlaps = (r: NonNullable<NativeNode['rect']>) =>
    r.width > 0 &&
    r.height > 0 &&
    rect.x < r.x + r.width &&
    r.x < rect.x + rect.width &&
    rect.y < r.y + r.height &&
    r.y < rect.y + rect.height;
  if (screen && !overlaps(screen)) return 'offscreen-by-frame';
  if (clip && !overlaps(clip)) return 'clipped-by-viewport';
  if (
    keyboard &&
    rect.x >= keyboard.x &&
    rect.y >= keyboard.y &&
    rect.x + rect.width <= keyboard.x + keyboard.width &&
    rect.y + rect.height <= keyboard.y + keyboard.height
  )
    return 'under-keyboard';
  return 'reachable';
}

export type TouchGap = TouchOwnerGap | TouchPointGap | 'not-joined' | 'owner-not-projected';

// The element whose React host takes a touch at a screen point, 'none', or the evidence gap that withholds it.
// Keyed by the elements array, which a capture's spread copy of the joined screen keeps.
const touchOwners = new WeakMap<
  Screen['elements'],
  ((x: number, y: number) => Element | 'none' | TouchGap) | TouchOwnerGap
>();

export function touchOwnerAt(screen: Screen, x: number, y: number): Element | 'none' | TouchGap {
  const owner = touchOwners.get(screen.elements) ?? 'not-joined';
  return typeof owner === 'string' ? owner : owner(x, y);
}

// React's controls as the reading sent them, those hidden from accessibility included. The elements lose the text of a
// control the phone lists, and every hidden control.
const digests = new WeakMap<Screen['elements'], readonly DigestEntry[]>();

// Whether React's part of this reading holds the words. False proves nothing: an ordinary reading carries the text of
// controls, cut at 120 characters, and no text outside one. The app joins a text's parts with a space, so
// "Total: ${9}" arrives as "Total: $ 9"; `drawnWords` looks past spaces.
export function reactHolds(screen: Screen, words: string): boolean {
  const { hosts, typography } = screen.reactHostEvidence ?? {};
  return (
    (digests.get(screen.elements) ?? []).some(
      ({ testID, text, label, placeholder }) =>
        testID === words ||
        [text, label, placeholder].some((held) => drawnWords(held ?? '', words) !== undefined),
    ) ||
    (hosts ?? []).some((host) => host.testID === words) ||
    (typography?.nodes ?? []).some(
      ({ text }) => text.kind === 'block' && text.content.includes(words),
    )
  );
}

// The matched React host's own press handler; a native button kind says nothing about it.
const hostPresses = new WeakMap<Element, boolean>();

export function matchedHostPress(element: Element): boolean | undefined {
  return hostPresses.get(element);
}

// The React host index the join's own association tied to this native element; read only.
const associatedHostIndices = new WeakMap<Element, number>();

export function associatedHostOf(element: Element): number | undefined {
  return associatedHostIndices.get(element);
}

// iOS: the one pressable host with no test id whose frame alone names this unnamed native element.
const frameMatches = new WeakMap<Element, FrameMatch>();

export function frameMatchedHostOf(element: Element): number | undefined {
  const match = frameMatches.get(element);
  return match?.proven ? match.host : undefined;
}

// The same tie when it only locates the element: it may be cut off or under another element.
export function frameLocatedOf(element: Element): FrameMatch | undefined {
  return frameMatches.get(element);
}

// Who gets the first touch at an element while the keyboard is open. `free`: no scroll view takes it from a control,
// which includes plain text no React control claims.
export type FirstTouch = 'scroll-view' | 'free' | 'unknown';
const firstTouches = new WeakMap<Element, FirstTouch>();

export function firstTouchOf(element: Element): FirstTouch {
  return firstTouches.get(element) ?? 'unknown';
}

const labelledFrameHosts = new WeakMap<Element, number>();

// The React control a labelled native control without a test ID is proven to be.
export function labelledFrameHostOf(element: Element): number | undefined {
  return labelledFrameHosts.get(element);
}

// The part of the screen where this element would be under the keyboard. The globe and microphone buttons, which iOS
// draws below the frame it reports, are parts of the keyboard and in plain view.
export function keyboardAreaOver(element: Element, screen: Screen): Screen['keyboardFrame'] {
  const frame = screen.keyboardFrame;
  return keyboardParts.has(element) ? frame : (screen.keyboardCover ?? frame);
}

// The area an open keyboard takes, 'unplaced' when it is open somewhere the read does not say, nothing when it is off
// the screen. In landscape iOS lists the keyboard in the phone's portrait coordinates: taller than the screen while it
// is open, and beside that portrait screen while it is parked. iOS's typing tip takes the keyboard's place, and a read
// then calls the keyboard visible without listing one.
export function keyboardPlace(
  screen: Screen,
  platform: 'ios' | 'android' | undefined,
): Screen['keyboardFrame'] | 'unplaced' {
  if (screen.keyboardVisible === false) return undefined;
  const frame = screen.keyboardFrame;
  if (!frame)
    return platform !== 'android' && screen.keyboardVisible === true ? 'unplaced' : undefined;
  const root = applicationFrame(screen);
  if (platform === 'android' || !root || frame.height <= root.height)
    return screen.keyboardCover ?? frame;
  const portraitWidth = root.height;
  return frame.x < portraitWidth && frame.x + frame.width > 0 ? 'unplaced' : undefined;
}

export function keyboardCoversElement(element: Element): boolean {
  return keyboardCoveredElements.has(element);
}

// Whether the keyboard hides words centred on this element: under the frame iOS or Android reports for it, or in the
// strip iOS draws it over above that frame. A press judges that strip by its drag margin instead.
export function keyboardHidesWords(element: Element): boolean {
  return keyboardCoversElement(element) || keyboardStripElements.has(element);
}

export function contributesLiteralText(element: Element): boolean {
  return literalTextContributors.has(element);
}

// The line an element adds to the screen's literal text.
export function literalLine(e: Element): string | undefined {
  return e.kind === 'input' && e.value !== undefined
    ? `${e.label ?? e.placeholder ?? e.testID ?? 'input'}: ${e.value}`
    : e.label;
}

/** Whether an Android view without a type of its own holds words as its text, as a React Native link does. */
export function hasPlainViewWords(element: Element): boolean {
  return plainViewWords.has(element);
}

export function isScrollContainer(element: Element): boolean {
  return scrollContainers.has(element);
}

export function reportsNotScrollable(element: Element): boolean {
  return notScrollable.has(element);
}

export function hasNativeSheet(screen: Screen): boolean {
  return screen.elements.some((element) => sheets.has(element) && !element.offscreen);
}

/**
 * Whether an element paints text that Android does not call editable, whatever its class, so a view over it may hide something.
 * Android only. A password or a read-only field's value counts by its place alone: this never makes it a word to read or
 * to report, and it is no permission for a picture.
 */
export function paintsText(element: Element): boolean {
  return textFrames.has(element);
}

export function isWindow(element: Element): boolean {
  return windows.has(element);
}

export function scrollContainerType(element: Element): string | undefined {
  return scrollContainers.get(element);
}

export function labelAncestorsOf(element: Element): readonly Element[] {
  return labelAncestors.get(element) ?? [];
}

export function soleLabelTextOf(element: Element): Element | undefined {
  return soleLabelTexts.get(element);
}

// Native tree ancestors, nearest first.
export function ancestorsOf(element: Element): readonly Element[] {
  return nativeAncestors.get(element) ?? [];
}

// Android: the parts of Expo's dev-menu layer while it shows nothing.
const emptyDevMenuLayers = new WeakSet<Element>();

export function inEmptyDevMenuLayer(element: Element): boolean {
  return emptyDevMenuLayers.has(element);
}

// Android: React Native's own debugging overlay beside that layer. It is drawn over the app and takes no touch.
const debuggingOverlays = new WeakSet<Element>();

export function isDebuggingOverlay(element: Element): boolean {
  return debuggingOverlays.has(element);
}

const drawingOrders = new WeakMap<Element, number>();

/**
 * Whether Android's drawing order puts a view below `element`, or the view is React Native's debugging overlay. The
 * order of the read says nothing: Android lists a childless full-screen view before a full-screen list, over it or
 * under it. An unknown or equal order is never below. The order is no proof of what React Native paints: Android sorts
 * siblings by elevation and React Native paints them in child order, and in React Native's old renderer a zIndex
 * among three or more siblings can make the order wrong.
 */
export function drawnBelow(view: Element, element: Element): boolean {
  if (debuggingOverlays.has(view)) return true;
  const path = [element, ...ancestorsOf(element)];
  const own = [view, ...ancestorsOf(view)];
  const shared = own.findIndex((node) => path.includes(node));
  const a = own[shared < 0 ? own.length - 1 : shared - 1];
  const b = path[shared < 0 ? path.length - 1 : path.indexOf(own[shared]) - 1];
  if (!a || !b) return false;
  const [order, other] = [drawingOrders.get(a), drawingOrders.get(b)];
  return order !== undefined && other !== undefined && order < other;
}

const nativeClicks = new WeakMap<Element, boolean>();

export function nativeClickability(element: Element): boolean | undefined {
  return nativeClicks.get(element);
}

export function nativeTypeOf(element: Element): string | undefined {
  return nativeTypes.get(element);
}

export function elementFrame(element: Element): NativeNode['rect'] {
  return elementFrames.get(element);
}

// The origin of the native window an element is in; React's window points plus it are native points.
export function elementWindowOrigin(element: Element): { x: number; y: number } | undefined {
  return elementWindowOrigins.get(element);
}

export function elementViewport(element: Element): NativeNode['rect'] {
  return elementViewports.get(element);
}

// The one native application root's frame, in points; the iOS runner reports no point scale.
export function applicationFrame(screen: Screen): NativeNode['rect'] {
  const roots = screen.elements.filter((element) => applications.has(element));
  return roots.length === 1 ? elementFrames.get(roots[0]) : undefined;
}

const joinedDiagnosticFacts = new WeakMap<
  Element,
  {
    nativeStatus?: NativePresenceNode['status'];
    nativeUnknownReason?: NativePresenceNode['unknownReason'];
    pressGapCount: number;
    fillGapCount: number;
    reactCoveredCount?: number;
    gapHosts?: GapHostDiagnostics;
  }
>();

const hostAssociationIdentities = new WeakMap<Element, HostAssociationDiagnostic['identity']>();

export function hostAssociationIdentity(
  element: Element,
): HostAssociationDiagnostic['identity'] | undefined {
  return hostAssociationIdentities.get(element);
}

export interface NativeNode {
  ref: string;
  index?: number;
  parentIndex?: number;
  depth?: number;
  presence?: unknown;
  label?: string;
  identifier?: string;
  type?: string;
  // Android only: the package that owns the node; on an Alert root, the owner of the dialog's window.
  packageName?: string;
  hittable?: boolean;
  enabled?: boolean;
  selected?: boolean;
  // Android only: a scrolled-out node keeps an empty clipped rect inside the viewport.
  visibleToUser?: boolean;
  // Android QA snapshot only. Absence from a mixed-version runner remains unknown.
  clickable?: boolean;
  // Android only: the accessibility heading fact; header-role text is exposed as android.view.View.
  heading?: boolean;
  // Android only: the node holds input focus.
  focused?: boolean;
  // Android only: the node's own report of whether it can scroll.
  scrollable?: boolean;
  // Android only: one of the platform's own text cursor or selection handles, by its full resource id.
  textHandle?: boolean;
  // Android only: `identifier` is the accessibilityLabel, because the view has no resource id.
  identifierIsLabel?: boolean;
  // Android only: the node's place in the drawing order of its siblings, from 1. Zero means the platform had none.
  drawingOrder?: number;
  // Android only: the label is the node's own text, not an accessibility label or a text field's value.
  ownText?: boolean;
  // Android only: the node shows text that is not its own words, such as a password or a read-only field's value.
  frameOnlyText?: boolean;
  // Android only, on a read that asked for it: whether the screen shows this node's own text.
  textPainted?: boolean;
  secure?: boolean;
  value?: string;
  rect?: { x: number; y: number; width: number; height: number };
}

export interface DigestEntry {
  role: string;
  testID?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  value?: string | boolean;
  // A text input whose own React TextInput and native input host both hold nothing; neither value is sent.
  empty?: true;
  // A text input whose own React TextInput and native input host carry the same accessibilityLabel while holding a
  // value other than it; neither value is sent.
  labelOwn?: true;
  disabled?: boolean;
  capabilities?: { press: boolean; fill: boolean };
  // Interactive only by role or component name: no handler prop and nothing to fill.
  handlerless?: boolean;
  // Custom composite with a separately emitted interactive descendant, not a view or declared control.
  compositeWrapper?: true;
  inputHostIndices?: number[];
  // The host that carries this entry's own identity; withdrawn when an input lies beyond a portal.
  hostIndex?: number;
  // Under a host view that hides its subtree from accessibility.
  hidden?: boolean;
  // What takes the first touch here while the keyboard is open: a scroll view around it, or unreadable.
  // Absent, the control does.
  firstTouch?: 'scroll-view' | 'unknown';
}

export interface ReactHostObservation {
  testID?: string;
  nativeID?: string;
  role: string | null;
  roleSource: 'role' | 'accessibilityRole' | 'none';
  capabilities: { press?: true; fill?: true };
  disabled?: true;
  readOnly?: true;
  hidden?: true;
  // Compared in the app against ReactHostEvidence.wordsOf: the own words of a host that is hidden or has no size, or, for
  // a shown text the app cannot report as plain, its control's text or, without one, its own; on iOS also the own words
  // of a shown field inside an accessible view. Always 'unread' on a shown
  // host that may take what stands behind it out of the phone's list, such as a view marked as modal.
  words?: (typeof HIDDEN_WORDS)[number];
  // A control's text, as the app reports it, against ReactHostEvidence.wordsOf. Set by markDrawnWords, never by the app.
  drawsWords?: 'match' | 'unread';
  // Touch facts for the React hit test: absent pointerEvents is auto and absent zIndex is 0.
  pointerEvents?: (typeof POINTER_EVENTS)[number];
  zIndex?: number;
  // React Native draws a static view under its siblings and ignores its zIndex.
  positionStatic?: true;
  // A View that keeps the zIndex of what it holds inside it, for a reason other than a zIndex or pointerEvents of its own.
  ownLayer?: true;
  // What it holds neither shows nor takes a touch outside its frame.
  clips?: true;
  // 'out' at an opacity under 0.01, where iOS passes every touch on it to what lies behind. 'unknown' when Reanimated sets
  // its style on the phone, past React: neither its opacity nor its place in this read is certain.
  fade?: (typeof FADES)[number];
  // Rank among the parent host's host children in fiber (paint) order; host indices are breadth-first.
  order?: number;
}

const FADES = ['out', 'unknown'] as const;

const POINTER_EVENTS = ['auto', 'none', 'box-none', 'box-only'] as const;

// 'match' carries the asked words, 'clear' was read and lacks them, 'unread' may carry them.
const HIDDEN_WORDS = ['match', 'clear', 'unread'] as const;

export interface ReactHostEvidence {
  // The quoted words behind every ReactHostObservation.words of this read; set by the capture, never by the app.
  wordsOf?: string;
  hosts: ReactHostObservation[];
  complete: boolean;
  typography?: HostTypography;
}

export function validateReactHostEvidence(
  value: unknown,
  wordsOf?: string,
  android = false,
): ReactHostEvidence | undefined {
  if (
    !isRecord(value) ||
    typeof value.complete !== 'boolean' ||
    !Array.isArray(value.hosts) ||
    value.hosts.length > PRIVATE_INPUT_LIMITS.maxHosts ||
    (value.complete && value.hosts.length === PRIVATE_INPUT_LIMITS.maxHosts)
  )
    return undefined;
  const hosts: ReactHostObservation[] = [];
  for (const host of value.hosts) {
    if (
      !isRecord(host) ||
      (host.roleSource !== 'role' &&
        host.roleSource !== 'accessibilityRole' &&
        host.roleSource !== 'none') ||
      (host.role !== null &&
        (typeof host.role !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(host.role))) ||
      (host.roleSource === 'none' && host.role !== null) ||
      (value.complete && host.roleSource !== 'none' && host.role === null) ||
      !isRecord(host.capabilities) ||
      Object.entries(host.capabilities).some(
        ([key, fact]) => !['press', 'fill'].includes(key) || fact !== true,
      ) ||
      ['testID', 'nativeID'].some(
        (key) => host[key] !== undefined && typeof host[key] !== 'string',
      ) ||
      ['disabled', 'readOnly', 'hidden', 'positionStatic', 'ownLayer', 'clips'].some(
        (key) => host[key] !== undefined && host[key] !== true,
      ) ||
      (host.words !== undefined &&
        !HIDDEN_WORDS.includes(host.words as (typeof HIDDEN_WORDS)[number])) ||
      (host.pointerEvents !== undefined &&
        !POINTER_EVENTS.includes(host.pointerEvents as (typeof POINTER_EVENTS)[number])) ||
      (host.zIndex !== undefined &&
        (typeof host.zIndex !== 'number' || !Number.isFinite(host.zIndex))) ||
      (host.fade !== undefined && !FADES.includes(host.fade as (typeof FADES)[number])) ||
      (host.order !== undefined &&
        (!Number.isSafeInteger(host.order) || (host.order as number) < 0))
    )
      return undefined;
    hosts.push({
      role: host.role as string | null,
      roleSource: host.roleSource as ReactHostObservation['roleSource'],
      capabilities: { ...host.capabilities },
      ...(host.testID !== undefined ? { testID: host.testID as string } : {}),
      ...(host.nativeID !== undefined ? { nativeID: host.nativeID as string } : {}),
      ...(host.disabled === true ? { disabled: true } : {}),
      ...(host.readOnly === true ? { readOnly: true } : {}),
      ...(host.hidden === true ? { hidden: true as const } : {}),
      ...(host.words !== undefined ? { words: host.words as (typeof HIDDEN_WORDS)[number] } : {}),
      ...(host.pointerEvents !== undefined
        ? { pointerEvents: host.pointerEvents as (typeof POINTER_EVENTS)[number] }
        : {}),
      ...(host.zIndex !== undefined ? { zIndex: host.zIndex as number } : {}),
      ...(host.positionStatic === true ? { positionStatic: true as const } : {}),
      ...(host.ownLayer === true ? { ownLayer: true as const } : {}),
      ...(host.clips === true ? { clips: true as const } : {}),
      ...(host.fade !== undefined ? { fade: host.fade as (typeof FADES)[number] } : {}),
      ...(host.order !== undefined ? { order: host.order as number } : {}),
    });
  }
  const typography =
    value.typography === undefined
      ? undefined
      : validateHostTypography(value.typography, hosts.length);
  if (value.typography !== undefined && !typography) return undefined;
  // Only an iOS read has a rule for what a view with a testID and no size may hide. On Android it cuts the read short.
  if (
    android &&
    typography?.nodes.some(
      (node, index) =>
        node.hostType !== 'RCTText' && hosts[index].testID !== undefined && sizeless(node),
    )
  )
    typography.complete = false;
  return {
    hosts,
    complete: value.complete,
    ...(typography ? { typography: markZeroSize(typography) } : {}),
    ...(wordsOf === undefined ? {} : { wordsOf }),
  };
}

export function markDrawnWords(
  evidence: ReactHostEvidence | undefined,
  digest: DigestEntry[],
): ReactHostEvidence | undefined {
  const words = evidence?.wordsOf;
  if (!evidence || words === undefined) return evidence;
  const marks = new Map<number, 'match' | 'unread'>();
  for (const { hostIndex, text } of digest) {
    const mark = drawnWords(text ?? '', words);
    if (hostIndex !== undefined && mark && marks.get(hostIndex) !== 'match')
      marks.set(hostIndex, mark);
  }
  return {
    ...evidence,
    hosts: evidence.hosts.map((host, index) => {
      const drawsWords = marks.get(index);
      return drawsWords ? { ...host, drawsWords } : host;
    }),
  };
}

const IOS_KINDS: Record<string, Kind> = {
  Button: 'button',
  TextField: 'input',
  SecureTextField: 'input',
  SearchField: 'input',
  TextView: 'input',
  Switch: 'switch',
  Toggle: 'switch',
  Link: 'link',
  Cell: 'cell',
  StaticText: 'text',
  Image: 'image',
};

// Most specific suffix first: ToggleButton and RadioButton must not read as Button.
const ANDROID_KINDS: Array<[string, Kind]> = [
  ['ToggleButton', 'switch'],
  ['RadioButton', 'switch'],
  ['ImageButton', 'button'],
  ['Button', 'button'],
  ['AutoCompleteTextView', 'input'],
  ['EditText', 'input'],
  ['Switch', 'switch'],
  ['CheckBox', 'switch'],
  ['TextView', 'text'],
  ['ImageView', 'image'],
];

export function kindOf(type: string | undefined): Kind {
  if (!type) return 'other';
  if (IOS_KINDS[type]) return IOS_KINDS[type];
  const leaf = type.slice(type.lastIndexOf('.') + 1);
  for (const [suffix, kind] of ANDROID_KINDS) {
    if (leaf.endsWith(suffix)) return kind;
  }
  return 'other';
}

// Android header-role text arrives as an untyped View carrying the heading fact.
function headingText(n: NativeNode): boolean {
  return n.heading === true && kindOf(n.type) === 'other';
}

const PLAIN_VIEW = 'android.view.View';

// React Native reports a Text with a role such as link, tab or alert as this class. The element stays `other`, so its
// words count as text while presses, covers and identities treat it as the plain view they always did.
// Parts of a web page have no place in the drawing order, and their text is the name a screen reader says: not counted.
function wordsOfPlainView(n: NativeNode): boolean {
  return n.ownText === true && n.type === PLAIN_VIEW && !!n.drawingOrder;
}

function kindOfRole(role: string): Kind {
  switch (role.toLowerCase()) {
    case 'textinput':
    case 'search':
    case 'textbox':
    case 'searchbox':
      return 'input';
    case 'switch':
    case 'checkbox':
    case 'radio':
    case 'togglebutton':
      return 'switch';
    case 'link':
      return 'link';
    case 'image':
    case 'img':
    case 'imagebutton':
      return 'image';
    case 'text':
    case 'header':
    case 'heading':
      return 'text';
    case 'button':
    case 'tab':
    case 'menuitem':
    case 'combobox':
    case 'adjustable':
    case 'slider':
      return 'button';
    default:
      return 'other';
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

// iOS's own scroll-bar position is not app data; the indicator keeps its label.
function nativeValue(n: NativeNode): string | undefined {
  const value = nonEmpty(n.value);
  return n.type === 'Other' &&
    SYSTEM_SCROLL_BAR_LABEL.test(n.label?.trim() ?? '') &&
    SCROLL_BAR_PERCENT.test(value ?? '')
    ? undefined
    : value;
}

function norm(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function digestValue(value: string | boolean | undefined): string | undefined {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return nonEmpty(value);
}

function thirds(center: number, extent: number, names: readonly [string, string, string]): string {
  if (extent <= 0) return names[1];
  const ratio = center / extent;
  return ratio < 1 / 3 ? names[0] : ratio < 2 / 3 ? names[1] : names[2];
}

// Android layout, scroll and drawing containers, as the Test App's probe enumerated them.
const ANDROID_PLAIN_TYPES = new Set([
  'android.view.View',
  'android.view.ViewGroup',
  'android.widget.FrameLayout',
  'android.widget.LinearLayout',
  'android.widget.ScrollView',
  'android.widget.HorizontalScrollView',
  // A slider: QaReN has no adjust action, so it offers no press of its own.
  'android.widget.SeekBar',
  'androidx.appcompat.widget.LinearLayoutCompat',
  'androidx.compose.ui.platform.ComposeView',
  'com.horcrux.svg.SvgView',
  'com.horcrux.svg.GroupView',
  'com.horcrux.svg.PathView',
]);

function nativeCapabilities(
  kind: Kind,
  type: string | undefined,
  react: { press: boolean; fill: boolean },
): Pick<NonNullable<Element['semantic']>, 'press' | 'fill'> {
  // Plain views and scroll containers carry no press or text entry of their own.
  const plain =
    kind === 'text' ||
    kind === 'image' ||
    type === 'Other' ||
    type === 'ScrollView' ||
    type === 'NavigationBar' ||
    (kind === 'other' && ANDROID_PLAIN_TYPES.has(type ?? ''));
  return {
    press:
      kind === 'button' || kind === 'switch' || kind === 'link'
        ? 'supported'
        : plain && !react.press
          ? 'unsupported'
          : 'unknown',
    fill:
      kind === 'input'
        ? 'supported'
        : kind === 'other' && !(plain && !react.fill)
          ? 'unknown'
          : 'unsupported',
  };
}

function idCounts(ids: Array<string | undefined>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) {
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

interface GapHostDiagnostics {
  total: number;
  truncated: boolean;
  rows: Array<{
    hostOrdinal: number;
    hostKind: 'view' | 'text' | 'virtual-text' | 'scroll-view' | 'input' | 'unknown';
    capabilities: { press: boolean; fill: boolean };
    roleCategory: 'none' | 'input' | 'interactive' | 'noninteractive';
    testIDPresent: boolean;
    nativeIDPresent: boolean;
    hidden: boolean;
    rectStatus: 'positive' | 'zero' | 'unknown';
    pressGap: boolean;
    fillGap: boolean;
    association?: HostAssociationDiagnostic;
    ancestorAssociation?: HostAssociationDiagnostic;
  }>;
}

function diagnosticHostKind(
  type: string | null | undefined,
): GapHostDiagnostics['rows'][number]['hostKind'] {
  if (INPUT_HOST_TYPES.includes(type ?? '')) return 'input';
  switch (type) {
    case 'RCTView':
    case 'View':
      return 'view';
    case 'RCTText':
    case 'Text':
      return 'text';
    case 'RCTVirtualText':
      return 'virtual-text';
    case 'RCTScrollView':
    case 'ScrollView':
      return 'scroll-view';
    default:
      return 'unknown';
  }
}

const projectionCounts = new WeakMap<
  Screen['elements'],
  {
    joinedByKind: number[];
    duplicateByKind: number[];
    offscreenCount: number;
    unresolvedCount: number;
    disabledCount: number;
    hittableCount: number;
    enabledKnownCount: number;
    hittableKnownCount: number;
    rectKnownCount: number;
  }
>();

export function joinedSnapshotDiagnostics(screen: Screen) {
  return projectionCounts.get(screen.elements) ?? null;
}

export type ModalCoverDiagnostic = ModalCoverFacts & {
  identities: Partial<Record<HostAssociationDiagnostic['identity'], number>>;
};

const modalCovers = new WeakMap<
  Screen['elements'],
  { hosts: ReadonlySet<number>; diagnostic: ModalCoverDiagnostic }
>();

// Why the capture did or did not prove a presented modal cover; only when typography was captured.
export function modalCoverDiagnostic(screen: Screen): ModalCoverDiagnostic | undefined {
  return modalCovers.get(screen.elements)?.diagnostic;
}

// Every React host carrying the element's test ID sits behind the one presented modal.
export function behindPresentedModal(screen: Screen, element: Element): boolean {
  const covered = modalCovers.get(screen.elements)?.hosts;
  const hosts = screen.reactHostEvidence?.hosts;
  if (!covered?.size || !hosts || !element.testID) return false;
  const matching = hosts.flatMap((host, index) => (host.testID === element.testID ? [index] : []));
  return matching.length > 0 && matching.every((index) => covered.has(index));
}

function androidDescendantLabels(
  nodes: NativeNode[],
  elements: Element[],
  presence: NativePresence | undefined,
  blocked: ReadonlySet<number>,
): Map<number, string> {
  const derived = new Map<number, string>();
  if (presence?.source !== 'android-a11y-live' || nodes.length > 600) return derived;
  const children = nodes.map((): number[] => []);
  nodes.forEach((node, index) => {
    const parent = node.parentIndex;
    if (parent !== undefined && Number.isInteger(parent) && parent >= 0 && parent < index)
      children[parent].push(index);
  });
  const carried = new Map<number, string>();
  for (let index = nodes.length - 1; index >= 0; index--) {
    const node = nodes[index];
    const observation = presence.nodes[index];
    if (
      observation?.status !== 'observed' ||
      blocked.has(index) ||
      node.visibleToUser === false ||
      node.enabled === false ||
      node.secure ||
      isPossibleInput(elements[index]) ||
      node.value !== undefined
    )
      continue;
    const direct = nonEmpty(node.label);
    if (direct && observation.labelSource === 'direct') {
      if (direct.length <= 4096) carried.set(index, direct);
    } else if (
      !direct &&
      observation.labelSource === 'descendant' &&
      kindOf(node.type) === 'other'
    ) {
      const label = children[index]
        .map((child) => carried.get(child))
        .filter((label): label is string => label !== undefined)
        .join(', ');
      if (label && label.length <= 4096) {
        carried.set(index, label);
        derived.set(index, label);
      }
    }
  }
  return derived;
}

// The views around iOS's Keyboard element, innermost first, without the full-screen hosts around them, which say
// nothing. The outermost holds the whole drawn keyboard: its keys and its row with the globe and the microphone.
// Empty when the keyboard has no such container, as on Android.
function keyboardContainers(nodes: NativeNode[], keyboard: number): number[] {
  const around: number[] = [];
  let child = keyboard;
  let p = nodes[keyboard].parentIndex;
  while (p !== undefined && p >= 0 && p < child && nodes[p].type !== 'Window') {
    around.push(p);
    child = p;
    p = nodes[p].parentIndex;
  }
  const window = p !== undefined && p >= 0 && p < child ? nodes[p].rect : undefined;
  return window ? around.filter((i) => (nodes[i].rect?.y ?? window.y) > window.y) : [];
}

export function join(
  nodes: NativeNode[],
  digest: DigestEntry[],
  front: Front = 'app',
  coverage?: Screen['coverage'],
  reactHostEvidence?: ReactHostEvidence,
  nativePresence?: NativePresence | 'unknown',
  nativeAcquisition?: NonNullable<Screen['coverage']>['native'],
  releaseApp = false,
): Screen {
  const presenceMode =
    nativePresence !== undefined || nodes.some((node) => Object.hasOwn(node, 'presence'));
  const presence = nativePresence === 'unknown' ? undefined : nativePresence;
  const duplicates = duplicateNodes(nodes, presence);
  const nativeIds = idCounts(
    nodes.map((n, i) => (duplicates.has(i) ? undefined : nonEmpty(n.identifier))),
  );
  const reactIds = idCounts(digest.map((d) => (d.hidden ? undefined : d.testID)));
  const hasPositiveHostFill = (id: string | undefined): boolean =>
    id !== undefined &&
    (reactHostEvidence?.hosts.some(
      (host) => host.capabilities.fill === true && (host.testID === id || host.nativeID === id),
    ) ??
      false);
  const offscreen = offscreenNodes(nodes, presence);
  const viewport = outsideViewport(nodes);
  const keyboardIndex = nodes.findIndex(
    (n) => n.type === 'Keyboard' && !!n.rect && n.rect.width > 0 && n.rect.height > 0,
  );
  const keyboardFrame = keyboardIndex >= 0 ? nodes[keyboardIndex].rect : undefined;
  const containers = keyboardIndex >= 0 ? keyboardContainers(nodes, keyboardIndex) : [];
  const keyboardContainer = containers.at(-1);
  const drawnTops = containers
    .map((i) => nodes[i].rect!.y)
    .filter((y) => keyboardFrame && y < keyboardFrame.y);
  const keyboardDrawnTop = drawnTops.length ? Math.min(...drawnTops) : undefined;
  const keylessKeyboard = keyboardIndex >= 0 && !nodes.some((n) => n.parentIndex === keyboardIndex);
  const windowOf = (index: number): number | undefined => {
    for (
      let p = nodes[index].parentIndex;
      p !== undefined && p >= 0 && p < index;
      p = nodes[p].parentIndex
    )
      if (nodes[p].type === 'Window') return p;
    return undefined;
  };
  const keyboardWindow = keyboardIndex >= 0 ? windowOf(keyboardIndex) : undefined;
  const ownWindow =
    keyboardWindow !== undefined && nodes.findIndex((n) => n.type === 'Window') !== keyboardWindow;
  const screenRect = nodes[0]?.type === 'Application' ? nodes[0].rect : undefined;
  const fullWidth = !!keyboardFrame && !!screenRect && keyboardFrame.width >= screenRect.width;
  // A docked full-width keyboard paints its chrome below the frame XCUI reports, to the screen bottom.
  const keyboardCover =
    keyboardFrame && screenRect && fullWidth
      ? {
          ...keyboardFrame,
          height: Math.max(
            keyboardFrame.height,
            screenRect.y + screenRect.height - keyboardFrame.y,
          ),
        }
      : keyboardFrame;
  // The strip above the reported frame starts at the layer iOS names `inputView`, where the keyboard itself does with or
  // without an app's bar docked on it. An app can use that name too: a view from the top of the screen is not that
  // layer, and of several it is the one in the higher window, wherever they start. A short reading lists the top window
  // first, and one of every view last. keyboardDrawnTop only bounds the strip, since under such a bar it is the top of
  // the bar, which is in plain view. An iPhone with a Home button gives no such bound in a short reading; there a
  // keyboard as wide as the screen, so not a floating one, does without, if iOS's view around it is listed. Android
  // lists no such view and never gives a bound, and only an app uses the name there.
  const layers = nodes.flatMap(({ identifier, rect }, i) =>
    identifier === 'inputView' &&
    rect &&
    keyboardFrame &&
    contains(rect, keyboardFrame) &&
    rect.y > (screenRect?.y ?? 0)
      ? [i]
      : [],
  );
  const layer = ownWindow ? layers.at(-1) : layers[0];
  const highestStart =
    keyboardDrawnTop ?? (fullWidth && keyboardContainer !== undefined ? -Infinity : Infinity);
  const stripTop = layer === undefined ? Infinity : Math.max(highestStart, nodes[layer].rect!.y);
  const keyboardStrip =
    keyboardFrame && stripTop < keyboardFrame.y
      ? { ...keyboardFrame, y: stripTop, height: keyboardFrame.y - stripTop }
      : undefined;
  // Only iOS lists a view around its keyboard, and that layer never starts above the keyboard iOS draws. So any other
  // view of that name is an app's.
  const keyboardLayer =
    layer !== undefined &&
    keyboardContainer !== undefined &&
    nodes[layer].rect!.y >= (keyboardDrawnTop ?? -Infinity) - 1
      ? layer
      : undefined;
  // iOS docks an app's bar and that layer in one view, the bar on top of the layer.
  const dock = keyboardLayer === undefined ? undefined : nodes[keyboardLayer].parentIndex;
  const dockRect =
    dock !== undefined && !['Window', 'Application'].includes(nodes[dock]?.type ?? '')
      ? nodes[dock]?.rect
      : undefined;
  const barHeight = dockRect ? nodes[keyboardLayer!].rect!.y - dockRect.y : 0;
  const dockedBar =
    dockRect && dockRect.y > (screenRect?.y ?? 0) && barHeight > 0
      ? { ...dockRect, height: barHeight }
      : undefined;
  // An ordinary reading leaves that view out when iOS gives it no label, as under a bar with a scrolling row.
  const bareLayer =
    keyboardLayer !== undefined && !dockRect ? nodes[keyboardLayer].rect : undefined;
  const mayBeBar = ({ parentIndex, rect }: NativeNode): boolean =>
    !!bareLayer &&
    !!rect &&
    parentIndex === dock &&
    rect.x === bareLayer.x &&
    rect.width === bareLayer.width &&
    rect.y > (screenRect?.y ?? 0) &&
    Math.abs(rect.y + rect.height - bareLayer.y) < 1;
  const centredIn = (n: NativeNode, area: NonNullable<NativeNode['rect']>): boolean => {
    if (!n.rect) return false;
    const x = n.rect.x + n.rect.width / 2;
    const y = n.rect.y + n.rect.height / 2;
    return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;
  };
  const inKeyboardStrip = (n: NativeNode, i: number): boolean => {
    if (!keyboardStrip || !centredIn(n, keyboardStrip)) return false;
    if (ownWindow && windowOf(i) === keyboardWindow) return false;
    for (let p = n.parentIndex; p !== undefined && p >= 0 && p < i; p = nodes[p].parentIndex)
      if (p === keyboardContainer || nodes[p].identifier === ASSISTANT_BAR) return false;
    return true;
  };
  const underKeyboard = (n: NativeNode, i: number): boolean => {
    if (!keyboardCover || !n.rect) return false;
    if (ownWindow && windowOf(i) === keyboardWindow) return false;
    if (n.type === 'Keyboard') return false;
    for (let p = n.parentIndex; p !== undefined && p >= 0 && p < i; p = nodes[p].parentIndex)
      if (nodes[p].type === 'Keyboard') return false;
    return centredIn(n, keyboardCover);
  };
  const wordsHidden = (n: NativeNode, i: number): boolean =>
    underKeyboard(n, i) || inKeyboardStrip(n, i);
  // Android reports a node the keyboard covers as not visible to the user; it is covered, not scrolled out.
  const keyboardHidden = (n: NativeNode, i: number): boolean =>
    n.visibleToUser === false &&
    !!n.rect &&
    n.rect.width > 0 &&
    n.rect.height > 0 &&
    underKeyboard(n, i);
  // Not visible although its real frame is in view and clear of the keyboard (e.g. opacity 0); never scrolled out.
  const hiddenInView = (n: NativeNode, i: number): boolean =>
    n.visibleToUser === false &&
    !!n.rect &&
    n.rect.width > 0 &&
    n.rect.height > 0 &&
    !viewport.has(i) &&
    !offscreen.has(i) &&
    !underKeyboard(n, i);
  const contradicted = frameContradictions(nodes);
  const chrome = scrollChromeNodes(nodes, presence);
  const associationDiagnostics = new Map<number, HostAssociationDiagnostic>();
  const reactCovered = new Set<number>();
  const associations = associateHosts(
    nodes,
    reactHostEvidence,
    presence,
    associationDiagnostics,
    reactCovered,
  );
  const associatedHosts = new Map(
    [...associations].map(([hostIndex, { nativeIndex }]) => [
      nativeIndex,
      reactHostEvidence!.hosts[hostIndex],
    ]),
  );
  const associatedIndices = new Map(
    [...associations].map(([hostIndex, { nativeIndex }]) => [nativeIndex, hostIndex]),
  );
  const frameIndices = frameTiedButtons(nodes, reactHostEvidence, presence, (host, label) => {
    // iOS names a control from its child text only when nothing authored a label.
    const unlabelled =
      reactHostEvidence?.typography?.nodes[host]?.accessibility?.authoredLabel === 'absent';
    return digest.some((d) => {
      const name = d.label ?? (unlabelled ? d.text : undefined);
      return !d.hidden && d.hostIndex === host && !!name && norm(name) === norm(label);
    });
  });
  // React heading evidence wins over a navigation title on the same node.
  const headings = new Map<number, HeadingEvidence>([
    ...navigationTitles(nodes, presence),
    ...associateHeadings(nodes, reactHostEvidence, presence, associations),
  ]);
  const interactiveRole = (role: string | null | undefined) =>
    !!role && ['button', 'input', 'switch', 'link'].includes(kindOfRole(role));
  const inputRole = (role: string | null | undefined) => !!role && kindOfRole(role) === 'input';
  // Native type may rule out an operation only while every React host offering it is accounted for;
  // a host the presented modal covers is accounted for, since it cannot be any node native shows.
  const cover = modalCover(reactHostEvidence, new Set(associations.keys()));
  const behindModal = cover.hosts;
  const unassociated = (offers: (host: ReactHostObservation) => boolean) =>
    reactHostEvidence?.hosts.flatMap((host, hostIndex) =>
      !host.hidden && offers(host) && !associations.has(hostIndex) && !behindModal.has(hostIndex)
        ? [hostIndex]
        : [],
    ) ?? [];
  const evidenceGap = (count: number) =>
    reactHostEvidence === undefined
      ? 'React host evidence missing'
      : !reactHostEvidence.complete
        ? 'React host evidence incomplete'
        : count > 0
          ? `${count} interactive React host${count === 1 ? '' : 's'} unassociated`
          : undefined;
  // A host without a testID that is interactive only by role offers no React handler to press.
  const pressGaps = new Set(
    unassociated(
      (host) => host.capabilities.press === true || (interactiveRole(host.role) && !!host.testID),
    ),
  );
  const fillGaps = new Set(
    unassociated((host) => host.capabilities.fill === true || inputRole(host.role)),
  );
  const gapCounts = { pressGapCount: pressGaps.size, fillGapCount: fillGaps.size };
  const pressEvidenceGap = evidenceGap(gapCounts.pressGapCount);
  const fillEvidenceGap = evidenceGap(gapCounts.fillGapCount);
  let gapHosts: GapHostDiagnostics | undefined;
  try {
    const ordinals = [...new Set([...pressGaps, ...fillGaps])].sort((a, b) => a - b);
    if (ordinals.length)
      gapHosts = {
        total: ordinals.length,
        truncated: ordinals.length > 8,
        rows: ordinals.slice(0, 8).map((hostOrdinal) => {
          const host = reactHostEvidence!.hosts[hostOrdinal];
          const measured = reactHostEvidence!.typography?.nodes[hostOrdinal];
          const rect = measured?.rect;
          const typography = reactHostEvidence!.typography;
          const ancestor = typography
            ? hostPath(typography, hostOrdinal)
                ?.slice(1)
                .find((i) => !!reactHostEvidence!.hosts[i]?.testID)
            : undefined;
          const validRect =
            rect &&
            [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
            rect.width >= 0 &&
            rect.height >= 0;
          return {
            hostOrdinal,
            hostKind: diagnosticHostKind(measured?.hostType),
            capabilities: {
              press: host.capabilities.press === true,
              fill: host.capabilities.fill === true,
            },
            roleCategory:
              host.role === null
                ? 'none'
                : inputRole(host.role)
                  ? 'input'
                  : interactiveRole(host.role)
                    ? 'interactive'
                    : 'noninteractive',
            testIDPresent: typeof host.testID === 'string' && host.testID.length > 0,
            nativeIDPresent: typeof host.nativeID === 'string' && host.nativeID.length > 0,
            hidden: host.hidden === true,
            rectStatus: !validRect
              ? 'unknown'
              : rect.width > 0 && rect.height > 0
                ? 'positive'
                : 'zero',
            pressGap: pressGaps.has(hostOrdinal),
            fillGap: fillGaps.has(hostOrdinal),
            association: associationDiagnostics.get(hostOrdinal),
            ...(ancestor === undefined
              ? {}
              : { ancestorAssociation: associationDiagnostics.get(ancestor) }),
          };
        }),
      };
  } catch {
    // Diagnostic dependencies cannot change host accounting.
  }
  const diagnosticFacts = {
    ...gapCounts,
    ...(reactCovered.size ? { reactCoveredCount: reactCovered.size } : {}),
    ...(gapHosts ? { gapHosts } : {}),
  };
  let width = 0;
  let height = 0;
  for (const n of nodes) {
    if (!n.rect) continue;
    width = Math.max(width, n.rect.x + n.rect.width);
    height = Math.max(height, n.rect.y + n.rect.height);
  }
  const used = new Set<number>();
  const unnamedInputs: Element[] = [];
  // Unnamed role-only entries and custom wrappers do not count as independent controls.
  let semanticUnassociatedReact = digest.filter(
    (d) => !d.hidden && !((d.handlerless || d.compositeWrapper) && !d.testID),
  ).length;
  const inputHost = (d: DigestEntry): number | undefined =>
    d.inputHostIndices?.length === 1 ? d.inputHostIndices[0] : undefined;
  // A React fact describes a native field only when the node's own unique testID joins it, every React entry
  // with that testID is a layer of one input host, and that host itself is the visible fill-capable host holding the
  // same unique testID (and the host this node is associated with, when association ran); a label join proves nothing.
  // A host hidden from accessibility cannot be the displayed field, even when its composite stays visible.
  // React Native's host view and a custom wrapper add their own entries for the same input: each layer that can be
  // filled must carry the fact, and so must any other entry the node's label reaches.
  const boundLayers = (
    nodeIndex: number,
    testID: string | undefined,
    identifier: string | undefined,
  ): DigestEntry[] | undefined => {
    if (testID === undefined || identifier !== testID || nativeIds.get(testID) !== 1) return;
    const layers = digest.filter((d) => !d.hidden && d.testID === testID);
    const host = layers.length ? inputHost(layers[0]) : undefined;
    if (host === undefined || !reactHostEvidence?.complete) return;
    const bound = reactHostEvidence.hosts[host];
    const associated = associatedIndices.get(nodeIndex);
    return bound?.capabilities.fill === true &&
      bound.hidden !== true &&
      bound.testID === testID &&
      reactHostEvidence.hosts.filter((h) => h.testID === testID).length === 1 &&
      (associated === undefined || associated === host) &&
      layers.every((d) => inputHost(d) === host)
      ? layers
      : undefined;
  };
  const layersProve = (
    layers: readonly DigestEntry[] | undefined,
    testID: string | undefined,
    candidates: readonly DigestEntry[],
    fact: (d: DigestEntry) => boolean,
  ): boolean =>
    !!layers &&
    layers.some(fact) &&
    layers.every(
      (d) => fact(d) || (d.capabilities?.fill !== true && kindOfRole(d.role) !== 'input'),
    ) &&
    candidates.every((d) => d.testID === testID || fact(d));
  const provenEmpty = (
    nodeIndex: number,
    testID: string | undefined,
    identifier: string | undefined,
    candidates: readonly DigestEntry[],
  ): boolean =>
    layersProve(
      boundLayers(nodeIndex, testID, identifier),
      testID,
      candidates,
      (d) => d.empty === true,
    );
  // The same binding proves a native label is the field's authored name: the label must be the one the proven layers
  // carry, so a native label from any other source, such as a placeholder or the text, stays a possible value. The
  // native field must itself be shown in view with a finite, nonempty frame nothing contradicts: a field known to be off
  // screen, placed by a frame its ancestry contradicts, or with no area, which the viewport rules place by its origin
  // alone, may not be the displayed field the React host describes.
  const provenOwnLabel = (
    nodeIndex: number,
    testID: string | undefined,
    identifier: string | undefined,
    label: string | undefined,
    candidates: readonly DigestEntry[],
  ): boolean =>
    label !== undefined &&
    sizedFrame(nodes[nodeIndex].rect) &&
    nodes[nodeIndex].visibleToUser !== false &&
    !viewport.has(nodeIndex) &&
    !offscreen.has(nodeIndex) &&
    !contradicted.has(nodeIndex) &&
    layersProve(
      boundLayers(nodeIndex, testID, identifier),
      testID,
      candidates,
      (d) => d.labelOwn === true && d.label?.trim() === label.trim(),
    );
  const elements: Element[] = nodes.map((n, nodeIndex) => {
    const native = presence?.nodes[nodeIndex];
    // A React view takes this node's touch at this capture: identified, but neither seen nor operable.
    const observed: NativePresenceNode | undefined =
      native && reactCovered.has(nodeIndex)
        ? { ...native, status: 'unknown', unknownReason: 'react-covered' }
        : native;
    const testID = nonEmpty(n.identifier);
    const label = nonEmpty(n.label);
    let match: DigestEntry | undefined;
    for (let i = 0; !duplicates.has(nodeIndex) && i < digest.length; i += 1) {
      if (used.has(i) || digest[i].hidden) continue;
      const d = digest[i];
      if (kindOf(n.type) === 'input' && d.compositeWrapper) continue;
      const byId = testID !== undefined && d.testID === testID;
      const byLabel =
        !byId &&
        label !== undefined &&
        d.testID === undefined &&
        norm(d.text ?? d.label) === norm(label);
      if (byId || byLabel) {
        used.add(i);
        match = d;
        break;
      }
    }
    let kind = kindOf(n.type);
    if (headingText(n)) kind = 'text';
    const nativeKind = kind;
    const nodeValue = nativeValue(n);
    const host = associatedHosts.get(nodeIndex);
    // Over-associated on purpose: any React hint of interactivity keeps press unknown.
    const reactCandidates = digest.filter(
      (d) =>
        !d.hidden &&
        ((testID !== undefined && d.testID === testID) ||
          (d.testID === undefined &&
            label !== undefined &&
            norm(d.text ?? d.label) === norm(label))),
    );
    const hints = {
      press:
        host?.capabilities.press === true ||
        interactiveRole(host?.role) ||
        reactCandidates.some(
          (d) =>
            d.capabilities?.press === true ||
            (interactiveRole(d.role) && !(d.handlerless && !d.testID)),
        ),
      fill:
        host?.capabilities.fill === true ||
        inputRole(host?.role) ||
        reactCandidates.some((d) => d.capabilities?.fill === true || inputRole(d.role)),
    };
    const capabilities = nativeCapabilities(kind, n.type, {
      press: pressEvidenceGap !== undefined || hints.press,
      fill: fillEvidenceGap !== undefined || hints.fill,
    });
    const local = nativeCapabilities(kind, n.type, hints);
    if (host?.capabilities.press === true) capabilities.press = 'supported';
    if (host?.capabilities.fill === true) capabilities.fill = 'supported';
    if (reactCovered.has(nodeIndex)) {
      capabilities.press = 'unsupported';
      capabilities.fill = 'unsupported';
    }
    const uniqueIdentity =
      testID !== undefined &&
      n.identifier === testID &&
      nativeIds.get(testID) === 1 &&
      reactIds.get(testID) === 1;
    const uniqueMatch = uniqueIdentity && match?.testID === testID;
    if (uniqueMatch || (uniqueIdentity && host?.testID === testID)) semanticUnassociatedReact -= 1;
    if (uniqueMatch) {
      if (!presenceMode && match?.capabilities?.press === true) capabilities.press = 'supported';
      if (!presenceMode && match?.capabilities?.fill === true) capabilities.fill = 'supported';
    }
    const ordinaryKind = kind === 'other' && match ? kindOfRole(match.role) : kind;
    if (!presenceMode) kind = ordinaryKind;
    const element: Element = {
      ref: n.ref,
      kind,
      nativeKind,
      // Android's hittable is enabled and visible-to-user; the keyboard explains a covered node's invisibility.
      hittable: n.hittable === true || (keyboardHidden(n, nodeIndex) && n.enabled !== false),
      disabled: n.enabled === false || match?.disabled === true,
      ...(n.selected === true ? { selected: true as const } : {}),
      secure: n.secure === true || n.type === 'SecureTextField',
      offscreen:
        viewport.has(nodeIndex) || (n.visibleToUser === false && !keyboardHidden(n, nodeIndex)),
      visibilityEvidence:
        n.visibleToUser === false && !keyboardHidden(n, nodeIndex)
          ? 'offscreen'
          : contradicted.has(nodeIndex)
            ? 'unresolved'
            : viewport.has(nodeIndex)
              ? 'offscreen'
              : 'visible',
      ...(hiddenInView(n, nodeIndex)
        ? { hiddenInView: n.focused === true ? ('focused' as const) : ('unfocused' as const) }
        : {}),
      semantic: {
        ...capabilities,
        ...(headings.has(nodeIndex) ? { heading: headings.get(nodeIndex)! } : {}),
        visibility:
          observed?.status === 'observed'
            ? 'visible'
            : offscreen.has(nodeIndex)
              ? 'offscreen'
              : 'unknown',
        disabled:
          n.enabled === false ||
          host?.disabled === true ||
          host?.readOnly === true ||
          (!presenceMode && uniqueMatch && match?.disabled === true),
        ...(observed
          ? {
              nativePresence: {
                kind: nativeKind,
                labelSource: observed.labelSource,
                structural:
                  n.type === 'Application' ||
                  n.type === 'Window' ||
                  chrome.has(nodeIndex) ||
                  (presence?.source === 'android-a11y-live' && n.type === 'Keyboard'),
              },
            }
          : {}),
      },
    };
    if (label) element.label = label;
    if (testID) element.testID = testID;
    if (n.visibleToUser === false) reportedNotVisible.add(element);
    if (!contradicted.has(nodeIndex) && noVisiblePart(viewport, nodeIndex))
      withoutVisiblePart.add(element);
    if (uniqueMatch && match?.hostIndex !== undefined && match.inputHostIndices)
      reactEntryHosts.set(element, { host: match.hostIndex, inputs: match.inputHostIndices });
    if (host && testID !== undefined && host.testID === testID) {
      // Association requires complete typography, so the host's ancestry is always known here.
      const through = letsTouchesThrough(
        reactHostEvidence!,
        reactHostEvidence!.hosts.indexOf(host),
      );
      touchPolicies.set(element, through ? 'transparent' : 'opaque');
    }
    // Only a host anchored by this node's own unique testID proves its handler either way; text-content associations do not.
    const ownPress =
      host && testID !== undefined && host.testID === testID
        ? host.capabilities.press === true
        : uniqueMatch && !presenceMode && reactHostEvidence?.complete && match?.capabilities
          ? match.capabilities.press
          : undefined;
    if (ownPress !== undefined) hostPresses.set(element, ownPress);
    // A unique testID already proves which button this is: one outside such a scroll view stays free, whatever
    // the scroll view holds under the same label. `match` can be that other button when React lists it first.
    const own = uniqueIdentity ? reactCandidates.find((d) => d.testID === testID) : undefined;
    const provenFree = own?.capabilities?.press === true && own.firstTouch === undefined;
    const touches =
      hints.fill || provenFree ? ['free'] : reactCandidates.map((d) => d.firstTouch ?? 'free');
    // Text iOS exposes apart from the control holding it matches no candidate, yet its press is the control's.
    const textOfControl =
      nativeKind === 'text' &&
      !!label &&
      digest.some((d) => d.firstTouch !== undefined && norm(d.text).includes(norm(label)));
    firstTouches.set(
      element,
      touches.includes('scroll-view')
        ? 'scroll-view'
        : coverage?.react !== 'complete' ||
            !reactHostEvidence?.complete ||
            touches.includes('unknown')
          ? 'unknown'
          : touches.length > 0 || (nativeKind === 'text' && !textOfControl)
            ? 'free'
            : 'unknown',
    );
    const associatedIndex = associatedIndices.get(nodeIndex);
    if (associatedIndex !== undefined) associatedHostIndices.set(element, associatedIndex);
    const frameMatch = frameIndices.get(nodeIndex);
    // Consumers of frameMatches treat the button as unnamed, so a labelled tie is kept apart.
    if (frameMatch && !label) frameMatches.set(element, frameMatch);
    if (frameMatch?.proven && label) labelledFrameHosts.set(element, frameMatch.host);
    const privateNativeLabel = presenceMode && observed?.labelSource !== 'direct';
    // Privacy may over-associate input observations without granting semantic capabilities.
    const possibleDigestInput = reactCandidates.some(
      (d) => kindOfRole(d.role) === 'input' || d.capabilities?.fill === true,
    );
    if (
      nativeKind === 'input' ||
      (nativeKind === 'other' && !!nodeValue) ||
      kind === 'input' ||
      element.secure ||
      possibleDigestInput ||
      hasPositiveHostFill(testID)
    )
      captureInputPrivacy(element, {
        checkSubject:
          nativeKind === 'input' ||
          host?.capabilities.fill === true ||
          (!presenceMode && uniqueMatch && match?.capabilities?.fill === true)
            ? 'supported'
            : nativeKind === 'text' &&
                n.value === undefined &&
                !hasPositiveHostFill(testID) &&
                !uniqueMatch
              ? 'unsupported'
              : 'unknown',
        values: [
          nodeValue,
          digestValue(match?.value),
          ...reactCandidates.map((d) => digestValue(d.value)),
          ...(privateNativeLabel ? [label] : []),
        ].filter((value): value is string => !!value),
        nativeValue: nodeValue ?? '',
        reactEmpty: provenEmpty(nodeIndex, testID, n.identifier, reactCandidates),
        reactOwnLabel: provenOwnLabel(nodeIndex, testID, n.identifier, label, reactCandidates),
        nativeLabelMayBeValue:
          privateNativeLabel ||
          ANDROID_KINDS.some(([suffix, kind]) => kind === 'input' && n.type?.endsWith(suffix)),
      });
    // Secure values stay in private boundary data, never in the public value property.
    const value = element.secure ? undefined : (digestValue(match?.value) ?? nodeValue);
    if (value !== undefined) element.value = value;
    if (nodeValue && !element.secure) listedValues.set(element, nodeValue);
    const placeholder = nonEmpty(match?.placeholder);
    if (placeholder) element.placeholder = placeholder;
    if (nativeKind === 'input' && !testID && !label && (n.value === undefined || n.value === ''))
      unnamedInputs.push(element);
    if (n.rect) {
      element.where = thirds(n.rect.y + n.rect.height / 2, height, [
        'top',
        'middle',
        'bottom',
      ]) as Element['where'];
      element.side = thirds(n.rect.x + n.rect.width / 2, width, [
        'left',
        'center',
        'right',
      ]) as Element['side'];
    }
    joinedDiagnosticFacts.set(element, {
      ...diagnosticFacts,
      nativeStatus: observed?.status,
      nativeUnknownReason: observed?.status === 'unknown' ? observed.unknownReason : undefined,
    });
    try {
      const matchingHosts =
        reactHostEvidence?.hosts.flatMap((host, index) =>
          host.testID && host.testID === n.identifier ? [index] : [],
        ) ?? [];
      if (matchingHosts.length === 1) {
        const identity = associationDiagnostics.get(matchingHosts[0])?.identity;
        if (identity) hostAssociationIdentities.set(element, identity);
      }
    } catch {
      // Diagnostics cannot change host association.
    }
    if (ordinaryKind !== kind) ordinaryKinds.set(element, ordinaryKind);
    localCapabilities.set(element, local);
    if (hints.press || hints.fill || reactCandidates.some((d) => !(d.handlerless && !d.testID)))
      reactInteractive.add(element);
    return element;
  });
  const nativeInputs = elements.filter((e) => e.kind === 'input');
  const digestInputs = digest.flatMap((d, i) =>
    inputRole(d.role) || d.capabilities?.fill === true ? [i] : [],
  );
  const activeHosts = reactHostEvidence?.hosts.filter((host) => host.capabilities.fill === true);
  const unnamed = unnamedInputs.filter((element) => nativeInputs.includes(element));
  if (
    (nativeAcquisition ?? coverage?.native) === 'complete' &&
    coverage?.react === 'complete' &&
    reactHostEvidence?.complete === true &&
    nativeInputs.length === 1 &&
    unnamed.length === 1 &&
    activeHosts?.length === 1
  ) {
    const candidate = digestInputs
      .map((index) => digest[index])
      .find((entry) => !entry.compositeWrapper && nonEmpty(entry.placeholder));
    const placeholder = nonEmpty(candidate?.placeholder);
    const hostIndex = candidate?.inputHostIndices?.[0];
    if (
      placeholder &&
      hostIndex !== undefined &&
      reactHostEvidence.hosts[hostIndex] === activeHosts[0] &&
      !activeHosts[0].hidden &&
      !activeHosts[0].testID &&
      digestInputs.every((index) => {
        const entry = digest[index];
        return (
          !used.has(index) &&
          !entry.testID &&
          !entry.hidden &&
          entry.inputHostIndices?.length === 1 &&
          entry.inputHostIndices[0] === hostIndex &&
          (entry.placeholder === undefined || nonEmpty(entry.placeholder) === placeholder)
        );
      })
    )
      unnamed[0].placeholder = placeholder;
  }
  for (const [index, label] of androidDescendantLabels(
    nodes,
    elements,
    presence,
    new Set([...offscreen, ...viewport, ...contradicted, ...reactCovered]),
  ))
    elements[index].label = label;
  digest.forEach((d, i) => {
    if (used.has(i) || !d.testID || d.hidden) return;
    if (
      nativeIds.get(d.testID) === 1 &&
      reactIds.get(d.testID) === 1 &&
      [...associatedHosts.values()].some((host) => host.testID === d.testID)
    )
      return;
    const element: Element = {
      ref: `react:${d.testID}`,
      kind: kindOfRole(d.role),
      testID: d.testID,
      hittable: false,
      disabled: d.disabled === true,
      secure: false,
      offscreen: true,
      semantic: {
        press: !presenceMode && d.capabilities?.press === true ? 'supported' : 'unknown',
        fill: !presenceMode && d.capabilities?.fill === true ? 'supported' : 'unknown',
        visibility: 'unknown',
        disabled: !presenceMode && d.disabled === true,
      },
    };
    // Screen text comes only from the native tree, so a React-only element shows no user-visible string;
    // its value still joins the mask set, which can only reduce what is written.
    const value = digestValue(d.value);
    if (element.kind === 'input' || d.capabilities?.fill === true || hasPositiveHostFill(d.testID))
      captureInputPrivacy(element, {
        checkSubject: 'unknown',
        values: value ? [value] : [],
        nativeLabelMayBeValue: false,
      });
    const inputHosts = d.inputHostIndices?.map((index) => reactHostEvidence?.hosts[index]);
    const provenHost =
      reactHostEvidence?.complete === true &&
      inputHosts?.length === 1 &&
      inputHosts[0]?.capabilities.fill === true &&
      inputHosts[0].testID === d.testID;
    // Either the composite ancestor of its input host, or that host's own entry left over after
    // the native input joined a composite ancestor proven to contain the same host.
    const hostOfJoinedAncestor =
      provenHost &&
      !d.compositeWrapper &&
      digest.some(
        (other, j) =>
          used.has(j) &&
          other.testID === d.testID &&
          other.inputHostIndices?.length === 1 &&
          other.inputHostIndices[0] === d.inputHostIndices![0],
      );
    if (provenHost) reactInputHosts.set(element, d.inputHostIndices![0]);
    if (provenHost && (d.compositeWrapper || hostOfJoinedAncestor))
      forwardedInputs.set(element, d.testID);
    const typography = reactHostEvidence?.typography;
    if (provenHost && typography?.complete && element.kind === 'input' && !d.compositeWrapper) {
      const path = hostPath(typography, d.inputHostIndices![0]);
      const ancestors: Element[] = [];
      for (const parent of path?.slice(1) ?? []) {
        const host = reactHostEvidence!.hosts[parent];
        const ids = [host.testID, host.nativeID].filter((id): id is string => !!id);
        if (
          reactHostEvidence!.hosts.filter((h) =>
            ids.some((id) => h.testID === id || h.nativeID === id),
          ).length !== 1
        )
          continue;
        const native = elements.filter(
          (e) => !e.ref.startsWith('react:') && e.testID !== undefined && ids.includes(e.testID),
        );
        if (native.length !== 1) continue;
        ancestors.push(native[0]);
        const inputs = reactHostEvidence!.hosts.filter(
          (h, index) =>
            h.capabilities.fill && hostPath(typography, index)?.slice(1).includes(parent),
        );
        if (
          inputs.length === 1 &&
          native[0].nativeKind !== 'input' &&
          native[0].label !== undefined &&
          [d.testID, d.text, d.label, d.placeholder].includes(native[0].label)
        )
          forwardedInputs.set(native[0], d.testID);
      }
      if (ancestors.length) nativeAncestors.set(element, ancestors);
    }
    joinedDiagnosticFacts.set(element, diagnosticFacts);
    elements.push(element);
  });
  const typography = reactHostEvidence?.typography;
  for (const element of elements) {
    if (!element.ref.startsWith('react:') || element.testID === undefined) continue;
    const byId = reactHostEvidence?.hosts.flatMap((h, i) =>
      h.testID === element.testID ? [i] : [],
    );
    const host = reactInputHostOf(element) ?? (byId?.length === 1 ? byId[0] : undefined);
    const facts: ReactOnlyFacts = { host };
    reactOnlyFacts.set(element, facts);
    // shortcut: iOS only, where React's window points equal native points; Android needs its calibrated transform.
    if (host === undefined || !typography?.complete || presence?.source !== 'xcui-live') continue;
    let origin: NativeNode['rect'];
    for (const parent of hostPath(typography, host)?.slice(1) ?? []) {
      const nativeIndex = associations.get(parent)?.nativeIndex;
      if (
        !facts.accessibleAncestor &&
        typography.nodes[parent].accessibility?.accessible === 'true'
      )
        facts.accessibleAncestor =
          nativeIndex === undefined ? {} : { element: elements[nativeIndex] };
      if (nativeIndex !== undefined && !facts.nativeAncestor) {
        facts.nativeAncestor = elements[nativeIndex];
        const window = nativeWindowIndex(nodes, nativeIndex);
        origin = window === undefined ? undefined : nodes[window].rect;
      }
    }
    const rect = typography.nodes[host].rect;
    if (rect && origin) facts.rect = { ...rect, x: rect.x + origin.x, y: rect.y + origin.y };
  }

  const ordered = nodes
    .map((n, i) => ({ n, i, e: elements[i] }))
    .sort((a, b) => {
      const ay = a.n.rect?.y ?? Number.MAX_SAFE_INTEGER;
      const by = b.n.rect?.y ?? Number.MAX_SAFE_INTEGER;
      if (ay !== by) return ay - by;
      const ax = a.n.rect?.x ?? 0;
      const bx = b.n.rect?.x ?? 0;
      return ax !== bx ? ax - bx : a.i - b.i;
    });
  const voiced = new Set<number>();
  nodes.forEach((n, i) => {
    const e = elements[i];
    if (duplicates.has(i) || !e.label || e.kind === 'other' || e.kind === 'image') return;
    for (let p = n.parentIndex; p !== undefined && p >= 0 && p < i; p = nodes[p].parentIndex)
      voiced.add(p);
  });
  // Label-only hittable rows supply literal evidence without accessibility text descendants.
  const mergedLabel = (n: NativeNode, e: Element, i: number) =>
    n.type === 'Other' &&
    n.hittable === true &&
    !!e.label &&
    !voiced.has(i) &&
    !SYSTEM_SCROLL_BAR_LABEL.test(e.label);
  // Structural and image labels stay excluded; merged labels use their own evidence channel.
  const visibleText: string[] = [];
  const paintedText: string[] = [];
  const labelText: string[] = [];
  const unresolvedText: string[] = [];
  const paintedKeys = new Map<number, string>();
  const uncoveredText: string[] = [];
  const uncoveredLabelText: string[] = [];
  for (const { n, e, i } of ordered) {
    if (n.rect && !(n.rect.width > 0 && n.rect.height > 0)) continue;
    if (duplicates.has(i) || e.kind === 'image' || e.visibilityEvidence === 'offscreen') continue;
    // A React role can re-kind a label-only native row; its label still came from accessibility.
    const merged = e.kind !== 'input' && mergedLabel(n, e, i);
    if (e.kind === 'other' && !merged && !wordsOfPlainView(n)) continue;
    const line = literalLine(e);
    if (!line) continue;
    if (e.visibilityEvidence === 'unresolved') {
      unresolvedText.push(line);
      continue;
    }
    if (merged) {
      literalTextContributors.add(e);
      labelText.push(line);
      if (!wordsHidden(n, i)) uncoveredLabelText.push(line);
      continue;
    }
    const key = JSON.stringify([
      line,
      n.type,
      n.identifier ?? '',
      n.rect ? [n.rect.x, n.rect.y, n.rect.width, n.rect.height] : null,
    ]);
    let echo = false;
    for (let p = n.parentIndex; p !== undefined && p >= 0 && p < i; p = nodes[p].parentIndex) {
      if (paintedKeys.get(p) === key) {
        echo = true;
        break;
      }
    }
    paintedKeys.set(i, key);
    if (!echo) {
      literalTextContributors.add(e);
      paintedText.push(line);
      if (!wordsHidden(n, i)) uncoveredText.push(line);
    }
    if (visibleText[visibleText.length - 1] !== line) visibleText.push(line);
  }
  // An installed release build has no dev menu, so a view of the layer's shape there is the app's own.
  if (!releaseApp)
    for (const { layer, debugging } of androidEmptyDevMenuLayer(nodes)) {
      for (const i of layer) emptyDevMenuLayers.add(elements[i]);
      for (const i of debugging) debuggingOverlays.add(elements[i]);
    }
  const wordPaint = new Map<Element, boolean>();
  const textDescendants = new Map<number, number[]>();
  // Ordinary iOS reads list a window as a childless sibling of the app's elements, off their parent path. With the
  // keyboard open they list its windows and not the app's, so several windows tell the app's origin only when all of
  // them start where the application does.
  const windowRects = nodes.filter((n) => n.type === 'Window').map((n) => n.rect);
  const [firstWindow] = windowRects;
  const appWindow =
    windowRects.length === 1 ||
    [screenRect, ...windowRects].every((r) => r?.x === firstWindow?.x && r?.y === firstWindow?.y)
      ? firstWindow
      : undefined;
  nodes.forEach((n, i) => {
    if (n.type) nativeTypes.set(elements[i], n.type);
    if (typeof n.clickable === 'boolean') nativeClicks.set(elements[i], n.clickable);
    if (n.rect) elementFrames.set(elements[i], n.rect);
    const ownWindowIndex = nativeWindowIndex(nodes, i);
    const windowRect = ownWindowIndex !== undefined ? nodes[ownWindowIndex].rect : appWindow;
    if (windowRect) elementWindowOrigins.set(elements[i], { x: windowRect.x, y: windowRect.y });
    if (underKeyboard(n, i)) keyboardCoveredElements.add(elements[i]);
    if (inKeyboardStrip(n, i)) keyboardStripElements.add(elements[i]);
    const ancestors: Element[] = [];
    if (i === keyboardLayer) keyboardLayers.add(elements[i]);
    if (mayBeBar(n) && i < keyboardLayer!) barsWithoutDock.add(elements[i]);
    for (let p = n.parentIndex; p !== undefined && p >= 0 && p < i; p = nodes[p].parentIndex) {
      ancestors.push(elements[p]);
      if (p === keyboardContainer) keyboardParts.add(elements[i]);
      if (p === dock && dockedBar && i !== keyboardLayer) dockedBars.set(elements[i], dockedBar);
      if (mayBeBar(nodes[p])) possibleDockedBars.set(elements[i], nodes[p].rect!);
    }
    if (ancestors.length) nativeAncestors.set(elements[i], ancestors);
    const bounds = clippingViewport(viewport, i);
    if (bounds) elementViewports.set(elements[i], bounds);
    const reach = frameReach(
      n.rect,
      screenRect,
      bounds,
      underKeyboard(n, i) ? keyboardCover : undefined,
    );
    // A frame its own on-screen descendant contradicts proves no reach either way.
    if (reach && !contradicted.has(i)) reaches.set(elements[i], reach);
    if (isScrollContainerType(n.type)) scrollContainers.set(elements[i], n.type!);
    if (n.scrollable === false) notScrollable.add(elements[i]);
    if (n.textHandle === true) textHandles.add(elements[i]);
    if (n.identifierIsLabel === true) labelIdentities.add(elements[i]);
    if (n.ownText === true || n.frameOnlyText === true) textFrames.add(elements[i]);
    if (wordsOfPlainView(n)) plainViewWords.add(elements[i]);
    // The children of a node the runner had to drop hang from its parent, among siblings their order does not count.
    if (n.drawingOrder && (nativeAcquisition ?? coverage?.native) === 'complete')
      drawingOrders.set(elements[i], n.drawingOrder);
    if (n.textPainted !== undefined) wordPaint.set(elements[i], n.textPainted);
    if (n.type === 'Window') windows.add(elements[i]);
    if (n.type === 'Application') applications.add(elements[i]);
    if (isAppAlertType(n.type)) alerts.add(elements[i]);
    if (n.type === 'Element(5)') actionSheets.add(elements[i]);
    if (n.type === 'Sheet') sheets.add(elements[i]);
    if (n.type === 'Keyboard' || (ownWindow && windowOf(i) === keyboardWindow))
      keyboards.add(elements[i]);
    if (duplicates.has(i) || elements[i].kind !== 'text') return;
    for (let p = n.parentIndex; p !== undefined && p >= 0 && p < i; p = nodes[p].parentIndex)
      textDescendants.set(p, [...(textDescendants.get(p) ?? []), i]);
  });
  textDescendants.forEach((texts, p) => {
    const control = elements[p];
    // A header-role text repeating its control's label beside other text, as on a titled card, also echoes it.
    const [only, ...more] =
      texts.length === 1
        ? texts
        : texts.filter((i) => headingText(nodes[i]) && elements[i].label === control.label);
    if (
      only !== undefined &&
      !more.length &&
      control.label !== undefined &&
      control.kind !== 'text' &&
      control.kind !== 'input' &&
      elements[only].label === control.label
    ) {
      if (texts.length === 1) soleLabelTexts.set(control, elements[only]);
      labelAncestors.set(elements[only], [...labelAncestorsOf(elements[only]), control]);
    }
  });
  const screen: Screen = {
    ...(presence?.pointScale !== undefined ? { pointScale: presence.pointScale } : {}),
    elements: elements.filter((_, i) => !duplicates.has(i)),
    visibleText,
    ...(keyboardFrame ? { keyboardFrame, keyboardCover, uncoveredText, uncoveredLabelText } : {}),
    ...(keyboardDrawnTop !== undefined ? { keyboardDrawnTop } : {}),
    ...(keylessKeyboard ? { keylessKeyboard: true as const } : {}),
    paintedText,
    ...(labelText.length ? { labelText } : {}),
    ...(unresolvedText.length ? { unresolvedText } : {}),
    ...(wordPaint.size ? { wordPaint } : {}),
    front,
    semanticUnassociatedReact,
    ...(coverage ? { coverage } : {}),
    ...(reactHostEvidence ? { reactHostEvidence } : {}),
    ...(pressEvidenceGap ? { pressEvidenceGap } : {}),
    ...gapCounts,
  };
  const counts = {
    joinedByKind: emptyKindCounts(),
    duplicateByKind: emptyKindCounts(),
    offscreenCount: 0,
    unresolvedCount: 0,
    disabledCount: 0,
    hittableCount: 0,
    enabledKnownCount: 0,
    hittableKnownCount: 0,
    rectKnownCount: 0,
  };
  nodes.forEach((node, i) => {
    const kind = diagnosticKind(diagnosticField(node, 'type'));
    if (duplicates.has(i)) {
      counts.duplicateByKind[kind]++;
      return;
    }
    counts.joinedByKind[kind]++;
    const element = elements[i];
    if (element.offscreen) counts.offscreenCount++;
    if (element.visibilityEvidence === 'unresolved') counts.unresolvedCount++;
    if (element.disabled) counts.disabledCount++;
    if (element.hittable) counts.hittableCount++;
    if (typeof diagnosticField(node, 'enabled') === 'boolean') counts.enabledKnownCount++;
    if (typeof diagnosticField(node, 'hittable') === 'boolean') counts.hittableKnownCount++;
    if (diagnosticRect(diagnosticField(node, 'rect'))) counts.rectKnownCount++;
  });
  projectionCounts.set(screen.elements, counts);
  if (reactHostEvidence?.typography) {
    const identities: ModalCoverDiagnostic['identities'] = {};
    for (const { identity } of associationDiagnostics.values())
      identities[identity] = (identities[identity] ?? 0) + 1;
    modalCovers.set(screen.elements, {
      hosts: behindModal,
      diagnostic: { ...cover.facts, identities },
    });
  }
  digests.set(screen.elements, digest);
  const owner = touchOwner(nodes, reactHostEvidence, presence, associations);
  touchOwners.set(
    screen.elements,
    typeof owner === 'string'
      ? owner
      : (x, y) => {
          const index = owner(x, y);
          if (typeof index !== 'number') return index;
          return screen.elements.includes(elements[index])
            ? elements[index]
            : 'owner-not-projected';
        },
  );
  return screen;
}

export function isNativeInput(element: Element): boolean {
  return !element.ref.startsWith('react:') && element.nativeKind === 'input';
}

export function actionView(screen: Pick<Screen, 'elements'>): Element[] {
  return screen.elements.filter((e) => !e.disabled && (e.offscreen || e.hittable));
}

export function assertionView(screen: Screen): string[] {
  return screen.visibleText;
}

export interface VisibilityBlockerDiagnostic {
  ordinal: number;
  kind: Kind | 'unknown';
  nativePresence: boolean;
  nativeStatus: NativePresenceNode['status'] | 'missing';
  nativeUnknownReason?: NativePresenceNode['unknownReason'];
  visibility: Visibility;
  press: EvidenceStatus;
  fill: EvidenceStatus;
  labelSource: NativePresenceNode['labelSource'] | 'missing' | 'unknown';
  structural: boolean;
  fields: Record<
    'label' | 'value' | 'placeholder' | 'identifier',
    { defined: boolean; nonempty: boolean }
  >;
  semanticUnassociatedReact?: number;
  pressGapCount?: number;
  fillGapCount?: number;
  reactCoveredCount?: number;
  gapHosts?: GapHostDiagnostics;
}

type Projection =
  | { elements: Element[] }
  | { refuse: string; reason: string; diagnostic?: VisibilityBlockerDiagnostic };

function visibilityBlocker(
  screen: Screen,
  element: Element,
  ordinal: number,
): VisibilityBlockerDiagnostic {
  const semantic = element.semantic!;
  const native = semantic.nativePresence;
  const facts = joinedDiagnosticFacts.get(element);
  const unknownReason = NATIVE_PRESENCE_UNKNOWN_REASONS.find(
    (reason) => reason === facts?.nativeUnknownReason,
  );
  const member = <T extends string>(value: unknown, allowed: readonly T[]): T | 'unknown' =>
    allowed.find((item) => item === value) ?? 'unknown';
  const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const field = (value: unknown) => ({
    defined: value !== undefined,
    nonempty: typeof value === 'string' && value.trim().length > 0,
  });
  return {
    ordinal,
    kind: member(element.kind, [
      'button',
      'input',
      'switch',
      'link',
      'cell',
      'text',
      'image',
      'other',
    ]),
    nativePresence: native !== undefined,
    nativeStatus: member(facts?.nativeStatus ?? 'missing', ['observed', 'unknown', 'missing']),
    ...(unknownReason ? { nativeUnknownReason: unknownReason } : {}),
    visibility: member(semantic.visibility, ['visible', 'offscreen', 'hidden', 'unknown']),
    press: member(semantic.press, ['supported', 'unsupported', 'unknown']),
    fill: member(semantic.fill, ['supported', 'unsupported', 'unknown']),
    labelSource: member(native?.labelSource ?? 'missing', [
      'direct',
      'value',
      'descendant',
      'none',
      'missing',
    ]),
    structural: native?.structural === true,
    fields: {
      label: field(element.label),
      value: field(element.value),
      placeholder: field(element.placeholder),
      identifier: field(element.testID),
    },
    semanticUnassociatedReact: count(screen.semanticUnassociatedReact ?? 0),
    ...(facts
      ? {
          pressGapCount: count(facts.pressGapCount),
          fillGapCount: count(facts.fillGapCount),
          ...(facts.reactCoveredCount ? { reactCoveredCount: count(facts.reactCoveredCount) } : {}),
          ...(facts.gapHosts ? { gapHosts: facts.gapHosts } : {}),
        }
      : {}),
  };
}

function incomplete(reason: string): { refuse: string; reason: string } {
  return { refuse: 'SCREEN_EVIDENCE_INCOMPLETE', reason };
}

function projectionRefusal(screen: Screen): { refuse: string; reason: string } | undefined {
  if (new Set(screen.elements.map((e) => e.ref)).size !== screen.elements.length)
    return { refuse: 'AMBIGUOUS_REFS', reason: 'screen references are not unique' };
  if (screen.coverage?.native !== 'complete' || screen.coverage.react !== 'complete') {
    const sides = (c?: Screen['coverage']) =>
      c ? `native=${c.native} react=${c.react}` : 'missing';
    const causes = screen.nativeCaptureCauses?.length
      ? `; native capture: ${screen.nativeCaptureCauses.join(', ')}`
      : '';
    return incomplete(
      `semantic projection requires complete native and React coverage (capture ${sides(screen.captureCoverage)}; projected ${sides(screen.coverage)}${causes})`,
    );
  }
  return undefined;
}

export function semanticDisabled(element: Element): boolean {
  return element.semantic?.disabled ?? element.disabled;
}

export function semanticActionView(screen: Screen, kind: 'press' | 'fill'): Projection {
  const refusal = projectionRefusal(screen);
  if (refusal) return refusal;
  if ((screen.semanticUnassociatedReact ?? 0) > 0)
    return incomplete('React observations lack a proven unique native association');
  const elements: Element[] = [];
  for (const e of screen.elements) {
    if (e.semantic?.nativePresence?.structural) continue;
    if (semanticDisabled(e)) continue;
    if (!e.semantic) return incomplete('an observation has no semantic facts');
    if (e.semantic.visibility === 'hidden' || e.semantic[kind] === 'unsupported') continue;
    if (e.semantic[kind] !== 'supported') {
      const refusal: Extract<Projection, { refuse: string }> = incomplete(
        `an observation has unknown ${kind} capability (${e.ref}, ${e.kind}${kind === 'press' && screen.pressEvidenceGap ? `; ${screen.pressEvidenceGap}` : ''})`,
      );
      try {
        refusal.diagnostic = visibilityBlocker(screen, e, screen.elements.indexOf(e));
      } catch {
        // Diagnostics cannot change action admission.
      }
      return refusal;
    }
    if (e.semantic.nativePresence && e.semantic.visibility === 'unknown')
      return incomplete('a native control lacks positive platform presence');
    if (e.semantic.visibility !== 'offscreen' && !e.hittable)
      return incomplete('a supported control has neither a hit hint nor offscreen evidence');
    elements.push(e);
  }
  return { elements };
}

export interface AssertionEvidence {
  elements: Element[];
  unknown: Array<{ element: Element; reason: 'visibility' | 'name-provenance' | 'content' }>;
  unassociatedReact: number;
  // Plain containers left out only because their own evidence rules out press and fill despite a screen-wide gap.
  capabilityGapContainers?: number;
  diagnostic?: VisibilityBlockerDiagnostic;
}

export function visibilityView(
  screen: Screen,
  diagnostics = false,
): AssertionEvidence | { refuse: string; reason: string } {
  const refusal = projectionRefusal(screen);
  if (refusal) return refusal;
  const elements: Element[] = [];
  const unknown: AssertionEvidence['unknown'] = [];
  let capabilityGapContainers = 0;
  let gapContainer: Element | undefined;
  for (const e of screen.elements) {
    if (!e.semantic) return incomplete('an observation has no semantic facts');
    const native = e.semantic.nativePresence;
    if (native?.structural) continue;
    if (e.semantic.visibility === 'hidden' || e.semantic.visibility === 'offscreen') continue;
    // A plain container offering no operation names nothing its own descendants don't name themselves.
    const ruledOut = (capability: 'press' | 'fill') =>
      e.semantic![capability] === 'unsupported' ||
      (e.semantic![capability] !== 'supported' &&
        localCapabilities.get(e)?.[capability] === 'unsupported');
    if (
      native?.kind === 'other' &&
      (native.labelSource === 'none' || native.labelSource === 'descendant') &&
      e.value === undefined &&
      e.placeholder === undefined &&
      ruledOut('press') &&
      ruledOut('fill')
    ) {
      if (e.semantic.press !== 'unsupported' || e.semantic.fill !== 'unsupported') {
        capabilityGapContainers++;
        if (!unknown.length) gapContainer ??= e;
      }
      continue;
    }
    const control =
      ['button', 'input', 'switch', 'link', 'cell'].includes(native?.kind ?? e.kind) ||
      e.semantic.press === 'supported' ||
      e.semantic.fill === 'supported';
    const content = [e.label, e.value, e.placeholder].some(
      (value) => nonEmpty(value) !== undefined,
    );
    if (
      !control &&
      !content &&
      !nonEmpty(e.testID) &&
      e.semantic.press === 'unsupported' &&
      e.semantic.fill === 'unsupported'
    )
      continue;
    if (e.semantic.visibility !== 'visible') {
      unknown.push({ element: e, reason: 'visibility' });
      continue;
    }
    if (native && native.labelSource !== 'direct' && native.labelSource !== 'none') {
      unknown.push({ element: e, reason: 'name-provenance' });
      continue;
    }
    const kind = native?.kind ?? e.kind;
    if (!control && !((kind === 'text' || kind === 'input') && content)) {
      unknown.push({ element: e, reason: 'content' });
      continue;
    }
    elements.push(e);
  }
  const evidence: AssertionEvidence = {
    elements,
    unknown,
    unassociatedReact: screen.semanticUnassociatedReact ?? 0,
    ...(capabilityGapContainers ? { capabilityGapContainers } : {}),
  };
  const blocker = gapContainer ?? unknown[0]?.element;
  if (diagnostics && blocker) {
    try {
      evidence.diagnostic = visibilityBlocker(screen, blocker, screen.elements.indexOf(blocker));
    } catch {
      // Diagnostics cannot change assertion admission.
    }
  }
  return evidence;
}

export function describe(e: Element): string {
  const parts = [e.kind.charAt(0).toUpperCase() + e.kind.slice(1)];
  if (e.label) parts.push(`"${e.label}"`);
  if (e.testID) parts.push(`[testID ${e.testID}]`);
  if (e.placeholder) parts.push(`placeholder "${e.placeholder}"`);
  if (!e.secure && e.value !== undefined) parts.push(`value "${e.value}"`);
  if (e.offscreen) parts.push('off screen');
  else if (e.where && e.side) parts.push(e.side === 'center' ? e.where : `${e.where}-${e.side}`);
  if (e.disabled) parts.push('disabled');
  return parts.join(' ');
}

// Compare content and layout, excluding secure input text and snapshot refs.
export function screenSignature(screen: Screen): string {
  const secureLines = new Set(
    screen.elements
      .filter((e) => e.secure)
      .flatMap((e) => [
        e.label,
        `${e.label ?? e.placeholder ?? e.testID ?? 'input'}: ${e.value ?? ''}`,
      ]),
  );
  return JSON.stringify({
    front: screen.front,
    ...(screen.keylessKeyboard ? { keyboard: true } : {}),
    text: screen.visibleText.filter((text) => !secureLines.has(text)),
    elements: screen.elements
      .filter((e) => e.label !== undefined || e.testID !== undefined || e.value !== undefined)
      .map((e) => [
        e.kind,
        e.secure && nativeLabelMayBeValue(e) ? null : (e.label ?? null),
        e.testID ?? null,
        e.secure ? null : (e.value ?? null),
        e.hittable,
        e.disabled,
        e.selected === true,
        e.offscreen,
        e.where ?? null,
        e.side ?? null,
      ]),
  });
}

// Android's cursor handle goes by itself a few seconds after a touch, and a selection handle goes with its
// selection, so a handle that went away is no sign that a press worked. One that appeared counts: it can be all
// that a press on a focused field shows.
export function pressChangedScreen(before: Screen, after: Screen): boolean {
  const compared = after.elements.some((e) => textHandles.has(e))
    ? before
    : { ...before, elements: before.elements.filter((e) => !textHandles.has(e)) };
  return screenSignature(after) !== screenSignature(compared);
}

export function textHandleFrames(screen: Screen): NonNullable<NativeNode['rect']>[] {
  return screen.elements.flatMap((e) => (textHandles.has(e) ? (elementFrame(e) ?? []) : []));
}

// The iOS runner sends an app's alert and action sheet as raw XCUIElement types 7 and 5.
function isAppAlertType(type: string | undefined): boolean {
  return type === 'Alert' || type === 'Element(7)' || type === 'Element(5)';
}

// An app-owned alert closes on any of its buttons, so its closure alone never proves which one fired.
export function insideAlert(element: Element): boolean {
  return ancestorsOf(element).some((ancestor) => alerts.has(ancestor));
}

export function appAlertKind(element: Element): 'alert' | 'action-sheet' | undefined {
  return actionSheets.has(element) ? 'action-sheet' : alerts.has(element) ? 'alert' : undefined;
}

// A root Alert node is a system dialog, which the capture puts in front as `dialog`, never an app alert.
export function appAlertInFront(screen: Screen): boolean {
  return (
    screen.front === 'app' && screen.elements.some((alert) => alerts.has(alert) && !alert.offscreen)
  );
}

// The app's own alert or action sheet is modal: an element it neither holds nor sits inside is behind
// it, even where the alert's box leaves that element's centre clear.
export function behindAppAlert(element: Element, screen: Screen): boolean {
  if (alerts.has(element) || insideAlert(element)) return false;
  return screen.elements.some(
    (alert) => alerts.has(alert) && !alert.offscreen && !ancestorsOf(alert).includes(element),
  );
}

// Native content rows of a screen, and the rows that belong to its alerts, keyboard, roots and windows.
export function behindAlertRows(
  screen: Screen,
  states = false,
): { rows: string[]; overlay: Set<string> } {
  // Roots, windows and the containers holding an alert or the keyboard carry labels copied from them.
  const holders = new Set(
    screen.elements.filter((e) => alerts.has(e) || keyboards.has(e)).flatMap(ancestorsOf),
  );
  const labelled = screen.elements
    .filter((e) => !e.ref.startsWith('react:'))
    // Android shows and removes these by itself. An overlay row would also hide an app row that reads the same.
    .filter((e) => !textHandles.has(e))
    .filter((e) => e.label !== undefined || e.testID !== undefined || e.value !== undefined);
  const row = (e: Element) =>
    JSON.stringify([
      e.kind,
      e.secure && nativeLabelMayBeValue(e) ? null : (e.label ?? null),
      e.testID ?? null,
      e.secure ? null : (e.value ?? null),
      ...(states ? [e.disabled, e.selected === true] : []),
    ]);
  const overlay = labelled.filter(
    (e) =>
      applications.has(e) ||
      windows.has(e) ||
      holders.has(e) ||
      alerts.has(e) ||
      insideAlert(e) ||
      onKeyboard(e) ||
      (states && isKeyboardPart(e)),
  );
  return { rows: labelled.map(row), overlay: new Set(overlay.map(row)) };
}

// What an alert or sheet press did to the native content behind it, without hittability.
export function alertPressEffect(
  before: Screen,
  after: Screen,
): 'uncaptured' | 'unchanged' | 'changed' {
  const was = behindAlertRows(before);
  const now = behindAlertRows(after);
  // Overlay rows from either screen are dropped from both, so a keyboard or alert on one side alone never differs.
  const skip = new Set([...was.overlay, ...now.overlay]);
  const behind = was.rows.filter((r) => !skip.has(r));
  if (!behind.length) return 'uncaptured';
  const left = new Map<string, number>();
  for (const r of now.rows) if (!skip.has(r)) left.set(r, (left.get(r) ?? 0) + 1);
  // Content that only appears, such as a returning keyboard's suggestion rows, never proves the press.
  for (const r of behind) {
    const n = left.get(r) ?? 0;
    if (n === 0) return 'changed';
    left.set(r, n - 1);
  }
  return 'unchanged';
}

export function frontFromSurface(
  surface: string | undefined,
  nodes: NativeNode[],
  platform?: 'ios' | 'android',
): Front {
  if (nodes[0]?.type === 'Alert') return 'dialog';
  switch (surface) {
    case 'expo_dev_menu':
    case 'react_native_dev_menu':
      return 'dev-menu';
    case 'dev_client_picker':
    case 'first_run_tutorial':
      return 'picker';
    default:
      if (devErrorOverlay(nodes)) return 'dev-redbox';
      return (platform === 'android' ? androidDevFab(nodes) : devFabWindow(nodes))
        ? 'dev-fab'
        : 'app';
  }
}

const REDBOX_IDENTIFIERS = new Set([
  'redbox-dismiss',
  'redbox-reload',
  'redbox-copy',
  'redbox-extra',
  'redbox-error',
  'rn_redbox_stack',
  'rn_redbox_dismiss_button',
]);
const LOGBOX_HEADER = /^Log \d+ of \d+$/u;

function windowOf(nodes: NativeNode[], index: number): number | undefined {
  let at: number | undefined = nodes[index]?.parentIndex;
  for (let hops = 0; at !== undefined && hops < nodes.length; hops++) {
    if (nodes[at]?.type === 'Window') return at;
    at = nodes[at]?.parentIndex;
  }
  return undefined;
}

// Identified by the fixed identifiers and controls React Native gives the overlay, never by error text.
export function devErrorOverlay(nodes: NativeNode[]): DevErrorOverlay | undefined {
  if (nodes.some((node) => REDBOX_IDENTIFIERS.has(node.identifier ?? ''))) {
    const dismiss = nodes.filter(
      (node) =>
        node.identifier === 'redbox-dismiss' || node.identifier === 'rn_redbox_dismiss_button',
    );
    return { variant: 'redbox', ...(dismiss.length === 1 ? { dismissRef: dismiss[0].ref } : {}) };
  }
  const byWindow = new Map<number | undefined, number[]>();
  nodes.forEach((_, index) => {
    const window = windowOf(nodes, index);
    const members = byWindow.get(window);
    if (members) members.push(index);
    else byWindow.set(window, [index]);
  });
  for (const members of byWindow.values()) {
    const labelled = (text: string) => members.filter((i) => nodes[i].label?.trim() === text);
    const dismiss = labelled('Dismiss');
    if (
      members.some((i) => LOGBOX_HEADER.test(nodes[i].label?.trim() ?? '')) &&
      dismiss.length > 0 &&
      labelled('Minimize').length > 0
    ) {
      // A button and its own label text are one control: keep the outermost.
      const outer = dismiss.filter((i) => {
        for (
          let at = nodes[i].parentIndex, hops = 0;
          at !== undefined && hops < nodes.length;
          hops++
        ) {
          if (dismiss.includes(at)) return false;
          at = nodes[at]?.parentIndex;
        }
        return true;
      });
      return {
        variant: 'logbox',
        ...(outer.length === 1 ? { dismissRef: nodes[outer[0]].ref } : {}),
      };
    }
    if (labelled('Failed to compile').length && labelled('This error cannot be dismissed.').length)
      return { variant: 'logbox' };
  }
  return undefined;
}

const DEV_FAB_MAX_PT = 96;
const NOT_DEV_FAB_CONTENT = new Set([
  'Keyboard',
  'Key',
  'TextField',
  'SecureTextField',
  'TextView',
  'SearchField',
]);

// Expo's floating dev-menu button: an extra Window whose only content is one small pill (value-free).
function devFabWindow(nodes: NativeNode[]): boolean {
  const windows = new Set(nodes.flatMap((node, i) => (node.type === 'Window' ? [i] : [])));
  if (windows.size < 2) return false;
  const content = new Map<number, { x0: number; y0: number; x1: number; y1: number } | null>();
  nodes.forEach((node) => {
    if (node.type === 'Window' || node.type === 'Other') return;
    let window = node.parentIndex;
    for (let hops = 0; window !== undefined && !windows.has(window) && hops < nodes.length; hops++)
      window = nodes[window]?.parentIndex;
    if (window === undefined || !windows.has(window) || content.get(window) === null) return;
    const r = node.rect;
    if (NOT_DEV_FAB_CONTENT.has(node.type ?? '') || !r) return void content.set(window, null);
    if (!(r.width > 0) || !(r.height > 0)) return;
    const box = content.get(window);
    content.set(window, {
      x0: Math.min(box?.x0 ?? r.x, r.x),
      y0: Math.min(box?.y0 ?? r.y, r.y),
      x1: Math.max(box?.x1 ?? r.x + r.width, r.x + r.width),
      y1: Math.max(box?.y1 ?? r.y + r.height, r.y + r.height),
    });
  });
  const small = [...content].filter(
    ([, box]) => !!box && box.x1 - box.x0 <= DEV_FAB_MAX_PT && box.y1 - box.y0 <= DEV_FAB_MAX_PT,
  );
  if (!small.length) return false;
  // An app's bar docked on the keyboard can show as little as that button does. The window of the layer iOS docks it on
  // is not Expo's, and only join proves that layer.
  const layer = join(nodes, []).elements.find(isKeyboardLayer);
  const dock = layer && ancestorsOf(layer).find(isWindow);
  return !dock || small.some(([window]) => nodes[window].ref !== dock.ref);
}

const ANDROID_DEV_FAB_HOST = 'androidx.compose.ui.platform.ComposeView';
const ANDROID_DEV_FAB_HOLDER = 'android.widget.LinearLayout';
const ANDROID_FRAME = 'android.widget.FrameLayout';
const ANDROID_DECOR_LAYOUTS = new Set([ANDROID_FRAME, ANDROID_DEV_FAB_HOLDER]);
// The button's visible nodes fit in at most this share of its host, each way.
const ANDROID_DEV_FAB_MAX_SHARE = 0.35;

// Expo's dev-menu host on Android. Expo's dev-menu fragment host is a FrameLayout with two children of its own
// size: the React surface (a FrameLayout) and a LinearLayout holding one Compose host. Either child may be listed
// first: Android sorts siblings of equal bounds by their first inner view with other bounds, so the layer comes
// last as soon as the first row of a full-screen list starts to leave through the top edge. Value-free: classes,
// ancestry, rectangles and visibility only; nodes the device marks invisible do not count anywhere.
interface DevMenuHost {
  container: number;
  surface: number;
  holder: number;
  host: number;
  // The visible nodes below the host, through visible nodes only, and those of them holding no visible node.
  inside: number[];
  leaves: number[];
}

function androidDevMenuHosts(nodes: NativeNode[]): DevMenuHost[] {
  if (!nodes.some((node) => node.type === ANDROID_DEV_FAB_HOST)) return [];
  const visible = (node: NativeNode | undefined): node is NativeNode =>
    !!node &&
    node.visibleToUser !== false &&
    !!node.rect &&
    node.rect.width > 0 &&
    node.rect.height > 0;
  const kids = new Map<number, number[]>();
  nodes.forEach((node, i) => {
    if (!visible(node) || node.parentIndex === undefined) return;
    kids.set(node.parentIndex, [...(kids.get(node.parentIndex) ?? []), i]);
  });
  // Below the host through visible nodes only: a visible node under an invisible one does not count.
  const under = (index: number, ancestor: number) => {
    let at = nodes[index]?.parentIndex;
    for (let hops = 0; at !== undefined && hops < nodes.length; hops++) {
      if (at === ancestor) return true;
      if (!visible(nodes[at])) return false;
      at = nodes[at]?.parentIndex;
    }
    return false;
  };
  return nodes.flatMap((host, at) => {
    if (host.type !== ANDROID_DEV_FAB_HOST || !visible(host)) return [];
    const holderAt = host.parentIndex;
    const holder = holderAt === undefined ? undefined : nodes[holderAt];
    if (holder?.type !== ANDROID_DEV_FAB_HOLDER || kids.get(holderAt!)?.length !== 1) return [];
    const fragmentAt = holder.parentIndex;
    const fragmentHost = fragmentAt === undefined ? undefined : nodes[fragmentAt];
    if (fragmentHost?.type !== ANDROID_FRAME) return [];
    const others = (kids.get(fragmentAt!) ?? []).filter((i) => i !== holderAt);
    if (others.length !== 1 || nodes[others[0]].type !== ANDROID_FRAME) return [];
    if (
      ![holder, fragmentHost, nodes[others[0]]].every(
        (node) => visible(node) && equalRects(host.rect!, node.rect!),
      )
    )
      return [];
    // Anchored to the window's own layout chain: an app view that repeats this nesting sits inside the React
    // surface, under ViewGroup nodes. At most 12 hops; the captured chain has five layouts below the Window.
    let chainAt = fragmentHost.parentIndex;
    let hops = 0;
    for (; chainAt !== undefined && nodes[chainAt]?.type !== 'Window'; hops++) {
      const link = nodes[chainAt];
      if (!link || !ANDROID_DECOR_LAYOUTS.has(link.type ?? '') || !visible(link) || hops >= 12)
        return [];
      chainAt = link.parentIndex;
    }
    if (chainAt === undefined) return [];
    const inside = nodes.flatMap((node, i) => (visible(node) && under(i, at) ? [i] : []));
    const leaves = inside.filter((i) => !kids.has(i));
    return [
      { container: fragmentAt!, surface: others[0], holder: holderAt!, host: at, inside, leaves },
    ];
  });
}

const equalRects = (
  a: NonNullable<NativeNode['rect']>,
  b: NonNullable<NativeNode['rect']>,
): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

// Expo's floating dev-menu button on Android: on when the host's visible leaves fit in one small box.
function androidDevFab(nodes: NativeNode[]): boolean {
  return androidDevMenuHosts(nodes).some(({ host: at, leaves }) => {
    const host = nodes[at].rect!;
    if (!leaves.length) return false;
    const rects = leaves.map((i) => nodes[i].rect!);
    const width = Math.max(...rects.map((r) => r.x + r.width)) - Math.min(...rects.map((r) => r.x));
    const height =
      Math.max(...rects.map((r) => r.y + r.height)) - Math.min(...rects.map((r) => r.y));
    return (
      width <= host.width * ANDROID_DEV_FAB_MAX_SHARE &&
      height <= host.height * ANDROID_DEV_FAB_MAX_SHARE
    );
  });
}

// The nodes of Expo's dev-menu layer while it shows nothing: the holder, the Compose host and the one bare view in
// it, all of one size. It draws nothing and passes every touch to the app below. An app's own overlay can have this
// exact shape, and a missed cover is worse than a needless refusal, so every doubt below counts it as a cover.
function androidEmptyDevMenuLayer(nodes: NativeNode[]): { layer: number[]; debugging: number[] }[] {
  // The frames that hold what Expo's container holds: a frame, and a LinearLayout with a Compose host. A Compose
  // view elsewhere is no sign of a second container.
  const containers = nodes.flatMap((node) => {
    const holder = nodes[node.parentIndex ?? -1];
    const at = holder?.parentIndex;
    return node.type === ANDROID_DEV_FAB_HOST &&
      holder?.type === ANDROID_DEV_FAB_HOLDER &&
      at !== undefined &&
      nodes[at]?.type === ANDROID_FRAME &&
      nodes.some((other) => other.parentIndex === at && other.type === ANDROID_FRAME)
      ? [at]
      : [];
  });
  return androidDevMenuHosts(nodes).flatMap(({ container, surface, holder, host, inside }) => {
    // Expo hands its container to Android as the activity's content, so an overlay added beside that container
    // hangs one level higher, from the content view itself.
    if (nodes[nodes[container].parentIndex!].identifier !== 'content') return [];
    // The React surface holds React views. A frame in it is the surface of a root the app has wrapped.
    if (nodes.some((node) => node.parentIndex === surface && node.type === ANDROID_FRAME))
      return [];
    // With a second container, one of the two is the app's, and nothing tells which. Its size and visibility say
    // nothing either: a wrapped container can be smaller than the overlay. The content view itself is never one.
    if (containers.some((at) => at !== container && nodes[at].identifier !== 'content')) return [];
    const layer = [holder, host, ...inside];
    const bare = (i: number) => {
      const node = nodes[i];
      return (
        node.clickable !== true &&
        !node.label &&
        !node.identifier &&
        !node.value &&
        !!node.rect &&
        equalRects(node.rect, nodes[host].rect!)
      );
    };
    if (inside.length !== 1 || !layer.every(bare)) return [];
    // React Native hangs its debugging overlay beside the app's root: a ViewGroup that holds one bare View. With two of
    // that shape there, one is the app's, and nothing tells which.
    const under = (parent: number) =>
      nodes.flatMap((node, i) => (node.parentIndex === parent ? [i] : []));
    const overlays = under(surface).flatMap((group) => {
      const held = under(group);
      return nodes[group].type === 'android.view.ViewGroup' &&
        held.length === 1 &&
        nodes[held[0]].type === 'android.view.View' &&
        !under(held[0]).length &&
        [group, held[0]].every(bare)
        ? [[group, held[0]]]
        : [];
    });
    return [{ layer, debugging: overlays.length === 1 ? overlays[0] : [] }];
  });
}
