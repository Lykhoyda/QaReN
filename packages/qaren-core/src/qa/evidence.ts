import {
  ancestorsOf,
  appAlertInFront,
  behindAlertRows,
  behindPresentedModal,
  contributesLiteralText,
  dockedBarOf,
  elementFrame,
  hasPlainViewWords,
  isKeyboardLayer,
  isWindow,
  keyboardCoversElement,
  keyboardHidesWords,
  listedValues,
  nativeTypeOf,
  onKeyboard,
  soleLabelTextOf,
  type Element,
  type Screen,
} from './screen.js';
import { OWN_WORDS, readFor } from './absent-words.js';
import { INPUT_HOST_TYPES } from './input-host-types.js';
import { ANDROID_FRAME_TOLERANCE_PX, hostPath, MODAL_HOST_TYPES } from './host-association.js';
import { readWhole, sizeless, type HostTypography } from './host-typography.js';
import { oversizedView } from './resolve.js';

export type LiteralVerdict = 'pass' | 'unsure' | 'fail';

export interface LiteralEvidence {
  verdict: LiteralVerdict;
  // The occurrence was a merged accessibility label, not painted text.
  label?: true;
  // A failed literal whose text a node carries: why that node was not counted.
  nearMiss?: LiteralNearMiss;
}

export type LiteralNearMiss = 'not-visible' | 'not-literal-kind';

export function literalTextProjection(screen: Screen): Screen {
  if (screen.keyboardVisible === false || screen.uncoveredText === undefined) return screen;
  return {
    ...screen,
    elements: screen.elements.filter((e) => !keyboardHidesWords(e)),
    visibleText: screen.uncoveredText,
    paintedText: screen.uncoveredText,
    labelText: screen.uncoveredLabelText,
  };
}

// One rule for literal checks, quoted waits, scroll-until and replay text waits.
export function literalEvidence(
  screen: Screen,
  text: string,
  match: 'contains' | 'equals',
): LiteralEvidence {
  return textEvidence(screen, (line) =>
    match === 'contains' ? line.includes(text) : line === text,
  );
}

function textEvidence(screen: Screen, hit: (line: string) => boolean): LiteralEvidence {
  const projected = literalTextProjection(screen);
  if (projected.visibleText.some(hit)) return { verdict: 'pass' };
  if (projected.labelText?.some(hit)) return { verdict: 'pass', label: true };
  if (screen.unresolvedText?.some(hit)) return { verdict: 'unsure' };
  // Absence is proven only by a complete native snapshot.
  if ((screen.captureCoverage?.native ?? screen.coverage?.native) !== 'complete')
    return { verdict: 'unsure' };
  const nearMiss = nearMissOf(screen, hit);
  return nearMiss ? { verdict: 'fail', nearMiss } : { verdict: 'fail' };
}

// What the shown keyboard alone hides from a finished miss: the target's text, or the element its testID names.
// `field`: that place is an input, so waiting on the field is no way out.
export type KeyboardMiss = { covers: 'text' | 'element'; field: boolean };

// Used only to explain a miss the caller has proved on this screen. This never contributes evidence to a decision.
// `named`: the elements the quoted target names by testID; a literal check has none.
export function soleKeyboardMiss(
  screen: Screen,
  text: string,
  match: 'contains' | 'equals',
  named: readonly Element[],
  otherwiseCovered: (element: Element, withoutKeyboard: Screen) => boolean,
): KeyboardMiss | undefined {
  const keyboard = screen.keyboardFrame;
  if (
    !text ||
    screen.front !== 'app' ||
    screen.devError ||
    screen.renderError ||
    screen.keyboardVisible !== true ||
    !keyboard
  )
    return undefined;
  const hit = (line: string) => (match === 'contains' ? line.includes(text) : line === text);
  const carriers = screen.elements.filter((element) => element.label && hit(element.label));
  // iOS repeats a view's label on the bare views around it; those are the same words, not a second place. `kind` can
  // be a React control's that this label was matched to, so only the native kind tells a bare view.
  const repeats = (wrapper: Element) =>
    wrapper.nativeKind === 'other' &&
    carriers.some((e) => e.label === wrapper.label && ancestorsOf(e).includes(wrapper));
  const own = carriers.filter((e) => !repeats(e));
  const occurrence = [...new Set([...named, ...own])];
  const [first, second] = occurrence;
  // A control and the one text that repeats its label are the same words on screen.
  const oneOccurrence =
    occurrence.length === 1 ||
    (occurrence.length === 2 &&
      (soleLabelTextOf(first) === second || soleLabelTextOf(second) === first));
  if (named.length > 1 || !oneOccurrence) return undefined;
  if (
    own.some(
      (element) =>
        element.visibilityEvidence !== 'visible' ||
        (element.kind === 'input' && element.value !== undefined),
    )
  )
    return undefined;
  const { drawn, window, bare } = withoutKeyboard(screen, keyboard);
  const top = screen.keyboardDrawnTop ?? keyboard.y;
  const aboveFrame = { ...keyboard, y: top, height: keyboard.y - top };
  const coveredByKeyboardAlone = (element: Element): boolean => {
    const frame = elementFrame(element);
    if (
      !frame ||
      !(frame.width > 0 && frame.height > 0) ||
      element.ref.startsWith('react:') ||
      element.offscreen ||
      !bare.elements.includes(element)
    )
      return false;
    const x = frame.x + frame.width / 2;
    const y = frame.y + frame.height / 2;
    // iOS's short read lists the top window first; its full read and Android list the bottom one first. The keyboard's
    // window is over the app's, so the side of the element it is listed on is the side of the higher windows.
    const topFirst = !!window && screen.elements.indexOf(window) < screen.elements.indexOf(element);
    return (
      (keyboardCoversElement(element)
        ? containsPoint(drawn, x, y)
        : keyboardHidesWords(element) || containsPoint(aboveFrame, x, y)) &&
      !higherWindowMayCover(bare, element, x, y, topFirst) &&
      !behindPresentedModal(screen, element) &&
      !otherwiseCovered(element, bare)
    );
  };
  if (!occurrence.every(coveredByKeyboardAlone)) return undefined;
  // A line no carrier accounts for, such as a field's typed value, is a second place the text could show.
  const lines = [...(screen.paintedText ?? screen.visibleText), ...(screen.labelText ?? [])];
  const shown = carriers.filter(contributesLiteralText).length;
  if (lines.filter(hit).length !== shown) return undefined;
  const field = occurrence.some((element) => element.kind === 'input');
  if (!carriers.length) return { covers: 'element', field };
  return shown ? { covers: 'text', field } : undefined;
}

type Frame = NonNullable<ReturnType<typeof elementFrame>>;

const containsPoint = (rect: Frame, x: number, y: number): boolean =>
  x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;

const windowOf = (element: Element): Element | undefined => ancestorsOf(element).find(isWindow);

// The keyboard's drawn frame, and what the screen would still show with it gone. iOS draws the keyboard in a window of
// its own and docks it in a second full-screen one, on a layer it names `inputView`; an app's bar docked there sits
// above the keys. That layer reaches the screen's bottom edge; the keyboard's own frame stops short of its last row.
function withoutKeyboard(screen: Screen, frame: Frame) {
  const keyboard = screen.elements.find((e) => nativeTypeOf(e) === 'Keyboard');
  const window = keyboard && windowOf(keyboard);
  const dock = window && screen.elements.find(isKeyboardLayer);
  const gone = new Set([keyboard, window, dock, dock && windowOf(dock)]);
  const elements = screen.elements.filter(
    (e) => !gone.has(e) && !ancestorsOf(e).some((a) => gone.has(a)),
  );
  const bare: Screen = { ...screen, elements, keyboardVisible: false };
  return { drawn: (dock && elementFrame(dock)) ?? frame, window, bare };
}

// What stands on a bar an app docks on the keyboard, and the view iOS docks both in: they leave with the keyboard. On an
// iPhone with a Home button that view hangs from the application, not from a window, so withoutKeyboard keeps it.
function dockedWithKeyboard(screen: Screen): Set<Element | undefined> {
  const onBar = screen.elements.filter(dockedBarOf);
  const layer = onBar.length ? screen.elements.find(isKeyboardLayer) : undefined;
  return new Set([...onBar, layer && ancestorsOf(layer)[0]]);
}

// iOS counts a list's pages by its visible height, so the keyboard leaving can change this label by itself.
const SCROLL_BAR = /"(?:Vertical|Horizontal) scroll bar, \d+ pages?"/;

// Whether the app's own rows read the same with the keyboard gone. Hittability and position are left out, because the
// keyboard leaving changes them by itself. An alert that opened or closed is a change of its own.
export function onlyKeyboardClosed(before: Screen, after: Screen): boolean {
  if (before.keyboardVisible !== true || after.keyboardVisible !== false) return false;
  if (before.front !== 'app' || after.front !== 'app') return false;
  if (appAlertInFront(before) !== appAlertInFront(after)) return false;
  const was = behindAlertRows(before, true);
  const now = behindAlertRows(after, true);
  const docked = dockedWithKeyboard(before);
  const left = before.keyboardFrame && withoutKeyboard(before, before.keyboardFrame).bare;
  const bare =
    left &&
    behindAlertRows({ ...left, elements: left.elements.filter((e) => !docked.has(e)) }, true).rows;
  // The keyboard's rows are dropped from both sides, since iOS can keep its emptied layer for a moment.
  const skip = new Set([
    ...was.overlay,
    ...now.overlay,
    ...(bare ? was.rows.filter((r) => !bare.includes(r)) : []),
  ]);
  const own = (rows: string[]) =>
    JSON.stringify(rows.filter((r) => !skip.has(r) && !SCROLL_BAR.test(r)).sort());
  // The bar left with the keyboard, or still stands. Repeated rows count, since the page can show a word of the bar too.
  return [bare ?? was.rows, was.rows].some((rows) => own(rows) === own(now.rows));
}

// An iOS app alert's window can be listed out of layer order; behindAppAlert judges it.
function higherWindowMayCover(
  { elements }: Screen,
  element: Element,
  x: number,
  y: number,
  topFirst: boolean,
) {
  const own = windowOf(element);
  const at = elements.indexOf(own ?? element);
  const higher = topFirst ? elements.slice(0, at) : elements.slice(own ? at + 1 : 0);
  return higher.some((other) => {
    if (!isWindow(other)) return false;
    const bounds = elementFrame(other);
    return !bounds || !(bounds.width > 0 && bounds.height > 0) || containsPoint(bounds, x, y);
  });
}

// Prefer the node one fact kept out: literal text not visible, then visible text of another kind.
function nearMissOf(screen: Screen, hit: (line: string) => boolean): LiteralNearMiss | undefined {
  const carriers = screen.elements.filter((e) => !!e.label && hit(e.label));
  const hidden = (e: Screen['elements'][number]) => e.visibilityEvidence === 'offscreen';
  const literalKind = (e: Element) => e.kind !== 'other' || hasPlainViewWords(e);
  if (carriers.some((e) => hidden(e) && literalKind(e))) return 'not-visible';
  if (carriers.some((e) => !hidden(e) && !literalKind(e))) return 'not-literal-kind';
  return carriers.some(hidden) ? 'not-visible' : undefined;
}

// Why one read could not prove absence. Each keeps the check from passing on that read.
export type AbsenceCause =
  // Something other than the app is in front, so the app's screen is not what was read.
  | 'front'
  // The native snapshot was not complete, or the text sits on a frame whose visibility is unresolved.
  | 'incomplete'
  // React's per-host text, which carries views hidden from accessibility, was not read completely.
  | 'react'
  // A view still carries the text or testID, but the phone's list does not show it: outside the visible area, under
  // the keyboard, hidden, or known only to React, such as text behind a modal or under another spoken label.
  | 'mounted'
  // The intended screen's anchor is not in the app's native tree on this read.
  | 'anchor'
  // Android only: the app is showing or has queued a toast whose words Android does not expose (custom view, API <= 29, or targetSdk <= 29).
  | 'toast-unreadable'
  // Android only: the app queued a toast carrying the target behind another toast.
  | 'toast-queued'
  // Android only: the target appears only after the second line break of a text toast, where Android can cut it to two lines.
  | 'toast-clipped'
  // Android only: the runner could not read Android's toast queue on this read, or the snapshot omitted the toast field.
  | 'toast-probe';

// How a present target was found, so a failure says which kind of node showed it.
export type AbsenceMatch = 'text' | 'label' | 'testID' | 'toast';

export type AbsenceEvidence =
  | { verdict: 'absent' }
  | { verdict: 'present'; via: AbsenceMatch }
  // `sizeless`: on iOS, the testIDs of the views without a size, beside which the stricter rule holds.
  | { verdict: 'unsure'; cause: AbsenceCause; sizeless?: string[] }
  // Views that may hold the words in a complete read: hidden ones, texts without a size and on iOS views with a testID
  // and no size, when their words could not be read; and shown ones the phone may leave out of its list, beside any of
  // those, in a control whose text may hold the words, or, on iOS, a field inside an accessible view. Three types name no view: 'alert' is an alert of the app
  // in front of them, 'page' a page of which iOS lists no view, 'split' texts that were read and may show the words
  // only together.
  | {
      verdict: 'unsure';
      cause: 'hidden-unread';
      views: number;
      types: string[];
      sizeless?: string[];
    };

// The positive line an absence check is scoped by, as the walker reads it on each absence read.
export type AbsenceAnchor =
  | { kind: 'wait'; quoted: string; exact?: 'id' | 'text' }
  | { kind: 'check'; text: string };

// A native node in view: React-only hosts carry no frame the user sees. A frame longer than its clip is offscreen by
// its centre, yet shown once it fills half the clip, the rule a Wait uses, so a returning tall card fails the check.
const shownElement = (element: Element): boolean =>
  !element.ref.startsWith('react:') &&
  (element.offscreen
    ? !!oversizedView(element)?.inView
    : (element.visibilityEvidence ?? 'visible') === 'visible') &&
  element.hiddenInView === undefined &&
  !keyboardHidesWords(element);

// The anchor only scopes the read to a screen, so a native node scrolled out of view still counts; a React-only
// host does not, since a screen kept mounted under another one carries it too.
export function anchorMounted(screen: Screen, anchor: AbsenceAnchor): boolean {
  const native = screen.elements.filter((e) => !e.ref.startsWith('react:'));
  if (anchor.kind === 'check')
    return (
      literalEvidence(screen, anchor.text, 'contains').verdict === 'pass' ||
      native.some((e) => e.label?.includes(anchor.text))
    );
  return (
    (anchor.exact !== 'text' && native.some((e) => e.testID === anchor.quoted)) ||
    (anchor.exact !== 'id' &&
      (literalEvidence(screen, anchor.quoted, 'equals').verdict === 'pass' ||
        native.some((e) => e.label === anchor.quoted)))
  );
}

// Native views that show no words beyond the ones the app compares, by the package that ships them. Each was checked
// against that package's own native spec. A view that can draw other words (web view, map, picker, SVG text) stays
// out, and so does every view not listed: it is unread. Add a view only with the spec that shows it.
const READ_HOST_TYPES: ReadonlySet<string> = new Set([
  // react-native
  'RCTText',
  'RCTVirtualText',
  'RCTView',
  'RCTImageView',
  'RCTSinglelineTextInputView',
  'RCTMultilineTextInputView',
  'AndroidTextInput',
  'RCTScrollView',
  'RCTScrollContentView',
  'AndroidHorizontalScrollView',
  'AndroidHorizontalScrollContentView',
  'RCTRefreshControl',
  'AndroidSwipeRefreshLayout',
  'RCTActivityIndicatorView',
  'AndroidProgressBar',
  'RCTSwitch',
  'AndroidSwitch',
  'RCTSafeAreaView',
  'RCTModalHostView',
  'RCTInputAccessoryView',
  'DebuggingOverlay',
  'AndroidDrawerLayout',
  // react-native-screens
  'RNSScreen',
  'RNSModalScreen',
  'RNSScreenContainer',
  'RNSScreenNavigationContainer',
  'RNSScreenStack',
  'RNSScreenContentWrapper',
  'RNSScreenFooter',
  'RNSScreenStackHeaderConfig',
  'RNSScreenStackHeaderSubview',
  'RNSFullWindowOverlay',
  'RNSSafeAreaView',
  'RNSTabsHostIOS',
  'RNSTabsScreenIOS',
  // gesture handler, safe area, keyboard controller
  'RNGestureHandlerRootView',
  'RNGestureHandlerButton',
  'RNCSafeAreaProvider',
  'RNCSafeAreaView',
  'KeyboardControllerView',
  'KeyboardGestureArea',
  // images, gradients, pagers, masks
  'FastImageView',
  'BVLinearGradient',
  'RNCViewPager',
  'RNCMaskedView',
]);
// Every react-native-svg shape but its text, and Expo's image, gradient and blur; Expo may add the app's identifier.
const READ_HOST_FAMILIES =
  /^(RNSVG(?!Text|TSpan)\w+|ViewManagerAdapter_(ExpoImage|ExpoLinearGradient|ExpoBlur_ExpoBlur(Target)?View|ExpoGlassEffect_Glass(View|Container))(_.+)?)$/;

// Kinds QaReN counts as read only beside a view without a size, where the app answers for each of them.
const BESIDE_FLAT: ReadonlySet<string> = new Set([
  // react-native-keyboard-controller
  'ClippingScrollViewDecoratorView',
  // @lodev09/react-native-true-sheet
  'TrueSheetView',
  'TrueSheetContainerView',
  'TrueSheetContentView',
  'TrueSheetHeaderView',
  'TrueSheetFooterView',
  'TrueSheetPeekView',
]);

// A native sheet stands in a window of its own while it is open: closed, it holds no view.
const isOpenSheet = ({ nodes }: HostTypography, at: number): boolean =>
  nodes[at].hostType === 'TrueSheetView' && nodes.some((n) => n.parentHostIndex === at);

// A text, or in a whole read a view with a testID, laid out with no width or no height: the native tree may leave it
// out, so the app compares its own words. What is inside such a view can still be drawn: doubtedBesideFlat.
const collapsed = (
  typography: HostTypography,
  index: number,
  { testID }: NonNullable<Screen['reactHostEvidence']>['hosts'][number],
): boolean => {
  const { nodes } = typography;
  const { text } = nodes[index];
  const node = text.kind === 'inline' ? nodes[text.ownerHostIndex] : nodes[index];
  return (
    node !== undefined &&
    sizeless(node) &&
    (node.hostType === 'RCTText' || (testID !== undefined && readWhole(typography)))
  );
};
const isText = (type: string): boolean => type === 'RCTText' || type === 'RCTVirtualText';
const isRead = (type: string, flat = false): boolean =>
  READ_HOST_TYPES.has(type) || READ_HOST_FAMILIES.test(type) || (flat && BESIDE_FLAT.has(type));
// Words the app cannot report: a text it does not give as plain, a field, a native header, or a kind that may draw its own.
const unreadable = ({ text, hostType }: HostTypography['nodes'][number], flat = false): boolean => {
  const type = hostType ?? '';
  if (isText(type)) return text.kind === 'unsupported';
  return /TextInput|HeaderConfig|TabsScreen|RefreshControl/.test(type) || !isRead(type, flat);
};
// The views around a host that Android may draw in a window of their own: a modal, and any kind QaReN does not know,
// such as a native sheet.
const ownWindows = (typography: HostTypography, index: number): number[] =>
  (hostPath(typography, index) ?? []).slice(1).filter((at) => {
    const type = typography.nodes[at].hostType ?? '';
    return MODAL_HOST_TYPES.has(type) || !isRead(type);
  });
// Android drops a window from its list while another one in front takes every touch: an alert, a picker, a popup menu,
// a sheet. No fact in the read names the window left, so React's own views show whether theirs is listed: one shown
// view found there by testID or whole text, at its own size. The name alone proves nothing, since Android's alert has
// ids such as "message". Returns, per view found, the windows it may stand in. iOS lists only a share sheet, or another
// screen that native code opened, while one is in front, so there no view found means that the page is not listed.
function listedIn(
  screen: Screen,
  { hosts }: NonNullable<Screen['reactHostEvidence']>,
  typography: HostTypography,
  smallest = 1,
): number[][] {
  const scale = screen.pointScale ?? 1;
  const native = screen.elements.filter((e) => !e.ref.startsWith('react:'));
  return hosts.flatMap((host, index) => {
    const { rect, text } = typography.nodes[index];
    if (host.hidden === true || !rect || !(rect.width > 0 && rect.height > 0)) return [];
    // iOS draws a part-height sheet smaller than React lays it out. A share sheet's row of another size is not the
    // page's text, so no view outside a sheet gets that allowance.
    const inSheet = (hostPath(typography, index) ?? []).some(
      (at) => isOpenSheet(typography, at) || typography.nodes[at].hostType === 'RNSModalScreen',
    );
    const near = (points: number, pixels: number): boolean =>
      Math.abs(points * scale - pixels) <= ANDROID_FRAME_TOLERANCE_PX;
    const drawn = (frame: ReturnType<typeof elementFrame>): boolean => {
      if (!frame) return false;
      // The longer side gives the factor, since a rounding error weighs least on it.
      const factor =
        rect.width > rect.height ? frame.width / rect.width : frame.height / rect.height;
      const size = inSheet && factor >= smallest && factor < 1 ? factor : 1;
      return near(rect.width * size, frame.width) && near(rect.height * size, frame.height);
    };
    const found = native.some(
      (e) =>
        ((host.testID !== undefined && e.testID === host.testID) ||
          (text.kind === 'block' && e.label === text.content)) &&
        drawn(elementFrame(e)),
    );
    return found ? [ownWindows(typography, index)] : [];
  });
}
const isLabelled = ({ accessibility }: HostTypography['nodes'][number]): boolean =>
  (accessibility?.authoredLabel ?? 'absent') !== 'absent';
const outsideModal = (
  typography: HostTypography,
  hosts: NonNullable<Screen['reactHostEvidence']>['hosts'],
  path: number[],
  android: boolean,
  sheets = false,
): boolean =>
  typography.nodes.some(
    (n, at) =>
      (MODAL_HOST_TYPES.has(n.hostType ?? '') ||
        (!android && n.hostType === 'RNSFullWindowOverlay') ||
        (sheets && isOpenSheet(typography, at))) &&
      hosts[at].hidden !== true &&
      !path.includes(at),
  );
// The phone may leave a shown view out of its list. On both platforms: a view outside a shown modal, even one that
// holds the modal. On iOS alone: a view under an authored label, a text marked not accessible, and a field or native
// view inside one accessible element, which speaks only for the texts in it. On Android alone, where `listed` is given:
// a view whose window shows no sign of being listed.
const mayBeUnlisted = (
  typography: HostTypography,
  hosts: NonNullable<Screen['reactHostEvidence']>['hosts'],
  index: number,
  listed: number[][] | undefined,
): boolean => {
  const android = listed !== undefined;
  const { nodes } = typography;
  const path = hostPath(typography, index) ?? [];
  const grouped = !isText(nodes[index].hostType ?? '');
  return (
    listed?.some((windows) => windows.every((at) => path.includes(at))) === false ||
    (!android &&
      ((!grouped && nodes[index].accessibility?.accessible === 'false') ||
        path.some((at) => isLabelled(nodes[at])) ||
        (grouped && path.slice(1).some((at) => nodes[at].accessibility?.accessible === 'true')))) ||
    outsideModal(typography, hosts, path, android)
  );
};
// The app compares a text on a control that it cannot report as plain with all text of the outermost control around it. A
// label on a view around that control hides more text than the app compared. A field's own label it compared too.
// A field is compared alone: a label of the control around it counts only while the phone may leave that control out.
const labelledAroundControl = (
  screen: Screen,
  evidence: NonNullable<Screen['reactHostEvidence']>,
  typography: HostTypography,
  index: number,
): boolean => {
  const { hosts } = evidence;
  const { nodes } = typography;
  const path = hostPath(typography, index) ?? [];
  const press = path.map((at) => hosts[at].capabilities.press).lastIndexOf(true);
  const own = nodes[index].accessibility?.authoredLabel === 'present' ? 1 : 0;
  if (isText(nodes[index].hostType ?? ''))
    return path.slice(Math.max(press + 1, own)).some((at) => isLabelled(nodes[at]));
  const covered = (): boolean =>
    outsideModal(typography, hosts, path, false, true) ||
    appAlertInFront(screen) ||
    listedIn(screen, evidence, typography).length === 0 ||
    nodes.some(
      (n, at) =>
        hosts[at].hidden !== true &&
        !path.includes(at) &&
        !isText(n.hostType ?? '') &&
        !INPUT_HOST_TYPES.includes(n.hostType ?? '') &&
        hosts[at].words === 'unread',
    );
  const listedControl =
    press >= 0 &&
    !sizeless(nodes[path[press]]) &&
    nodes[path[press]].accessibility?.authoredLabel !== 'unknown' &&
    !covered();
  return path.some((at, i) => i >= own && !(listedControl && i === press) && isLabelled(nodes[at]));
};
// On iOS, beside a view with a testID and no size, one rule: a shown view that may hold the words and that the phone may
// leave out of its list keeps the check unsure. The app answers with a code for a view's own words, and the phone may
// leave out:
// - a kind QaReN does not know, such as SVG text, or a web page: iOS 26.5 leaves out what a page draws on a canvas or
//   marks aria-hidden.
// - words of a field, a native header, tab or refresh control, or a switch. iOS 26.5 lists a field without its grey
//   placeholder, so only the app's 'clear' settles such a view.
// - without a 'clear', an element without a size that still shows what it holds, such as a button around an icon with
//   an absolute position.
//   The icon may be hidden from accessibility, so the element answers for it.
// - an element, a text or a view QaReN cannot read, inside a view without a size. Where that view clips, nothing in it
//   is drawn, and a text the app can report settles as in a hidden view.
// - all that stands outside a view marked as modal, or outside a native modal screen or sheet. For such a view the app
//   answers 'unread', and one shown element or unreadable view outside it is enough: nobody works out what it covers.
//   A view around it counts too, such as a native tab. A text on a control also gets 'unread' when its control holds
//   the words in other letter case, such as "Saved" in "Unsaved changes", and nothing tells the two apart.
// - without a 'clear', an element inside another element, though iOS 26.5 lists a button or a labelled icon there, or
//   behind a modal or an open sheet.
// The phone lists an open modal apart, so nothing around the modal counts.
const doubtedBesideFlat = (
  typography: HostTypography,
  hosts: NonNullable<Screen['reactHostEvidence']>['hosts'],
  index: number,
  ios: boolean,
): boolean => {
  const { nodes } = typography;
  const node = nodes[index];
  const type = node.hostType ?? '';
  const text = isText(type);
  const clear = hosts[index].words === 'clear';
  const own = OWN_WORDS.test(type) && !clear;
  if (!text && (own || !isRead(type, true))) return true;
  const element = (at: number): boolean =>
    isLabelled(nodes[at]) ||
    !['absent', 'false'].includes(nodes[at].accessibility?.accessible ?? 'absent');
  // React Native marks every text accessible, and an element speaks for the texts in it.
  const speaks = (at: number): boolean => (text ? isLabelled(nodes[at]) : element(at));
  // On iOS, behind a window, the app answers 'clear' for a shown text React does not hold as plain only after reading
  // that text's own content.
  const read = ios && text && !sizeless(node) && hosts[index].words === 'clear';
  const blind = !read && unreadable(node, true);
  const path = hostPath(typography, index) ?? [];
  // An answer on a control may be its control's, not the text's own: it lifts only the doubt of a window in front.
  const held = blind || (path.some((at) => hosts[at].capabilities.press) && unreadable(node, true));
  const outside = (at: number): boolean =>
    hosts[at].hidden !== true && !hostPath(typography, at)?.includes(index);
  if (
    hosts[index].words === 'unread' &&
    nodes.some((n, at) => (element(at) || unreadable(n, true)) && outside(at))
  )
    return true;
  const modal = path.findIndex((at) => MODAL_HOST_TYPES.has(nodes[at].hostType ?? ''));
  const around = path.slice(1, modal < 0 ? undefined : modal);
  const flat = around.filter((at) => sizeless(nodes[at]));
  if (flat.length > 0 && (speaks(index) || held)) return true;
  if (text && !sizeless(node) && flat.some((at) => hosts[at].clips !== true)) return true;
  // An unreadable text's words may be split over it and another one. Only a text in one element at most, with no window
  // in front of it, is on the phone's list.
  if (
    text &&
    ((held && around.filter(element).length > 1) ||
      (blind && outsideModal(typography, hosts, path, false, true)))
  )
    return true;
  if (clear) return false;
  // A nested text's words are its owner's. The app answers for every other view, so one without an answer is one it
  // could not read, and a window in front of it takes it off the phone's list.
  if (type !== 'RCTVirtualText' && outsideModal(typography, hosts, path, false, true)) return true;
  const drawsInside = (): boolean =>
    hosts[index].clips !== true &&
    nodes.some((n, at) => !sizeless(n) && hostPath(typography, at)?.includes(index));
  if (sizeless(node) && speaks(index) && drawsInside()) return true;
  return (
    speaks(index) && (around.some(speaks) || outsideModal(typography, hosts, path, false, true))
  );
};
// Whether texts beside each other may show the words: the end of one, whole ones, then the start of another. An app can
// draw its texts in another order than it holds them, and a space as a gap, so neither counts.
function spreadOver(texts: string[], text: string): boolean {
  const [words, ...parts] = [text, ...texts].map((t) => t.replace(/\s+/g, ''));
  // How many letters of the words have been shown where one text may end.
  const ends: number[] = [];
  for (let at = 1; at < words.length; at++)
    if (
      parts.some(
        (p) => p.endsWith(words.slice(0, at)) || ends.some((from) => words.slice(from, at) === p),
      )
    )
      ends.push(at);
  return parts.some((p) => p.includes(words) || ends.some((at) => p.startsWith(words.slice(at))));
}
// The testIDs of the views, other than texts, laid out with no width or no height in a whole read.
const flatViews = (
  hosts: NonNullable<Screen['reactHostEvidence']>['hosts'],
  typography: HostTypography,
): string[] =>
  typography.nodes.flatMap((node, at) =>
    !isText(node.hostType ?? '') && collapsed(typography, at, hosts[at])
      ? (hosts[at].testID ?? [])
      : [],
  );
// UIKit adds a tab of its own, with a word of its own, beyond five.
const tabScreens = (typography: HostTypography, host: number): number =>
  typography.nodes.filter((n) => n.parentHostIndex === host && n.hostType === 'RNSTabsScreenIOS')
    .length;

// Whether a text holds the words of an absence check, both as a person reads them: a direction mark between two words
// must not hide them from it.
const carrierOf = (text: string): ((line: string) => boolean) => {
  const read = readFor(text);
  const words = read(text);
  return (line) => read(line).includes(words);
};

// iOS leaves a subtree hidden from accessibility out of its native tree; only React's per-host text still has it.
// Without complete per-host text the hidden subtree is unread, so it is unknown whether one carries the target.
// The app compares each hidden host's own words with this very text. One rule for every hidden host, whatever else
// is hidden: it is read only when the app answered 'clear' and its type shows no other words. Any other is unread.
// On iOS the same answer settles a shown text the app cannot report as plain, on a control or read by itself, and, on any
// screen, a shown field inside an accessible view.
// Returns 'carrier', 'unread' for a read cut short or not compared, or the types of the hosts left unread, with 'alert'
// for an alert of the app, 'page' for a page that iOS does not list and 'split' for words that texts may show together.
function hiddenReactCarrier(
  screen: Screen,
  text: string,
  platform?: 'ios' | 'android',
): 'carrier' | 'unread' | string[] {
  const evidence = screen.reactHostEvidence;
  const typography = evidence?.typography;
  if (!evidence || !typography) return 'unread';
  const compared = evidence.wordsOf === text;
  const read = readFor(text);
  const carries = carrierOf(text);
  let answered = compared;
  const open: string[] = [];
  const beside = evidence.hosts.some(
    (host, index) => host.hidden === true || collapsed(typography, index, host),
  );
  // A read without such a view was whole before the app compared any, so those screens keep their answers.
  const flat = flatViews(evidence.hosts, typography).length > 0;
  const marked = compared && evidence.hosts.some((h) => h.drawsWords !== undefined);
  let listed: number[][] | undefined;
  for (const [index, host] of evidence.hosts.entries()) {
    const node = typography.nodes[index];
    if (host.hidden !== true && !collapsed(typography, index, host)) {
      if (host.testID === text || (node?.text.kind === 'block' && carries(node.text.content)))
        return 'carrier';
      if (flat && compared && host.words === 'match') return 'carrier';
      // The marks of the controls around a text: 'match' proves the words are in it, 'unread' that they may be.
      const drawn =
        marked && node && isText(node.hostType ?? '')
          ? (hostPath(typography, index) ?? []).map((at) => evidence.hosts[at].drawsWords)
          : [];
      const exact = drawn.includes('match');
      if (
        node &&
        flat &&
        doubtedBesideFlat(typography, evidence.hosts, index, platform === 'ios')
      ) {
        open.push(node.hostType ?? '');
        continue;
      }
      // iOS folds a field into an accessible view around it on any screen, so its answer is read without hidden views too.
      const folds =
        platform === 'ios' &&
        INPUT_HOST_TYPES.includes(node?.hostType ?? '') &&
        (hostPath(typography, index) ?? [])
          .slice(1)
          .some((at) => typography.nodes[at].accessibility?.accessible === 'true');
      if (
        node &&
        (exact || (unreadable(node, flat) && (beside || drawn.includes('unread') || folds)))
      ) {
        if (platform === 'android') listed ??= listedIn(screen, evidence, typography);
        if (mayBeUnlisted(typography, evidence.hosts, index, listed)) {
          if (
            exact ||
            (!listed && compared && !isText(node.hostType ?? '') && host.words === 'match')
          )
            return 'carrier';
          // On Android an answer for a shown text settles nothing: the window it stands in may not be listed.
          if (
            listed ||
            !compared ||
            host.words !== 'clear' ||
            labelledAroundControl(screen, evidence, typography, index)
          )
            open.push(node.hostType ?? '');
        }
      }
      continue;
    }
    if (host.testID === text || (compared && host.words === 'match')) return 'carrier';
    let words = node?.text;
    // A nested run's words live in the block of the host that owns it.
    if (words?.kind === 'inline') words = typography.nodes[words.ownerHostIndex]?.text;
    if (words?.kind === 'block' && carries(words.content)) return 'carrier';
    // The text a run belongs to answers for it, unless that text is shown and has a size.
    if (
      node?.text.kind === 'inline' &&
      (host.hidden !== true || evidence.hosts[node.text.ownerHostIndex].hidden === true)
    )
      continue;
    const type = node?.hostType ?? '';
    // Beside a view without a size the iOS app withholds a hidden text's answer when texts may show the words together.
    if (host.words === undefined && !(flat && platform === 'ios' && isText(type))) answered = false;
    if (
      !compared ||
      host.words !== 'clear' ||
      node?.accessibility?.authoredLabel === 'unknown' ||
      // A run outside any text: nobody knows what draws it.
      (type === 'RCTVirtualText' && node?.text.kind === 'unsupported') ||
      !isRead(type, flat) ||
      (type === 'RNSTabsHostIOS' && tabScreens(typography, index) > 5)
    )
      open.push(type);
  }
  // iOS lists the value a view speaks, such as a progress bar's. Only a field's is among the screen's texts.
  const says = (e: Element) => carries(listedValues.get(e) ?? '');
  if (flat && open.length === 0 && screen.elements.some(says)) return 'carrier';
  // A view found above is proof even in a read cut short; finding none is not.
  if (!evidence.complete || !readWhole(typography)) return 'unread';
  // Behind the app's own alert too the phone may leave out more than it lists.
  if (flat && appAlertInFront(screen)) open.unshift('alert');
  // With none of its views listed, the page may still be in sight, such as above a share sheet.
  else if (flat && listedIn(screen, evidence, typography, 0.9).length === 0) open.unshift('page');
  // Either list alone may miss a part: React's an animated text, the phone's a text in a labelled group or one hidden from
  // accessibility, which is drawn all the same. The keys of a keyboard are one letter each and could spell any words.
  if (flat && open.length === 0) {
    const texts = [
      ...typography.nodes.flatMap(({ text: own }) => (own.kind === 'block' ? own.content : [])),
      ...screen.elements.flatMap((e) => (onKeyboard(e) ? [] : (e.label ?? []))),
    ];
    if (spreadOver(texts.map(read), read(text))) open.push('split');
  }
  return answered || open.length === 0 ? open : 'unread';
}

// One read's evidence for `✓ "X" is not on screen`: the literal check's rule inverted, widened to every node that
// carries X. Absence needs a complete native read of the app, its anchor mounted, and no carrier of X anywhere in
// the captured tree or an active Android toast of the app, whatever its kind, visibility or the keyboard over it.
export function absenceEvidence(
  screen: Screen,
  text: string,
  anchor?: AbsenceAnchor,
  // An installed release build exposes no React evidence; its documented limit is the native tree alone.
  react: 'required' | 'unavailable' = 'required',
  platform?: 'ios' | 'android',
  checkAndroidToast = false,
): AbsenceEvidence {
  if (screen.front !== 'app') return { verdict: 'unsure', cause: 'front' };
  const unscoped = anchor !== undefined && !anchorMounted(screen, anchor);
  const present = (via: AbsenceMatch): AbsenceEvidence =>
    unscoped ? { verdict: 'unsure', cause: 'anchor' } : { verdict: 'present', via };
  const carries = carrierOf(text);
  const literal = textEvidence(screen, carries);
  if (literal.verdict === 'pass') return present(literal.label ? 'label' : 'text');
  const byId = screen.elements.filter((e) => e.testID === text);
  if (byId.some(shownElement)) return present('testID');
  const byLabel = screen.elements.filter((e) => e.label && carries(e.label));
  if (byLabel.some(shownElement)) return present('label');
  if (
    checkAndroidToast &&
    screen.toast?.state === 'shown' &&
    carries(
      screen.toast.text
        .split(/\r\n|\r|\n/)
        .slice(0, 2)
        .join('\n'),
    )
  )
    return present('toast');
  if (literal.verdict === 'unsure') return { verdict: 'unsure', cause: 'incomplete' };
  const painted = [...(screen.paintedText ?? screen.visibleText), ...(screen.labelText ?? [])];
  const hidden = react === 'required' ? hiddenReactCarrier(screen, text, platform) : [];
  const { hosts, typography } = screen.reactHostEvidence ?? {};
  const flatIds =
    react === 'required' && platform === 'ios' && hosts && typography
      ? flatViews(hosts, typography)
      : [];
  const named = flatIds.length > 0 ? { sizeless: flatIds } : {};
  if (byId.length > 0 || byLabel.length > 0 || painted.some(carries) || hidden === 'carrier')
    return { verdict: 'unsure', cause: 'mounted', ...named };
  if (hidden === 'unread') return { verdict: 'unsure', cause: 'react' };
  if (hidden.length > 0)
    return {
      verdict: 'unsure',
      cause: 'hidden-unread',
      views: hidden.length,
      types: [...new Set(hidden)],
      ...named,
    };
  if (unscoped) return { verdict: 'unsure', cause: 'anchor' };
  if (checkAndroidToast) {
    if (screen.toast === undefined) return { verdict: 'unsure', cause: 'toast-probe' };
    if (screen.toast.state === 'shown') {
      if (carries(screen.toast.text)) return { verdict: 'unsure', cause: 'toast-clipped' };
      if (screen.toast.queuedTexts?.some(carries))
        return { verdict: 'unsure', cause: 'toast-queued' };
      if (screen.toast.queuedUnreadable) return { verdict: 'unsure', cause: 'toast-unreadable' };
    } else if (screen.toast.state === 'pending') {
      if (carries(screen.toast.text) || screen.toast.queuedTexts?.some(carries))
        return { verdict: 'unsure', cause: 'toast-queued' };
      if (screen.toast.queuedUnreadable) return { verdict: 'unsure', cause: 'toast-unreadable' };
    } else if (screen.toast.state === 'unreadable') {
      return {
        verdict: 'unsure',
        cause: screen.toast.reason === 'custom' ? 'toast-unreadable' : 'toast-probe',
      };
    }
  }
  return { verdict: 'absent' };
}
